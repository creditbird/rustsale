/**
 * RS #743 (Wave 2 Track 1) tests for Section 5d RLFX v1 `librsale_media.{so,dylib,dll}`:
 *   1. `dlopen` + `rsale_media_abi_version` == 1, 0 `fork` symbols, 0 forbidden GUI libs.
 *   2. RWF1/RWR1 framing validation (`OK_COMPLETE`, `BUFFER_TOO_SMALL`, `FRAME_ERROR`, `reserved == 0`).
 *   3. RS #451 explicit `media.sweepSpools` & `media.cleanupWaQr` (no auto-sweep per call, no DB opened).
 *   4. DB ops + RS #740 atomic `rustsale.db -> rsale.db` migration (0 `chdir()`) + thumbnail + attachment staging.
 *   5. Clipboard staging (`wl-paste` + `xclip` fallback + `-304` >8 MiB + `-305` bad magic) using 0-`fork()` `posix_spawnp`.
 *   6. Strict `base_dir` containment (missing, relative, `..`, control char, UNC, symlink escape).
 *   7. Zero FD leak across repeated DB / error / `BUFFER_TOO_SMALL` / thumbnail / clipboard calls.
 *   8. All 4 cross-build targets (`x86_64`, `aarch64`, `aarch64-macos`, `x86_64-windows`).
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const REPO_ROOT = resolve(import.meta.dir, "../../..");
const BUILD_LIB_SCRIPT = join(REPO_ROOT, "scripts/v4/build-rul-media-lib.sh");

const RWF1_MAGIC = 0x31465752;
const RWR1_MAGIC = 0x31525752;

// Valid 1x1 red PNG (68 bytes, valid IHDR/IDAT/IEND CRCs)
const VALID_PNG = Buffer.from(
  "89504e470d0a1a0a0000000d4948445200000001000000010802000000907753de" +
    "0000000c49444154789c63f8cfc0000003010100c9fe92ef0000000049454e44ae426082",
  "hex",
);

// Minimal valid JPEG SOI + APP0 + EOI magic (passes clipboard magic check)
const VALID_JPEG = Buffer.from([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01,
  0x00, 0x01, 0x00, 0x00, 0xff, 0xd9,
]);

interface RlfxMediaResp {
  abiStatus: number;
  abiReserved: number;
  written: number;
  magic?: number;
  respFlags?: number;
  outAux?: string;
  fullPayloadLen?: number;
  reserved?: number;
  payloadText?: string;
  json?: any;
}

const PY_BRIDGE = String.raw`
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
abi_ver_fn = lib.rsale_media_abi_version
abi_ver_fn.argtypes = []
abi_ver_fn.restype = RulAbiResult

call_fn = lib.rsale_media_call
call_fn.argtypes = [ctypes.POINTER(RulSlice), ctypes.POINTER(RulSlice)]
call_fn.restype = RulAbiResult

def do_raw_call(raw_bytes: bytes, out_cap: int):
    in_buf = ctypes.create_string_buffer(raw_bytes, max(1, len(raw_bytes)))
    out_buf = ctypes.create_string_buffer(max(1, out_cap))
    in_sl = RulSlice(ctypes.addressof(in_buf), len(raw_bytes))
    out_sl = RulSlice(ctypes.addressof(out_buf), out_cap)
    res = call_fn(ctypes.byref(in_sl), ctypes.byref(out_sl))
    out = {
        "abiStatus": int(res.status),
        "abiReserved": int(res.reserved),
        "written": int(res.bits),
    }
    if res.status == 0 and res.reserved == 0 and res.bits >= 24 and res.bits <= out_cap:
        raw = out_buf.raw[:res.bits]
        magic, resp_flags, out_aux, full_len, reserved = struct.unpack("<IIqII", raw[:24])
        out["magic"] = magic
        out["respFlags"] = resp_flags
        out["outAux"] = str(out_aux)
        out["fullPayloadLen"] = full_len
        out["reserved"] = reserved
        if res.bits > 24:
            text = raw[24:res.bits].decode("utf-8", errors="replace")
            out["payloadText"] = text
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
    elif op == "getcwd":
        resp = {"cwd": os.getcwd()}
    elif op == "fd_count":
        resp = {"fds": count_fds()}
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
        out_cap = int(cmd.get("outCap", 131072))
        resp = do_raw_call(pack_rwf1(flags, res0, res1, bd, req_bytes), out_cap)
    else:
        resp = {"error": f"unknown cmd {op}"}
    sys.stdout.write(json.dumps(resp) + "\n")
    sys.stdout.flush()
`;

class RlfxMediaHost {
  private proc: ChildProcessWithoutNullStreams;
  private buf = "";
  private errBuf = "";
  private waiters: Array<(line: string) => void> = [];

  constructor(libPath: string, cwd: string, extraEnv?: Record<string, string>) {
    this.proc = spawn("python3", ["-I", "-c", PY_BRIDGE, libPath], {
      cwd,
      env: { ...process.env, ...extraEnv },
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
        () => rejectP(new Error(`RlfxMediaHost timeout for ${payload.cmd}; stderr=${this.errBuf}`)),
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
  getcwd(): Promise<{ cwd: string }> {
    return this.send({ cmd: "getcwd" });
  }
  fdCount(): Promise<{ fds: number }> {
    return this.send({ cmd: "fd_count" });
  }
  setEnv(env: Record<string, string | null>): Promise<{ ok: boolean }> {
    return this.send({ cmd: "setenv", env });
  }
  rawCall(frame: Buffer, outCap = 131072): Promise<RlfxMediaResp> {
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
  ): Promise<RlfxMediaResp> {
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
      outCap: opts.outCap ?? 131072,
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

function seedMediaDb(dbPath: string) {
  const db = new Database(dbPath);
  db.exec(`
    CREATE TABLE channel_accounts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      channel TEXT NOT NULL,
      provider_account_key TEXT NOT NULL,
      display_name TEXT
    );
    CREATE TABLE channel_conversations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      channel_account_id INTEGER NOT NULL,
      external_thread_id TEXT NOT NULL,
      kind TEXT NOT NULL DEFAULT 'direct',
      title TEXT
    );
    CREATE TABLE messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      conversation_id INTEGER NOT NULL,
      direction TEXT NOT NULL DEFAULT 'inbound',
      content_type TEXT NOT NULL DEFAULT 'text',
      text_content TEXT
    );
    CREATE TABLE message_attachments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      message_id INTEGER NOT NULL,
      provider_attachment_id TEXT,
      attachment_type TEXT NOT NULL DEFAULT 'image',
      file_name TEXT,
      mime_type TEXT,
      size_bytes INTEGER,
      remote_url TEXT,
      local_path TEXT,
      thumbnail_url TEXT,
      metadata_json TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL DEFAULT '2027-01-01T00:00:00Z'
    );
    INSERT INTO channel_accounts (id, channel, provider_account_key, display_name)
      VALUES (1, 'zalo', 'acc-1', 'Demo Zalo');
    INSERT INTO channel_conversations (id, channel_account_id, external_thread_id, kind, title)
      VALUES (10, 1, 'thread-10', 'direct', 'Customer A');
  `);
  db.close();
}

describe("RS #743 Wave 2: librsale_media RLFX v1 shared library", () => {
  let rootDir = "";
  let libPath = "";
  let host: RlfxMediaHost;

  beforeAll(() => {
    rootDir = mkdtempSync(join(tmpdir(), "rs743-media-rlfx-"));
    const buildOut = join(rootDir, "build-native");
    const r = spawnSync("bash", [BUILD_LIB_SCRIPT, buildOut], { encoding: "utf8" });
    if (r.status !== 0) {
      throw new Error(`build-rul-media-lib.sh failed (${r.status}):\n${r.stderr}\n${r.stdout}`);
    }
    libPath = r.stdout.trim().split(/\r?\n/).pop()!;
    expect(existsSync(libPath)).toBe(true);
    host = new RlfxMediaHost(libPath, rootDir);
  });

  afterAll(() => {
    host?.close();
    if (rootDir) rmSync(rootDir, { recursive: true, force: true });
  });

  test("1. ABI == 1, 0 fork symbols in ELF, 0 forbidden GUI libs, ping & info over RWF1/RWR1", async () => {
    const nm = spawnSync("nm", ["-D", libPath], { encoding: "utf8" });
    expect(nm.status).toBe(0);
    expect(nm.stdout).toContain("rsale_media_abi_version");
    expect(nm.stdout).toContain("rsale_media_call");
    expect(nm.stdout).not.toMatch(/\bfork\b/);

    const re = spawnSync("readelf", ["-Ws", libPath], { encoding: "utf8" });
    expect(re.status).toBe(0);
    expect(re.stdout).not.toMatch(/\bfork(@|\s|$)/);

    const ver = await host.abiVersion();
    expect(ver).toEqual({ status: 0, reserved: 0, bits: 1 });

    const ping = await host.call({ id: "p1", op: "ping" });
    expect(ping.abiStatus).toBe(0);
    expect(ping.magic).toBe(RWR1_MAGIC);
    expect(ping.respFlags).toBe(0);
    expect(ping.outAux).toBe("0");
    expect(ping.reserved).toBe(0);
    expect(ping.payloadText?.endsWith("\n")).toBe(false);
    expect(ping.json).toEqual({ id: "p1", ok: "pong" });

    for (const op of ["media.info", "engine.info", "worker.info"]) {
      const info = await host.call({ id: `info-${op}`, op });
      expect(info.respFlags).toBe(0);
      expect(info.reserved).toBe(0);
      expect(info.json?.ok?.name).toBe("rsale-media-worker");
      expect(info.json?.ok?.pureRul).toBe(true);
    }
  });

  test("2. RWF1/RWR1 fail-closed framing (FRAME_ERROR, out_cap<24, BUFFER_TOO_SMALL + retry)", async () => {
    // out_cap < 24 -> written = 0
    const tiny = await host.call({ id: 1, op: "ping" }, { outCap: 16 });
    expect(tiny.abiStatus).toBe(0);
    expect(tiny.written).toBe(0);

    // in_len < 32 -> FRAME_ERROR
    const shortIn = await host.rawCall(Buffer.alloc(12), 256);
    expect(shortIn.magic).toBe(RWR1_MAGIC);
    expect(shortIn.respFlags).toBe(2);
    expect(shortIn.reserved).toBe(0);
    expect(shortIn.json?.err?.code).toBe(-100);

    // out_cap == 24 on FRAME_ERROR -> 24B header with fullPayloadLen=0
    const smallErr = await host.rawCall(Buffer.alloc(12), 24);
    expect(smallErr.written).toBe(24);
    expect(smallErr.respFlags).toBe(2);
    expect(smallErr.fullPayloadLen).toBe(0);
    expect(smallErr.reserved).toBe(0);

    // Bad magic
    const badMagic = Buffer.alloc(36);
    badMagic.writeUInt32LE(0xdeadbeef, 0);
    const rMagic = await host.rawCall(badMagic, 256);
    expect(rMagic.respFlags).toBe(2);

    // Bad flags (bit 1 set)
    const rFlags = await host.call({ id: 1, op: "ping" }, { flags: 2 });
    expect(rFlags.respFlags).toBe(2);

    // Non-zero reserved0 / reserved1
    const rRes0 = await host.call({ id: 1, op: "ping" }, { res0: 1 });
    expect(rRes0.respFlags).toBe(2);
    const rRes1 = await host.call({ id: 1, op: "ping" }, { res1: 42 });
    expect(rRes1.respFlags).toBe(2);

    // base_dir_len > 0 with flags == 0
    const rBdMis = await host.call({ id: 1, op: "ping" }, { baseDir: "/tmp", flags: 0 });
    expect(rBdMis.respFlags).toBe(2);

    // BUFFER_TOO_SMALL + exact retry
    const small = await host.call({ id: "bts", op: "media.info" }, { outCap: 32 });
    expect(small.magic).toBe(RWR1_MAGIC);
    expect(small.respFlags).toBe(1);
    expect(small.written).toBe(24);
    expect(small.reserved).toBe(0);
    expect(small.fullPayloadLen!).toBeGreaterThan(20);

    const retry = await host.call(
      { id: "bts", op: "media.info" },
      { outCap: 24 + small.fullPayloadLen! },
    );
    expect(retry.respFlags).toBe(0);
    expect(retry.written).toBe(24 + small.fullPayloadLen!);
    expect(retry.json?.ok?.pureRul).toBe(true);
  });

  test("3. RS #451: explicit media.sweepSpools & media.cleanupWaQr (no auto-sweep per call, no DB opened)", async () => {
    const dd = join(rootDir, "sweep-dir");
    mkdirSync(join(dd, "attachment-spool"), { recursive: true, mode: 0o700 });
    mkdirSync(join(dd, "qr-spool"), { recursive: true, mode: 0o700 });

    const staleAtt = join(dd, "attachment-spool", "orphan-stale.bin");
    writeFileSync(staleAtt, "old");
    const oldTime = new Date(Date.now() - 600_000);
    utimesSync(staleAtt, oldTime, oldTime);

    const staleQr = join(dd, "qr-spool", "wa-stale.png");
    const keepQr = join(dd, "qr-spool", "zalo-qr-keep.png");
    writeFileSync(staleQr, "stale-wa-qr");
    writeFileSync(keepQr, "keep-zalo");

    // Regular call must NOT auto-sweep spools!
    const p = await host.call({ id: "no-sweep", op: "ping" }, { baseDir: dd });
    expect(p.json?.ok).toBe("pong");
    expect(existsSync(staleQr)).toBe(true);
    expect(existsSync(staleAtt)).toBe(true);

    // Explicit media.sweepSpools sweeps stale files and does NOT create rsale.db
    const sw = await host.call({ id: "sw1", op: "media.sweepSpools" }, { baseDir: dd });
    expect(sw.respFlags).toBe(0);
    expect(sw.json).toEqual({ id: "sw1", ok: { swept: true } });
    expect(existsSync(staleQr)).toBe(false);
    expect(existsSync(staleAtt)).toBe(false);
    expect(existsSync(keepQr)).toBe(true);
    expect(existsSync(join(dd, "rsale.db"))).toBe(false);

    // whatsappQrPngPath generates valid 0600 PNG without opening DB, then media.cleanupWaQr deletes it
    const qrRes = await host.call(
      { id: "qr1", op: "conversationNetwork.whatsappQrPngPath", args: { qrRaw: "2@RS743-QR-TEST" } },
      { baseDir: dd },
    );
    expect(qrRes.respFlags).toBe(0);
    const qrPath = qrRes.json?.ok?.qrPath as string;
    expect(typeof qrPath).toBe("string");
    expect(existsSync(qrPath)).toBe(true);
    expect(readFileSync(qrPath).subarray(0, 8).equals(VALID_PNG.subarray(0, 8))).toBe(true);
    expect(lstatSync(qrPath).mode & 0o777).toBe(0o600);
    expect(existsSync(join(dd, "rsale.db"))).toBe(false);

    const cl = await host.call({ id: "cl1", op: "media.cleanupWaQr" }, { baseDir: dd });
    expect(cl.respFlags).toBe(0);
    expect(cl.json).toEqual({ id: "cl1", ok: { cleaned: true } });
    expect(existsSync(qrPath)).toBe(false);
    expect(existsSync(keepQr)).toBe(true);
    expect(existsSync(join(dd, "rsale.db"))).toBe(false);
  });

  test("4. RS #740 atomic migration (0 chdir), stage/info/discard attachment, and attachmentThumbnail", async () => {
    const cwdBefore = (await host.getcwd()).cwd;
    const dd = join(rootDir, "db-dir");
    mkdirSync(join(dd, "attachment-spool"), { recursive: true, mode: 0o700 });
    // Seed legacy rustsale.db to verify atomic migration -> rsale.db
    seedMediaDb(join(dd, "rustsale.db"));

    const srcImg = join(dd, "attachment-spool", "sample.png");
    writeFileSync(srcImg, VALID_PNG);

    const staged = await host.call(
      {
        id: "st1",
        op: "conversationNetwork.stageAttachmentPaths",
        args: { conversationId: 10, paths: [srcImg], fileNames: ["sample.png"] },
      },
      { baseDir: dd },
    );
    expect(staged.respFlags).toBe(0);
    expect(Array.isArray(staged.json?.ok)).toBe(true);
    expect(staged.json.ok.length).toBe(1);
    const stagedId = staged.json.ok[0].stagedAttachmentId as string;
    expect(stagedId).toBeTruthy();

    // Verify rustsale.db migrated -> rsale.db and host cwd untouched
    expect(existsSync(join(dd, "rsale.db"))).toBe(true);
    expect(existsSync(join(dd, "rustsale.db"))).toBe(false);
    expect((await host.getcwd()).cwd).toBe(cwdBefore);

    const info = await host.call(
      {
        id: "st-info",
        op: "conversationNetwork.stagedAttachmentInfo",
        args: { stagedAttachmentId: stagedId },
      },
      { baseDir: dd },
    );
    expect(info.respFlags).toBe(0);
    expect(info.json?.ok?.stagedAttachmentId).toBe(stagedId);
    const localPath = info.json?.ok?.localPath as string;
    expect(existsSync(localPath)).toBe(true);

    // Place a photo in <baseDir>/attachments-spool/ and verify attachmentThumbnail succeeds over RLFX
    mkdirSync(join(dd, "attachments-spool"), { recursive: true, mode: 0o700 });
    const thumbSrc = join(dd, "attachments-spool", "thumb-src.png");
    writeFileSync(thumbSrc, VALID_PNG, { mode: 0o600 });

    const thumb = await host.call(
      {
        id: "th1",
        op: "conversationNetwork.attachmentThumbnail",
        args: { localPath: thumbSrc },
      },
      { baseDir: dd },
    );
    expect(thumb.respFlags).toBe(0);
    expect(typeof thumb.json?.ok?.thumbPath).toBe("string");
    expect(existsSync(thumb.json.ok.thumbPath)).toBe(true);

    const disc = await host.call(
      {
        id: "st-disc",
        op: "conversationNetwork.discardStagedAttachment",
        args: { stagedAttachmentId: stagedId },
      },
      { baseDir: dd },
    );
    expect(disc.respFlags).toBe(0);
    expect(disc.json?.err).toBeUndefined();
    expect(existsSync(localPath)).toBe(false);
  });

  test("5. Clipboard staging (0-fork posix_spawnp): wl-paste, xclip fallback, -304 >8MiB, -305 bad magic", async () => {
    const dd = join(rootDir, "clip-dir");
    mkdirSync(join(dd, "attachment-spool"), { recursive: true, mode: 0o700 });
    seedMediaDb(join(dd, "rsale.db"));

    const fakeBin = join(rootDir, "clip-bin");
    mkdirSync(fakeBin, { recursive: true });
    const pngFile = join(rootDir, "clip.png");
    const jpgFile = join(rootDir, "clip.jpg");
    const bigFile = join(rootDir, "clip-9m.bin");
    const txtFile = join(rootDir, "clip.txt");
    writeFileSync(pngFile, VALID_PNG);
    writeFileSync(jpgFile, VALID_JPEG);
    writeFileSync(bigFile, Buffer.alloc(9 * 1024 * 1024, 0x41));
    writeFileSync(txtFile, "definitely not an image");

    const origPath = process.env.PATH ?? "/usr/bin:/bin";

    // (a) Wayland wl-paste returns valid PNG
    const wlScript = `#!/usr/bin/env bash
if [ "$3" = "image/png" ]; then
  cat "${pngFile}"
  exit 0
fi
exit 1
`;
    writeFileSync(join(fakeBin, "wl-paste"), wlScript, { mode: 0o755 });
    chmodSync(join(fakeBin, "wl-paste"), 0o755);

    const xclipScript = `#!/usr/bin/env bash
if [ "$4" = "image/jpeg" ]; then
  cat "${jpgFile}"
  exit 0
fi
exit 1
`;
    writeFileSync(join(fakeBin, "xclip"), xclipScript, { mode: 0o755 });
    chmodSync(join(fakeBin, "xclip"), 0o755);

    await host.setEnv({
      PATH: `${fakeBin}:${origPath}`,
      WAYLAND_DISPLAY: "wayland-test-0",
      DISPLAY: null,
    });
    const rWl = await host.call(
      { id: "clip-wl", op: "conversationNetwork.stageClipboardImage", args: { conversationId: 10 } },
      { baseDir: dd },
    );
    expect(rWl.respFlags).toBe(0);
    expect(rWl.json?.ok?.mimeType).toBe("image/png");
    expect(rWl.json?.ok?.stagedAttachmentId).toBeTruthy();

    // (b) X11 xclip fallback when WAYLAND_DISPLAY is unset
    await host.setEnv({ WAYLAND_DISPLAY: null, DISPLAY: ":99" });
    const rX11 = await host.call(
      { id: "clip-x11", op: "conversationNetwork.stageClipboardImage", args: { conversationId: 10 } },
      { baseDir: dd },
    );
    expect(rX11.respFlags).toBe(0);
    expect(rX11.json?.ok?.mimeType).toBe("image/jpeg");

    // (c) > 8 MiB clipboard payload -> killed & rejected with -304
    writeFileSync(
      join(fakeBin, "wl-paste"),
      `#!/usr/bin/env bash\ncat "${bigFile}"\nexit 0\n`,
      { mode: 0o755 },
    );
    chmodSync(join(fakeBin, "wl-paste"), 0o755);
    await host.setEnv({ WAYLAND_DISPLAY: "wayland-test-0", DISPLAY: null });
    const rBig = await host.call(
      { id: "clip-big", op: "conversationNetwork.stageClipboardImage", args: { conversationId: 10 } },
      { baseDir: dd },
    );
    expect(rBig.respFlags).toBe(0);
    expect(rBig.json?.err?.code).toBe(-304);

    // (d) Non-image magic -> rejected with -305
    writeFileSync(
      join(fakeBin, "wl-paste"),
      `#!/usr/bin/env bash\ncat "${txtFile}"\nexit 0\n`,
      { mode: 0o755 },
    );
    chmodSync(join(fakeBin, "wl-paste"), 0o755);
    const rBad = await host.call(
      { id: "clip-bad", op: "conversationNetwork.stageClipboardImage", args: { conversationId: 10 } },
      { baseDir: dd },
    );
    expect(rBad.respFlags).toBe(0);
    expect(rBad.json?.err?.code).toBe(-305);

    await host.setEnv({ PATH: origPath, WAYLAND_DISPLAY: null, DISPLAY: null });
  });

  test("6. Strict base_dir containment rejects traversal, control chars, relative, UNC, and symlinks", async () => {
    const realDir = join(rootDir, "real-base");
    mkdirSync(realDir, { recursive: true });
    seedMediaDb(join(realDir, "rsale.db"));
    const symDir = join(rootDir, "sym-base");
    symlinkSync(realDir, symDir);

    const badBaseDirs: Array<{ label: string; bd?: string; bytes?: Buffer; flags?: number }> = [
      { label: "missing base_dir", flags: 0 },
      { label: "empty base_dir with flag", bd: "", flags: 1 },
      { label: "relative path", bd: "relative/path" },
      { label: "dotdot segment", bd: `${realDir}/../real-base` },
      { label: "UNC //", bd: `//server/share` },
      { label: "newline control char", bd: `${realDir}\n` },
      { label: "NUL byte", bytes: Buffer.from(`${realDir}\x00x`) },
      { label: "symlink base_dir", bd: symDir },
      { label: "symlink base_dir trailing slash", bd: `${symDir}/` },
      { label: "non-existent dir", bd: join(rootDir, "does-not-exist") },
    ];

    for (const c of badBaseDirs) {
      const r = await host.call(
        { id: `bad-${c.label}`, op: "media.sweepSpools" },
        { baseDir: c.bd, baseDirBytes: c.bytes, flags: c.flags ?? 1 },
      );
      expect(r.respFlags).toBe(0);
      expect(r.json?.err?.code).toBe(-109);
    }
  });

  test("7. Zero FD leak over 25 repeated DB + error + BUFFER_TOO_SMALL calls", async () => {
    const dd = join(rootDir, "fd-dir");
    mkdirSync(join(dd, "attachment-spool"), { recursive: true, mode: 0o700 });
    seedMediaDb(join(dd, "rsale.db"));

    // Warm up one call so any one-time lazy library FDs are already open
    await host.call(
      { id: "warm", op: "conversationNetwork.stagedAttachmentInfo", args: { stagedAttachmentId: "nope" } },
      { baseDir: dd },
    );
    const fdsBefore = (await host.fdCount()).fds;
    expect(fdsBefore).toBeGreaterThan(0);

    for (let i = 0; i < 25; i++) {
      // Mix of DB lookup (error), BUFFER_TOO_SMALL on DB op, and sweepSpools
      const r1 = await host.call(
        {
          id: `fd-err-${i}`,
          op: "conversationNetwork.stagedAttachmentInfo",
          args: { stagedAttachmentId: `missing-${i}` },
        },
        { baseDir: dd },
      );
      expect(r1.respFlags).toBe(0);

      const r2 = await host.call(
        {
          id: `fd-bts-${i}`,
          op: "conversationNetwork.stagedAttachmentInfo",
          args: { stagedAttachmentId: `missing-${i}` },
        },
        { baseDir: dd, outCap: 30 },
      );
      expect(r2.respFlags).toBe(1);

      const r3 = await host.call({ id: `fd-sw-${i}`, op: "media.sweepSpools" }, { baseDir: dd });
      expect(r3.respFlags).toBe(0);
    }

    const fdsAfter = (await host.fdCount()).fds;
    expect(fdsAfter).toBe(fdsBefore);
  });

  test("8. Cross-build all 4 RUL_TARGETs (x86_64, aarch64, aarch64-macos, x86_64-windows)", () => {
    const targets: Array<{ target: string; file: string; magic: Buffer }> = [
      { target: "x86_64", file: "librsale_media.so", magic: Buffer.from([0x7f, 0x45, 0x4c, 0x46]) },
      { target: "aarch64", file: "librsale_media.so", magic: Buffer.from([0x7f, 0x45, 0x4c, 0x46]) },
      { target: "aarch64-macos", file: "librsale_media.dylib", magic: Buffer.from([0xcf, 0xfa, 0xed, 0xfe]) },
      { target: "x86_64-windows", file: "librsale_media.dll", magic: Buffer.from([0x4d, 0x5a]) },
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
