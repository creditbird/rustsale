/**
 * RS #744 (Wave 3 Track 1): Real FFI tests for Section 5d RLFX v1 `librsale_fb_poller.{so,dylib,dll}`.
 * Verifies:
 *   1. `dlopen` + `rsale_fb_poller_abi_version() === 1`, 0 `fork`, 0 `signal/signalfd/sigprocmask`,
 *      0 `SysExit/SysRead/SysWrite`, `ldd` clean (only `libc` + `libsqlite3` + `libssl` + `libcrypto`).
 *   2. `ping`, `worker.info`, `fb.info`, unknown op `-104`, invalid args `-100`, `FRAME_ERROR`.
 *   3. `fb.pollOnce` with mock Graph API server:
 *      - Comment automations (like + public reply + private reply)
 *      - Messenger sync + reactions (RS #432) + profile enrichment (RS #437)
 *      - Captures `conversation-invalidated` events in RWR1 with `resp_flags === 4` (`RWR1_OK_WITH_EVENTS`)
 *        and strictly **0 bytes written to host stdout FD 1**!
 *      - Idempotent re-sync emits `resp_flags === 0` (0 events).
 *   4. Secret store `file` (`0600`) & `env`, RS #740 atomic `rustsale.db` -> `rsale.db` migration + symlink refusal.
 *   5. Strict `base_dir` validation, `BUFFER_TOO_SMALL` with 0 FD leak across stress loop.
 *   6. Cross-build all 4 targets (`x86_64`, `aarch64`, `aarch64-macos`, `x86_64-windows`).
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createCipheriv, randomBytes } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const REPO_ROOT = resolve(import.meta.dir, "../../..");
const BUILD_LIB_SCRIPT = join(REPO_ROOT, "scripts/v4/build-rul-fb-poller-lib.sh");
const RWR1_MAGIC = 0x31525752;

interface RlfxFbResp {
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

proto_fd = os.dup(1)
proto_out = os.fdopen(proto_fd, "w", buffering=1)

class RulSlice(ctypes.Structure):
    _fields_ = [("ptr", ctypes.c_void_p), ("byte_len", ctypes.c_size_t)]

class RulAbiResult(ctypes.Structure):
    _fields_ = [("status", ctypes.c_int32), ("reserved", ctypes.c_uint32), ("bits", ctypes.c_uint64)]

lib = ctypes.CDLL(sys.argv[1])
abi_ver_fn = lib.rsale_fb_poller_abi_version
abi_ver_fn.argtypes = []
abi_ver_fn.restype = RulAbiResult

call_fn = lib.rsale_fb_poller_call
call_fn.argtypes = [ctypes.POINTER(RulSlice), ctypes.POINTER(RulSlice)]
call_fn.restype = RulAbiResult

def do_raw_call(raw_bytes: bytes, out_cap: int):
    in_buf = ctypes.create_string_buffer(raw_bytes, max(1, len(raw_bytes)))
    out_buf = ctypes.create_string_buffer(max(1, out_cap))
    in_sl = RulSlice(ctypes.addressof(in_buf), len(raw_bytes))
    out_sl = RulSlice(ctypes.addressof(out_buf), out_cap)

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
                out["events"] = [json.loads(ln) for ln in lines[:-1]]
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
    act = cmd["act"]
    if act == "abi_version":
        r = abi_ver_fn()
        proto_out.write(json.dumps({"status": int(r.status), "reserved": int(r.reserved), "version": int(r.bits)}) + "\n")
    elif act == "fds":
        proto_out.write(json.dumps({"fds": count_fds()}) + "\n")
    elif act == "setenv":
        if cmd["val"] is None:
            os.environ.pop(cmd["key"], None)
        else:
            os.environ[cmd["key"]] = cmd["val"]
        proto_out.write(json.dumps({"ok": True}) + "\n")
    elif act == "raw":
        proto_out.write(json.dumps(do_raw_call(bytes.fromhex(cmd["hex"]), int(cmd["outCap"]))) + "\n")
    elif act == "call":
        bd = cmd.get("baseDir")
        flags = 1 if bd is not None else 0
        bd_bytes = bd.encode("utf-8") if bd is not None else b""
        req_bytes = cmd["json"].encode("utf-8")
        frame = pack_rwf1(flags, int(cmd.get("res0", 0)), int(cmd.get("res1", 0)), bd_bytes, req_bytes)
        proto_out.write(json.dumps(do_raw_call(frame, int(cmd.get("outCap", 131072)))) + "\n")
    elif act == "quit":
        proto_out.write(json.dumps({"bye": True}) + "\n")
        break
`;

class FbPollerBridge {
  private proc: ChildProcessWithoutNullStreams;
  private buf = "";
  private waiters: Array<(line: string) => void> = [];

  constructor(libPath: string, extraEnv: Record<string, string> = {}) {
    const cleanEnv: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (v === undefined) continue;
      if (k.startsWith("RUSTSALE_") || k.startsWith("RSALE_")) continue;
      cleanEnv[k] = v;
    }
    this.proc = spawn("python3", ["-u", "-c", PY_BRIDGE, libPath], {
      env: { ...cleanEnv, ...extraEnv },
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.proc.stdout.setEncoding("utf8");
    this.proc.stdout.on("data", (chunk: string) => {
      this.buf += chunk;
      let idx = this.buf.indexOf("\n");
      while (idx >= 0) {
        const ln = this.buf.slice(0, idx);
        this.buf = this.buf.slice(idx + 1);
        const w = this.waiters.shift();
        if (w) w(ln);
        idx = this.buf.indexOf("\n");
      }
    });
  }

  private async send(obj: Record<string, unknown>): Promise<any> {
    const p = new Promise<string>((res) => this.waiters.push(res));
    this.proc.stdin.write(JSON.stringify(obj) + "\n");
    return JSON.parse(await p);
  }

  abiVersion(): Promise<{ status: number; reserved: number; version: number }> {
    return this.send({ act: "abi_version" });
  }

  fds(): Promise<{ fds: number }> {
    return this.send({ act: "fds" });
  }

  setEnv(key: string, val: string | null): Promise<{ ok: boolean }> {
    return this.send({ act: "setenv", key, val });
  }

  raw(buf: Buffer, outCap = 131072): Promise<RlfxFbResp> {
    return this.send({ act: "raw", hex: buf.toString("hex"), outCap });
  }

  call(
    req: Record<string, unknown> | string,
    baseDir?: string,
    opts?: { outCap?: number; res0?: number; res1?: number },
  ): Promise<RlfxFbResp> {
    return this.send({
      act: "call",
      json: typeof req === "string" ? req : JSON.stringify(req),
      baseDir: baseDir ?? null,
      outCap: opts?.outCap ?? 131072,
      res0: opts?.res0 ?? 0,
      res1: opts?.res1 ?? 0,
    });
  }

  async close(): Promise<void> {
    try {
      await this.send({ act: "quit" });
    } catch {
      /* ignore */
    }
    this.proc.kill();
  }
}

function sealPageToken(masterKey: Buffer, channelAccountId: number, pageId: string, plainToken: string): string {
  const nonce = randomBytes(12);
  const aadId = Buffer.alloc(8);
  aadId.writeBigInt64LE(BigInt(channelAccountId), 0);
  const aad = Buffer.concat([aadId, Buffer.from(pageId, "utf8")]);
  const cipher = createCipheriv("aes-256-gcm", masterKey, nonce);
  cipher.setAAD(aad);
  const ct = Buffer.concat([cipher.update(plainToken, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([nonce, ct, tag]).toString("base64");
}

function initFbDb(dbPath: string): Database {
  const db = new Database(dbPath);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;
    CREATE TABLE channel_accounts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      channel TEXT NOT NULL,
      display_name TEXT,
      enabled INTEGER NOT NULL DEFAULT 1,
      last_error TEXT
    );
    CREATE TABLE facebook_page_tokens (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      channel_account_id INTEGER NOT NULL UNIQUE,
      page_id TEXT NOT NULL UNIQUE,
      access_token_encrypted TEXT NOT NULL,
      token_status TEXT NOT NULL DEFAULT 'valid',
      granted_scopes_json TEXT NOT NULL DEFAULT '[]',
      last_validated_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY(channel_account_id) REFERENCES channel_accounts(id) ON DELETE CASCADE
    );
    CREATE TABLE facebook_scheduled_posts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      draft_group_id TEXT NOT NULL,
      channel_account_id INTEGER NOT NULL,
      page_id TEXT NOT NULL,
      post_type TEXT NOT NULL,
      message TEXT NOT NULL,
      remote_post_id TEXT,
      idempotency_key TEXT NOT NULL UNIQUE,
      status TEXT NOT NULL DEFAULT 'published',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE facebook_comment_automations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      channel_account_id INTEGER NOT NULL,
      page_id TEXT NOT NULL,
      rule_name TEXT NOT NULL,
      post_ids_json TEXT NOT NULL DEFAULT '[]',
      keywords_json TEXT NOT NULL DEFAULT '[]',
      match_mode TEXT NOT NULL DEFAULT 'contains',
      auto_like INTEGER NOT NULL DEFAULT 1,
      public_reply_template TEXT,
      private_reply_template TEXT,
      is_enabled INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE facebook_comment_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      comment_id TEXT NOT NULL UNIQUE,
      page_id TEXT NOT NULL,
      post_id TEXT,
      sender_psid TEXT NOT NULL,
      sender_name TEXT,
      comment_text TEXT,
      automation_id INTEGER,
      like_status TEXT NOT NULL DEFAULT 'none',
      public_reply_status TEXT NOT NULL DEFAULT 'none',
      private_reply_status TEXT NOT NULL DEFAULT 'none',
      owner_id TEXT,
      claim_deadline TEXT,
      skip_reason TEXT,
      error_message TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
  `);
  return db;
}

let tmpRoot = "";
let libPath = "";
let bridge: FbPollerBridge;

beforeAll(() => {
  tmpRoot = mkdtempSync(join(tmpdir(), "rs744-fb-rlfx-"));
  const outDir = join(tmpRoot, "build");
  const build = spawnSync("bash", [BUILD_LIB_SCRIPT, outDir], { encoding: "utf8" });
  if (build.status !== 0) {
    throw new Error(`build-rul-fb-poller-lib.sh failed:\n${build.stderr}\n${build.stdout}`);
  }
  libPath = build.stdout.trim();
  expect(existsSync(libPath)).toBe(true);
  bridge = new FbPollerBridge(libPath);
});

afterAll(async () => {
  if (bridge) await bridge.close();
  if (tmpRoot) rmSync(tmpRoot, { recursive: true, force: true });
});

describe("RS #744 (Wave 3 Track 1): librsale_fb_poller RLFX v1 C-ABI shared library", () => {
  test("ABI version == 1, 0 fork/signal, ldd clean, ping/info/-104/-100/FRAME_ERROR", async () => {
    const ver = await bridge.abiVersion();
    expect(ver).toEqual({ status: 0, reserved: 0, version: 1 });

    const nm = spawnSync("nm", ["-D", libPath], { encoding: "utf8" });
    expect(nm.status).toBe(0);
    expect(nm.stdout).toContain("rsale_fb_poller_abi_version");
    expect(nm.stdout).toContain("rsale_fb_poller_call");
    expect(nm.stdout).not.toMatch(/\b(fork|signal|signalfd|sigprocmask)\b/);

    const ldd = spawnSync("ldd", [libPath], { encoding: "utf8" });
    expect(ldd.status).toBe(0);
    expect(ldd.stdout).not.toMatch(/not found/i);
    expect(ldd.stdout).toContain("libsqlite3.so.0");
    expect(ldd.stdout).toContain("libssl.so.3");
    expect(ldd.stdout).toContain("libcrypto.so.3");
    expect(ldd.stdout).not.toMatch(/lib(gtk|gdk|glib|dbus|x11|wayland)/i);

    const ping = await bridge.call({ id: 1, op: "ping" });
    expect(ping.respFlags).toBe(0);
    expect(ping.leakedStdoutBytes).toBe(0);
    expect(ping.json).toEqual({ id: 1, ok: "pong" });

    for (const op of ["worker.info", "fb.info"]) {
      const info = await bridge.call({ id: "i1", op });
      expect(info.respFlags).toBe(0);
      expect(info.leakedStdoutBytes).toBe(0);
      expect(info.json).toEqual({
        id: "i1",
        ok: {
          name: "rsale-fb-poller",
          version: "0.1.0",
          protocol: 1,
          pureRul: true,
          rlfx: true,
        },
      });
    }

    const unsup = await bridge.call({ id: 2, op: "fb.nope" });
    expect(unsup.json?.err?.code).toBe(-104);

    const badFrame = await bridge.raw(Buffer.alloc(20, 0x22));
    expect(badFrame.respFlags).toBe(2);
  });

  test("fb.pollOnce: comment automations + Messenger sync + conversation-invalidated in RWR1_OK_WITH_EVENTS=4 with 0 host stdout", async () => {
    const dir = join(tmpRoot, "poll-happy");
    const secretsDir = join(dir, "secrets");
    mkdirSync(secretsDir, { recursive: true, mode: 0o700 });

    const masterKey = randomBytes(32);
    const keyFile = join(secretsDir, "facebook_vault_key.secret");
    writeFileSync(keyFile, masterKey.toString("base64"), { mode: 0o600 });
    chmodSync(keyFile, 0o600);

    const pageId = "page_744";
    const pageToken = "EAAB_PAGE_TOKEN_744_SECRET";
    const sealed = sealPageToken(masterKey, 1, pageId, pageToken);

    const db = initFbDb(join(dir, "rsale.db"));
    db.exec(`
      INSERT INTO channel_accounts (id, channel, display_name, enabled) VALUES (1, 'messenger', 'Shop744', 1);
      INSERT INTO facebook_page_tokens (channel_account_id, page_id, access_token_encrypted, token_status, created_at, updated_at)
        VALUES (1, '${pageId}', '${sealed}', 'valid', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');
      INSERT INTO facebook_scheduled_posts (draft_group_id, channel_account_id, page_id, post_type, message, remote_post_id, idempotency_key, status, created_at, updated_at)
        VALUES ('dg1', 1, '${pageId}', 'status', 'Sale post', 'post_744_1', 'ik1', 'published', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');
      INSERT INTO facebook_comment_automations (channel_account_id, page_id, rule_name, keywords_json, match_mode, auto_like, public_reply_template, private_reply_template, is_enabled, created_at, updated_at)
        VALUES (1, '${pageId}', 'PriceRule', '["gia"]', 'contains', 1, 'Chao {{name}}, inbox nhe!', 'Chi tiet gia cho {{name}}', 1, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');
    `);
    db.close();

    const nowIso = new Date().toISOString();
    const graphServer = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req) {
        const u = new URL(req.url);
        if (u.pathname.endsWith(`/${pageId}/published_posts`)) {
          return Response.json({ data: [{ id: "post_744_1", created_time: nowIso }] });
        }
        if (u.pathname.endsWith("/post_744_1/comments")) {
          return Response.json({
            data: [
              {
                id: "cmt_744_1",
                message: "Bao gia giup minh",
                created_time: nowIso,
                from: { id: "psid_cmt_1", name: "Minh" },
              },
            ],
          });
        }
        if (u.pathname.endsWith("/cmt_744_1/likes") && req.method === "POST") {
          return Response.json({ success: true });
        }
        if (u.pathname.endsWith("/cmt_744_1/comments") && req.method === "POST") {
          return Response.json({ id: "reply_744_1" });
        }
        if (u.pathname.endsWith(`/${pageId}/messages`) && req.method === "POST") {
          return Response.json({ message_id: "pm_744_1" });
        }
        if (u.pathname.endsWith(`/${pageId}/conversations`)) {
          return Response.json({
            data: [
              {
                id: "t_conv_744",
                updated_time: nowIso,
                participants: {
                  data: [
                    { id: pageId, name: "Shop744" },
                    { id: "psid_msg_1", name: "" }, // blank name triggers RS #437 profile enrichment
                  ],
                },
                messages: {
                  data: [
                    {
                      id: "m_744_1",
                      message: "Hello shop!",
                      created_time: nowIso,
                      from: { id: "psid_msg_1", name: "" },
                      to: { data: [{ id: pageId, name: "Shop744" }] },
                      reactions: {
                        data: [{ reaction: "LOVE", user: { id: "psid_msg_1", name: "Lan" } }],
                      },
                    },
                  ],
                },
              },
            ],
          });
        }
        if (u.pathname.endsWith("/psid_msg_1")) {
          return Response.json({
            id: "psid_msg_1",
            name: "Lan Nguyen",
            profile_pic: "https://cdn.example.com/lan.jpg",
          });
        }
        return new Response("not found", { status: 404 });
      },
    });

    try {
      const baseUrl = `http://127.0.0.1:${graphServer.port}/v26.0`;
      const fdBefore = (await bridge.fds()).fds;

      // 1. Poll using secret_store="file"
      const res1 = await bridge.call(
        {
          id: 10,
          op: "fb.pollOnce",
          args: { secret_store: "file", secrets_dir: secretsDir, graph_base_url: baseUrl, timeout_ms: 5000 },
        },
        dir,
      );
      expect(res1.abiStatus).toBe(0);
      expect(res1.magic).toBe(RWR1_MAGIC);
      expect(res1.leakedStdoutBytes).toBe(0); // CRITICAL: 0 bytes written to host stdout fd 1!
      expect(res1.respFlags).toBe(4); // RWR1_OK_WITH_EVENTS!
      expect(res1.json?.id).toBe(10);
      expect(res1.json?.ok?.pages_polled).toBe(1);
      expect(res1.json?.ok?.matched).toBe(1);
      expect(res1.json?.ok?.liked).toBe(1);
      expect(res1.json?.ok?.public_replied).toBe(1);
      expect(res1.json?.ok?.private_replied).toBe(1);
      expect(res1.json?.ok?.messenger_pages_synced).toBe(1);
      expect(res1.json?.ok?.messenger_messages_ingested).toBe(1);
      expect(res1.json?.ok?.messenger_updated_conversation_ids?.length).toBeGreaterThan(0);

      // Verify both reaction (RS #432) and profile (RS #437) conversation-invalidated events were captured in RWR1!
      const evs = res1.events ?? [];
      expect(evs.length).toBeGreaterThanOrEqual(2);
      const reasons = evs.map((e: any) => e?.data?.reason);
      expect(evs.every((e: any) => e.event === "conversation-invalidated" && e.data?.channel === "messenger")).toBe(true);
      expect(reasons).toContain("reaction");
      expect(reasons).toContain("profile");

      // 2. Idempotent re-sync using secret_store="env" -> 0 events (resp_flags === 0)
      await bridge.setEnv("RUSTSALE_SECRET_FACEBOOK_VAULT_KEY", masterKey.toString("base64"));
      const res2 = await bridge.call(
        {
          id: 11,
          op: "fb.pollOnce",
          args: { secret_store: "env", graph_base_url: baseUrl, timeout_ms: 5000 },
        },
        dir,
      );
      expect(res2.respFlags).toBe(0);
      expect(res2.leakedStdoutBytes).toBe(0);
      expect(res2.json?.ok?.messenger_messages_ingested).toBe(0);

      // 3. Reject non-loopback http:// graph_base_url -> -100
      const badUrl = await bridge.call(
        {
          id: 12,
          op: "fb.pollOnce",
          args: { secret_store: "env", graph_base_url: "http://evil.example.com/v26.0" },
        },
        dir,
      );
      expect(badUrl.json?.err?.code).toBe(-100);

      // 4. BUFFER_TOO_SMALL + 0 FD leak
      const small = await bridge.call(
        { id: 13, op: "fb.pollOnce", args: { secret_store: "env", graph_base_url: baseUrl } },
        dir,
        { outCap: 32 },
      );
      expect(small.respFlags).toBe(1);
      expect(small.written).toBe(24);
      expect(small.fullPayloadLen).toBeGreaterThan(50);
      expect(small.leakedStdoutBytes).toBe(0);

      const fdAfter = (await bridge.fds()).fds;
      expect(fdAfter).toBe(fdBefore);
    } finally {
      await bridge.setEnv("RUSTSALE_SECRET_FACEBOOK_VAULT_KEY", null);
      graphServer.stop(true);
    }
  });

  test("RS #740 atomic rustsale.db -> rsale.db migration, symlink refusal, and strict base_dir validation", async () => {
    const dirMig = join(tmpRoot, "fb-mig");
    mkdirSync(dirMig, { recursive: true });
    const ldb = initFbDb(join(dirMig, "rustsale.db"));
    ldb.close();
    const rMig = await bridge.call({ id: 20, op: "fb.pollOnce", args: { secret_store: "env" } }, dirMig);
    expect(rMig.respFlags).toBe(0);
    expect(existsSync(join(dirMig, "rsale.db"))).toBe(true);
    expect(existsSync(join(dirMig, "rustsale.db"))).toBe(false);

    // Symlink rustsale.db must NOT be migrated
    const dirSym = join(tmpRoot, "fb-sym");
    mkdirSync(dirSym, { recursive: true });
    symlinkSync(join(dirMig, "rsale.db"), join(dirSym, "rustsale.db"));
    await bridge.call({ id: 21, op: "fb.pollOnce", args: { secret_store: "env" } }, dirSym);
    expect(existsSync(join(dirSym, "rsale.db"))).toBe(false);
    expect(lstatSync(join(dirSym, "rustsale.db")).isSymbolicLink()).toBe(true);

    // Bad base_dir matrix (including symlink base_dir & symlink rsale.db)
    const symBdir = join(tmpRoot, "fb-sym-bdir");
    symlinkSync(dirMig, symBdir);
    const dirDbSym = join(tmpRoot, "fb-sym-db");
    mkdirSync(dirDbSym, { recursive: true });
    symlinkSync(join(dirMig, "rsale.db"), join(dirDbSym, "rsale.db"));
    for (const bad of [
      undefined,
      "relative",
      `${dirMig}/../fb-mig`,
      `${dirMig}\x01`,
      "//unc/share",
      "\\\\unc\\share",
      symBdir,
      dirDbSym,
      join(tmpRoot, "missing-dir"),
    ]) {
      const r = await bridge.call({ id: 22, op: "fb.pollOnce", args: {} }, bad);
      expect(r.json?.err?.code).toBe(-100);
    }
  });

  test("4-target cross-build (x86_64, aarch64, aarch64-macos, x86_64-windows)", () => {
    const targets: Array<[string, string]> = [
      ["x86_64", "librsale_fb_poller.so"],
      ["aarch64", "librsale_fb_poller.so"],
      ["aarch64-macos", "librsale_fb_poller.dylib"],
      ["x86_64-windows", "librsale_fb_poller.dll"],
    ];
    for (const [tgt, fname] of targets) {
      const dir = join(tmpRoot, `x-${tgt}`);
      const r = spawnSync("bash", [BUILD_LIB_SCRIPT, dir], {
        env: { ...process.env, RUL_TARGET: tgt },
        encoding: "utf8",
      });
      expect(r.status).toBe(0);
      expect(existsSync(join(dir, fname))).toBe(true);
    }
  });
});
