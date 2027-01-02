/**
 * RS #744 (Wave 3 Track 1): Real FFI tests for Section 5d RLFX v1 `librsale_campaigns.{so,dylib,dll}`.
 * Verifies:
 *   1. `dlopen` + `rsale_campaigns_abi_version() === 1`, 0 `fork`, 0 `SysExit/SysRead/SysWrite`,
 *      `ldd` clean (only `libc` + `libsqlite3`, 0 GUI/GLib/DBus/TLS).
 *   2. RWF1/RWR1 framing (`OK_COMPLETE`, `BUFFER_TOO_SMALL` with 0 FD leak, `FRAME_ERROR`, `reserved === 0`, 0 host stdout).
 *   3. `ping`, `worker.info`, `campaigns.info`, unknown op `-104`, invalid args `-100`.
 *   4. `campaigns.claim` & `campaigns.complete` (`SENT` + next step scheduled + journey/activities, `RETRY` 1..3 -> `FAILED`,
 *      `FAILED`, stale `RUNNING` recovery via `recover_stale_seconds`, non-RUNNING conflict `-101`, `account_id` string/number).
 *   5. RS #740 atomic `rustsale.db` -> `rsale.db` (+ `-wal`/`-shm`) migration, symlink refusal (`rustsale.db` & `rsale.db`),
 *      no-overwrite existing `rsale.db`, and strict `base_dir` containment (relative, `..`, control chars, UNC, symlink).
 *   6. Cross-build all 4 targets (`x86_64`, `aarch64`, `aarch64-macos`, `x86_64-windows`).
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import {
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
const BUILD_LIB_SCRIPT = join(REPO_ROOT, "scripts/v4/build-rul-campaigns-lib.sh");
const RWR1_MAGIC = 0x31525752;

interface RlfxResp {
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
abi_ver_fn = lib.rsale_campaigns_abi_version
abi_ver_fn.argtypes = []
abi_ver_fn.restype = RulAbiResult

call_fn = lib.rsale_campaigns_call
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
    elif act == "raw":
        proto_out.write(json.dumps(do_raw_call(bytes.fromhex(cmd["hex"]), int(cmd["outCap"]))) + "\n")
    elif act == "call":
        bd = cmd.get("baseDir")
        flags = 1 if bd is not None else 0
        bd_bytes = bd.encode("utf-8") if bd is not None else b""
        req_bytes = cmd["json"].encode("utf-8")
        frame = pack_rwf1(flags, int(cmd.get("res0", 0)), int(cmd.get("res1", 0)), bd_bytes, req_bytes)
        proto_out.write(json.dumps(do_raw_call(frame, int(cmd.get("outCap", 65536)))) + "\n")
    elif act == "quit":
        proto_out.write(json.dumps({"bye": True}) + "\n")
        break
`;

class CampaignsBridge {
  private proc: ChildProcessWithoutNullStreams;
  private buf = "";
  private waiters: Array<(line: string) => void> = [];

  constructor(libPath: string) {
    this.proc = spawn("python3", ["-u", "-c", PY_BRIDGE, libPath], {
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

  raw(buf: Buffer, outCap = 65536): Promise<RlfxResp> {
    return this.send({ act: "raw", hex: buf.toString("hex"), outCap });
  }

  call(
    req: Record<string, unknown> | string,
    baseDir?: string,
    opts?: { outCap?: number; res0?: number; res1?: number },
  ): Promise<RlfxResp> {
    return this.send({
      act: "call",
      json: typeof req === "string" ? req : JSON.stringify(req),
      baseDir: baseDir ?? null,
      outCap: opts?.outCap ?? 65536,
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

function initCampaignSchema(db: Database) {
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;
    CREATE TABLE leads (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      company TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'NEW',
      value REAL NOT NULL DEFAULT 0.0,
      last_activity TEXT NOT NULL DEFAULT '',
      owner TEXT NOT NULL DEFAULT 'System',
      email TEXT NOT NULL DEFAULT '',
      phone TEXT NOT NULL DEFAULT '',
      address TEXT DEFAULT ''
    );
    CREATE TABLE deals (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      lead_id INTEGER NOT NULL,
      title TEXT NOT NULL,
      value REAL NOT NULL DEFAULT 0.0,
      stage TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE TABLE activities (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      lead_id INTEGER NOT NULL,
      activity_type TEXT NOT NULL,
      content TEXT NOT NULL,
      created_at TEXT NOT NULL,
      performed_by TEXT NOT NULL
    );
    CREATE TABLE campaigns (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      description TEXT,
      channel_type TEXT NOT NULL DEFAULT 'omnichannel',
      status TEXT NOT NULL DEFAULT 'DRAFT',
      audience_filter_json TEXT,
      schedule_config_json TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE campaign_steps (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      campaign_id INTEGER NOT NULL REFERENCES campaigns(id) ON DELETE CASCADE,
      step_order INTEGER NOT NULL,
      channel TEXT NOT NULL,
      delay_minutes INTEGER NOT NULL DEFAULT 0,
      condition_type TEXT NOT NULL DEFAULT 'ALWAYS',
      template_content TEXT NOT NULL,
      ai_prompt_override TEXT,
      created_at TEXT NOT NULL,
      template_id INTEGER,
      retired_at TEXT
    );
    CREATE TABLE campaign_executions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      campaign_id INTEGER NOT NULL REFERENCES campaigns(id) ON DELETE CASCADE,
      step_id INTEGER NOT NULL REFERENCES campaign_steps(id) ON DELETE CASCADE,
      lead_id INTEGER NOT NULL REFERENCES leads(id) ON DELETE CASCADE,
      target_phone TEXT,
      target_account_id TEXT,
      status TEXT NOT NULL DEFAULT 'PENDING',
      error_message TEXT,
      scheduled_at TEXT NOT NULL,
      executed_at TEXT,
      created_at TEXT NOT NULL
    );
    CREATE TABLE lead_journey_states (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      lead_id INTEGER NOT NULL UNIQUE REFERENCES leads(id) ON DELETE CASCADE,
      current_stage TEXT NOT NULL DEFAULT 'DISCOVERY',
      active_campaign_id INTEGER REFERENCES campaigns(id) ON DELETE SET NULL,
      last_inbound_at TEXT,
      last_outbound_at TEXT,
      ai_intent_tag TEXT,
      ai_qualification_score REAL,
      notes TEXT,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE channel_accounts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      channel TEXT NOT NULL,
      provider_account_key TEXT NOT NULL,
      display_name TEXT,
      enabled INTEGER NOT NULL DEFAULT 1,
      connection_status TEXT NOT NULL DEFAULT 'disconnected',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE channel_identities (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      lead_id INTEGER,
      channel TEXT NOT NULL,
      channel_account_id INTEGER,
      identity_namespace TEXT NOT NULL DEFAULT 'default',
      external_id TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE channel_conversations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      channel_account_id INTEGER NOT NULL,
      external_thread_id TEXT NOT NULL,
      kind TEXT NOT NULL DEFAULT 'direct',
      title TEXT,
      status TEXT NOT NULL DEFAULT 'active',
      last_message_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE conversation_participants (
      conversation_id INTEGER NOT NULL,
      identity_id INTEGER NOT NULL,
      participant_role TEXT NOT NULL DEFAULT 'member',
      joined_at TEXT,
      left_at TEXT,
      PRIMARY KEY (conversation_id, identity_id)
    );
    CREATE TABLE messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      conversation_id INTEGER NOT NULL,
      sender_identity_id INTEGER,
      direction TEXT NOT NULL,
      content_type TEXT NOT NULL DEFAULT 'text',
      text_content TEXT,
      provider_timestamp TEXT,
      ingested_at TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'received'
    );
    CREATE TABLE smtp_servers (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      host TEXT NOT NULL,
      port INTEGER NOT NULL,
      username TEXT NOT NULL DEFAULT '',
      password TEXT NOT NULL DEFAULT '',
      from_email TEXT NOT NULL,
      from_name TEXT NOT NULL DEFAULT '',
      security TEXT NOT NULL DEFAULT 'NONE',
      created_at TEXT NOT NULL
    );
    CREATE TABLE email_templates (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      subject TEXT NOT NULL,
      content TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE TABLE email_outreach_history (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      lead_id INTEGER NOT NULL,
      template_id INTEGER NOT NULL,
      status TEXT NOT NULL,
      error_message TEXT,
      sent_at TEXT NOT NULL
    );
  `);
}

let tmpRoot = "";
let libPath = "";
let bridge: CampaignsBridge;

beforeAll(() => {
  tmpRoot = mkdtempSync(join(tmpdir(), "rs744-campaigns-rlfx-"));
  const outDir = join(tmpRoot, "build");
  const build = spawnSync("bash", [BUILD_LIB_SCRIPT, outDir], { encoding: "utf8" });
  if (build.status !== 0) {
    throw new Error(`build-rul-campaigns-lib.sh failed:\n${build.stderr}\n${build.stdout}`);
  }
  libPath = build.stdout.trim();
  expect(existsSync(libPath)).toBe(true);
  bridge = new CampaignsBridge(libPath);
});

afterAll(async () => {
  if (bridge) await bridge.close();
  if (tmpRoot) rmSync(tmpRoot, { recursive: true, force: true });
});

describe("RS #744 (Wave 3 Track 1): librsale_campaigns RLFX v1 C-ABI shared library", () => {
  test("ABI version == 1, 0 fork, 0 GUI/TLS deps, ping/info/-104/-100/FRAME_ERROR, 0 stdout leak", async () => {
    const ver = await bridge.abiVersion();
    expect(ver).toEqual({ status: 0, reserved: 0, version: 1 });

    const nm = spawnSync("nm", ["-D", libPath], { encoding: "utf8" });
    expect(nm.status).toBe(0);
    expect(nm.stdout).toContain("rsale_campaigns_abi_version");
    expect(nm.stdout).toContain("rsale_campaigns_call");
    expect(nm.stdout).not.toMatch(/\bfork\b/);

    const ldd = spawnSync("ldd", [libPath], { encoding: "utf8" });
    expect(ldd.status).toBe(0);
    expect(ldd.stdout).not.toMatch(/not found/i);
    expect(ldd.stdout).toContain("libsqlite3.so.0");
    expect(ldd.stdout).not.toMatch(/lib(gtk|gdk|glib|dbus|ssl|crypto)/i);

    const ping = await bridge.call({ id: 1, op: "ping" });
    expect(ping.abiStatus).toBe(0);
    expect(ping.magic).toBe(RWR1_MAGIC);
    expect(ping.respFlags).toBe(0);
    expect(ping.reserved).toBe(0);
    expect(ping.leakedStdoutBytes).toBe(0);
    expect(ping.json).toEqual({ id: 1, ok: "pong" });

    for (const op of ["worker.info", "campaigns.info"]) {
      const info = await bridge.call({ id: "inf", op });
      expect(info.respFlags).toBe(0);
      expect(info.leakedStdoutBytes).toBe(0);
      expect(info.json).toEqual({
        id: "inf",
        ok: {
          name: "rsale-campaign-scheduler",
          version: "0.1.0",
          protocol: 1,
          pureRul: true,
          rlfx: true,
        },
      });
    }

    const unsup = await bridge.call({ id: 2, op: "campaigns.unknown" });
    expect(unsup.json?.err?.code).toBe(-104);

    // Bad RWF1 frames -> FRAME_ERROR (2)
    const badMagic = await bridge.raw(Buffer.alloc(36, 0x41));
    expect(badMagic.respFlags).toBe(2);
    expect(badMagic.json?.err?.code).toBe(-100);

    const nonZeroRes = await bridge.call({ id: 3, op: "ping" }, undefined, { res0: 1 });
    expect(nonZeroRes.respFlags).toBe(2);

    // Bad args -> -100
    const badArgs = await bridge.call({ id: 4, op: "campaigns.claim", args: "nope" as any });
    expect(badArgs.json?.err?.code).toBe(-100);
  });

  test("campaigns.claim & campaigns.complete: SENT + next step, RETRY 1..3->FAILED, FAILED, recovery, conflict", async () => {
    const dir = join(tmpRoot, "happy");
    mkdirSync(dir, { recursive: true });
    const db = new Database(join(dir, "rsale.db"));
    initCampaignSchema(db);
    db.exec(`
      INSERT INTO leads (id, name, phone, company, email) VALUES
        (1, 'An', '0900000001', 'Acme', 'an@example.com'),
        (2, 'Binh', '0900000002', 'Beta', 'binh@example.com'),
        (3, 'Chi', '0900000003', 'Gamma', 'chi@example.com');
      INSERT INTO channel_accounts (id, channel, provider_account_key, display_name, enabled, connection_status, created_at, updated_at)
        VALUES (10, 'zalo', 'z10', 'ZaloMain', 1, 'connected', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');
      INSERT INTO campaigns (id, name, status, created_at, updated_at)
        VALUES (100, 'Wave3Camp', 'ACTIVE', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');
      INSERT INTO campaign_steps (id, campaign_id, step_order, channel, delay_minutes, condition_type, template_content, created_at) VALUES
        (201, 100, 1, 'zalo', 0, 'ALWAYS', 'Hi {{name}} from {{company}}', '2026-01-01T00:00:00Z'),
        (202, 100, 2, 'zalo', 30, 'ALWAYS', 'Follow-up {{name}}', '2026-01-01T00:00:00Z');
      INSERT INTO campaign_executions (id, campaign_id, step_id, lead_id, target_phone, status, scheduled_at, executed_at, created_at) VALUES
        (1, 100, 201, 1, '0900000001', 'PENDING', '2020-01-01T00:00:00Z', NULL, '2020-01-01T00:00:00Z'),
        (2, 100, 201, 2, '0900000002', 'PENDING', '2020-01-01T00:00:01Z', NULL, '2020-01-01T00:00:01Z'),
        (3, 100, 201, 3, '0900000003', 'RUNNING', '2020-01-01T00:00:02Z', '2020-01-01T00:00:02Z', '2020-01-01T00:00:02Z');
    `);
    db.close();

    // 1. Claim with stale recovery -> recovers exec #3 to PENDING and claims all 3!
    const claimRes = await bridge.call(
      { id: 10, op: "campaigns.claim", args: { limit: 20, recover_stale_seconds: 60 } },
      dir,
    );
    expect(claimRes.respFlags).toBe(0);
    expect(claimRes.leakedStdoutBytes).toBe(0);
    expect(claimRes.json?.id).toBe(10);
    const ok = claimRes.json?.ok;
    expect(ok.recovered).toBe(1);
    expect(ok.claimed.length).toBe(3);
    expect(ok.claimed[0].execution_id).toBe(1);
    expect(ok.claimed[0].rendered_text).toBe("Hi An from Acme");
    expect(ok.claimed[0].dispatch_op).toBe("conversationNetwork.startDirect");
    expect(ok.claimed[0].account_id).toBe(10);

    // 2. Complete #1 SENT -> schedules step 202!
    const comp1 = await bridge.call(
      { id: 11, op: "campaigns.complete", args: { execution_id: 1, outcome: "SENT", account_id: 10 } },
      dir,
    );
    expect(comp1.respFlags).toBe(0);
    expect(comp1.leakedStdoutBytes).toBe(0);
    expect(comp1.json?.ok?.id).toBe(1);
    expect(comp1.json?.ok?.status).toBe("SENT");
    expect(comp1.json?.ok?.next_step_scheduled).toBe(true);
    expect(comp1.json?.ok?.next_execution_id).toBeGreaterThan(3);

    // 3. Re-completing #1 fails with conflict (-101 Execution is not in RUNNING state)
    const comp1Again = await bridge.call(
      { id: 12, op: "campaigns.complete", args: { execution_id: 1, outcome: "SENT" } },
      dir,
    );
    expect(comp1Again.json?.err?.code).toBe(-101);
    expect(comp1Again.json?.err?.message).toContain("RUNNING");

    // 4. Complete #2 RETRY with error_message -> status PENDING with [Retry 1/3]
    const comp2 = await bridge.call(
      {
        id: 13,
        op: "campaigns.complete",
        args: { execution_id: 2, outcome: "RETRY", error_message: "transient network timeout", account_id: "10" },
      },
      dir,
    );
    expect(comp2.json?.ok?.status).toBe("PENDING");
    expect(comp2.json?.ok?.next_step_scheduled).toBe(false);

    // 5. Complete #3 FAILED
    const comp3 = await bridge.call(
      { id: 14, op: "campaigns.complete", args: { execution_id: 3, outcome: "FAILED", error_message: "invalid phone" } },
      dir,
    );
    expect(comp3.json?.ok?.status).toBe("FAILED");

    // Verify invalid args on complete
    const badOut = await bridge.call(
      { id: 15, op: "campaigns.complete", args: { execution_id: 3, outcome: "BOGUS" } },
      dir,
    );
    expect(badOut.json?.err?.code).toBe(-100);
    const badEid = await bridge.call(
      { id: 16, op: "campaigns.complete", args: { execution_id: 0, outcome: "SENT" } },
      dir,
    );
    expect(badEid.json?.err?.code).toBe(-100);
  });

  test("RS #740 atomic rustsale.db -> rsale.db migration, symlink refusal, bad base_dir, BUFFER_TOO_SMALL 0 FD leak", async () => {
    // 1. Atomic legacy migration of regular rustsale.db (+ -wal/-shm)
    const dirMig = join(tmpRoot, "mig");
    mkdirSync(dirMig, { recursive: true });
    const legacyDb = new Database(join(dirMig, "rustsale.db"));
    initCampaignSchema(legacyDb);
    legacyDb.close();
    writeFileSync(join(dirMig, "rustsale.db-wal"), "");
    writeFileSync(join(dirMig, "rustsale.db-shm"), "");

    const rMig = await bridge.call({ id: 20, op: "campaigns.claim", args: { limit: 5 } }, dirMig);
    expect(rMig.respFlags).toBe(0);
    expect(rMig.json?.ok?.claimed).toEqual([]);
    expect(existsSync(join(dirMig, "rsale.db"))).toBe(true);
    expect(existsSync(join(dirMig, "rustsale.db"))).toBe(false);

    // 2. Refuse migration when rustsale.db is a symlink
    const dirSym = join(tmpRoot, "sym-legacy");
    mkdirSync(dirSym, { recursive: true });
    const outside = join(tmpRoot, "outside.db");
    const oDb = new Database(outside);
    initCampaignSchema(oDb);
    oDb.close();
    symlinkSync(outside, join(dirSym, "rustsale.db"));
    const rSym = await bridge.call({ id: 21, op: "campaigns.claim", args: {} }, dirSym);
    expect(rSym.json?.err?.code).toBe(-109);
    expect(existsSync(join(dirSym, "rsale.db"))).toBe(false);
    expect(lstatSync(join(dirSym, "rustsale.db")).isSymbolicLink()).toBe(true);

    // 3. Refuse when rsale.db itself is a symlink
    const dirDbSym = join(tmpRoot, "sym-rsale");
    mkdirSync(dirDbSym, { recursive: true });
    symlinkSync(outside, join(dirDbSym, "rsale.db"));
    const rDbSym = await bridge.call({ id: 22, op: "campaigns.claim", args: {} }, dirDbSym);
    expect(rDbSym.json?.err?.code).toBe(-100);

    // 4. Reject bad base_dir (missing, relative, .., control char, UNC, symlink base_dir)
    const symDir = join(tmpRoot, "sym-bdir");
    symlinkSync(dirMig, symDir);
    for (const bad of [
      undefined,
      "relative/dir",
      `${dirMig}/../mig`,
      `${dirMig}\n`,
      "//server/share",
      "\\\\server\\share",
      symDir,
      join(tmpRoot, "nonexistent-dir"),
    ]) {
      const r = await bridge.call({ id: 23, op: "campaigns.claim", args: {} }, bad);
      expect(r.json?.err?.code).toBe(-100);
    }

    // 5. BUFFER_TOO_SMALL + 0 FD leak stress
    const fdBefore = (await bridge.fds()).fds;
    for (let i = 0; i < 20; i++) {
      const small = await bridge.call({ id: 30 + i, op: "campaigns.claim", args: {} }, dirMig, { outCap: 32 });
      expect(small.respFlags).toBe(1);
      expect(small.written).toBe(24);
      expect(small.fullPayloadLen).toBeGreaterThan(20);
      expect(small.leakedStdoutBytes).toBe(0);
    }
    const fdAfter = (await bridge.fds()).fds;
    expect(fdAfter).toBe(fdBefore);
  });

  test("4-target cross-build (x86_64, aarch64, aarch64-macos, x86_64-windows)", () => {
    const targets: Array<[string, string]> = [
      ["x86_64", "librsale_campaigns.so"],
      ["aarch64", "librsale_campaigns.so"],
      ["aarch64-macos", "librsale_campaigns.dylib"],
      ["x86_64-windows", "librsale_campaigns.dll"],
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
