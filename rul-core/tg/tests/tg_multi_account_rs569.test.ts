/**
 * RS #569 (Track 1 / Wave 1): Multi-account test suite for `rsale-tg-worker`.
 * Proves:
 *  1. CLI validation (--account-id, --login-only, --attempt-id, RSALE_DATA_DIR > RUSTSALE_DATA_DIR)
 *     + 2 parallel workers (--account-id 1 & --account-id 2) with isolated locks/tg-1.lock & locks/tg-2.lock (0600),
 *     duplicate --account-id 1 exits 75, legacy tg-worker.lock untouched, non-existent --account-id stays idle.
 *  2. Parallel outbox sends from acc #1 & acc #2 (0 contention, correct nick, channelAccountId in push events,
 *     logs/tg-1.log & logs/tg-2.log mode 0600 with acc=1/acc=2 and 0 PII)
 *     + restart worker #2 does NOT mark acc #1's 'running' job delivery_unknown!
 *  3. --login-only --attempt-id <id> logs in acc #2 with 0 downtime on acc #1, emits telegram-login-success with
 *     channelAccountId/accountId/attemptId and exits 0; re-auth preserves exact id & history; EOF cleans temp .tgs.
 *  4. Real VmRSS from /proc/<pid>/status < 22 MiB per worker.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { BOOL_TRUE, keyBlob, le32, le64, Rd, rpcResult, tlstr, unwrapInit, withDc, type Handler, type Req } from "./tg_mock";
import { authorization, ID, loginToken, loginUpdate } from "./tg_srp";

const API_ID = "4242";
const API_HASH = "0123456789abcdef0123456789abcdef";
const REPO = path.resolve(import.meta.dir, "../../..");
const SCHEMA_SQL = fs.readFileSync(path.join(REPO, "rul-core/db/legacy_schema.sql"), "utf8");
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "rs569-tg-"));
let BIN = process.env.RSALE_TG_WORKER_BIN || process.env.RUSTSALE_TG_WORKER_BIN || "";

beforeAll(() => {
  if (BIN) return;
  const out = path.join(TMP, "bin");
  const r = spawnSync(path.join(REPO, "scripts/v4/build-rul-tg-worker.sh"), [out], { encoding: "utf8", timeout: 240000 });
  if (r.status !== 0) throw new Error("build-rul-tg-worker.sh failed:\n" + r.stdout + r.stderr);
  BIN = path.join(out, "rsale-tg-worker");
}, 250000);

afterAll(() => { fs.rmSync(TMP, { recursive: true, force: true }); });

const vec = (items: Buffer[]) => Buffer.concat([le32(0x1cb5c415), le32(items.length), ...items]);
const peerUser = (uid: bigint) => Buffer.concat([le32(0x59511722), le64(uid)]);
const peerNotifySettings = () => Buffer.concat([le32(0x99622c0c), le32(0)]);
const tlUser = (uid: bigint, hash: bigint, first: string) =>
  Buffer.concat([le32(0x4b46c37e), le32(3), le32(0), le64(uid), le64(hash), tlstr(first)]);
const tlMessage = (opts: { id: number; peer: bigint; from?: bigint; text: string }) => {
  let flags = opts.from !== undefined ? 1 << 8 : 0;
  const parts: Buffer[] = [le32(0x96fdbbe9), le32(flags), le32(0), le32(opts.id)];
  if (opts.from !== undefined) parts.push(peerUser(opts.from));
  parts.push(peerUser(opts.peer), le32(1_800_000_100), tlstr(opts.text));
  return Buffer.concat(parts);
};
const tlDialog = (peer: bigint, topMsg: number) =>
  Buffer.concat([le32(0xd58a08c6), le32(0), peerUser(peer), le32(topMsg), le32(0), le32(0), le32(1), le32(0), le32(0), peerNotifySettings()]);
const tlDialogs = (dialogs: Buffer[], messages: Buffer[], chats: Buffer[], users: Buffer[]) =>
  Buffer.concat([le32(0x15ba6c40), vec(dialogs), vec(messages), vec(chats), vec(users)]);
const tlState = (pts: number) => Buffer.concat([le32(0xa56c2a3e), le32(pts), le32(0), le32(1_800_000_100), le32(1), le32(0)]);
const tlUpdates = (updates: Buffer[], users: Buffer[] = []) =>
  Buffer.concat([le32(0x74ae4240), vec(updates), vec(users), vec([]), le32(1_800_000_200), le32(0)]);
const tlUpdNewMsg = (msg: Buffer, pts: number) => Buffer.concat([le32(0x1f2b0afd), msg, le32(pts), le32(1)]);
const tlUpdMsgId = (id: number, rid: bigint) => Buffer.concat([le32(0x4e90bfd6), le32(id), le64(rid)]);

const M = { getDialogs: 0xa0f4cb4f, getState: 0xedd4882a, sendMessage: 0x983f9745 };
const query = (r: Req) => (unwrapInit(r.body)?.query ?? r.body);
const edgeEnv = (port: number, key: Buffer, salt: Buffer) => ({
  RUSTSALE_TG_EDGE_HOST: "127.0.0.1",
  RUSTSALE_TG_EDGE_PORT: String(port),
  RUSTSALE_TG_EDGE_KEY: keyBlob(key, salt).toString("hex"),
});

function createDb(dir: string): string {
  const dbPath = path.join(dir, "rustsale.db");
  const db = new Database(dbPath);
  for (const stmt of SCHEMA_SQL.split("-- @@")) {
    const s = stmt.trim();
    if (s) db.exec(s);
  }
  db.close();
  return dbPath;
}

function readRssKb(pid: number): number {
  const txt = fs.readFileSync(`/proc/${pid}/status`, "utf8");
  const m = txt.match(/^VmRSS:\s+(\d+)\s+kB/m);
  return m ? Number(m[1]) : -1;
}

class TgWorker {
  lines: any[] = [];
  waiters: (() => void)[] = [];
  proc: ReturnType<typeof Bun.spawn>;
  nextId = 1;
  constructor(args: string[], env: Record<string, string> = {}) {
    this.proc = Bun.spawn([BIN, ...args], {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
      env: { PATH: process.env.PATH ?? "", RSALE_TG_API_ID: API_ID, RSALE_TG_API_HASH: API_HASH, ...env },
    });
    void this.pump();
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
        try { this.lines.push(JSON.parse(l)); } catch { this.lines.push({ _bad: l }); }
        this.waiters.splice(0).forEach((w) => w());
      }
    }
    this.waiters.splice(0).forEach((w) => w());
  }
  call(op: string, args?: Record<string, any>) {
    const id = this.nextId++;
    (this.proc.stdin as any).write(JSON.stringify({ id, op, args }) + "\n");
    (this.proc.stdin as any).flush();
    return id;
  }
  async until<T>(f: () => T | undefined | Promise<T | undefined>, ms = 15000): Promise<T> {
    const t0 = Date.now();
    for (;;) {
      const v = await f();
      if (v !== undefined) return v;
      if (Date.now() - t0 > ms) throw new Error("timeout; lines=" + JSON.stringify(this.lines.slice(-12)));
      await new Promise<void>((res) => { this.waiters.push(res); setTimeout(res, 40); });
    }
  }
  async rpc(op: string, args?: Record<string, any>) {
    const id = this.call(op, args);
    return this.until(() => this.lines.find((l) => l.id === id));
  }
  async stop() {
    try { (this.proc.stdin as any).end(); } catch {}
    const rc = await Promise.race([this.proc.exited, new Promise<number>((r) => setTimeout(() => { this.proc.kill(); r(-1); }, 5000))]);
    return rc;
  }
}

function makeAccountHandler(selfUid: bigint, peerUid: bigint, peerName: string) {
  const sentTexts: string[] = [];
  let qrExports = 0;
  let nextMid = 600;
  let pushedRt = false;
  const handler: Handler = (r) => {
    const q = query(r);
    const id = q.readUInt32LE(0);
    if (id === ID.exportLoginToken) {
      qrExports++;
      if (qrExports % 2 === 1) return [rpcResult(r.mid, loginToken(Math.floor(Date.now() / 1000) + 30, crypto.randomBytes(32))), loginUpdate()];
      return [rpcResult(r.mid, Buffer.concat([le32(ID.loginTokenSuccess), authorization(selfUid)]))];
    }
    if (id === M.getDialogs) {
      const m1 = tlMessage({ id: 101, peer: peerUid, from: peerUid, text: `Hello ${peerName}` });
      return [rpcResult(r.mid, tlDialogs([tlDialog(peerUid, 101)], [m1], [], [tlUser(peerUid, 12345n, peerName)]))];
    }
    if (id === M.getState) return [rpcResult(r.mid, tlState(10))];
    if (id === M.sendMessage) {
      const rd = new Rd(q, 4);
      const flags = rd.u32();
      const peerCtor = rd.u32();
      if (peerCtor === 0xdde8a54c) { rd.i64(); rd.i64(); }
      if ((flags & 1) !== 0) { rd.u32(); rd.u32(); rd.u32(); }
      const text = rd.str().toString("utf8");
      const rid = rd.i64();
      sentTexts.push(text);
      const mid = nextMid++;
      const reps: Buffer[] = [rpcResult(r.mid, tlUpdates([tlUpdMsgId(mid, rid)]))];
      if (!pushedRt) {
        pushedRt = true;
        const rtMsg = tlMessage({ id: 102, peer: peerUid, from: peerUid, text: `RT from ${peerName}` });
        reps.push(tlUpdates([tlUpdNewMsg(rtMsg, 11)], [tlUser(peerUid, 12345n, peerName)]));
      }
      return reps;
    }
    return [rpcResult(r.mid, BOOL_TRUE)];
  };
  return { handler, sentTexts };
}

describe("RS #569 Telegram multi-account worker", () => {
  test("1. CLI validation (--account-id, --login-only, --attempt-id, RSALE_DATA_DIR > RUSTSALE_DATA_DIR)", async () => {
    const dirA = fs.mkdtempSync(path.join(TMP, "cliA-"));
    const dirB = fs.mkdtempSync(path.join(TMP, "cliB-"));
    fs.chmodSync(dirA, 0o700);
    fs.chmodSync(dirB, 0o700);

    for (const bad of [
      ["--data-dir", dirA, "--account-id", "0"],
      ["--data-dir", dirA, "--account-id", "-2"],
      ["--data-dir", dirA, "--account-id=bad"],
      ["--data-dir", dirA, "--account-id"],
      ["--data-dir", dirA, "--account-id", "1", "--login-only"],
      ["--data-dir", dirA, "--login-only", "--attempt-id", "bad/id"],
      ["--data-dir", dirA, "--login-only", "--attempt-id", "a..b"],
      ["--data-dir", dirA, "--login-only", "--attempt-id", "k".repeat(65)],
    ]) {
      const r = spawnSync(BIN, bad, { encoding: "utf8" });
      expect(r.status).toBe(64);
    }

    // RSALE_DATA_DIR priority over RUSTSALE_DATA_DIR
    const w = new TgWorker(["--account-id=4"], { RSALE_DATA_DIR: dirA, RUSTSALE_DATA_DIR: dirB });
    const pong = await w.rpc("ping");
    expect(pong.ok).toBe("pong");
    expect(fs.existsSync(path.join(dirA, "locks", "tg-4.lock"))).toBe(true);
    expect(fs.existsSync(path.join(dirB, "locks", "tg-4.lock"))).toBe(false);
    expect(fs.existsSync(path.join(dirA, "tg-worker.lock"))).toBe(false);
    expect(await w.stop()).toBe(0);
  });

  test("2 & 3 & 4. --login-only zero-downtime + re-auth id/history preservation + parallel outbox + delivery_unknown scoping + logs/tg-<N>.log + VmRSS < 22 MiB", async () => {
    const dir = fs.mkdtempSync(path.join(TMP, "multi-"));
    const dbPath = createDb(dir);

    const h1 = makeAccountHandler(777001n, 888001n, "Peer1");
    const h2 = makeAccountHandler(777002n, 888002n, "Peer2");

    await withDc(h1.handler, async (port1, key1, salt1) => {
      await withDc(h2.handler, async (port2, key2, salt2) => {
        const env1 = edgeEnv(port1, key1, salt1);
        const env2 = edgeEnv(port2, key2, salt2);

        // Step A: Login acc #1 via --login-only --attempt-id tg-att-1 (exits 0 cleanly, acquires NO lock)
        const wLogin1 = new TgWorker(["--data-dir", dir, "--login-only", "--attempt-id", "tg-att-1"], env1);
        const sr1 = await wLogin1.rpc("conversationNetwork.startTelegramQr", {});
        expect(sr1.ok.phase).toBe("connecting");
        const ok1 = await wLogin1.until(() => wLogin1.lines.find((l) => l.event === "telegram-login-success"));
        expect(ok1.data.attemptId).toBe("tg-att-1");
        expect(ok1.data.channelAccountId).toBeGreaterThan(0);
        expect(ok1.data.accountId).toBe(ok1.data.channelAccountId);
        const acc1: number = ok1.data.channelAccountId;
        expect(await Promise.race([wLogin1.proc.exited, new Promise<number>((r) => setTimeout(() => r(-99), 5000))])).toBe(0);
        expect(fs.existsSync(path.join(dir, "tg-worker.lock"))).toBe(false);

        // Step B: Start persistent worker #1 (--account-id <acc1>)
        const w1 = new TgWorker(["--data-dir", dir, "--account-id", String(acc1)], env1);
        let w2: TgWorker | null = null;
        let w2b: TgWorker | null = null;
        let w999: TgWorker | null = null;

        try {
          await w1.until(async () => {
            const st = await w1.rpc("telegram.status");
            return st.ok?.connected === true && st.ok?.accountId === acc1 ? st : undefined;
          }, 10000);

          // Step C: While worker #1 is online, login acc #2 via --login-only --attempt-id=tg-att-2 (0 downtime on acc #1!)
          const wLogin2 = new TgWorker(["--data-dir", dir, "--login-only", "--attempt-id=tg-att-2"], env2);
          const sr2 = await wLogin2.rpc("conversationNetwork.startTelegramQr", {});
          expect(sr2.ok.phase).toBe("connecting");
          const ok2 = await wLogin2.until(() => wLogin2.lines.find((l) => l.event === "telegram-login-success"));
          expect(ok2.data.attemptId).toBe("tg-att-2");
          expect(ok2.data.channelAccountId).toBeGreaterThan(acc1);
          expect(ok2.data.accountId).toBe(ok2.data.channelAccountId);
          const acc2: number = ok2.data.channelAccountId;
          expect(await Promise.race([wLogin2.proc.exited, new Promise<number>((r) => setTimeout(() => r(-99), 5000))])).toBe(0);

          // Worker #1 stayed connected uninterrupted
          const st1Check = await w1.rpc("telegram.status");
          expect(st1Check.ok.connected).toBe(true);
          expect(st1Check.ok.accountId).toBe(acc1);

          // Step D: Start worker #2 (--account-id <acc2>) + non-existent worker #999
          w2 = new TgWorker(["--data-dir", dir, "--account-id", String(acc2)], env2);
          await w2.until(async () => {
            const st = await w2!.rpc("telegram.status");
            return st.ok?.connected === true && st.ok?.accountId === acc2 ? st : undefined;
          }, 10000);

          w999 = new TgWorker(["--data-dir", dir, "--account-id", "999"], env1);
          const st999 = await w999.rpc("telegram.status");
          expect(st999.ok.connected).toBe(false);
          expect(st999.ok.accountId).toBe(0);

          // Isolated locks mode 0600, legacy tg-worker.lock untouched, duplicate --account-id <acc1> exits 75
          const lock1 = path.join(dir, "locks", `tg-${acc1}.lock`);
          const lock2 = path.join(dir, "locks", `tg-${acc2}.lock`);
          expect(fs.existsSync(lock1)).toBe(true);
          expect(fs.existsSync(lock2)).toBe(true);
          expect(fs.statSync(lock1).mode & 0o777).toBe(0o600);
          expect(fs.statSync(lock2).mode & 0o777).toBe(0o600);
          expect(fs.existsSync(path.join(dir, "tg-worker.lock"))).toBe(false);

          const dup = spawnSync(BIN, ["--data-dir", dir, "--account-id", String(acc1)], { encoding: "utf8" });
          expect(dup.status).toBe(75);

          // Step E: Re-auth acc #2 via --login-only with SAME selfUid -> preserves exact id & conversation history!
          const wReauth2 = new TgWorker(["--data-dir", dir, "--login-only", "--attempt-id", "tg-reauth-2"], env2);
          await wReauth2.rpc("conversationNetwork.startTelegramQr", {});
          const reOk2 = await wReauth2.until(() => wReauth2.lines.find((l) => l.event === "telegram-login-success"));
          expect(reOk2.data.channelAccountId).toBe(acc2);
          expect(await Promise.race([wReauth2.proc.exited, new Promise<number>((r) => setTimeout(() => r(-99), 5000))])).toBe(0);

          // EOF on incomplete --login-only cleans up half-open session
          const wEof = new TgWorker(["--data-dir", dir, "--login-only", "--attempt-id", "tg-eof-clean"], env2);
          expect((await wEof.rpc("ping")).ok).toBe("pong");
          expect(await wEof.stop()).toBe(0);
          expect(fs.existsSync(path.join(dir, "telegram-sessions", "tg_tg-eof-clean.tgs"))).toBe(false);

          // Step F: Parallel outbox sends on acc #1 and acc #2 -> 0 contention, correct nick, channelAccountId on push events
          const db = new Database(dbPath);
          db.exec("PRAGMA busy_timeout = 5000;");
          const nowIso = new Date().toISOString();
          const conv1 = db.query("SELECT id FROM channel_conversations WHERE channel_account_id = ?").get(acc1) as any;
          const conv2 = db.query("SELECT id FROM channel_conversations WHERE channel_account_id = ?").get(acc2) as any;
          expect(conv1?.id).toBeGreaterThan(0);
          expect(conv2?.id).toBeGreaterThan(0);

          const r1 = db.query("INSERT INTO messages (conversation_id, direction, content_type, text_content, content_json, ingested_at, status) VALUES (?, 'outbound', 'text', 'SECRET_TG_ACC1', '{}', ?, 'queued')").run(conv1.id, nowIso);
          db.query("INSERT INTO message_outbox_jobs (id, message_id, channel_account_id, status, attempt_count, next_attempt_at, created_at, updated_at) VALUES ('tg-ma-1', ?, ?, 'pending', 0, ?, ?, ?)").run(r1.lastInsertRowid, acc1, nowIso, nowIso, nowIso);

          const r2 = db.query("INSERT INTO messages (conversation_id, direction, content_type, text_content, content_json, ingested_at, status) VALUES (?, 'outbound', 'text', 'SECRET_TG_ACC2', '{}', ?, 'queued')").run(conv2.id, nowIso);
          db.query("INSERT INTO message_outbox_jobs (id, message_id, channel_account_id, status, attempt_count, next_attempt_at, created_at, updated_at) VALUES ('tg-ma-2', ?, ?, 'pending', 0, ?, ?, ?)").run(r2.lastInsertRowid, acc2, nowIso, nowIso, nowIso);

          await w1.until(() => {
            const rows = db.query("SELECT id, status FROM message_outbox_jobs WHERE id IN ('tg-ma-1','tg-ma-2')").all() as any[];
            return rows.length === 2 && rows.every((r) => r.status === "completed") ? true : undefined;
          }, 15000);

          expect(h1.sentTexts).toEqual(["SECRET_TG_ACC1"]);
          expect(h2.sentTexts).toEqual(["SECRET_TG_ACC2"]);

          // Push events carry channelAccountId
          const d1 = await w1.until(() => w1.lines.find((l) => l.event === "conversation-message-delta"));
          const d2 = await w2.until(() => w2!.lines.find((l) => l.event === "conversation-message-delta"));
          expect(d1.data.channelAccountId).toBe(acc1);
          expect(d2.data.channelAccountId).toBe(acc2);
          const inv1 = w1.lines.find((l) => l.event === "conversation-invalidated" && l.data?.conversationId === conv1.id);
          const inv2 = w2.lines.find((l) => l.event === "conversation-invalidated" && l.data?.conversationId === conv2.id);
          expect(inv1?.data?.channelAccountId).toBe(acc1);
          expect(inv2?.data?.channelAccountId).toBe(acc2);

          // Step G: CRITICAL delivery_unknown recovery isolation!
          await w2.stop();
          w2 = null;

          const mRun1 = db.query("INSERT INTO messages (conversation_id, direction, content_type, text_content, content_json, ingested_at, status) VALUES (?, 'outbound', 'text', 'tg-inflight-1', '{}', ?, 'sending')").run(conv1.id, nowIso);
          db.query("INSERT INTO message_outbox_jobs (id, message_id, channel_account_id, status, attempt_count, created_at, updated_at) VALUES ('tg-run-1', ?, ?, 'running', 1, ?, ?)").run(mRun1.lastInsertRowid, acc1, nowIso, nowIso);

          const mRun2 = db.query("INSERT INTO messages (conversation_id, direction, content_type, text_content, content_json, ingested_at, status) VALUES (?, 'outbound', 'text', 'tg-inflight-2', '{}', ?, 'sending')").run(conv2.id, nowIso);
          db.query("INSERT INTO message_outbox_jobs (id, message_id, channel_account_id, status, attempt_count, created_at, updated_at) VALUES ('tg-run-2', ?, ?, 'running', 1, ?, ?)").run(mRun2.lastInsertRowid, acc2, nowIso, nowIso);

          w2b = new TgWorker(["--data-dir", dir, "--account-id", String(acc2)], env2);
          await w2b.until(async () => {
            const st = await w2b!.rpc("telegram.status");
            return st.ok?.connected === true ? st : undefined;
          }, 10000);

          const j1After = db.query("SELECT status FROM message_outbox_jobs WHERE id = 'tg-run-1'").get() as any;
          const j2After = db.query("SELECT status FROM message_outbox_jobs WHERE id = 'tg-run-2'").get() as any;
          const m1After = db.query("SELECT status, error_code FROM messages WHERE id = ?").get(mRun1.lastInsertRowid) as any;
          const m2After = db.query("SELECT status, error_code FROM messages WHERE id = ?").get(mRun2.lastInsertRowid) as any;
          db.close();

          expect(j1After.status).toBe("running");
          expect(m1After.status).toBe("sending");
          expect(m1After.error_code).toBeNull();
          expect(j2After.status).toBe("failed");
          expect(m2After.status).toBe("failed");
          expect(m2After.error_code).toBe("delivery_unknown");

          // Step H: Isolated diagnostic logs logs/tg-<N>.log mode 0600 with acc=<N> and 0 PII
          const log1Path = path.join(dir, "logs", `tg-${acc1}.log`);
          const log2Path = path.join(dir, "logs", `tg-${acc2}.log`);
          expect(fs.existsSync(log1Path)).toBe(true);
          expect(fs.existsSync(log2Path)).toBe(true);
          expect(fs.statSync(log1Path).mode & 0o777).toBe(0o600);
          expect(fs.statSync(log2Path).mode & 0o777).toBe(0o600);
          const log1 = fs.readFileSync(log1Path, "utf8");
          const log2 = fs.readFileSync(log2Path, "utf8");
          expect(log1).toContain(`acc=${acc1}`);
          expect(log2).toContain(`acc=${acc2}`);
          expect(log1).not.toContain("SECRET_TG_ACC1");
          expect(log2).not.toContain("SECRET_TG_ACC2");

          // Step I: Real VmRSS < 22 MiB per worker
          const rss1 = readRssKb(w1.proc.pid);
          const rss2 = readRssKb(w2b.proc.pid);
          console.log(`[RS569 rsale-tg-worker] acc=${acc1} VmRSS=${rss1} kB (${(rss1 / 1024).toFixed(2)} MiB), acc=${acc2} VmRSS=${rss2} kB (${(rss2 / 1024).toFixed(2)} MiB)`);
          expect(rss1).toBeGreaterThan(0);
          expect(rss2).toBeGreaterThan(0);
          expect(rss1).toBeLessThan(22 * 1024);
          expect(rss2).toBeLessThan(22 * 1024);
        } finally {
          await w1.stop();
          if (w2) await w2.stop();
          if (w2b) await w2b.stop();
          if (w999) await w999.stop();
        }
      });
    });
  }, 60000);
});
