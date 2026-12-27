/**
 * RS #569 (Track 1 / Wave 1): Multi-account test suite for `rsale-zalo-worker`.
 * Proves:
 *  1. CLI validation (--account-id, --login-only, --attempt-id, RSALE_DATA_DIR > RUSTSALE_DATA_DIR)
 *     + 2 parallel workers (--account-id 1 & --account-id 2) with isolated locks/zalo-1.lock & locks/zalo-2.lock (0600),
 *     duplicate --account-id 1 exits 75, legacy zalo-worker.lock untouched, non-existent --account-id stays idle.
 *  2. Parallel operation across 2 accounts: cross-account send rejected, inbound/outbound push events carry channelAccountId,
 *     isolated diagnostic logs logs/zalo-1.log & logs/zalo-2.log (0600) with acc=1 / acc=2 and 0 PII.
 *  3. --login-only --attempt-id <id> logs in acc #2 with 0 downtime on acc #1, emits zalo-login-success with
 *     channelAccountId/accountId/attemptId and exits 0; re-auth with same uid preserves id & conversation history;
 *     stdin EOF cleans up and exits 0.
 *  4. Real VmRSS from /proc/<pid>/status < 22 MiB per worker.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { openDb, openReadOnly } from "./zalo_test_db";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { spawnSync } from "node:child_process";

const REPO_ROOT = path.resolve(import.meta.dir, "../../..");
const BUILD_SCRIPT = path.join(REPO_ROOT, "scripts/v4/build-rul-zalo-worker.sh");
const LEGACY_SCHEMA_PATH = path.join(REPO_ROOT, "rul-core/db/legacy_schema.sql");
const SAMPLE_PNG_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

let tmpDir = "";
let workerBin = process.env.RSALE_ZALO_WORKER_BIN || process.env.RUSTSALE_ZALO_WORKER_BIN || "";

function readRssKb(pid: number): number {
  const txt = fs.readFileSync(`/proc/${pid}/status`, "utf8");
  const m = txt.match(/^VmRSS:\s+(\d+)\s+kB/m);
  return m ? Number(m[1]) : -1;
}

function deriveZcidEncryptKey(zcid: string, zcidExt: string): Buffer {
  const md5Hex = crypto.createHash("md5").update(zcidExt).digest("hex").toUpperCase();
  const evenMd5 = [...md5Hex].filter((_, idx) => idx % 2 === 0);
  const evenZcid = [...zcid].filter((_, idx) => idx % 2 === 0);
  const oddZcidRev = [...zcid].filter((_, idx) => idx % 2 === 1).reverse();
  const keyStr =
    evenMd5.slice(0, 8).join("") + evenZcid.slice(0, 12).join("") + oddZcidRev.slice(0, 12).join("");
  return Buffer.from(keyStr, "utf8");
}

function encryptAesZeroIvB64(key: Buffer, plainUtf8: string): string {
  const iv = Buffer.alloc(16, 0);
  const cipher = crypto.createCipheriv("aes-256-cbc", key, iv);
  return Buffer.concat([cipher.update(Buffer.from(plainUtf8, "utf8")), cipher.final()]).toString("base64");
}

function encodeZaloWsFrame(version: number, cmd: number, subCmd: number, payload: unknown): Buffer {
  const body = Buffer.from(JSON.stringify(payload), "utf8");
  const hdr = Buffer.alloc(4);
  hdr[0] = version & 0xff;
  hdr[1] = cmd & 0xff;
  hdr[2] = (cmd >> 8) & 0xff;
  hdr[3] = subCmd & 0xff;
  return Buffer.concat([hdr, body]);
}

function decodeZaloWsFrame(buf: Buffer): { version: number; cmd: number; subCmd: number; json: any } {
  return {
    version: buf[0]!,
    cmd: buf[1]! | (buf[2]! << 8),
    subCmd: buf[3]!,
    json: JSON.parse(buf.subarray(4).toString("utf8")),
  };
}

function makeWsEncryptedPayload(encryptType: number, keyBytes: Buffer, obj: unknown): { encrypt: number; data: string } {
  const plain = Buffer.from(JSON.stringify(obj), "utf8");
  const deflated = zlib.deflateSync(plain);
  const iv = crypto.randomBytes(16);
  const aad = crypto.randomBytes(16);
  const cipher = crypto.createCipheriv("aes-256-gcm", keyBytes, iv);
  cipher.setAAD(aad);
  const ct = Buffer.concat([cipher.update(encryptType === 2 ? deflated : plain), cipher.final()]);
  const tag = cipher.getAuthTag();
  return { encrypt: encryptType, data: encodeURIComponent(Buffer.concat([iv, aad, ct, tag]).toString("base64")) };
}

function initDb(dataDir: string): string {
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const dbPath = path.join(dataDir, "rustsale.db");
  const db = openDb(dbPath);
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec("PRAGMA foreign_keys = OFF;");
  for (const stmt of fs.readFileSync(LEGACY_SCHEMA_PATH, "utf8").split("-- @@").map((s) => s.trim()).filter(Boolean)) {
    db.exec(stmt);
  }
  db.exec(
    "CREATE TABLE IF NOT EXISTS zalo_sync_checkpoints (channel_account_id INTEGER NOT NULL, stream TEXT NOT NULL, last_action_id TEXT NOT NULL DEFAULT '', updated_at TEXT NOT NULL, PRIMARY KEY (channel_account_id, stream));",
  );
  db.close();
  fs.chmodSync(dbPath, 0o600);
  return dbPath;
}

function seedZaloAccount(dbPath: string, opts: { id: number; uid: string; imei: string; name: string; enabled?: number }) {
  const db = openDb(dbPath);
  db.exec("PRAGMA busy_timeout = 5000;");
  db.query(
    "INSERT INTO channel_accounts (id, channel, provider_account_key, display_name, enabled, connection_status, capabilities_json, created_at, updated_at, self_external_id) VALUES (?1, 'zalo', ?2, ?3, ?4, 'connected', '{}', '2026-12-22T00:00:00Z', '2026-12-22T00:00:00Z', ?2)",
  ).run(opts.id, opts.uid, opts.name, opts.enabled ?? 1);
  const cookies = JSON.stringify([{ name: "zpw_sek", value: `sek_${opts.uid}`, domain: "chat.zalo.me", path: "/" }]);
  db.query(
    "INSERT INTO zalo_sessions (imei, user_agent, cookies_json, language, display_name, auth_status, zalo_uid, channel_account_id) VALUES (?1, 'zca-rl-test/1.0', ?2, 'vi', ?3, 'valid', ?4, ?5)",
  ).run(opts.imei, cookies, opts.name, opts.uid, opts.id);
  db.close();
}

interface MockZalo {
  httpPort: number;
  wsOpens: () => number;
  wsCloses: () => number;
  pushInbound: (fromUid: string, msgId: string, content: string) => void;
  sentMessages: Array<{ url: string }>;
  stopAll: () => void;
}

function startMockZalo(uid: string, displayName: string): MockZalo {
  const cipherKeyBytes = crypto.randomBytes(32);
  const cipherKeyB64 = cipherKeyBytes.toString("base64");
  const secretKeyB64 = Buffer.from("0123456789abcdef0123456789abcdef", "utf8").toString("base64");
  let opens = 0;
  let closes = 0;
  const activeWs = new Set<any>();
  const sentMessages: Array<{ url: string }> = [];

  const wsServer = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req, srv) {
      if (srv.upgrade(req, { data: {} })) return;
      return new Response("ws", { status: 400 });
    },
    websocket: {
      open(ws) {
        opens++;
        activeWs.add(ws);
        ws.send(encodeZaloWsFrame(1, 1, 1, { key: cipherKeyB64 }));
      },
      close(ws) {
        closes++;
        activeWs.delete(ws);
      },
      message(ws, raw) {
        if (!(raw instanceof Uint8Array || Buffer.isBuffer(raw))) return;
        const f = decodeZaloWsFrame(Buffer.from(raw));
        if (f.cmd === 510) ws.send(encodeZaloWsFrame(1, 510, 1, makeWsEncryptedPayload(2, cipherKeyBytes, { data: { msgs: [] } })));
        else if (f.cmd === 511) ws.send(encodeZaloWsFrame(1, 511, 1, makeWsEncryptedPayload(2, cipherKeyBytes, { data: { groupMsgs: [] } })));
        else if (f.cmd === 610) ws.send(encodeZaloWsFrame(1, 610, 1, makeWsEncryptedPayload(2, cipherKeyBytes, { data: { reacts: [] } })));
        else if (f.cmd === 611) ws.send(encodeZaloWsFrame(1, 611, 1, makeWsEncryptedPayload(2, cipherKeyBytes, { data: { reactGroups: [] } })));
      },
    },
  });

  const httpServer = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req) {
      const u = new URL(req.url);
      if (u.pathname.includes("getLoginInfo")) {
        const key = deriveZcidEncryptKey(u.searchParams.get("zcid") ?? "", u.searchParams.get("zcid_ext") ?? "");
        const payload = {
          uid,
          zpw_enk: secretKeyB64,
          zpw_ws: [`ws://127.0.0.1:${wsServer.port}/ws1`],
          zpw_service_map_v3: {
            chat: [`http://127.0.0.1:${httpServer.port}`],
            group: [`http://127.0.0.1:${httpServer.port}`],
            friend: [`http://127.0.0.1:${httpServer.port}`],
            profile: [`http://127.0.0.1:${httpServer.port}`],
          },
        };
        return Response.json({ error_code: 0, data: encryptAesZeroIvB64(key, JSON.stringify(payload)) });
      }
      if (u.pathname === "/account" || u.pathname === "/") {
        return new Response('<script src="main.645.js"></script>', {
          headers: { "content-type": "text/html", "set-cookie": `zpw_sek=qr_${uid}; Path=/; Domain=chat.zalo.me` },
        });
      }
      if (u.pathname.includes("generate")) {
        return Response.json({ error_code: 0, data: { code: `QR_${uid}`, image: `data:image/png;base64,${SAMPLE_PNG_B64}`, token: "tok" } });
      }
      if (u.pathname.includes("waiting-scan")) return Response.json({ error_code: 0, data: { avatar: "https://av.test/z.png", display_name: displayName } });
      if (u.pathname.includes("waiting-confirm")) return Response.json({ error_code: 0, data: { confirmed: true } });
      if (u.pathname.includes("verify-client") || u.pathname.includes("verifyClient")) return Response.json({ error_code: 0, data: { verified: true } });
      if (u.pathname.includes("/api/message/sms") || u.pathname.includes("/sms")) {
        sentMessages.push({ url: req.url });
        const resp = encryptAesZeroIvB64(Buffer.from(secretKeyB64, "base64"), JSON.stringify({ error_code: 0, data: { msgId: Date.now() } }));
        return Response.json({ error_code: 0, data: resp });
      }
      return Response.json({ error_code: 0, data: { settings: {} } });
    },
  });

  return {
    httpPort: httpServer.port as number,
    wsOpens: () => opens,
    wsCloses: () => closes,
    sentMessages,
    pushInbound(fromUid: string, msgId: string, content: string) {
      const env = makeWsEncryptedPayload(2, cipherKeyBytes, {
        data: {
          msgs: [
            {
              msgId,
              cliMsgId: `cli-${msgId}`,
              uidFrom: fromUid,
              idTo: uid,
              dName: `Khach ${fromUid}`,
              ts: String(Date.now()),
              msgType: "webchat",
              content,
            },
          ],
        },
      });
      for (const ws of activeWs) {
        ws.send(encodeZaloWsFrame(1, 501, 0, env));
      }
    },
    stopAll() {
      httpServer.stop(true);
      wsServer.stop(true);
    },
  };
}

class ZaloWorker {
  proc: ReturnType<typeof Bun.spawn>;
  lines: any[] = [];
  waiters: (() => void)[] = [];
  stderr = "";
  constructor(args: string[], env: Record<string, string> = {}) {
    this.proc = Bun.spawn([workerBin, ...args], {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
      env: { PATH: process.env.PATH ?? "", ...env },
    });
    void this.pump();
    void this.pumpErr();
  }
  async pump() {
    const rd = (this.proc.stdout as ReadableStream<Uint8Array>).getReader();
    let buf = "";
    for (;;) {
      const { value, done } = await rd.read();
      if (done) break;
      buf += Buffer.from(value).toString("utf8");
      let i: number;
      while ((i = buf.indexOf("\n")) >= 0) {
        const l = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (!l) continue;
        try { this.lines.push(JSON.parse(l)); } catch { this.lines.push({ _raw: l }); }
        this.waiters.splice(0).forEach((w) => w());
      }
    }
    this.waiters.splice(0).forEach((w) => w());
  }
  async pumpErr() {
    const rd = (this.proc.stderr as ReadableStream<Uint8Array>).getReader();
    for (;;) {
      const { value, done } = await rd.read();
      if (done) break;
      this.stderr += Buffer.from(value).toString("utf8");
    }
  }
  send(obj: unknown) {
    (this.proc.stdin as any).write(JSON.stringify(obj) + "\n");
    (this.proc.stdin as any).flush();
  }
  async until<T>(fn: () => T | undefined, ms = 12000): Promise<T> {
    const t0 = Date.now();
    for (;;) {
      const v = fn();
      if (v !== undefined) return v;
      if (Date.now() - t0 > ms) {
        throw new Error(`timeout; lines=${JSON.stringify(this.lines.slice(-12))} stderr=${this.stderr}`);
      }
      await new Promise<void>((r) => { this.waiters.push(r); setTimeout(r, 40); });
    }
  }
  async close(): Promise<number> {
    try { (this.proc.stdin as any).end(); } catch {}
    return await Promise.race([this.proc.exited, new Promise<number>((r) => setTimeout(() => { this.proc.kill(); r(-1); }, 5000))]);
  }
}

beforeAll(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "rs569-zalo-"));
  if (!workerBin) {
    const out = path.join(tmpDir, "bin");
    const r = spawnSync("bash", [BUILD_SCRIPT, out], { cwd: REPO_ROOT, encoding: "utf8", timeout: 240000 });
    if (r.status !== 0) throw new Error(`build-rul-zalo-worker.sh failed:\n${r.stdout}\n${r.stderr}`);
    workerBin = path.join(out, "rsale-zalo-worker");
  }
});

afterAll(() => {
  if (tmpDir && fs.existsSync(tmpDir)) fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe("RS #569 Zalo multi-account worker", () => {
  test("1. CLI validation (--account-id, --login-only, --attempt-id, RSALE_DATA_DIR > RUSTSALE_DATA_DIR)", async () => {
    const dirA = fs.mkdtempSync(path.join(tmpDir, "cliA-"));
    const dirB = fs.mkdtempSync(path.join(tmpDir, "cliB-"));
    fs.chmodSync(dirA, 0o700);
    fs.chmodSync(dirB, 0o700);

    for (const bad of [
      ["--data-dir", dirA, "--account-id", "0"],
      ["--data-dir", dirA, "--account-id", "-5"],
      ["--data-dir", dirA, "--account-id=abc"],
      ["--data-dir", dirA, "--account-id"],
      ["--data-dir", dirA, "--account-id", "1", "--login-only"],
      ["--data-dir", dirA, "--login-only", "--attempt-id", "bad/slash"],
      ["--data-dir", dirA, "--login-only", "--attempt-id", "a..b"],
      ["--data-dir", dirA, "--login-only", "--attempt-id", "x".repeat(65)],
    ]) {
      const r = spawnSync(workerBin, bad, { encoding: "utf8" });
      expect(r.status).toBe(64);
    }

    // RSALE_DATA_DIR takes priority over RUSTSALE_DATA_DIR
    const w = new ZaloWorker(["--account-id=7"], { RSALE_DATA_DIR: dirA, RUSTSALE_DATA_DIR: dirB });
    w.send({ id: 1, op: "ping" });
    const pong = await w.until(() => w.lines.find((l) => l.id === 1));
    expect(pong.ok).toBe("pong");
    expect(fs.existsSync(path.join(dirA, "locks", "zalo-7.lock"))).toBe(true);
    expect(fs.existsSync(path.join(dirB, "locks", "zalo-7.lock"))).toBe(false);
    expect(await w.close()).toBe(0);
  });

  test("2. Parallel workers acc 1 & acc 2: isolated locks (dup exit 75), channelAccountId events, cross-acc rejection, logs/zalo-<N>.log, VmRSS < 22 MiB", async () => {
    const dataDir = fs.mkdtempSync(path.join(tmpDir, "par-"));
    const dbPath = initDb(dataDir);
    seedZaloAccount(dbPath, { id: 1, uid: "111000111", imei: "imei-acc-1", name: "Zalo Acc 1" });
    seedZaloAccount(dbPath, { id: 2, uid: "222000222", imei: "imei-acc-2", name: "Zalo Acc 2" });

    const mock1 = startMockZalo("111000111", "Zalo Acc 1");
    const mock2 = startMockZalo("222000222", "Zalo Acc 2");

    const w1 = new ZaloWorker(["--data-dir", dataDir, "--account-id", "1"], {
      RUSTSALE_ZALO_BASE_URL: `http://127.0.0.1:${mock1.httpPort}`,
    });
    const w2 = new ZaloWorker(["--data-dir", dataDir, "--account-id=2"], {
      RUSTSALE_ZALO_BASE_URL: `http://127.0.0.1:${mock2.httpPort}`,
    });
    // Non-existent account 999 stays idle and never steals acc 1/2
    const w999 = new ZaloWorker(["--data-dir", dataDir, "--account-id", "999"], {
      RUSTSALE_ZALO_BASE_URL: `http://127.0.0.1:${mock1.httpPort}`,
    });

    try {
      await w1.until(() => (mock1.wsOpens() >= 1 ? true : undefined), 10000);
      await w2.until(() => (mock2.wsOpens() >= 1 ? true : undefined), 10000);

      // Isolated per-account lockfiles, mode 0600, legacy zalo-worker.lock untouched
      const lock1 = path.join(dataDir, "locks", "zalo-1.lock");
      const lock2 = path.join(dataDir, "locks", "zalo-2.lock");
      expect(fs.existsSync(lock1)).toBe(true);
      expect(fs.existsSync(lock2)).toBe(true);
      expect(fs.statSync(lock1).mode & 0o777).toBe(0o600);
      expect(fs.statSync(lock2).mode & 0o777).toBe(0o600);
      expect(fs.existsSync(path.join(dataDir, "zalo-worker.lock"))).toBe(false);

      // Duplicate --account-id 1 must exit 75 immediately
      const dup = spawnSync(workerBin, ["--data-dir", dataDir, "--account-id", "1"], { encoding: "utf8" });
      expect(dup.status).toBe(75);

      // Non-existent account 999 responds to ping but never loads acc 1 or 2
      w999.send({ id: 99, op: "ping" });
      const pong999 = await w999.until(() => w999.lines.find((l) => l.id === 99));
      expect(pong999.ok).toBe("pong");
      expect(mock1.wsOpens()).toBe(1);

      // Cross-account send on w1 targeting channelAccountId=2 must fail
      w1.send({ id: 10, op: "zalo.sendMessage", args: { channelAccountId: 2, threadId: "555", message: "cross-acc" } });
      const crossRep = await w1.until(() => w1.lines.find((l) => l.id === 10));
      expect(crossRep.err).toBeTruthy();

      // Push inbound messages to BOTH accounts in parallel -> verify channelAccountId=1 and channelAccountId=2
      mock1.pushInbound("700001", "910001", "SECRET_PII_MSG_ACC1");
      mock2.pushInbound("700002", "920002", "SECRET_PII_MSG_ACC2");

      const d1 = await w1.until(() => w1.lines.find((l) => l.event === "conversation-message-delta"));
      const d2 = await w2.until(() => w2.lines.find((l) => l.event === "conversation-message-delta"));
      expect(d1.data.channelAccountId).toBe(1);
      expect(d2.data.channelAccountId).toBe(2);

      const inv1 = await w1.until(() => w1.lines.find((l) => l.event === "conversation-invalidated"));
      const inv2 = await w2.until(() => w2.lines.find((l) => l.event === "conversation-invalidated"));
      expect(inv1.data.channelAccountId).toBe(1);
      expect(inv2.data.channelAccountId).toBe(2);

      // Diagnostic logs isolated per account, mode 0600, tagged acc=<N>, 0 PII
      const log1Path = path.join(dataDir, "logs", "zalo-1.log");
      const log2Path = path.join(dataDir, "logs", "zalo-2.log");
      expect(fs.existsSync(log1Path)).toBe(true);
      expect(fs.existsSync(log2Path)).toBe(true);
      expect(fs.statSync(log1Path).mode & 0o777).toBe(0o600);
      expect(fs.statSync(log2Path).mode & 0o777).toBe(0o600);
      const log1 = fs.readFileSync(log1Path, "utf8");
      const log2 = fs.readFileSync(log2Path, "utf8");
      expect(log1).toContain("acc=1");
      expect(log2).toContain("acc=2");
      expect(log1).not.toContain("SECRET_PII_MSG_ACC1");
      expect(log2).not.toContain("SECRET_PII_MSG_ACC2");

      // Measure real VmRSS < 22 MiB per worker
      const rss1 = readRssKb(w1.proc.pid);
      const rss2 = readRssKb(w2.proc.pid);
      console.log(`[RS569 rsale-zalo-worker] acc=1 VmRSS=${rss1} kB (${(rss1 / 1024).toFixed(2)} MiB), acc=2 VmRSS=${rss2} kB (${(rss2 / 1024).toFixed(2)} MiB)`);
      expect(rss1).toBeGreaterThan(0);
      expect(rss2).toBeGreaterThan(0);
      expect(rss1).toBeLessThan(22 * 1024);
      expect(rss2).toBeLessThan(22 * 1024);
    } finally {
      await w1.close();
      await w2.close();
      await w999.close();
      mock1.stopAll();
      mock2.stopAll();
    }
  }, 30000);

  test("3. --login-only --attempt-id: 0 downtime on acc #1, emits zalo-login-success + exits 0; re-auth preserves id & history; EOF cleans up", async () => {
    const dataDir = fs.mkdtempSync(path.join(tmpDir, "loginonly-"));
    const dbPath = initDb(dataDir);
    seedZaloAccount(dbPath, { id: 1, uid: "111000111", imei: "imei-acc-1", name: "Zalo Acc 1" });

    const mock1 = startMockZalo("111000111", "Zalo Acc 1");
    const mock2 = startMockZalo("333000333", "Zalo Acc 2");

    const w1 = new ZaloWorker(["--data-dir", dataDir, "--account-id", "1"], {
      RUSTSALE_ZALO_BASE_URL: `http://127.0.0.1:${mock1.httpPort}`,
    });

    try {
      await w1.until(() => (mock1.wsOpens() >= 1 ? true : undefined), 10000);
      const closesBefore = mock1.wsCloses();

      // Login acc #2 via --login-only --attempt-id att-z2 while acc #1 stays online!
      const wLogin = new ZaloWorker(["--data-dir", dataDir, "--login-only", "--attempt-id", "att-z2"], {
        RUSTSALE_ZALO_BASE_URL: `http://127.0.0.1:${mock2.httpPort}`,
      });
      wLogin.send({ id: 1, op: "zalo.startQrLogin", args: {} });
      const okEv = await wLogin.until(() => wLogin.lines.find((l) => l.event === "zalo-login-success"), 12000);
      expect(okEv.data.attemptId).toBe("att-z2");
      expect(okEv.data.channelAccountId).toBeGreaterThan(1);
      expect(okEv.data.accountId).toBe(okEv.data.channelAccountId);
      const acc2Id: number = okEv.data.channelAccountId;
      const loginExit = await Promise.race([wLogin.proc.exited, new Promise<number>((r) => setTimeout(() => r(-99), 5000))]);
      expect(loginExit).toBe(0);

      // Verify acc #1 suffered ZERO disconnects and still responds to ping!
      expect(mock1.wsCloses()).toBe(closesBefore);
      w1.send({ id: 2, op: "ping" });
      expect((await w1.until(() => w1.lines.find((l) => l.id === 2))).ok).toBe("pong");
      expect(fs.existsSync(path.join(dataDir, "zalo-worker.lock"))).toBe(false);

      // Seed history on acc #2 then re-auth with same uid 333000333 -> preserves exact id & messages!
      const db = openDb(dbPath);
      db.exec("PRAGMA busy_timeout = 5000;");
      const cRes = db.query(
        "INSERT INTO channel_conversations (channel_account_id, external_thread_id, kind, title, status, created_at, updated_at) VALUES (?, 'peer-keep', 'direct', 'Keep History', 'active', '2026-12-22T00:00:00Z', '2026-12-22T00:00:00Z')",
      ).run(acc2Id);
      db.query(
        "INSERT INTO messages (conversation_id, direction, content_type, text_content, content_json, ingested_at, status) VALUES (?, 'inbound', 'text', 'History preserved!', '{}', '2026-12-22T00:00:00Z', 'received')",
      ).run(cRes.lastInsertRowid);
      db.close();

      const wReauth = new ZaloWorker(["--data-dir", dataDir, "--login-only", "--attempt-id=reauth-z2"], {
        RUSTSALE_ZALO_BASE_URL: `http://127.0.0.1:${mock2.httpPort}`,
      });
      wReauth.send({ id: 1, op: "zalo.startQrLogin", args: {} });
      const reEv = await wReauth.until(() => wReauth.lines.find((l) => l.event === "zalo-login-success"), 12000);
      expect(reEv.data.channelAccountId).toBe(acc2Id);
      expect(reEv.data.attemptId).toBe("reauth-z2");
      expect(await Promise.race([wReauth.proc.exited, new Promise<number>((r) => setTimeout(() => r(-99), 5000))])).toBe(0);

      const dbCheck = openReadOnly(dbPath);
      const msgRow = dbCheck.query("SELECT text_content FROM messages WHERE conversation_id = ?").get(cRes.lastInsertRowid) as any;
      dbCheck.close();
      expect(msgRow?.text_content).toBe("History preserved!");

      // EOF before login completes exits 0 cleanly
      const wEof = new ZaloWorker(["--data-dir", dataDir, "--login-only", "--attempt-id", "eof-z"]);
      wEof.send({ id: 1, op: "ping" });
      await wEof.until(() => wEof.lines.find((l) => l.id === 1));
      expect(await wEof.close()).toBe(0);
    } finally {
      await w1.close();
      mock1.stopAll();
      mock2.stopAll();
    }
  }, 30000);
});
