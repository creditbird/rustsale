/**
 * RS #742 tests for the Section 5d RLFX v1 shared library (`librsale_worker.{so,dylib,dll}`):
 *   1. `rsale_worker_abi_version` == 1 and `ping` -> `pong` over RWF1/RWR1.
 *   2. Fail-closed RWF1 framing validation (bad magic, flags, lengths, nonce==0, out_cap < 24, small error buf).
 *   3. End-to-end DB lifecycle & CRUD (`db.open`, `db.info`, `leads.create/get/page`, `conversations.inboxPage/inboxTop`, `db.close`).
 *   4. RS #740 atomic `rustsale.db` (+ -wal/-shm) -> `rsale.db` migration WITHOUT `chdir()` (host cwd untouched, no clobber, symlink refusal).
 *   5. Path containment & symlink escape fuzzing (missing base_dir, relative/UNC/`..`/control-char/symlink base_dir with & without trailing slash, traversal/control-char rel_path, intermediate & final/broken symlink escapes).
 *   6. `BUFFER_TOO_SMALL` (`resp_flags=1`) reports exact `full_json_len` and closes any newly opened `sqlite3*` with 0 FD leaks.
 *   7. Double-close and stale/mismatched handle isolation.
 *   8. Real OS-thread parallel `rw` + `ro` + multi-user concurrency over RLFX context pool.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const REPO_ROOT = resolve(import.meta.dir, "../../..");
const BUILD_LIB_SCRIPT = join(REPO_ROOT, "scripts/v4/build-rul-worker-lib.sh");

const RWF1_MAGIC = 0x31465752;
const RWR1_MAGIC = 0x31525752;

interface RlfxCallResp {
  abiStatus: number;
  abiReserved: number;
  written: number;
  magic?: number;
  respFlags?: number;
  outDbPtr?: string; // decimal signed i64 string (exact 64-bit)
  fullJsonLen?: number;
  reserved?: number;
  jsonText?: string;
  json?: any;
}

const PY_BRIDGE = String.raw`
import concurrent.futures
import ctypes
import json
import os
import struct
import sys

class RulSlice(ctypes.Structure):
    _fields_ = [("ptr", ctypes.c_void_p), ("byte_len", ctypes.c_size_t)]

class RulAbiResult(ctypes.Structure):
    _fields_ = [("status", ctypes.c_int32), ("reserved", ctypes.c_uint32), ("bits", ctypes.c_uint64)]

lib = ctypes.CDLL(sys.argv[1])
abi_ver_fn = lib.rsale_worker_abi_version
abi_ver_fn.argtypes = []
abi_ver_fn.restype = RulAbiResult

call_fn = lib.rsale_worker_call
call_fn.argtypes = [ctypes.POINTER(RulSlice), ctypes.POINTER(RulSlice)]
call_fn.restype = RulAbiResult

def do_raw_call(raw_bytes: bytes, out_cap: int):
    in_buf = ctypes.create_string_buffer(raw_bytes, max(1, len(raw_bytes)))
    out_buf = ctypes.create_string_buffer(max(1, out_cap))
    in_sl = RulSlice(ctypes.addressof(in_buf) if len(raw_bytes) > 0 else ctypes.addressof(in_buf), len(raw_bytes))
    out_sl = RulSlice(ctypes.addressof(out_buf), out_cap)
    res = call_fn(ctypes.byref(in_sl), ctypes.byref(out_sl))
    out = {
        "abiStatus": int(res.status),
        "abiReserved": int(res.reserved),
        "written": int(res.bits),
    }
    if res.status == 0 and res.reserved == 0 and res.bits >= 24 and res.bits <= out_cap:
        raw = out_buf.raw[:res.bits]
        magic, resp_flags, out_db_ptr, full_len, reserved = struct.unpack("<IIqII", raw[:24])
        out["magic"] = magic
        out["respFlags"] = resp_flags
        out["outDbPtr"] = str(out_db_ptr)
        out["fullJsonLen"] = full_len
        out["reserved"] = reserved
        if res.bits > 24:
            text = raw[24:res.bits].decode("utf-8", errors="replace")
            out["jsonText"] = text
            try:
                out["json"] = json.loads(text)
            except Exception:
                pass
    return out

def pack_rwf1(flags: int, db_h: int, db_ptr: int, base_dir: bytes, req_json: bytes) -> bytes:
    return struct.pack("<IIqqII", 0x31465752, flags, db_h, db_ptr, len(base_dir), len(req_json)) + base_dir + req_json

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
    elif op == "getcwd":
        resp = {"cwd": os.getcwd()}
    elif op == "fd_count":
        resp = {"fds": count_fds()}
    elif op == "raw":
        raw_in = bytes.fromhex(cmd["frameHex"])
        resp = do_raw_call(raw_in, int(cmd["outCap"]))
    elif op == "call":
        flags = int(cmd.get("flags", 0))
        db_h = int(cmd.get("dbH", 0))
        db_ptr = int(cmd.get("dbPtr", "0"))
        bd_hex = cmd.get("baseDirHex")
        bd = bytes.fromhex(bd_hex) if bd_hex is not None else cmd.get("baseDir", "").encode("utf-8")
        req_bytes = cmd["reqJson"].encode("utf-8")
        out_cap = int(cmd.get("outCap", 65536))
        resp = do_raw_call(pack_rwf1(flags, db_h, db_ptr, bd, req_bytes), out_cap)
    elif op == "parallel_lanes":
        lanes = cmd["lanes"]
        def run_lane(lane_tasks):
            lane_out = []
            for t in lane_tasks:
                bd = t.get("baseDir", "").encode("utf-8")
                req_bytes = t["reqJson"].encode("utf-8")
                lane_out.append(do_raw_call(
                    pack_rwf1(int(t.get("flags", 0)), int(t.get("dbH", 0)), int(t.get("dbPtr", "0")), bd, req_bytes),
                    int(t.get("outCap", 65536)),
                ))
            return lane_out
        with concurrent.futures.ThreadPoolExecutor(max_workers=len(lanes)) as ex:
            futs = [ex.submit(run_lane, lane) for lane in lanes]
            resp = {"lanes": [f.result() for f in futs]}
    else:
        resp = {"error": f"unknown cmd {op}"}
    sys.stdout.write(json.dumps(resp) + "\n")
    sys.stdout.flush()
`;

class RlfxHost {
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
        () => rejectP(new Error(`RLFX host timeout for ${payload.cmd}; stderr=${this.errBuf}`)),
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

  async abiVersion(): Promise<{ status: number; reserved: number; bits: number }> {
    return this.send({ cmd: "abi_version" });
  }

  async getcwd(): Promise<string> {
    return (await this.send({ cmd: "getcwd" })).cwd;
  }

  async fdCount(): Promise<number> {
    return (await this.send({ cmd: "fd_count" })).fds;
  }

  async callRaw(frame: Uint8Array, outCap: number): Promise<RlfxCallResp> {
    return this.send({
      cmd: "raw",
      frameHex: Buffer.from(frame).toString("hex"),
      outCap,
    });
  }

  async callOp(opts: {
    id?: string | number;
    op: string;
    args?: Record<string, unknown>;
    flags?: number;
    dbH?: number;
    dbPtr?: string;
    baseDir?: string;
    baseDirBytes?: Uint8Array;
    outCap?: number;
  }): Promise<RlfxCallResp> {
    const reqJson = JSON.stringify({
      id: opts.id ?? "t1",
      op: opts.op,
      ...(opts.args !== undefined ? { args: opts.args } : {}),
    });
    const flags = opts.flags ?? (opts.baseDir !== undefined || opts.baseDirBytes !== undefined ? 1 : 0);
    return this.send({
      cmd: "call",
      flags,
      dbH: opts.dbH ?? 0,
      dbPtr: opts.dbPtr ?? "0",
      baseDir: opts.baseDir ?? "",
      ...(opts.baseDirBytes ? { baseDirHex: Buffer.from(opts.baseDirBytes).toString("hex") } : {}),
      reqJson,
      outCap: opts.outCap ?? 65536,
    });
  }

  async parallelLanes(
    lanes: Array<
      Array<{
        id: string;
        op: string;
        args?: Record<string, unknown>;
        flags?: number;
        dbH?: number;
        dbPtr?: string;
        baseDir?: string;
        outCap?: number;
      }>
    >,
  ): Promise<RlfxCallResp[][]> {
    const packed = lanes.map((lane) =>
      lane.map((t) => ({
        flags: t.flags ?? (t.baseDir ? 1 : 0),
        dbH: t.dbH ?? 0,
        dbPtr: t.dbPtr ?? "0",
        baseDir: t.baseDir ?? "",
        reqJson: JSON.stringify({ id: t.id, op: t.op, ...(t.args !== undefined ? { args: t.args } : {}) }),
        outCap: t.outCap ?? 65536,
      })),
    );
    const res = await this.send({ cmd: "parallel_lanes", lanes: packed });
    return res.lanes;
  }

  close(): void {
    try {
      this.proc.stdin.end();
      this.proc.kill();
    } catch {}
  }
}

function packHeader(
  magic: number,
  flags: number,
  dbH: bigint,
  dbPtr: bigint,
  baseDirLen: number,
  jsonLen: number,
): Uint8Array {
  const buf = new ArrayBuffer(32);
  const dv = new DataView(buf);
  dv.setUint32(0, magic, true);
  dv.setUint32(4, flags, true);
  dv.setBigInt64(8, dbH, true);
  dv.setBigInt64(16, dbPtr, true);
  dv.setUint32(24, baseDirLen, true);
  dv.setUint32(28, jsonLen, true);
  return new Uint8Array(buf);
}

describe("RS #742 RLFX v1 shared library (librsale_worker)", () => {
  let libPath = "";
  let builtDir = "";
  let tmpRoot = "";
  let hostCwd = "";
  let host!: RlfxHost;

  beforeAll(() => {
    tmpRoot = mkdtempSync(join(tmpdir(), "rs742-rlfx-test-"));
    hostCwd = join(tmpRoot, "host-cwd");
    mkdirSync(hostCwd, { recursive: true });

    const envLib = process.env.RSALE_WORKER_LIB;
    if (envLib && existsSync(envLib)) {
      libPath = envLib;
    } else {
      builtDir = mkdtempSync(join(tmpdir(), "rs742-rlfx-lib-"));
      const r = spawnSync("bash", [BUILD_LIB_SCRIPT, builtDir], {
        encoding: "utf8",
        maxBuffer: 16 * 1024 * 1024,
      });
      if (r.status !== 0) {
        throw new Error(`build-rul-worker-lib.sh failed (status=${r.status}, signal=${r.signal}):\n${r.stderr}\n${r.stdout}`);
      }
      libPath = r.stdout.trim().split(/\r?\n/).pop()!;
    }
    expect(existsSync(libPath)).toBe(true);
    host = new RlfxHost(libPath, hostCwd);
  }, 30000);

  afterAll(() => {
    host?.close();
    rmSync(tmpRoot, { recursive: true, force: true });
    if (builtDir) rmSync(builtDir, { recursive: true, force: true });
  });

  test("1. abi_version == 1 and ping -> pong over RWF1/RWR1", async () => {
    const v = await host.abiVersion();
    expect(v).toEqual({ status: 0, reserved: 0, bits: 1 });

    const r = await host.callOp({ id: "ping-1", op: "ping", flags: 0 });
    expect(r.abiStatus).toBe(0);
    expect(r.abiReserved).toBe(0);
    expect(r.magic).toBe(RWR1_MAGIC);
    expect(r.respFlags).toBe(0);
    expect(r.outDbPtr).toBe("0");
    expect(r.reserved).toBe(0);
    expect(r.fullJsonLen).toBe(r.written - 24);
    expect(r.json).toEqual({ id: "ping-1", ok: "pong" });
  }, 30000);

  test("2. fail-closed RWF1 framing errors (FRAME_ERROR=2, out_cap < 24 -> 0)", async () => {
    const pingBytes = new TextEncoder().encode('{"id":1,"op":"ping"}');
    const validFrame = new Uint8Array(32 + pingBytes.length);
    validFrame.set(packHeader(RWF1_MAGIC, 0, 0n, 0n, 0, pingBytes.length), 0);
    validFrame.set(pingBytes, 32);

    // out_cap < 24 -> returns 0 cleanly
    for (const smallCap of [0, 1, 16, 23]) {
      const r = await host.callRaw(validFrame, smallCap);
      expect(r.abiStatus).toBe(0);
      expect(r.abiReserved).toBe(0);
      expect(r.written).toBe(0);
    }

    const expectFrameErr = async (frame: Uint8Array, outCap = 4096) => {
      const r = await host.callRaw(frame, outCap);
      expect(r.abiStatus).toBe(0);
      expect(r.abiReserved).toBe(0);
      expect(r.magic).toBe(RWR1_MAGIC);
      expect(r.respFlags).toBe(2);
      expect(r.outDbPtr).toBe("0");
      expect(r.reserved).toBe(0);
      if (outCap >= 82) {
        expect(r.written).toBe(82);
        expect(r.fullJsonLen).toBe(58);
        expect(r.json).toEqual({ id: null, err: { code: -100, message: "bad RWF1 frame" } });
      } else {
        expect(r.written).toBe(24);
        expect(r.fullJsonLen).toBe(0);
      }
    };

    // in_len < 32
    await expectFrameErr(new Uint8Array(0));
    await expectFrameErr(new Uint8Array(31));

    // Bad magic
    const badMagic = new Uint8Array(validFrame);
    badMagic[3] = 0x32; // "RWF2"
    await expectFrameErr(badMagic);

    // Unknown flags bit (bit 1 set, bit 31 set)
    for (const badFlag of [2, 3, 0xff, 0x80000000]) {
      const f = new Uint8Array(32 + pingBytes.length);
      f.set(packHeader(RWF1_MAGIC, badFlag, 0n, 0n, 0, pingBytes.length), 0);
      f.set(pingBytes, 32);
      await expectFrameErr(f);
    }

    // flags=0 with non-zero base_dir_len
    const bdMismatch = new Uint8Array(32 + 4 + pingBytes.length);
    bdMismatch.set(packHeader(RWF1_MAGIC, 0, 0n, 0n, 4, pingBytes.length), 0);
    bdMismatch.set(new TextEncoder().encode("/tmp"), 32);
    bdMismatch.set(pingBytes, 36);
    await expectFrameErr(bdMismatch);

    // base_dir_len > 4096
    const hugeBd = new Uint8Array(32 + 4097 + pingBytes.length);
    hugeBd.set(packHeader(RWF1_MAGIC, 1, 0n, 0n, 4097, pingBytes.length), 0);
    hugeBd.set(pingBytes, 32 + 4097);
    await expectFrameErr(hugeBd);

    // json_len == 0
    await expectFrameErr(packHeader(RWF1_MAGIC, 0, 0n, 0n, 0, 0));

    // json_len > 524288
    const hugeJson = new Uint8Array(32 + 524289);
    hugeJson.set(packHeader(RWF1_MAGIC, 0, 0n, 0n, 0, 524289), 0);
    await expectFrameErr(hugeJson);

    // Length mismatch (trailing extra byte)
    const extraByte = new Uint8Array(validFrame.length + 1);
    extraByte.set(validFrame, 0);
    await expectFrameErr(extraByte);

    // db_ptr != 0 && db_handle_h > 0 with nonce == 0 (h = 16 -> slot=0, gen=1, nonce=0)
    const badNonce = new Uint8Array(32 + pingBytes.length);
    badNonce.set(packHeader(RWF1_MAGIC, 0, 16n, 0x1000n, 0, pingBytes.length), 0);
    badNonce.set(pingBytes, 32);
    await expectFrameErr(badNonce);

    // FRAME_ERROR with outCap between 24 and 81 -> full_json_len == 0, written == 24
    await expectFrameErr(new Uint8Array(10), 40);
  }, 30000);

  test("3. CRUD leads + inbox queries + db.info + double-close/stale handle isolation", async () => {
    const userDir = join(tmpRoot, "crud-user");
    mkdirSync(userDir, { recursive: true });

    const openRes = await host.callOp({
      id: "open-1",
      op: "db.open",
      args: { path: "rsale.db", mode: "rw" },
      baseDir: userDir,
    });
    expect(openRes.abiStatus).toBe(0);
    expect(openRes.respFlags).toBe(0);
    expect(openRes.json?.ok?.h).toBeGreaterThan(0);
    expect(BigInt(openRes.outDbPtr!)).not.toBe(0n);

    const h = openRes.json.ok.h as number;
    const dbPtr = openRes.outDbPtr!;

    // db.info verifies WAL mode
    const infoRes = await host.callOp({ id: "info-1", op: "db.info", args: { h }, dbH: h, dbPtr });
    expect(infoRes.respFlags).toBe(0);
    expect(infoRes.outDbPtr).toBe(dbPtr);
    expect(infoRes.json?.ok?.journalMode).toBe("wal");

    // leads.create
    const createRes = await host.callOp({
      id: "lead-c1",
      op: "leads.create",
      args: {
        h,
        name: "Synthetic Lead Alpha",
        company: "Acme Corp",
        status: "New",
        value: 2500,
        owner: "agent-a",
        email: "alpha@example.test",
        phone: "0900000101",
      },
      dbH: h,
      dbPtr,
    });
    expect(createRes.respFlags).toBe(0);
    expect(createRes.outDbPtr).toBe(dbPtr);
    expect(createRes.json?.ok).toBeGreaterThan(0);
    const leadId = createRes.json.ok as number;

    // leads.get & leads.page
    const getRes = await host.callOp({ id: "lead-g1", op: "leads.get", args: { h, id: leadId }, dbH: h, dbPtr });
    expect(getRes.respFlags).toBe(0);
    expect(getRes.json?.ok?.name).toBe("Synthetic Lead Alpha");

    const pageRes = await host.callOp({
      id: "lead-p1",
      op: "leads.page",
      args: { h, query: { sort: "name" }, limit: 20 },
      dbH: h,
      dbPtr,
    });
    expect(pageRes.respFlags).toBe(0);
    expect(pageRes.json?.ok?.items?.length).toBe(1);
    expect(pageRes.json?.ok?.items?.[0]?.name).toBe("Synthetic Lead Alpha");

    // conversations.inboxPage & conversations.inboxTop work cleanly
    const inboxPage = await host.callOp({
      id: "inb-p1",
      op: "conversations.inboxPage",
      args: { h, limit: 20 },
      dbH: h,
      dbPtr,
    });
    expect(inboxPage.respFlags).toBe(0);
    expect(Array.isArray(inboxPage.json?.ok)).toBe(true);

    const inboxTop = await host.callOp({
      id: "inb-t1",
      op: "conversations.inboxTop",
      args: { h, limit: 20 },
      dbH: h,
      dbPtr,
    });
    expect(inboxTop.respFlags).toBe(0);
    expect(Array.isArray(inboxTop.json?.ok?.items)).toBe(true);

    // Mismatched handle in args while dbPtr is open -> error, preserves outDbPtr
    const badH = h ^ 1;
    const mismatchRes = await host.callOp({
      id: "bad-h",
      op: "db.info",
      args: { h: badH },
      dbH: h,
      dbPtr,
    });
    expect(mismatchRes.respFlags).toBe(0);
    expect(mismatchRes.outDbPtr).toBe(dbPtr);
    expect(mismatchRes.json?.err).toBeDefined();

    // db.close -> succeeds and returns outDbPtr == 0
    const closeRes = await host.callOp({ id: "close-1", op: "db.close", args: { h }, dbH: h, dbPtr });
    expect(closeRes.respFlags).toBe(0);
    expect(closeRes.outDbPtr).toBe("0");
    expect(closeRes.json?.ok).toBe(true);

    // Double-close with dbPtr=0 -> graceful error (not crash, not FRAME_ERROR)
    const doubleClose = await host.callOp({ id: "close-2", op: "db.close", args: { h }, dbH: h, dbPtr: "0" });
    expect(doubleClose.respFlags).toBe(0);
    expect(doubleClose.outDbPtr).toBe("0");
    expect(doubleClose.json?.err).toBeDefined();

    // Stale handle read after close -> graceful error
    const staleRead = await host.callOp({
      id: "stale-1",
      op: "leads.page",
      args: { h, limit: 10 },
      dbH: h,
      dbPtr: "0",
    });
    expect(staleRead.respFlags).toBe(0);
    expect(staleRead.json?.err).toBeDefined();
  }, 30000);

  test("4. RS #740 atomic rustsale.db -> rsale.db migration without chdir()", async () => {
    const cwdBefore = await host.getcwd();
    expect(cwdBefore).toBe(hostCwd);

    // Case A: atomic migration of root + nested rustsale.db (+ WAL data) -> rsale.db
    const dirA = join(tmpRoot, "mig-a");
    mkdirSync(dirA, { recursive: true });
    const seedOpen = await host.callOp({
      id: "m-seed",
      op: "db.open",
      args: { path: "rustsale.db", mode: "rw" },
      baseDir: dirA,
    });
    expect(seedOpen.json?.ok?.h).toBeGreaterThan(0);
    await host.callOp({
      id: "m-seed-c",
      op: "leads.create",
      args: {
        h: seedOpen.json.ok.h,
        name: "Migrated WAL Row",
        company: "LegacyCo",
        status: "New",
        value: 100,
        owner: "u1",
        email: "m@example.test",
        phone: "0900000202",
      },
      dbH: seedOpen.json.ok.h,
      dbPtr: seedOpen.outDbPtr,
    });
    await host.callOp({
      id: "m-seed-close",
      op: "db.close",
      args: { h: seedOpen.json.ok.h },
      dbH: seedOpen.json.ok.h,
      dbPtr: seedOpen.outDbPtr,
    });

    const subA = join(dirA, "nested");
    mkdirSync(subA, { recursive: true });
    const subDb = new Database(join(subA, "rustsale.db"));
    subDb.exec("CREATE TABLE marker (v TEXT); INSERT INTO marker VALUES ('rlfx-nested-ok');");
    subDb.close();

    const openA = await host.callOp({
      id: "m-open-a",
      op: "db.open",
      args: { path: "rsale.db", mode: "rw" },
      baseDir: dirA,
    });
    expect(openA.json?.ok?.h).toBeGreaterThan(0);
    expect(existsSync(join(dirA, "rsale.db"))).toBe(true);
    expect(existsSync(join(dirA, "rustsale.db"))).toBe(false);
    const leadsA = await host.callOp({
      id: "m-leads-a",
      op: "leads.page",
      args: { h: openA.json.ok.h, limit: 10 },
      dbH: openA.json.ok.h,
      dbPtr: openA.outDbPtr,
    });
    expect(leadsA.json?.ok?.items?.map((x: any) => x.name)).toEqual(["Migrated WAL Row"]);
    await host.callOp({
      id: "m-close-a",
      op: "db.close",
      args: { h: openA.json.ok.h },
      dbH: openA.json.ok.h,
      dbPtr: openA.outDbPtr,
    });

    const openSub = await host.callOp({
      id: "m-open-sub",
      op: "db.open",
      args: { path: "nested/rsale.db", mode: "rw" },
      baseDir: dirA,
    });
    expect(openSub.json?.ok?.h).toBeGreaterThan(0);
    expect(existsSync(join(subA, "rsale.db"))).toBe(true);
    expect(existsSync(join(subA, "rustsale.db"))).toBe(false);
    await host.callOp({
      id: "m-close-sub",
      op: "db.close",
      args: { h: openSub.json.ok.h },
      dbH: openSub.json.ok.h,
      dbPtr: openSub.outDbPtr,
    });

    const chkSub = new Database(join(subA, "rsale.db"), { readonly: true });
    expect((chkSub.query("SELECT v FROM marker").get() as { v: string }).v).toBe("rlfx-nested-ok");
    chkSub.close();

    // Case B: never clobber existing rsale.db when both exist
    const dirB = join(tmpRoot, "mig-b");
    mkdirSync(dirB, { recursive: true });
    const dbNew = new Database(join(dirB, "rsale.db"));
    dbNew.exec("CREATE TABLE keep_tag (v TEXT); INSERT INTO keep_tag VALUES ('KEEP_NEW');");
    dbNew.close();
    const dbOld = new Database(join(dirB, "rustsale.db"));
    dbOld.exec("CREATE TABLE keep_tag (v TEXT); INSERT INTO keep_tag VALUES ('OLD_LEGACY');");
    dbOld.close();

    const openB = await host.callOp({
      id: "m-open-b",
      op: "db.open",
      args: { path: "rsale.db", mode: "rw" },
      baseDir: dirB,
    });
    expect(openB.json?.ok?.h).toBeGreaterThan(0);
    await host.callOp({
      id: "m-close-b",
      op: "db.close",
      args: { h: openB.json.ok.h },
      dbH: openB.json.ok.h,
      dbPtr: openB.outDbPtr,
    });
    expect(existsSync(join(dirB, "rsale.db"))).toBe(true);
    expect(existsSync(join(dirB, "rustsale.db"))).toBe(true);
    const chkB = new Database(join(dirB, "rsale.db"), { readonly: true });
    expect((chkB.query("SELECT v FROM keep_tag").get() as { v: string }).v).toBe("KEEP_NEW");
    chkB.close();

    // Case C: refuses to migrate symlink rustsale.db
    const dirC = join(tmpRoot, "mig-c");
    mkdirSync(dirC, { recursive: true });
    const outsideTarget = join(tmpRoot, "outside-secret.bin");
    writeFileSync(outsideTarget, "outside-untouched");
    symlinkSync(outsideTarget, join(dirC, "rustsale.db"));

    const openC = await host.callOp({
      id: "m-open-c",
      op: "db.open",
      args: { path: "rsale.db", mode: "rw" },
      baseDir: dirC,
    });
    expect(openC.json?.ok?.h).toBeGreaterThan(0);
    await host.callOp({
      id: "m-close-c",
      op: "db.close",
      args: { h: openC.json.ok.h },
      dbH: openC.json.ok.h,
      dbPtr: openC.outDbPtr,
    });
    expect(lstatSync(join(dirC, "rustsale.db")).isSymbolicLink()).toBe(true);
    expect(readFileSync(outsideTarget, "utf8")).toBe("outside-untouched");

    // Process cwd MUST remain completely unchanged (0 chdir)
    expect(await host.getcwd()).toBe(cwdBefore);
    expect(existsSync(join(hostCwd, "rsale.db"))).toBe(false);
  }, 30000);

  test("5. path containment, base_dir validation & symlink escape fuzzing", async () => {
    const secDir = join(tmpRoot, "sec-base");
    const realSub = join(secDir, "real_sub");
    const outsideDir = join(tmpRoot, "outside-dir");
    const dotDotNamedDir = join(tmpRoot, "foo..bar");
    mkdirSync(realSub, { recursive: true });
    mkdirSync(outsideDir, { recursive: true });
    mkdirSync(dotDotNamedDir, { recursive: true });

    const regularFile = join(tmpRoot, "not-a-dir.txt");
    writeFileSync(regularFile, "plain");
    const symBaseDir = join(tmpRoot, "sym-base-dir");
    symlinkSync(secDir, symBaseDir);

    // Symlinks inside secDir
    symlinkSync(outsideDir, join(secDir, "link_sub"));
    symlinkSync(outsideDir, join(realSub, "link_deep"));
    const outsideDb = join(outsideDir, "secret.db");
    writeFileSync(outsideDb, "not-a-db");
    symlinkSync(outsideDb, join(secDir, "link_db.db"));
    const brokenTarget = join(outsideDir, "must-never-be-created.db");
    symlinkSync(brokenTarget, join(secDir, "broken.db"));

    // 5a. Missing base_dir (flags=0 or flags=1 with empty base_dir) -> rejected (-100), never opens in host cwd
    for (const flags of [0, 1]) {
      const r = await host.callOp({
        id: `no-bd-${flags}`,
        op: "db.open",
        args: { path: "rsale.db", mode: "rw" },
        flags,
        baseDir: "",
      });
      expect(r.respFlags).toBe(0);
      expect(r.outDbPtr).toBe("0");
      expect(r.json?.err).toBeDefined();
    }
    expect(existsSync(join(hostCwd, "rsale.db"))).toBe(false);

    // 5b. Invalid base_dir values
    const badBaseDirs: Array<string | Uint8Array> = [
      "relative/dir",
      "./sub",
      "../escape",
      "//server/share",
      "\\\\server\\share",
      `${secDir}/../sec-base`,
      `${secDir}/..`,
      `${secDir}/a/../b`,
      `${secDir}\n`,
      `${secDir}\r`,
      `${secDir}\x1f`,
      `${secDir}\x7f`,
      new TextEncoder().encode(`${secDir}\0`),
      join(tmpRoot, "nonexistent-dir"),
      regularFile,
      symBaseDir,
      `${symBaseDir}/`, // trailing slash on symlink base_dir MUST STILL BE REJECTED!
    ];
    for (const bd of badBaseDirs) {
      const r = await host.callOp({
        id: "bad-bd",
        op: "db.open",
        args: { path: "rsale.db", mode: "rw" },
        flags: 1,
        ...(typeof bd === "string" ? { baseDir: bd } : { baseDirBytes: bd }),
      });
      expect(r.respFlags).toBe(0);
      expect(r.outDbPtr).toBe("0");
      expect(r.json?.err).toBeDefined();
    }

    // 5c. Invalid rel_path values under valid secDir
    const badRelPaths = [
      "",
      "../rsale.db",
      "a/../../rsale.db",
      "sub\\..\\rsale.db",
      "/tmp/rsale.db",
      "\\tmp\\rsale.db",
      "C:\\rsale.db",
      "C:/rsale.db",
      "file:rsale.db",
      "rsale\x00.db",
      "rsale\n.db",
      "rsale\t.db",
      "rsale\x01.db",
      "rsale\x7f.db",
      "rsale.db/",
      "real_sub//rsale.db",
      ".",
      "real_sub/.",
      // Symlink escapes & directory as final component
      "link_sub/rsale.db",
      "real_sub/link_deep/rsale.db",
      "link_db.db",
      "broken.db",
      "real_sub",
    ];
    for (const rel of badRelPaths) {
      const r = await host.callOp({
        id: "bad-rel",
        op: "db.open",
        args: { path: rel, mode: "rw" },
        baseDir: secDir,
      });
      expect(r.respFlags).toBe(0);
      expect(r.outDbPtr).toBe("0");
      expect(r.json?.err).toBeDefined();
    }
    expect(existsSync(brokenTarget)).toBe(false);
    expect(existsSync(join(outsideDir, "rsale.db"))).toBe(false);

    // 5d. Valid non-".." directory name like foo..bar MUST succeed
    const okDot = await host.callOp({
      id: "ok-dotdotname",
      op: "db.open",
      args: { path: "rsale.db", mode: "rw" },
      baseDir: `${dotDotNamedDir}/`, // trailing slash on real directory is allowed
    });
    expect(okDot.respFlags).toBe(0);
    expect(okDot.json?.ok?.h).toBeGreaterThan(0);
    await host.callOp({
      id: "ok-dotdotname-close",
      op: "db.close",
      args: { h: okDot.json.ok.h },
      dbH: okDot.json.ok.h,
      dbPtr: okDot.outDbPtr,
    });
  }, 30000);

  test("6. BUFFER_TOO_SMALL returns exact full_json_len & leaks 0 sqlite3*/FDs", async () => {
    const dir = join(tmpRoot, "buf-small");
    mkdirSync(dir, { recursive: true });

    // 6a. db.open with tiny outCap=32 -> must return resp_flags=1, out_db_ptr=0, 0 FD leaks across 40 calls
    const fdsBefore = await host.fdCount();
    let reportedLen = 0;
    for (let i = 0; i < 40; i++) {
      const r = await host.callOp({
        id: `open-small-${i}`,
        op: "db.open",
        args: { path: "rsale.db", mode: "rw" },
        baseDir: dir,
        outCap: 32,
      });
      expect(r.abiStatus).toBe(0);
      expect(r.written).toBe(24);
      expect(r.magic).toBe(RWR1_MAGIC);
      expect(r.respFlags).toBe(1);
      expect(r.outDbPtr).toBe("0"); // leaked sqlite3* closed before return!
      expect(r.fullJsonLen).toBeGreaterThan(8);
      reportedLen = r.fullJsonLen!;
    }
    const fdsAfter = await host.fdCount();
    if (fdsBefore >= 0 && fdsAfter >= 0) {
      expect(fdsAfter - fdsBefore).toBeLessThanOrEqual(2);
    }

    // Retry db.open with exact required capacity (24 + reportedLen + margin for id length)
    const openOk = await host.callOp({
      id: "open-small-0",
      op: "db.open",
      args: { path: "rsale.db", mode: "rw" },
      baseDir: dir,
      outCap: 24 + reportedLen + 16,
    });
    expect(openOk.respFlags).toBe(0);
    expect(openOk.json?.ok?.h).toBeGreaterThan(0);
    const h = openOk.json.ok.h as number;
    const dbPtr = openOk.outDbPtr!;

    // 6b. Seed 40 leads, then query leads.page with tiny outCap=64 -> BUFFER_TOO_SMALL preserves dbPtr
    for (let i = 0; i < 40; i++) {
      const c = await host.callOp({
        id: `seed-${i}`,
        op: "leads.create",
        args: {
          h,
          name: `Buffer Test Lead ${String(i).padStart(3, "0")}`,
          company: "Overflow Test Co",
          status: "New",
          value: i * 10,
          owner: "owner",
          email: `lead${i}@example.test`,
          phone: `0900001${String(i).padStart(3, "0")}`,
        },
        dbH: h,
        dbPtr,
      });
      expect(c.respFlags).toBe(0);
    }

    const smallQuery = await host.callOp({
      id: "page-small",
      op: "leads.page",
      args: { h, query: { sort: "name" }, limit: 50 },
      dbH: h,
      dbPtr,
      outCap: 64,
    });
    expect(smallQuery.abiStatus).toBe(0);
    expect(smallQuery.written).toBe(24);
    expect(smallQuery.respFlags).toBe(1);
    expect(smallQuery.outDbPtr).toBe(dbPtr); // existing handle stays open!
    expect(smallQuery.fullJsonLen).toBeGreaterThan(2000);

    // Retry with exact 24 + fullJsonLen
    const exactCap = 24 + smallQuery.fullJsonLen!;
    const fullQuery = await host.callOp({
      id: "page-small",
      op: "leads.page",
      args: { h, query: { sort: "name" }, limit: 50 },
      dbH: h,
      dbPtr,
      outCap: exactCap,
    });
    expect(fullQuery.abiStatus).toBe(0);
    expect(fullQuery.respFlags).toBe(0);
    expect(fullQuery.written).toBe(exactCap);
    expect(fullQuery.outDbPtr).toBe(dbPtr);
    expect(fullQuery.json?.ok?.items?.length).toBe(40);

    await host.callOp({ id: "buf-close", op: "db.close", args: { h }, dbH: h, dbPtr });
  }, 30000);

  test("7. real multi-threaded parallel rw + ro + isolated user DBs", async () => {
    const dir1 = join(tmpRoot, "mt-user1");
    const dir2 = join(tmpRoot, "mt-user2");
    mkdirSync(dir1, { recursive: true });
    mkdirSync(dir2, { recursive: true });

    // Open user1 rw + 4 ro handles, plus user2 rw handle
    const rw1 = await host.callOp({ id: "mt-rw1", op: "db.open", args: { path: "rsale.db", mode: "rw" }, baseDir: dir1 });
    const rw2 = await host.callOp({ id: "mt-rw2", op: "db.open", args: { path: "rsale.db", mode: "rw" }, baseDir: dir2 });
    expect(rw1.json?.ok?.h).toBeGreaterThan(0);
    expect(rw2.json?.ok?.h).toBeGreaterThan(0);

    const roHandles: Array<{ h: number; ptr: string }> = [];
    for (let i = 0; i < 4; i++) {
      const ro = await host.callOp({
        id: `mt-ro-${i}`,
        op: "db.open",
        args: { path: "rsale.db", mode: "ro" },
        baseDir: dir1,
      });
      expect(ro.json?.ok?.h).toBeGreaterThan(0);
      roHandles.push({ h: ro.json.ok.h, ptr: ro.outDbPtr! });
    }

    // Seed initial rows in user1 and user2
    for (let i = 0; i < 5; i++) {
      await host.callOp({
        id: `init-u1-${i}`,
        op: "leads.create",
        args: {
          h: rw1.json.ok.h,
          name: `U1-Init-${i}`,
          company: "U1Co",
          status: "New",
          value: 1,
          owner: "u1",
          email: `u1i${i}@example.test`,
          phone: `090010000${i}`,
        },
        dbH: rw1.json.ok.h,
        dbPtr: rw1.outDbPtr,
      });
    }

    // Run 6 dedicated OS threads simultaneously:
    //   Lane 0: user1 rw writer (15 leads.create on dir1 WAL DB)
    //   Lanes 1..4: 4 concurrent user1 ro readers (25 reads each on the SAME dir1 WAL DB)
    //   Lane 5: user2 rw writer (10 leads.create on dir2 + 10 pings)
    type LaneTask = {
      id: string;
      op: string;
      args?: Record<string, unknown>;
      dbH?: number;
      dbPtr?: string;
      outCap?: number;
    };
    const rw1Lane: LaneTask[] = [];
    for (let i = 0; i < 15; i++) {
      rw1Lane.push({
        id: `par-u1-w-${i}`,
        op: "leads.create",
        args: {
          h: rw1.json.ok.h,
          name: `U1-Par-${i}`,
          company: "U1Co",
          status: "New",
          value: 10 + i,
          owner: "u1",
          email: `u1p${i}@example.test`,
          phone: `09001100${String(i).padStart(2, "0")}`,
        },
        dbH: rw1.json.ok.h,
        dbPtr: rw1.outDbPtr,
      });
    }
    const roLanes: LaneTask[][] = roHandles.map((ro, laneIdx) => {
      const lane: LaneTask[] = [];
      for (let i = 0; i < 25; i++) {
        lane.push({
          id: `par-ro-${laneIdx}-${i}`,
          op: i % 4 === 0 ? "db.info" : "leads.page",
          args: i % 4 === 0 ? { h: ro.h } : { h: ro.h, limit: 30 },
          dbH: ro.h,
          dbPtr: ro.ptr,
        });
      }
      return lane;
    });
    const rw2Lane: LaneTask[] = [];
    for (let i = 0; i < 10; i++) {
      rw2Lane.push({
        id: `par-u2-${i}`,
        op: "leads.create",
        args: {
          h: rw2.json.ok.h,
          name: `U2-Par-${i}`,
          company: "U2Co",
          status: "New",
          value: 2,
          owner: "u2",
          email: `u2p${i}@example.test`,
          phone: `090020000${i}`,
        },
        dbH: rw2.json.ok.h,
        dbPtr: rw2.outDbPtr,
      });
      rw2Lane.push({ id: `par-ping-${i}`, op: "ping" });
    }

    const laneResults = await host.parallelLanes([rw1Lane, ...roLanes, rw2Lane]);
    expect(laneResults.length).toBe(6);
    for (const lane of laneResults) {
      for (const r of lane) {
        expect(r.abiStatus).toBe(0);
        expect(r.abiReserved).toBe(0);
        expect(r.magic).toBe(RWR1_MAGIC);
        expect(r.respFlags).toBe(0);
        expect(r.json?.ok).toBeDefined();
      }
    }

    // Verify strict user isolation: user1 has 5 init + 15 parallel = 20 U1 leads; user2 has 10 U2 leads
    const u1Final = await host.callOp({
      id: "u1-final",
      op: "leads.page",
      args: { h: rw1.json.ok.h, limit: 50 },
      dbH: rw1.json.ok.h,
      dbPtr: rw1.outDbPtr,
    });
    const u2Final = await host.callOp({
      id: "u2-final",
      op: "leads.page",
      args: { h: rw2.json.ok.h, limit: 50 },
      dbH: rw2.json.ok.h,
      dbPtr: rw2.outDbPtr,
    });
    expect(u1Final.json?.ok?.items?.length).toBe(20);
    expect(u1Final.json?.ok?.items?.every((x: any) => String(x.name).startsWith("U1-"))).toBe(true);
    expect(u2Final.json?.ok?.items?.length).toBe(10);
    expect(u2Final.json?.ok?.items?.every((x: any) => String(x.name).startsWith("U2-"))).toBe(true);

    // Close all 6 handles cleanly
    for (const ro of roHandles) {
      const c = await host.callOp({ id: "c-ro", op: "db.close", args: { h: ro.h }, dbH: ro.h, dbPtr: ro.ptr });
      expect(c.json?.ok).toBe(true);
      expect(c.outDbPtr).toBe("0");
    }
    const c1 = await host.callOp({ id: "c-rw1", op: "db.close", args: { h: rw1.json.ok.h }, dbH: rw1.json.ok.h, dbPtr: rw1.outDbPtr });
    const c2 = await host.callOp({ id: "c-rw2", op: "db.close", args: { h: rw2.json.ok.h }, dbH: rw2.json.ok.h, dbPtr: rw2.outDbPtr });
    expect(c1.json?.ok).toBe(true);
    expect(c2.json?.ok).toBe(true);
  }, 30000);
});
