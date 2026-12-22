/**
 * RS #569 (Track 1 / Wave 1): Multi-account test suite for `rsale-wa-worker`.
 * Proves:
 *  1. CLI validation (--account-id, --login-only, --attempt-id, RSALE_DATA_DIR > RUSTSALE_DATA_DIR)
 *     + 2 parallel workers (--account-id 1 & --account-id 2) with isolated locks/wa-1.lock & locks/wa-2.lock (0600),
 *     duplicate --account-id 1 exits 75, legacy engine.lock untouched, non-existent --account-id stays idle.
 *  2. Parallel outbox sends from acc #1 & acc #2 (0 contention, correct nick, channelAccountId in events,
 *     logs/wa-1.log & logs/wa-2.log mode 0600 with acc=1/acc=2 and 0 PII)
 *     + restart worker #2 does NOT mark acc #1's 'running' job delivery_unknown!
 *  3. --login-only --attempt-id <id> logs in acc #2 with 0 downtime on acc #1, emits whatsapp-login-success with
 *     channelAccountId/accountId/attemptId and exits 0; re-auth preserves exact id & history; EOF cleans temp db.
 *  4. Real VmRSS from /proc/<pid>/status < 22 MiB per worker.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import {
  generateSignalPeerKeys,
  initLegacyDb,
  MockWaEdgeServer,
  openSqlite,
  peerKeysToBundle,
  resolveWaWorkerBin,
  spawnWaWorker,
} from "./mock_wa_edge";

let tmpDir = "";
let waWorkerBin = "";

function readRssKb(pid: number): number {
  const txt = fs.readFileSync(`/proc/${pid}/status`, "utf8");
  const m = txt.match(/^VmRSS:\s+(\d+)\s+kB/m);
  return m ? Number(m[1]) : -1;
}

async function pollUntil(cond: () => boolean, timeoutMs = 12000, label = "condition"): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (cond()) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`Timeout after ${timeoutMs}ms waiting for ${label}`);
}

async function pairViaEdge(opts: {
  worker: ReturnType<typeof spawnWaWorker>;
  edge: MockWaEdgeServer;
  attemptId?: string;
  useCliAttempt?: boolean;
  phoneNumber: string;
  lidUser: string;
  connBaseIndex?: number;
}) {
  const base = opts.connBaseIndex ?? 0;
  const acctPriv = crypto.randomBytes(32);
  opts.worker.send({
    id: `qr-${opts.attemptId ?? "cli"}`,
    op: "conversationNetwork.startWhatsappQr",
    args: opts.useCliAttempt ? {} : { attempt_id: opts.attemptId },
  });
  const startReply = await opts.worker.waitFor((m) => m.id === `qr-${opts.attemptId ?? "cli"}`, 10000);
  expect(startReply.ok).toBeNull();

  const conn0 = await opts.edge.waitForConnection(base, 10000);
  expect(conn0.isRegistration).toBe(true);
  const pd = conn0.sendPairDevice(["REF-1", "REF-2"], `pd-${base}`);
  await conn0.waitPairDeviceAck(pd, 8000);

  const qr1 = await opts.worker.waitFor((m) => m.event === "whatsapp-qr-code", 10000);
  const parts = String(qr1.data.qrRaw).split(",");
  const idPub = Buffer.from(parts[2]!, "base64");
  const advSecret = Buffer.from(parts[3]!, "base64");

  const ps = conn0.sendPairSuccess({
    jid: `${opts.phoneNumber}:12@s.whatsapp.net`,
    lid: `${opts.lidUser}:12@lid`,
    idPub,
    advSecret,
    acctPriv,
    keyIndex: 5,
    bizName: `WA ${opts.phoneNumber}`,
    platform: "android",
  });
  await conn0.waitPairDeviceSign({
    verifyIdPub: idPub,
    verifyInnerDetails: ps.innerDetails,
    verifyAcctPub: ps.acctPub,
    isHosted: false,
  }, 10000);
  conn0.sendStreamError(515);

  const conn1 = await opts.edge.waitForConnection(base + 1, 10000);
  expect(conn1.isRegistration).toBe(false);

  const loginOk = await opts.worker.waitFor((m) => m.event === "whatsapp-login-success", 10000);
  return { qr1, loginOk, conn0, conn1 };
}

beforeAll(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "rs569-wa-"));
  const resolved = process.env.RSALE_WA_WORKER_BIN || resolveWaWorkerBin(path.join(tmpDir, "bin"));
  if (!resolved) throw new Error("rsale-wa-worker binary not available");
  waWorkerBin = resolved;
});

afterAll(() => {
  if (tmpDir && fs.existsSync(tmpDir)) fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe("RS #569 WhatsApp multi-account worker", () => {
  test("1. CLI validation (--account-id, --login-only, --attempt-id, RSALE_DATA_DIR > RUSTSALE_DATA_DIR)", async () => {
    const dirA = fs.mkdtempSync(path.join(tmpDir, "cliA-"));
    const dirB = fs.mkdtempSync(path.join(tmpDir, "cliB-"));
    fs.chmodSync(dirA, 0o700);
    fs.chmodSync(dirB, 0o700);

    for (const bad of [
      ["--data-dir", dirA, "--account-id", "0"],
      ["--data-dir", dirA, "--account-id", "-3"],
      ["--data-dir", dirA, "--account-id=xyz"],
      ["--data-dir", dirA, "--account-id"],
      ["--data-dir", dirA, "--account-id", "1", "--login-only"],
      ["--data-dir", dirA, "--login-only", "--attempt-id", "bad/id"],
      ["--data-dir", dirA, "--login-only", "--attempt-id", "a..b"],
      ["--data-dir", dirA, "--login-only", "--attempt-id", "z".repeat(65)],
    ]) {
      const r = spawnSync(waWorkerBin, bad, { encoding: "utf8" });
      expect(r.status).toBe(64);
    }

    // RSALE_DATA_DIR takes priority over RUSTSALE_DATA_DIR
    const proc = Bun.spawn([waWorkerBin, "--account-id=5"], {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
      env: { PATH: process.env.PATH ?? "", RSALE_DATA_DIR: dirA, RUSTSALE_DATA_DIR: dirB },
    });
    (proc.stdin as any).write(JSON.stringify({ id: 1, op: "ping" }) + "\n");
    (proc.stdin as any).flush();
    (proc.stdin as any).end();
    const out = await new Response(proc.stdout).text();
    expect(await proc.exited).toBe(0);
    expect(JSON.parse(out.trim()).ok).toBe("pong");
    expect(fs.existsSync(path.join(dirA, "locks", "wa-5.lock"))).toBe(true);
    expect(fs.existsSync(path.join(dirB, "locks", "wa-5.lock"))).toBe(false);
    expect(fs.existsSync(path.join(dirA, "engine.lock"))).toBe(false);
  });

  test("2 & 3 & 4. --login-only zero-downtime + re-auth id/history preservation + parallel outbox + delivery_unknown scoping + logs/wa-<N>.log + VmRSS < 22 MiB", async () => {
    const dataDir = fs.mkdtempSync(path.join(tmpDir, "multi-"));
    const dbPath = initLegacyDb(dataDir);

    const peer1Keys = generateSignalPeerKeys("84911111111@s.whatsapp.net", 1001, 1);
    const peer2Keys = generateSignalPeerKeys("84922222222@s.whatsapp.net", 2002, 2);

    const edge1 = await MockWaEdgeServer.start({
      autoAckOutbound: true,
      autoDeliveryReceiptOutbound: true,
      preKeyBundles: { "84911111111@s.whatsapp.net": peerKeysToBundle(peer1Keys) },
    });
    const edge2 = await MockWaEdgeServer.start({
      autoAckOutbound: true,
      autoDeliveryReceiptOutbound: true,
      preKeyBundles: { "84922222222@s.whatsapp.net": peerKeysToBundle(peer2Keys) },
    });

    let w1: ReturnType<typeof spawnWaWorker> | null = null;
    let w2: ReturnType<typeof spawnWaWorker> | null = null;
    let w2b: ReturnType<typeof spawnWaWorker> | null = null;
    let w999: ReturnType<typeof spawnWaWorker> | null = null;

    try {
      // Step A: Pair acc #1 via --login-only --attempt-id att-wa-1 (exits 0 cleanly, acquires NO lock)
      const wLogin1 = spawnWaWorker(waWorkerBin, dataDir, edge1.workerEnv(), ["--login-only", "--attempt-id", "att-wa-1"]);
      const p1 = await pairViaEdge({
        worker: wLogin1,
        edge: edge1,
        attemptId: "att-wa-1",
        useCliAttempt: true,
        phoneNumber: "84901000001",
        lidUser: "1100000001",
        connBaseIndex: 0,
      });
      expect(p1.loginOk.data.attemptId).toBe("att-wa-1");
      expect(p1.loginOk.data.channelAccountId).toBeGreaterThan(0);
      expect(p1.loginOk.data.accountId).toBe(p1.loginOk.data.channelAccountId);
      const acc1: number = p1.loginOk.data.channelAccountId;
      const ex1 = await Promise.race([wLogin1.proc.exited, new Promise<number>((r) => setTimeout(() => r(-99), 5000))]);
      expect(ex1).toBe(0);
      expect(fs.existsSync(path.join(dataDir, "engine.lock"))).toBe(false);

      // Step B: Start persistent worker #1 (--account-id <acc1>)
      w1 = spawnWaWorker(waWorkerBin, dataDir, edge1.workerEnv(), ["--account-id", String(acc1)]);
      const conn1Live = await edge1.waitForConnection(2, 10000);
      expect(conn1Live.isRegistration).toBe(false);

      // Step C: While worker #1 is online, pair acc #2 via --login-only --attempt-id=att-wa-2 (0 downtime on acc #1!)
      const wLogin2 = spawnWaWorker(waWorkerBin, dataDir, edge2.workerEnv(), ["--login-only", "--attempt-id=att-wa-2"]);
      const p2 = await pairViaEdge({
        worker: wLogin2,
        edge: edge2,
        attemptId: "att-wa-2",
        useCliAttempt: true,
        phoneNumber: "84901000002",
        lidUser: "1100000002",
        connBaseIndex: 0,
      });
      expect(p2.loginOk.data.attemptId).toBe("att-wa-2");
      expect(p2.loginOk.data.channelAccountId).toBeGreaterThan(acc1);
      expect(p2.loginOk.data.accountId).toBe(p2.loginOk.data.channelAccountId);
      const acc2: number = p2.loginOk.data.channelAccountId;
      expect(await Promise.race([wLogin2.proc.exited, new Promise<number>((r) => setTimeout(() => r(-99), 5000))])).toBe(0);

      // Verify worker #1 never disconnected and still replies to ping!
      expect(edge1.connections.length).toBe(3); // 0 reg, 1 login-only, 2 live w1 (no reconnect!)
      w1.send({ id: "p1", op: "ping" });
      expect((await w1.waitFor((m) => m.id === "p1")).ok).toBe("pong");

      // Step D: Seed history on acc #2 and re-auth with SAME phoneNumber -> preserves exact id & history!
      const db = openSqlite(dbPath);
      const nowIso = new Date().toISOString();
      const c2Hist = db.query(
        "INSERT INTO channel_conversations (channel_account_id, external_thread_id, kind, title, status, created_at, updated_at) VALUES (?, '84922222222@s.whatsapp.net', 'direct', 'Khach Acc 2', 'active', ?, ?)",
      ).run(acc2, nowIso, nowIso);
      const conv2Id = Number(c2Hist.lastInsertRowid);
      db.query(
        "INSERT INTO messages (conversation_id, direction, content_type, text_content, content_json, ingested_at, status) VALUES (?, 'inbound', 'text', 'WA History Preserved!', '{}', ?, 'received')",
      ).run(conv2Id, nowIso);
      db.close();

      const wReauth2 = spawnWaWorker(waWorkerBin, dataDir, edge2.workerEnv(), ["--login-only", "--attempt-id", "reauth-wa-2"]);
      const p2Re = await pairViaEdge({
        worker: wReauth2,
        edge: edge2,
        attemptId: "reauth-wa-2",
        useCliAttempt: true,
        phoneNumber: "84901000002",
        lidUser: "1100000002",
        connBaseIndex: 2,
      });
      expect(p2Re.loginOk.data.channelAccountId).toBe(acc2);
      expect(await Promise.race([wReauth2.proc.exited, new Promise<number>((r) => setTimeout(() => r(-99), 5000))])).toBe(0);

      // EOF on incomplete --login-only cleans up temp_<attempt>.db
      const wEof = spawnWaWorker(waWorkerBin, dataDir, edge2.workerEnv(), ["--login-only", "--attempt-id", "cancel-me"]);
      wEof.send({ id: "st", op: "conversationNetwork.startWhatsappQr", args: {} });
      await wEof.waitFor((m) => m.id === "st");
      expect(await wEof.close()).toBe(0);
      expect(fs.existsSync(path.join(dataDir, "whatsapp-sessions", "temp_cancel-me.db"))).toBe(false);

      // Step E: Start persistent worker #2 (--account-id <acc2>) + non-existent worker #999
      w2 = spawnWaWorker(waWorkerBin, dataDir, edge2.workerEnv(), ["--account-id", String(acc2)]);
      await edge2.waitForConnection(4, 10000);
      w999 = spawnWaWorker(waWorkerBin, dataDir, edge1.workerEnv(), ["--account-id", "999"]);
      w999.send({ id: "p999", op: "ping" });
      expect((await w999.waitFor((m) => m.id === "p999")).ok).toBe("pong");
      expect(edge1.connections.length).toBe(3); // w999 never touched acc1

      // Isolated locks mode 0600, legacy engine.lock untouched, duplicate --account-id <acc1> exits 75
      const lock1 = path.join(dataDir, "locks", `wa-${acc1}.lock`);
      const lock2 = path.join(dataDir, "locks", `wa-${acc2}.lock`);
      expect(fs.existsSync(lock1)).toBe(true);
      expect(fs.existsSync(lock2)).toBe(true);
      expect(fs.statSync(lock1).mode & 0o777).toBe(0o600);
      expect(fs.statSync(lock2).mode & 0o777).toBe(0o600);
      expect(fs.existsSync(path.join(dataDir, "engine.lock"))).toBe(false);

      const dup = spawnSync(waWorkerBin, ["--data-dir", dataDir, "--account-id", String(acc1)], { encoding: "utf8" });
      expect(dup.status).toBe(75);

      // Step F: Enqueue parallel outbox jobs for acc #1 and acc #2 -> 0 contention, right nick, channelAccountId on events
      const db2 = openSqlite(dbPath);
      const c1 = db2.query(
        "INSERT INTO channel_conversations (channel_account_id, external_thread_id, kind, title, status, created_at, updated_at) VALUES (?, '84911111111@s.whatsapp.net', 'direct', 'Khach Acc 1', 'active', ?, ?)",
      ).run(acc1, nowIso, nowIso);
      const conv1Id = Number(c1.lastInsertRowid);
      const m1 = db2.query(
        "INSERT INTO messages (conversation_id, direction, content_type, text_content, content_json, ingested_at, status) VALUES (?, 'outbound', 'text', 'SECRET_OUTBOX_ACC1', '{}', ?, 'queued')",
      ).run(conv1Id, nowIso);
      db2.query(
        "INSERT INTO message_outbox_jobs (id, message_id, channel_account_id, status, attempt_count, created_at, updated_at) VALUES ('wa-job-1', ?, ?, 'pending', 0, ?, ?)",
      ).run(m1.lastInsertRowid, acc1, nowIso, nowIso);

      const m2 = db2.query(
        "INSERT INTO messages (conversation_id, direction, content_type, text_content, content_json, ingested_at, status) VALUES (?, 'outbound', 'text', 'SECRET_OUTBOX_ACC2', '{}', ?, 'queued')",
      ).run(conv2Id, nowIso);
      db2.query(
        "INSERT INTO message_outbox_jobs (id, message_id, channel_account_id, status, attempt_count, created_at, updated_at) VALUES ('wa-job-2', ?, ?, 'pending', 0, ?, ?)",
      ).run(m2.lastInsertRowid, acc2, nowIso, nowIso);

      await pollUntil(() => {
        const rows = db2.query("SELECT id, status FROM message_outbox_jobs WHERE id IN ('wa-job-1','wa-job-2')").all() as any[];
        return rows.length === 2 && rows.every((r) => r.status === "completed");
      }, 15000, "both WA outbox jobs completed");

      // Check history preserved on acc #2
      const histRow = db2.query("SELECT text_content FROM messages WHERE conversation_id = ? AND text_content = 'WA History Preserved!'").get(conv2Id) as any;
      expect(histRow?.text_content).toBe("WA History Preserved!");

      // Check events carry channelAccountId
      const inv1 = w1.eventsByName("conversation-invalidated").find((e) => e.data?.conversationId === conv1Id);
      const inv2 = w2.eventsByName("conversation-invalidated").find((e) => e.data?.conversationId === conv2Id);
      expect(inv1?.data?.channelAccountId).toBe(acc1);
      expect(inv2?.data?.channelAccountId).toBe(acc2);

      // Step G: CRITICAL delivery_unknown recovery isolation!
      // Stop worker #2, seed a 'running' job on acc #1 (simulating in-flight send) AND a 'running' job on acc #2,
      // then restart worker #2 -> ONLY acc #2's job becomes delivery_unknown; acc #1's job MUST stay 'running'!
      await w2.close();
      w2 = null;

      const mRun1 = db2.query(
        "INSERT INTO messages (conversation_id, direction, content_type, text_content, content_json, ingested_at, status) VALUES (?, 'outbound', 'text', 'inflight-acc1', '{}', ?, 'sending')",
      ).run(conv1Id, nowIso);
      db2.query(
        "INSERT INTO message_outbox_jobs (id, message_id, channel_account_id, status, attempt_count, created_at, updated_at) VALUES ('wa-run-1', ?, ?, 'running', 1, ?, ?)",
      ).run(mRun1.lastInsertRowid, acc1, nowIso, nowIso);

      const mRun2 = db2.query(
        "INSERT INTO messages (conversation_id, direction, content_type, text_content, content_json, ingested_at, status) VALUES (?, 'outbound', 'text', 'inflight-acc2', '{}', ?, 'sending')",
      ).run(conv2Id, nowIso);
      db2.query(
        "INSERT INTO message_outbox_jobs (id, message_id, channel_account_id, status, attempt_count, created_at, updated_at) VALUES ('wa-run-2', ?, ?, 'running', 1, ?, ?)",
      ).run(mRun2.lastInsertRowid, acc2, nowIso, nowIso);

      w2b = spawnWaWorker(waWorkerBin, dataDir, edge2.workerEnv(), ["--account-id", String(acc2)]);
      await edge2.waitForConnection(5, 10000);
      await pollUntil(() => {
        const j2 = db2.query("SELECT status FROM message_outbox_jobs WHERE id = 'wa-run-2'").get() as any;
        return j2?.status === "failed";
      }, 10000, "wa-run-2 recovered to delivery_unknown");

      const j1After = db2.query("SELECT status FROM message_outbox_jobs WHERE id = 'wa-run-1'").get() as any;
      const m1After = db2.query("SELECT status, error_code FROM messages WHERE id = ?").get(mRun1.lastInsertRowid) as any;
      const m2After = db2.query("SELECT status, error_code FROM messages WHERE id = ?").get(mRun2.lastInsertRowid) as any;
      db2.close();

      expect(j1After.status).toBe("running");
      expect(m1After.status).toBe("sending");
      expect(m1After.error_code).toBeNull();
      expect(m2After.status).toBe("failed");
      expect(m2After.error_code).toBe("delivery_unknown");

      // Step H: Isolated diagnostic logs logs/wa-<N>.log mode 0600 with acc=<N> and 0 PII
      const log1Path = path.join(dataDir, "logs", `wa-${acc1}.log`);
      const log2Path = path.join(dataDir, "logs", `wa-${acc2}.log`);
      expect(fs.existsSync(log1Path)).toBe(true);
      expect(fs.existsSync(log2Path)).toBe(true);
      expect(fs.statSync(log1Path).mode & 0o777).toBe(0o600);
      expect(fs.statSync(log2Path).mode & 0o777).toBe(0o600);
      const log1 = fs.readFileSync(log1Path, "utf8");
      const log2 = fs.readFileSync(log2Path, "utf8");
      expect(log1).toContain(`acc=${acc1}`);
      expect(log2).toContain(`acc=${acc2}`);
      expect(log1).not.toContain("SECRET_OUTBOX_ACC1");
      expect(log2).not.toContain("SECRET_OUTBOX_ACC2");

      // Step I: Real VmRSS < 22 MiB per worker
      const rss1 = readRssKb(w1.proc.pid);
      const rss2 = readRssKb(w2b.proc.pid);
      console.log(`[RS569 rsale-wa-worker] acc=${acc1} VmRSS=${rss1} kB (${(rss1 / 1024).toFixed(2)} MiB), acc=${acc2} VmRSS=${rss2} kB (${(rss2 / 1024).toFixed(2)} MiB)`);
      expect(rss1).toBeGreaterThan(0);
      expect(rss2).toBeGreaterThan(0);
      expect(rss1).toBeLessThan(22 * 1024);
      expect(rss2).toBeLessThan(22 * 1024);
    } finally {
      if (w1) await w1.close();
      if (w2) await w2.close();
      if (w2b) await w2b.close();
      if (w999) await w999.close();
      await edge1.close();
      await edge2.close();
    }
  }, 60000);
});
