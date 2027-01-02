/**
 * RS #743 (Wave 2 Track 1) tests for Section 5d RLFX v1 `librsale_util.{so,dylib,dll}`:
 *   1. `dlopen` + `rsale_util_abi_version` == 1, 0 `fork` symbols, 0 GUI/GLib/GDK/X11/Wayland/Qt/DBus libs.
 *   2. RWF1/RWR1 framing (`OK_COMPLETE`, `BUFFER_TOO_SMALL`, `FRAME_ERROR`, `OK_WITH_EVENTS=4`, `reserved==0`).
 *   3. `util.hardwareId`, `ping`, `worker.info`.
 *   4. `importLeads.{inspectFile,execute,discardFile}` + `util.bootSweep` (non-destructive `set_data_dir`,
 *      `lead-import-progress` events captured in RWR1 with `resp_flags=4`, 0 bytes written to host stdout fd 1).
 *   5. `backup.{create,stageBegin,stageChunk,stageFinish,stageDiscard,inspect,restore}` disk-backed across independent calls.
 *   6. `campaigns.sendEmailOutreach` (`email-outreach-*` events in RWR1 with `resp_flags=4`, 0 host stdout).
 *   7. `system.openDetached` (0-`fork()` `posix_spawnp`, own `sid`/`pgid`, `/dev/null`, 0 pipes, `-125` missing `xdg-open`,
 *      security matrix `-120..-123`, `out_aux == child_pid`, `rsale_util_try_reap` -> 0 zombie).
 *   8. Strict `base_dir` containment (traversal, control chars, relative, UNC, symlink escape) & 0 FD leak.
 *   9. Cross-build all 4 targets (`x86_64`, `aarch64`, `aarch64-macos`, `x86_64-windows`).
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createSchema, seedFull } from "./backup_restore.fixture";

const REPO_ROOT = resolve(import.meta.dir, "../../..");
const BUILD_LIB_SCRIPT = join(REPO_ROOT, "scripts/v4/build-rul-util-lib.sh");
const RWR1_MAGIC = 0x31525752;

interface RlfxUtilResp {
  abiStatus: number;
  abiReserved: number;
  written: number;
  leakedStdoutBytes: number;
  magic?: number;
  respFlags?: number;
  outAux?: number;
  fullPayloadLen?: number;
  reserved?: number;
  payloadText?: string;
  events?: any[];
  json?: any;
}

const PY_BRIDGE = String.raw`
import ctypes
import json
import os
import select
import struct
import sys

# Move JSON-RPC protocol stdout to a dedicated fd so we can monitor host fd 1 for any accidental writes!
proto_fd = os.dup(1)
proto_out = os.fdopen(proto_fd, "w", buffering=1)

class RulSlice(ctypes.Structure):
    _fields_ = [("ptr", ctypes.c_void_p), ("byte_len", ctypes.c_size_t)]

class RulAbiResult(ctypes.Structure):
    _fields_ = [("status", ctypes.c_int32), ("reserved", ctypes.c_uint32), ("bits", ctypes.c_uint64)]

lib = ctypes.CDLL(sys.argv[1])
abi_ver_fn = lib.rsale_util_abi_version
abi_ver_fn.argtypes = []
abi_ver_fn.restype = RulAbiResult

call_fn = lib.rsale_util_call
call_fn.argtypes = [ctypes.POINTER(RulSlice), ctypes.POINTER(RulSlice)]
call_fn.restype = RulAbiResult

reap_fn = lib.rsale_util_try_reap
reap_fn.argtypes = [ctypes.c_int64]
reap_fn.restype = RulAbiResult

def do_raw_call(raw_bytes: bytes, out_cap: int):
    in_buf = ctypes.create_string_buffer(raw_bytes, max(1, len(raw_bytes)))
    out_buf = ctypes.create_string_buffer(max(1, out_cap))
    in_sl = RulSlice(ctypes.addressof(in_buf), len(raw_bytes))
    out_sl = RulSlice(ctypes.addressof(out_buf), out_cap)

    # Redirect fd 1 to a pipe to prove 0 bytes leak to host stdout during rsale_util_call
    r_fd, w_fd = os.pipe()
    saved_fd1 = os.dup(1)
    os.dup2(w_fd, 1)
    os.close(w_fd)
    try:
        res = call_fn(ctypes.byref(in_sl), ctypes.byref(out_sl))
    finally:
        os.dup2(saved_fd1, 1)
        os.close(saved_fd1)

    leaked = b""
    while True:
        ready, _, _ = select.select([r_fd], [], [], 0)
        if not ready:
            break
        chunk = os.read(r_fd, 4096)
        if not chunk:
            break
        leaked += chunk
    os.close(r_fd)

    out = {
        "abiStatus": int(res.status),
        "abiReserved": int(res.reserved),
        "written": int(res.bits),
        "leakedStdoutBytes": len(leaked),
    }
    if res.status == 0 and res.reserved == 0 and res.bits >= 24 and res.bits <= out_cap:
        raw = out_buf.raw[:res.bits]
        magic, resp_flags, out_aux, full_len, reserved = struct.unpack("<IIqII", raw[:24])
        out["magic"] = magic
        out["respFlags"] = resp_flags
        out["outAux"] = int(out_aux)
        out["fullPayloadLen"] = full_len
        out["reserved"] = reserved
        if res.bits > 24:
            text = raw[24:res.bits].decode("utf-8", errors="replace")
            out["payloadText"] = text
            if resp_flags == 4:
                lines = [ln for ln in text.split("\n") if ln]
                events = []
                for ln in lines[:-1]:
                    events.append(json.loads(ln))
                out["events"] = events
                if lines:
                    try:
                        out["json"] = json.loads(lines[-1])
                    except Exception:
                        pass
            else:
                try:
                    out["json"] = json.loads(text)
                except Exception:
                    pass
    return out

def pack_rwf1(flags: int, res0: int, res1: int, base_dir: bytes, req_json: bytes) -> bytes:
    return struct.pack("<IIqqII", 0x31465752, flags, res0, res1, len(base_dir), len(req_json)) + base_dir + req_json

def count_fds() -> int:
    try:
        return len(os.listdir("/proc/self/fd"))
    except Exception:
        return -1

for line in sys.stdin:
    line = line.strip()
    if not line:
        continue
    cmd = json.loads(line)
    op = cmd["cmd"]
    if op == "abi_version":
        r = abi_ver_fn()
        resp = {"status": int(r.status), "reserved": int(r.reserved), "bits": int(r.bits)}
    elif op == "try_reap":
        r = reap_fn(int(cmd["pid"]))
        bits = ctypes.c_int64(r.bits).value
        resp = {"status": int(r.status), "reserved": int(r.reserved), "ret": int(bits)}
    elif op == "getcwd":
        resp = {"cwd": os.getcwd()}
    elif op == "fd_count":
        resp = {"fds": count_fds()}
    elif op == "getpid":
        resp = {"pid": os.getpid(), "pgid": os.getpgid(0), "sid": os.getsid(0)}
    elif op == "setenv":
        for k, v in cmd["env"].items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = str(v)
        resp = {"ok": True}
    elif op == "raw":
        resp = do_raw_call(bytes.fromhex(cmd["frameHex"]), int(cmd["outCap"]))
    elif op == "call":
        flags = int(cmd.get("flags", 0))
        res0 = int(cmd.get("res0", 0))
        res1 = int(cmd.get("res1", 0))
        bd_hex = cmd.get("baseDirHex")
        bd = bytes.fromhex(bd_hex) if bd_hex is not None else cmd.get("baseDir", "").encode("utf-8")
        req_bytes = cmd["reqJson"].encode("utf-8")
        out_cap = int(cmd.get("outCap", 262144))
        resp = do_raw_call(pack_rwf1(flags, res0, res1, bd, req_bytes), out_cap)
    else:
        resp = {"error": f"unknown cmd {op}"}
    proto_out.write(json.dumps(resp) + "\n")
    proto_out.flush()
`;

class RlfxUtilHost {
  private proc: ChildProcessWithoutNullStreams;
  private buf = "";
  private errBuf = "";
  private waiters: Array<(line: string) => void> = [];

  constructor(libPath: string, cwd: string) {
    this.proc = spawn("python3", ["-I", "-c", PY_BRIDGE, libPath], {
      cwd,
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.proc.stdout.setEncoding("utf8");
    this.proc.stderr.setEncoding("utf8");
    this.proc.stderr.on("data", (chunk: string) => {
      this.errBuf += chunk;
    });
    this.proc.stdout.on("data", (chunk: string) => {
      this.buf += chunk;
      let idx: number;
      while ((idx = this.buf.indexOf("\n")) >= 0) {
        const line = this.buf.slice(0, idx);
        this.buf = this.buf.slice(idx + 1);
        const w = this.waiters.shift();
        if (w) w(line);
      }
    });
  }

  private async send(payload: Record<string, unknown>): Promise<any> {
    return new Promise((resolveP, rejectP) => {
      const timer = setTimeout(
        () => rejectP(new Error(`RlfxUtilHost timeout for ${payload.cmd}; stderr=${this.errBuf}`)),
        30000,
      );
      this.waiters.push((line) => {
        clearTimeout(timer);
        try {
          resolveP(JSON.parse(line));
        } catch (err) {
          rejectP(err);
        }
      });
      this.proc.stdin.write(JSON.stringify(payload) + "\n");
    });
  }

  abiVersion(): Promise<{ status: number; reserved: number; bits: number }> {
    return this.send({ cmd: "abi_version" });
  }
  tryReap(pid: number): Promise<{ status: number; reserved: number; ret: number }> {
    return this.send({ cmd: "try_reap", pid });
  }
  getcwd(): Promise<{ cwd: string }> {
    return this.send({ cmd: "getcwd" });
  }
  fdCount(): Promise<{ fds: number }> {
    return this.send({ cmd: "fd_count" });
  }
  getIds(): Promise<{ pid: number; pgid: number; sid: number }> {
    return this.send({ cmd: "getpid" });
  }
  setEnv(env: Record<string, string | null>): Promise<{ ok: boolean }> {
    return this.send({ cmd: "setenv", env });
  }
  rawCall(frame: Buffer, outCap = 262144): Promise<RlfxUtilResp> {
    return this.send({ cmd: "raw", frameHex: frame.toString("hex"), outCap });
  }
  call(
    reqObj: Record<string, unknown>,
    opts: {
      baseDir?: string;
      baseDirBytes?: Buffer;
      flags?: number;
      res0?: number;
      res1?: number;
      outCap?: number;
    } = {},
  ): Promise<RlfxUtilResp> {
    const hasBd = opts.baseDir !== undefined || opts.baseDirBytes !== undefined;
    const flags = opts.flags ?? (hasBd ? 1 : 0);
    return this.send({
      cmd: "call",
      flags,
      res0: opts.res0 ?? 0,
      res1: opts.res1 ?? 0,
      baseDir: opts.baseDir ?? "",
      baseDirHex: opts.baseDirBytes ? opts.baseDirBytes.toString("hex") : undefined,
      reqJson: JSON.stringify(reqObj),
      outCap: opts.outCap ?? 262144,
    });
  }

  close() {
    try {
      this.proc.stdin.end();
      this.proc.kill("SIGKILL");
    } catch {
      /* ignore */
    }
  }
}

function seedCrmDb(dbPath: string, withLead = false) {
  const db = new Database(dbPath);
  db.exec(`
    CREATE TABLE leads (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      company TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'New',
      value REAL NOT NULL DEFAULT 0.0,
      last_activity TEXT NOT NULL DEFAULT '2027-01-01T00:00:00Z',
      owner TEXT NOT NULL DEFAULT 'Sales',
      email TEXT NOT NULL DEFAULT '',
      phone TEXT NOT NULL DEFAULT '',
      about TEXT,
      address TEXT,
      has_zalo INTEGER DEFAULT NULL,
      zalo_reached INTEGER NOT NULL DEFAULT 0,
      zalo_uid TEXT,
      zalo_status TEXT DEFAULT 'UNTESTED',
      relationship_status TEXT,
      last_lookup_attempt TEXT,
      currency TEXT NOT NULL DEFAULT 'VND',
      leadgen_id TEXT,
      custom_fields_json TEXT NOT NULL DEFAULT '{}'
    );
    CREATE TABLE categories (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL UNIQUE);
    CREATE TABLE lead_categories (lead_id INTEGER NOT NULL, category_id INTEGER NOT NULL, PRIMARY KEY (lead_id, category_id));
    CREATE TABLE activities (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      lead_id INTEGER NOT NULL,
      activity_type TEXT NOT NULL,
      content TEXT NOT NULL,
      created_at TEXT NOT NULL,
      performed_by TEXT NOT NULL
    );
    CREATE TABLE smtp_servers (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      host TEXT NOT NULL,
      port INTEGER NOT NULL,
      username TEXT NOT NULL,
      password TEXT NOT NULL,
      from_email TEXT NOT NULL,
      from_name TEXT NOT NULL DEFAULT '',
      security TEXT NOT NULL DEFAULT 'NONE',
      is_default INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT '2027-01-01T00:00:00Z'
    );
    CREATE TABLE email_templates (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      subject TEXT NOT NULL,
      content TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT '2027-01-01T00:00:00Z'
    );
    CREATE TABLE email_outreach_history (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      lead_id INTEGER NOT NULL,
      template_id INTEGER NOT NULL,
      smtp_id INTEGER NOT NULL,
      status TEXT NOT NULL,
      error_message TEXT,
      sent_at TEXT NOT NULL
    );
  `);
  if (withLead) {
    db.exec(`
      INSERT INTO leads (id, name, company, status, value, email, phone, owner)
        VALUES (1, 'Alice Nguyen', 'CreditBird', 'New', 5000000, 'alice@example.test', '0900000101', 'Tymon');
    `);
  }
  db.close();
}

async function startPlainSmtpServer(): Promise<{ server: Server; port: number; received: string[] }> {
  const received: string[] = [];
  const server = createServer((sock: Socket) => {
    let buf = "";
    let inData = false;
    let dataBuf = "";
    sock.write("220 mock-smtp.local ESMTP ready\r\n");
    sock.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      while (true) {
        if (inData) {
          const endIdx = buf.indexOf("\r\n.\r\n");
          if (endIdx < 0) break;
          dataBuf += buf.slice(0, endIdx);
          buf = buf.slice(endIdx + 5);
          received.push(dataBuf);
          dataBuf = "";
          inData = false;
          sock.write("250 2.0.0 OK queued\r\n");
          continue;
        }
        const nl = buf.indexOf("\r\n");
        if (nl < 0) break;
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 2);
        const upper = line.toUpperCase();
        if (upper.startsWith("EHLO") || upper.startsWith("HELO")) {
          sock.write("250-mock-smtp.local\r\n250 AUTH PLAIN LOGIN\r\n");
        } else if (upper.startsWith("AUTH ")) {
          sock.write("235 2.7.0 Auth OK\r\n");
        } else if (upper.startsWith("MAIL FROM:") || upper.startsWith("RCPT TO:") || upper.startsWith("RSET") || upper.startsWith("NOOP")) {
          sock.write("250 2.1.0 OK\r\n");
        } else if (upper === "DATA") {
          inData = true;
          sock.write("354 Start mail input\r\n");
        } else if (upper === "QUIT") {
          sock.write("221 2.0.0 Bye\r\n");
          sock.end();
        } else {
          sock.write("250 OK\r\n");
        }
      }
    });
  });
  await new Promise<void>((res) => server.listen(0, "127.0.0.1", () => res()));
  const addr = server.address() as { port: number };
  return { server, port: addr.port, received };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("RS #743 Wave 2: librsale_util RLFX v1 shared library", () => {
  let rootDir = "";
  let libPath = "";
  let host: RlfxUtilHost;

  beforeAll(() => {
    rootDir = mkdtempSync(join(tmpdir(), "rs743-util-rlfx-"));
    const buildOut = join(rootDir, "build-native");
    const r = spawnSync("bash", [BUILD_LIB_SCRIPT, buildOut], { encoding: "utf8" });
    if (r.status !== 0) {
      throw new Error(`build-rul-util-lib.sh failed (${r.status}):\n${r.stderr}\n${r.stdout}`);
    }
    libPath = r.stdout.trim().split(/\r?\n/).pop()!;
    expect(existsSync(libPath)).toBe(true);
    host = new RlfxUtilHost(libPath, rootDir);
  });

  afterAll(() => {
    host?.close();
    if (rootDir) rmSync(rootDir, { recursive: true, force: true });
  });

  test("1. ABI == 1, 0 fork, 0 GUI/GLib libs, ping / worker.info / util.hardwareId / framing", async () => {
    const nm = spawnSync("nm", ["-D", libPath], { encoding: "utf8" });
    expect(nm.status).toBe(0);
    expect(nm.stdout).toContain("rsale_util_abi_version");
    expect(nm.stdout).toContain("rsale_util_call");
    expect(nm.stdout).toContain("rsale_util_try_reap");
    expect(nm.stdout).not.toMatch(/\bfork\b/);

    const re = spawnSync("readelf", ["-Ws", libPath], { encoding: "utf8" });
    expect(re.status).toBe(0);
    expect(re.stdout).not.toMatch(/\bfork(@|\s|$)/);

    const ldd = spawnSync("ldd", [libPath], { encoding: "utf8" });
    expect(ldd.status).toBe(0);
    expect(ldd.stdout).not.toMatch(/lib(gtk|gdk|glib|gobject|gio|x11|xcb|wayland|qt|dbus)/i);

    expect(await host.abiVersion()).toEqual({ status: 0, reserved: 0, bits: 1 });
    expect((await host.tryReap(0)).ret).toBe(-1);
    expect((await host.tryReap(-42)).ret).toBe(-1);
    expect((await host.tryReap(2147483648)).ret).toBe(-1);
    expect((await host.tryReap(0x1ffffffff)).ret).toBe(-1);

    const ping = await host.call({ id: "u1", op: "ping" });
    expect(ping.magic).toBe(RWR1_MAGIC);
    expect(ping.respFlags).toBe(0);
    expect(ping.outAux).toBe(0);
    expect(ping.reserved).toBe(0);
    expect(ping.leakedStdoutBytes).toBe(0);
    expect(ping.payloadText?.endsWith("\n")).toBe(false);
    expect(ping.json).toEqual({ id: "u1", ok: "pong" });

    const info = await host.call({ id: "u2", op: "worker.info" });
    expect(info.respFlags).toBe(0);
    expect(info.json?.ok?.ops).toContain("util.bootSweep");
    expect(info.json?.ok?.ops).toContain("system.openDetached");

    const hwid = await host.call({ id: "u3", op: "util.hardwareId" });
    expect(hwid.respFlags).toBe(0);
    expect(typeof hwid.json?.ok?.hardware_id).toBe("string");
    expect(hwid.json.ok.hardware_id.startsWith("HWID-")).toBe(true);

    // Framing errors + BUFFER_TOO_SMALL
    expect((await host.rawCall(Buffer.alloc(10), 256)).respFlags).toBe(2);
    expect((await host.call({ id: 1, op: "ping" }, { flags: 4 })).respFlags).toBe(2);
    expect((await host.call({ id: 1, op: "ping" }, { res0: 9 })).respFlags).toBe(2);
    expect((await host.call({ id: 1, op: "ping" }, { res1: 9 })).respFlags).toBe(2);
    const bts = await host.call({ id: "u-bts", op: "worker.info" }, { outCap: 32 });
    expect(bts.respFlags).toBe(1);
    expect(bts.written).toBe(24);
    expect(bts.reserved).toBe(0);
    expect(bts.fullPayloadLen!).toBeGreaterThan(50);
    const retry = await host.call({ id: "u-bts", op: "worker.info" }, { outCap: 24 + bts.fullPayloadLen! });
    expect(retry.respFlags).toBe(0);
    expect(retry.json?.ok?.name).toBe("rsale-util-worker");
  });

  test("2. importLeads.{inspectFile,execute,discardFile} + util.bootSweep: OK_WITH_EVENTS=4 & 0 host stdout", async () => {
    const dd = join(rootDir, "import-dir");
    mkdirSync(join(dd, "import-spool"), { recursive: true, mode: 0o700 });
    seedCrmDb(join(dd, "rsale.db"));

    const csvPath = join(dd, "import-spool", "leads.csv");
    writeFileSync(
      csvPath,
      "Name,Company,Phone,Email\nMinh Tran,Alpha Co,0900000102,minh@alpha.test\nLan Le,Beta Co,0900000103,lan@beta.test\n",
      { mode: 0o600 },
    );

    // inspectFile must NOT delete import-spool files (uses non-destructive imp::set_data_dir)
    const insp = await host.call(
      { id: "imp-1", op: "importLeads.inspectFile", args: { file_path: csvPath } },
      { baseDir: dd },
    );
    expect(insp.respFlags).toBe(0);
    expect(insp.leakedStdoutBytes).toBe(0);
    expect(insp.json?.ok?.file_type).toBe("csv");
    expect(insp.json?.ok?.total_rows_estimate).toBe(2);
    expect(existsSync(csvPath)).toBe(true);

    // execute captures lead-import-progress events in RWR1 (respFlags=4), 0 bytes written to host stdout!
    const exec = await host.call(
      {
        id: "imp-2",
        op: "importLeads.execute",
        args: {
          options: {
            file_path: csvPath,
            has_header: true,
            header_row_index: 0,
            mapping: { name_col: 0, company_col: 1, phone_col: 2, email_col: 3 },
            conflict_strategy: "skip",
            default_currency: "VND",
            normalize_phone: true,
          },
        },
      },
      { baseDir: dd },
    );
    expect(exec.leakedStdoutBytes).toBe(0);
    expect(exec.respFlags).toBe(4);
    expect(exec.reserved).toBe(0);
    expect(Array.isArray(exec.events)).toBe(true);
    expect(exec.events!.length).toBeGreaterThanOrEqual(1);
    expect(exec.events![0].event).toBe("lead-import-progress");
    expect(exec.json?.id).toBe("imp-2");
    expect(exec.json?.ok?.inserted).toBe(2);

    const db = new Database(join(dd, "rsale.db"), { readonly: true });
    const count = (db.query("SELECT COUNT(*) as c FROM leads").get() as { c: number }).c;
    db.close();
    expect(count).toBe(2);

    // discardFile removes targeted file; util.bootSweep removes orphan files explicitly
    const discFile = join(dd, "import-spool", "drop-me.csv");
    writeFileSync(discFile, "Name\nX\n", { mode: 0o600 });
    const disc = await host.call(
      { id: "imp-3", op: "importLeads.discardFile", args: { file_path: discFile } },
      { baseDir: dd },
    );
    expect(disc.respFlags).toBe(0);
    expect(disc.json?.ok?.discarded).toBe(true);
    expect(existsSync(discFile)).toBe(false);

    const orphan = join(dd, "import-spool", "orphan.csv");
    writeFileSync(orphan, "Name\nOrphan\n", { mode: 0o600 });
    const sweep = await host.call({ id: "sw-1", op: "util.bootSweep" }, { baseDir: dd });
    expect(sweep.respFlags).toBe(0);
    expect(sweep.json).toEqual({ id: "sw-1", ok: { swept: true } });
    expect(existsSync(orphan)).toBe(false);
  });

  test("3. backup.* disk-backed lifecycle across independent RLFX calls (create/stage/inspect/restore/discard)", async () => {
    const srcDir = join(rootDir, "bk-src");
    const dstDir = join(rootDir, "bk-dst");
    mkdirSync(srcDir, { recursive: true, mode: 0o700 });
    mkdirSync(dstDir, { recursive: true, mode: 0o700 });
    const srcDb = createSchema(join(srcDir, "rsale.db"));
    seedFull(srcDb, { secrets: false });
    srcDb.close();
    const dstDb = createSchema(join(dstDir, "rsale.db"));
    dstDb.close();

    const outBak = join(rootDir, "export.rsbak");
    const created = await host.call(
      { id: "bk-create", op: "backup.create", args: { outputPath: outBak } },
      { baseDir: srcDir },
    );
    expect(created.respFlags).toBe(0);
    expect(created.json?.ok?.outputPath).toBe(outBak);
    expect(existsSync(outBak)).toBe(true);

    // Stage the .rsbak into dstDir across 2 independent base64 chunks
    const rawBak = readFileSync(outBak);
    const half = Math.floor(rawBak.length / 2);

    const begin = await host.call(
      { id: "bk-sb", op: "backup.stageBegin", args: { fileName: "export.rsbak", totalBytes: rawBak.length } },
      { baseDir: dstDir },
    );
    expect(begin.respFlags).toBe(0);
    const stageId = begin.json?.ok?.stageId as string;
    expect(stageId).toBeTruthy();

    const ch1 = await host.call(
      {
        id: "bk-sc1",
        op: "backup.stageChunk",
        args: { stageId, dataBase64: rawBak.subarray(0, half).toString("base64") },
      },
      { baseDir: dstDir },
    );
    expect(ch1.respFlags).toBe(0);

    const ch2 = await host.call(
      {
        id: "bk-sc2",
        op: "backup.stageChunk",
        args: { stageId, dataBase64: rawBak.subarray(half).toString("base64") },
      },
      { baseDir: dstDir },
    );
    expect(ch2.respFlags).toBe(0);

    const fin = await host.call(
      { id: "bk-sf", op: "backup.stageFinish", args: { stageId } },
      { baseDir: dstDir },
    );
    expect(fin.respFlags).toBe(0);
    const stagePath = fin.json?.ok?.stagePath as string;
    expect(existsSync(stagePath)).toBe(true);

    const insp = await host.call(
      { id: "bk-insp", op: "backup.inspect", args: { inputPath: stagePath } },
      { baseDir: dstDir },
    );
    expect(insp.respFlags).toBe(0);
    expect(insp.json?.ok?.valid).toBe(true);
    expect(insp.json?.ok?.summary?.leads).toBe(1);

    const rest = await host.call(
      { id: "bk-rest", op: "backup.restore", args: { inputPath: stagePath } },
      { baseDir: dstDir },
    );
    expect(rest.respFlags).toBe(0);
    expect(rest.json?.ok?.importedLeads).toBe(1);

    // Stage discard cleans up staged artifact
    const begin2 = await host.call(
      { id: "bk-sb2", op: "backup.stageBegin", args: { fileName: "discard.rsbak", totalBytes: 10 } },
      { baseDir: dstDir },
    );
    const sid2 = begin2.json?.ok?.stageId as string;
    const disc = await host.call(
      { id: "bk-sd", op: "backup.stageDiscard", args: { stageId: sid2 } },
      { baseDir: dstDir },
    );
    expect(disc.respFlags).toBe(0);
    expect(disc.json?.ok?.discarded).toBe(true);
  });

  test("4. campaigns.sendEmailOutreach captures email-outreach-* events in RWR1 (respFlags=4) with 0 host stdout", async () => {
    const smtp = await startPlainSmtpServer();
    try {
      const dd = join(rootDir, "smtp-dir");
      mkdirSync(dd, { recursive: true, mode: 0o700 });
      seedCrmDb(join(dd, "rsale.db"), true);
      const db = new Database(join(dd, "rsale.db"));
      db.exec(`
        INSERT INTO smtp_servers (id, name, host, port, username, password, from_email, from_name, security, is_default)
          VALUES (1, 'LocalMock', '127.0.0.1', ${smtp.port}, 'u@local', 'super-secret-pass', 'sender@local.test', 'Tymon', 'NONE', 1);
        INSERT INTO email_templates (id, name, subject, content)
          VALUES (1, 'Welcome', 'Hello {{name}}', 'Hi {{name}} from {{company}}');
      `);
      db.close();

      const res = await host.call(
        {
          id: "em-1",
          op: "campaigns.sendEmailOutreach",
          args: {
            smtp_id: 1,
            template_id: 1,
            lead_ids: [1],
          },
        },
        { baseDir: dd },
      );
      expect(res.leakedStdoutBytes).toBe(0);
      expect(res.respFlags).toBe(4);
      expect(res.reserved).toBe(0);
      expect(Array.isArray(res.events)).toBe(true);
      const evNames = res.events!.map((e) => e.event);
      expect(evNames).toContain("email-outreach-progress");
      expect(evNames).toContain("email-outreach-log");
      expect(evNames).toContain("email-outreach-complete");
      const completeEv = res.events!.find((e) => e.event === "email-outreach-complete");
      expect(completeEv?.data?.total_sent).toBe(1);
      expect(res.json).toEqual({ id: "em-1", ok: null });
      expect(smtp.received.length).toBe(1);
    } finally {
      smtp.server.close();
    }
  });

  test("5. system.openDetached (0-fork posix_spawnp): own sid/pgid, /dev/null, 0 pipes, -125, -120..-123, try_reap 0 zombie", async () => {
    const dd = join(rootDir, "open-dir");
    mkdirSync(join(dd, "open-cache"), { recursive: true, mode: 0o700 });
    mkdirSync(join(dd, "exports"), { recursive: true, mode: 0o700 });
    const pdfPath = join(dd, "open-cache", "doc.pdf");
    writeFileSync(pdfPath, "%PDF-1.4\n");
    const shPath = join(dd, "exports", "evil.sh");
    writeFileSync(shPath, "#!/bin/sh\n");

    const fakeBin = join(rootDir, "open-bin");
    mkdirSync(fakeBin, { recursive: true });
    const evidence = join(rootDir, "viewer-evidence.txt");
    const viewerScript = `#!/bin/sh
FD0=$(readlink /proc/$$/fd/0)
FD1=$(readlink /proc/$$/fd/1)
FD2=$(readlink /proc/$$/fd/2)
ls -l /proc/$$/fd > "${evidence}.fds" 2>/dev/null
PIPES=$(grep -c 'pipe:' "${evidence}.fds")
PG=$(ps -o pgid= -p $$ | tr -d ' ')
SD=$(ps -o sid= -p $$ | tr -d ' ')
{
  echo "pid=$$"
  echo "pgid=$PG"
  echo "sid=$SD"
  printf 'arg1=%s\\n' "$1"
  echo "fd0=$FD0"
  echo "fd1=$FD1"
  echo "fd2=$FD2"
  echo "pipes=$PIPES"
  echo "END"
} > "${evidence}.tmp" 2>/dev/null
mv "${evidence}.tmp" "${evidence}"
sleep 0.25
`;
    writeFileSync(join(fakeBin, "xdg-open"), viewerScript, { mode: 0o755 });
    chmodSync(join(fakeBin, "xdg-open"), 0o755);

    const origPath = process.env.PATH ?? "/usr/bin:/bin";
    const hostIds = await host.getIds();

    // (a) Happy path: own sid/pgid, /dev/null stdio, 0 inherited pipes, child_pid in outAux, try_reap works
    await host.setEnv({ PATH: `${fakeBin}:${origPath}` });
    const rOpen = await host.call(
      { id: "so-1", op: "system.openDetached", args: { kind: "file", target: pdfPath } },
      { baseDir: dd },
    );
    expect(rOpen.respFlags).toBe(0);
    expect(rOpen.json).toEqual({ id: "so-1", ok: { opened: true } });
    const childPid = rOpen.outAux!;
    expect(childPid).toBeGreaterThan(0);

    // Wait for viewer evidence file
    for (let i = 0; i < 40 && !existsSync(evidence); i++) await sleep(25);
    expect(existsSync(evidence)).toBe(true);
    const evText = readFileSync(evidence, "utf8");
    const field = (k: string) => evText.match(new RegExp(`^${k}=(.*)$`, "m"))?.[1]?.trim();
    expect(Number(field("pid"))).toBe(childPid);
    expect(Number(field("pgid"))).toBe(childPid);
    expect(Number(field("sid"))).toBe(childPid);
    expect(Number(field("pgid"))).not.toBe(hostIds.pgid);
    expect(Number(field("sid"))).not.toBe(hostIds.sid);
    expect(field("arg1")).toBe(pdfPath);
    expect(field("fd0")).toBe("/dev/null");
    expect(field("fd1")).toBe("/dev/null");
    expect(field("fd2")).toBe("/dev/null");
    expect(field("pipes")).toBe("0");

    // While child is sleeping (0.25s), try_reap returns 0; once exited, try_reap returns 1 (reaped, 0 zombie!)
    const reapEarly = await host.tryReap(childPid);
    expect(reapEarly.status).toBe(0);
    expect([0, 1]).toContain(reapEarly.ret);
    let reaped = reapEarly.ret === 1;
    for (let i = 0; i < 30 && !reaped; i++) {
      await sleep(30);
      const r = await host.tryReap(childPid);
      if (r.ret === 1) reaped = true;
    }
    expect(reaped).toBe(true);
    // Repeat call (ECHILD) also returns 1, and /proc/<childPid> is gone (no zombie)
    expect((await host.tryReap(childPid)).ret).toBe(1);
    expect(existsSync(`/proc/${childPid}`)).toBe(false);

    // (b) Missing xdg-open -> -125
    const emptyPath = join(rootDir, "empty-bin");
    mkdirSync(emptyPath, { recursive: true });
    await host.setEnv({ PATH: emptyPath });
    const rMissing = await host.call(
      { id: "so-miss", op: "system.openDetached", args: { kind: "file", target: pdfPath } },
      { baseDir: dd },
    );
    expect(rMissing.json?.err?.code).toBe(-125);
    expect(rMissing.outAux).toBe(0);

    // (c) Security matrix -120 / -121 / -122 / -123
    await host.setEnv({ PATH: `${fakeBin}:${origPath}` });
    expect(
      (await host.call({ id: "s120", op: "system.openDetached", args: { kind: "file", target: "rel.pdf" } }, { baseDir: dd }))
        .json?.err?.code,
    ).toBe(-120);
    expect(
      (await host.call({ id: "s121", op: "system.openDetached", args: { kind: "file", target: "/etc/passwd" } }, { baseDir: dd }))
        .json?.err?.code,
    ).toBe(-121);
    expect(
      (await host.call({ id: "s122", op: "system.openDetached", args: { kind: "file", target: shPath } }, { baseDir: dd }))
        .json?.err?.code,
    ).toBe(-122);
    expect(
      (await host.call({ id: "s123", op: "system.openDetached", args: { kind: "url", target: "javascript:alert(1)" } }))
        .json?.err?.code,
    ).toBe(-123);

    await host.setEnv({ PATH: origPath });
  });

  test("6. Strict base_dir containment (traversal/symlink/control chars) & 0 FD leak across 25 calls", async () => {
    const cwdBefore = (await host.getcwd()).cwd;
    const realDir = join(rootDir, "real-u");
    mkdirSync(realDir, { recursive: true });
    const symDir = join(rootDir, "sym-u");
    symlinkSync(realDir, symDir);

    const bads: Array<{ bd?: string; bytes?: Buffer; flags?: number }> = [
      { flags: 0 },
      { bd: "", flags: 1 },
      { bd: "relative/dir" },
      { bd: `${realDir}/../real-u` },
      { bd: `//unc/path` },
      { bd: `${realDir}\n` },
      { bytes: Buffer.from(`${realDir}\x00x`) },
      { bd: symDir },
      { bd: `${symDir}/` },
    ];
    for (const c of bads) {
      const r = await host.call(
        { id: "bad-bd", op: "util.bootSweep" },
        { baseDir: c.bd, baseDirBytes: c.bytes, flags: c.flags ?? 1 },
      );
      expect(r.json?.err?.code).toBe(-100);
    }
    expect((await host.getcwd()).cwd).toBe(cwdBefore);

    // FD leak check across 25 repeated mixed calls
    seedCrmDb(join(realDir, "rsale.db"), true);
    await host.call({ id: "warm", op: "util.bootSweep" }, { baseDir: realDir });
    const fdsBefore = (await host.fdCount()).fds;
    for (let i = 0; i < 25; i++) {
      await host.call({ id: `fd-sw-${i}`, op: "util.bootSweep" }, { baseDir: realDir });
      await host.call({ id: `fd-bts-${i}`, op: "worker.info" }, { outCap: 30 });
      await host.call({ id: `fd-hw-${i}`, op: "util.hardwareId" });
    }
    const fdsAfter = (await host.fdCount()).fds;
    expect(fdsAfter).toBe(fdsBefore);
  });

  test("7. Cross-build all 4 RUL_TARGETs (x86_64, aarch64, aarch64-macos, x86_64-windows)", () => {
    const targets: Array<{ target: string; file: string; magic: Buffer }> = [
      { target: "x86_64", file: "librsale_util.so", magic: Buffer.from([0x7f, 0x45, 0x4c, 0x46]) },
      { target: "aarch64", file: "librsale_util.so", magic: Buffer.from([0x7f, 0x45, 0x4c, 0x46]) },
      { target: "aarch64-macos", file: "librsale_util.dylib", magic: Buffer.from([0xcf, 0xfa, 0xed, 0xfe]) },
      { target: "x86_64-windows", file: "librsale_util.dll", magic: Buffer.from([0x4d, 0x5a]) },
    ];
    for (const t of targets) {
      const outDir = join(rootDir, `xbuild-${t.target}`);
      const r = spawnSync("bash", [BUILD_LIB_SCRIPT, outDir], {
        encoding: "utf8",
        env: { ...process.env, RUL_TARGET: t.target },
      });
      expect(r.status).toBe(0);
      const artifact = join(outDir, t.file);
      expect(existsSync(artifact)).toBe(true);
      const head = readFileSync(artifact).subarray(0, t.magic.length);
      expect(head.equals(t.magic)).toBe(true);
    }
  });
});
