// RS #403: black-box E2E of the WhatsApp profile-picture fetcher of `rustsale-wa-worker` over `mock_wa_edge.ts`.
//
// Run:
//   bun test rul-core/wa/tests/wa_worker_avatar.test.ts
//   RUSTSALE_WA_WORKER_BIN=/path/to/rustsale-wa-worker bun test rul-core/wa/tests/wa_worker_avatar.test.ts
//
// Covers: (a) 1:1 contact IQ + identity write, (b) group -> channel_conversations, (c) 401/404 -> cooldown without re-query / crash,
// (d) non-https urls rejected without DB pollution, (e) per-window cap, TTL / cooldown / existing avatar respected.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  initLegacyDb,
  MockWaEdgeServer,
  openSqlite,
  resolveWaWorkerBin,
  spawnWaWorker,
  type MockProfilePicReply,
  type RecordedProfilePicRequest,
} from "./mock_wa_edge";

let suiteTmpDir = "";
let waWorkerBin: string | null = null;

beforeAll(() => {
  suiteTmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "rsv4-wa-avatar-"));
  waWorkerBin = resolveWaWorkerBin(path.join(suiteTmpDir, "bin"));
  if (!waWorkerBin) {
    console.log("[wa_worker_avatar] RUSTSALE_WA_WORKER_BIN not set and build script absent: skipping E2E cases.");
  }
});

afterAll(() => {
  if (suiteTmpDir && fs.existsSync(suiteTmpDir)) fs.rmSync(suiteTmpDir, { recursive: true, force: true });
});

function skipIfNoWorker(name: string): boolean {
  if (!waWorkerBin) {
    console.log(`[wa_worker_avatar] SKIP (${name}): no worker binary`);
    return true;
  }
  return false;
}

async function pollUntil(cond: () => boolean, timeoutMs = 10000, intervalMs = 50, label = "condition"): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (cond()) return;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`Timeout after ${timeoutMs}ms waiting for ${label}`);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Complete QR pairing against the mock edge; returns the new WhatsApp account id once the worker is logged in. */
async function pairWorker(opts: {
  worker: ReturnType<typeof spawnWaWorker>;
  edge: MockWaEdgeServer;
  attemptId: string;
  phoneNumber: string;
}): Promise<number> {
  const { worker, edge, attemptId, phoneNumber } = opts;
  const refs = ["REF-AV-1", "REF-AV-2", "REF-AV-3"];
  const acctPriv = crypto.randomBytes(32);
  worker.send({ id: `qr-${attemptId}`, op: "conversationNetwork.startWhatsappQr", args: { attempt_id: attemptId } });
  const startReply = await worker.waitFor((m) => m.id === `qr-${attemptId}`, 10000);
  expect(startReply.ok).toBeNull();

  const conn0 = await edge.waitForConnection(0, 10000);
  const pairDevIq = conn0.sendPairDevice(refs, `pd-${attemptId}`);
  await conn0.waitPairDeviceAck(pairDevIq, 8000);
  const qr1 = await worker.waitFor((m) => m.event === "whatsapp-qr-code" && m.data?.attemptId === attemptId, 10000);
  const qrParts = String(qr1.data.qrRaw).split(",");
  const idPub = Buffer.from(qrParts[2]!, "base64");
  const advSecret = Buffer.from(qrParts[3]!, "base64");
  const ps = conn0.sendPairSuccess({
    jid: `${phoneNumber}:12@s.whatsapp.net`,
    lid: `9988776655:12@lid`,
    idPub,
    advSecret,
    acctPriv,
    keyIndex: 5,
    bizName: "RustSale Shop",
    platform: "android",
  });
  await conn0.waitPairDeviceSign(
    { verifyIdPub: idPub, verifyInnerDetails: ps.innerDetails, verifyAcctPub: ps.acctPub, isHosted: false },
    10000,
  );
  conn0.sendStreamError(515);
  await edge.waitForConnection(1, 10000);
  const loginOk = await worker.waitFor(
    (m) => m.event === "whatsapp-login-success" && m.data?.attemptId === attemptId,
    10000,
  );
  return Number(loginOk.data.accountId);
}

interface IdentitySeed {
  phone: string;
  avatar?: string | null;
  syncedAgoSql?: string; // sqlite modifier, e.g. "-1 hour"
  retryInSql?: string; // sqlite modifier, e.g. "+1 hour"
}

function seedIdentity(db: ReturnType<typeof openSqlite>, acc: number, s: IdentitySeed) {
  const ts = "strftime('%Y-%m-%dT%H:%M:%fZ','now')";
  db.query(
    `INSERT INTO channel_identities (channel, channel_account_id, identity_namespace, external_id, normalized_address, avatar_url,
       profile_synced_at, next_profile_retry_at, created_at, updated_at)
     VALUES ('whatsapp', ?1, 'phone', ?2, ?2, ?3,
       ${s.syncedAgoSql ? `strftime('%Y-%m-%dT%H:%M:%fZ','now','${s.syncedAgoSql}')` : "NULL"},
       ${s.retryInSql ? `strftime('%Y-%m-%dT%H:%M:%fZ','now','${s.retryInSql}')` : "NULL"},
       ${ts}, ${ts})`,
  ).run(acc, s.phone, s.avatar ?? null);
}

function seedConversation(db: ReturnType<typeof openSqlite>, acc: number, thread: string, kind: "direct" | "group", avatar: string | null = null) {
  db.query(
    `INSERT INTO channel_conversations (channel_account_id, external_thread_id, kind, title, avatar_url, created_at, updated_at)
     VALUES (?1, ?2, ?3, 'seed', ?4, strftime('%Y-%m-%dT%H:%M:%fZ','now'), '2000-01-01T00:00:00.000Z')`,
  ).run(acc, thread, kind, avatar);
}

interface Scenario {
  dir: string;
  dbPath: string;
  edge: MockWaEdgeServer;
  worker: ReturnType<typeof spawnWaWorker>;
  acc: number;
  tOnline: number;
  requests: RecordedProfilePicRequest[];
}

async function startScenario(
  name: string,
  reply: (req: RecordedProfilePicRequest) => MockProfilePicReply,
  env: Record<string, string>,
  phone: string,
): Promise<Scenario> {
  const dir = path.join(suiteTmpDir, name);
  const dbPath = initLegacyDb(dir);
  const edge = await MockWaEdgeServer.start({
    autoRespondPing: true,
    autoRespondPreKey: true,
    profilePicture: reply,
  });
  const worker = spawnWaWorker(waWorkerBin!, dir, edge.workerEnv(env));
  const acc = await pairWorker({ worker, edge, attemptId: `att-${name}`, phoneNumber: phone });
  return { dir, dbPath, edge, worker, acc, tOnline: Date.now(), requests: edge.profilePicRequests };
}

async function stopScenario(s: Scenario) {
  await s.worker.close().catch(() => {});
  await s.edge.close();
}

const FAST = {
  RUSTSALE_WA_AVATAR_WARMUP_MS: "0",
  RUSTSALE_WA_AVATAR_GAP_MS: "30",
  RUSTSALE_WA_AVATAR_CYCLE_MS: "600000",
  RUSTSALE_WA_AVATAR_MAX: "20",
  RUSTSALE_WA_AVATAR_PASS_MS: "300",
};

function row<T>(dbPath: string, sql: string, ...args: unknown[]): T {
  const db = openSqlite(dbPath, { readonly: true });
  try {
    return db.query(sql).get(...(args as never[])) as T;
  } finally {
    db.close();
  }
}

describe("rustsale-wa-worker: WhatsApp profile-picture fetch (RS #403)", () => {
  test("(a)+(b) contact and group: correct IQ, https url stored in identity / direct conversation / group conversation; warm-up respected", async () => {
    if (skipIfNoWorker("avatar a+b")) return;
    const url = "https://pps.whatsapp.net/v/t61.24694-24/abc_def.jpg?ccb=11-4&oh=01_X&oe=65A1B2C3&_nc_sid=5e03e0";
    const gurl = "https://pps.whatsapp.net/v/t61.24694-24/group.jpg?ccb=11-4&oe=65A1B2C3";
    const s = await startScenario(
      "ab",
      (req) => (req.to.endsWith("@g.us") ? { url: gurl } : { url }),
      { ...FAST, RUSTSALE_WA_AVATAR_WARMUP_MS: "1500" },
      "84901234601",
    );
    try {
      const db = openSqlite(s.dbPath);
      try {
        seedIdentity(db, s.acc, { phone: "84907770001" });
        seedConversation(db, s.acc, "84907770001@s.whatsapp.net", "direct");
        seedConversation(db, s.acc, "120363000000000001@g.us", "group");
      } finally {
        db.close();
      }
      await pollUntil(() => s.requests.length >= 2, 15000, 50, "two profile-picture IQs");
      const first = s.requests[0]!;
      expect(first.atMs - s.tOnline).toBeGreaterThanOrEqual(1000); // no burst right after connect

      const byTo = new Map(s.requests.map((r) => [r.to, r]));
      const c = byTo.get("84907770001@s.whatsapp.net")!;
      expect(c).toBeDefined();
      expect(c.iqType).toBe("get");
      expect(c.pictureType).toBe("preview");
      expect(c.query).toBe("url");
      expect(c.iqId.startsWith("av-")).toBe(true);
      expect(byTo.get("120363000000000001@g.us")).toBeDefined();

      await pollUntil(
        () =>
          row<{ a: string | null }>(s.dbPath, "SELECT avatar_url AS a FROM channel_identities WHERE external_id = '84907770001'").a === url &&
          row<{ a: string | null }>(s.dbPath, "SELECT avatar_url AS a FROM channel_conversations WHERE kind = 'group'").a === gurl,
        8000,
        50,
        "avatars stored",
      );
      const idn = row<{ a: string; s: string | null; e: string | null; n: number; r: string | null }>(
        s.dbPath,
        "SELECT avatar_url a, profile_synced_at s, profile_sync_error e, profile_sync_attempts n, next_profile_retry_at r FROM channel_identities WHERE external_id = '84907770001'",
      );
      expect(idn.a).toBe(url);
      expect(idn.s).toMatch(/^\d{4}-\d{2}-\d{2}T/);
      expect(idn.e).toBeNull();
      expect(idn.n).toBe(0);
      expect(idn.r).toBeNull();
      const direct = row<{ a: string | null; u: string }>(s.dbPath, "SELECT avatar_url a, updated_at u FROM channel_conversations WHERE kind = 'direct'");
      expect(direct.a).toBe(url);
      const grp = row<{ a: string | null; u: string }>(s.dbPath, "SELECT avatar_url a, updated_at u FROM channel_conversations WHERE kind = 'group'");
      expect(grp.u > "2000-01-01T00:00:00.000Z").toBe(true);

      // filled rows are never asked again
      const n = s.requests.length;
      await sleep(1200);
      expect(s.requests.length).toBe(n);
      expect(s.worker.proc.exitCode).toBeNull();
      expect(await s.worker.close()).toBe(0);
    } finally {
      await stopScenario(s);
    }
  }, 45000);

  test("(c) 404 / 401 / no-picture / timeout-free errors: worker alive, cooldown recorded, no immediate re-query", async () => {
    if (skipIfNoWorker("avatar c")) return;
    const replies: Record<string, MockProfilePicReply> = {
      "84907771404@s.whatsapp.net": { error: 404 },
      "84907771401@s.whatsapp.net": { error: 401 },
      "84907771500@s.whatsapp.net": { error: 500 },
      "84907771000@s.whatsapp.net": "nopic",
      "120363000000000404@g.us": { error: 404 },
    };
    const s = await startScenario("c", (req) => replies[req.to] ?? "ignore", FAST, "84901234602");
    try {
      const db = openSqlite(s.dbPath);
      try {
        for (const p of ["84907771404", "84907771401", "84907771500", "84907771000"]) seedIdentity(db, s.acc, { phone: p });
        seedConversation(db, s.acc, "120363000000000404@g.us", "group");
      } finally {
        db.close();
      }
      await pollUntil(() => s.requests.length >= 5, 15000, 50, "five profile-picture IQs");
      await pollUntil(
        () =>
          row<{ c: number }>(s.dbPath, "SELECT COUNT(*) c FROM channel_identities WHERE profile_sync_error IS NOT NULL").c === 4,
        8000,
        50,
        "cooldown recorded",
      );
      const hidden = row<{ a: string | null; e: string; n: number; r: string; s: string }>(
        s.dbPath,
        "SELECT avatar_url a, profile_sync_error e, profile_sync_attempts n, next_profile_retry_at r, profile_synced_at s FROM channel_identities WHERE external_id = '84907771404'",
      );
      expect(hidden.a).toBeNull();
      expect(hidden.e).toBe("wa_profile_pic_unavailable");
      expect(hidden.n).toBe(1);
      expect(hidden.r > hidden.s).toBe(true); // retry strictly in the future of the sync mark
      const unauth = row<{ a: string | null; e: string }>(s.dbPath, "SELECT avatar_url a, profile_sync_error e FROM channel_identities WHERE external_id = '84907771401'");
      expect(unauth.a).toBeNull();
      expect(unauth.e).toBe("wa_profile_pic_unavailable");
      const nopic = row<{ e: string }>(s.dbPath, "SELECT profile_sync_error e FROM channel_identities WHERE external_id = '84907771000'");
      expect(nopic.e).toBe("wa_profile_pic_unavailable");
      const transient = row<{ e: string; s: string | null }>(s.dbPath, "SELECT profile_sync_error e, profile_synced_at s FROM channel_identities WHERE external_id = '84907771500'");
      expect(transient.e).toBe("wa_profile_pic_error");
      expect(transient.s).toBeNull();
      expect(row<{ a: string | null }>(s.dbPath, "SELECT avatar_url a FROM channel_conversations WHERE kind = 'group'").a).toBeNull();

      // several pass intervals later nothing is asked twice and the worker is still healthy
      const n = s.requests.length;
      await sleep(2500);
      expect(s.requests.length).toBe(n);
      expect(new Set(s.requests.map((r) => r.to)).size).toBe(n);
      expect(s.worker.proc.exitCode).toBeNull();
      expect(await s.worker.close()).toBe(0);
    } finally {
      await stopScenario(s);
    }
  }, 45000);

  test("(c2) unanswered IQ times out as transient without blocking later candidates or the worker", async () => {
    if (skipIfNoWorker("avatar c2")) return;
    const ok = "https://pps.whatsapp.net/v/t61.24694-24/after-timeout.jpg";
    const s = await startScenario(
      "c2",
      (req) => (req.to.startsWith("84907772001") ? "ignore" : { url: ok }),
      FAST,
      "84901234603",
    );
    try {
      const db = openSqlite(s.dbPath);
      try {
        seedIdentity(db, s.acc, { phone: "84907772001" });
        seedIdentity(db, s.acc, { phone: "84907772002" });
      } finally {
        db.close();
      }
      await pollUntil(
        () => row<{ a: string | null }>(s.dbPath, "SELECT avatar_url a FROM channel_identities WHERE external_id = '84907772002'").a === ok,
        40000,
        100,
        "second contact stored after the first one timed out",
      );
      await pollUntil(
        () => row<{ e: string | null }>(s.dbPath, "SELECT profile_sync_error e FROM channel_identities WHERE external_id = '84907772001'").e === "wa_profile_pic_error",
        40000,
        100,
        "timeout recorded",
      );
      expect(s.requests.filter((r) => r.to.startsWith("84907772001")).length).toBe(1);
      expect(s.worker.proc.exitCode).toBeNull();
    } finally {
      await stopScenario(s);
    }
  }, 60000);

  test("(d) non-https / malformed urls are rejected: no DB pollution, treated as unavailable", async () => {
    if (skipIfNoWorker("avatar d")) return;
    const bad: Record<string, string> = {
      "84907773001": "javascript:alert(1)",
      "84907773002": "",
      "84907773003": "file:///etc/passwd",
      "84907773004": "data:image/png;base64,AAAA",
      "84907773005": "http://pps.whatsapp.net/v/plain-http.jpg",
      "84907773006": "https://pps.whatsapp.net/v/" + "a".repeat(2100),
      "84907773007": "https://user:pw@evil.example/x.jpg",
      "84907773008": "https:///no-host.jpg",
      "84907773009": "https://pps.whatsapp.net/v/x.jpg\"onerror=\"alert(1)",
    };
    const s = await startScenario(
      "d",
      (req) => {
        const u = bad[req.to.split("@")[0]!];
        return u === undefined ? "ignore" : { url: u };
      },
      { ...FAST, RUSTSALE_WA_AVATAR_MAX: "20" },
      "84901234604",
    );
    try {
      const db = openSqlite(s.dbPath);
      try {
        for (const p of Object.keys(bad)) seedIdentity(db, s.acc, { phone: p });
        seedConversation(db, s.acc, "84907773001@s.whatsapp.net", "direct");
      } finally {
        db.close();
      }
      await pollUntil(() => s.requests.length >= Object.keys(bad).length, 20000, 50, "all malformed answers served");
      await pollUntil(
        () =>
          row<{ c: number }>(s.dbPath, "SELECT COUNT(*) c FROM channel_identities WHERE profile_sync_error = 'wa_profile_pic_unavailable'").c ===
          Object.keys(bad).length,
        10000,
        50,
        "all rejected urls put on cooldown",
      );
      expect(row<{ c: number }>(s.dbPath, "SELECT COUNT(*) c FROM channel_identities WHERE avatar_url IS NOT NULL").c).toBe(0);
      expect(row<{ c: number }>(s.dbPath, "SELECT COUNT(*) c FROM channel_conversations WHERE avatar_url IS NOT NULL").c).toBe(0);
      const n = s.requests.length;
      await sleep(1500);
      expect(s.requests.length).toBe(n);
      expect(s.worker.proc.exitCode).toBeNull();
    } finally {
      await stopScenario(s);
    }
  }, 60000);

  test("(e) per-window cap; existing avatar, fresh sync mark and pending retry are never queried; blank avatar is", async () => {
    if (skipIfNoWorker("avatar e")) return;
    const url = "https://pps.whatsapp.net/v/t61.24694-24/cap.jpg";
    const s = await startScenario(
      "e",
      () => ({ url }),
      { ...FAST, RUSTSALE_WA_AVATAR_MAX: "2", RUSTSALE_WA_AVATAR_CYCLE_MS: "600000" },
      "84901234605",
    );
    try {
      const db = openSqlite(s.dbPath);
      try {
        seedIdentity(db, s.acc, { phone: "84907774001", avatar: "https://pps.whatsapp.net/v/existing.jpg" }); // already has one
        seedIdentity(db, s.acc, { phone: "84907774002", syncedAgoSql: "-1 hour" }); // inside the 24 h TTL
        seedIdentity(db, s.acc, { phone: "84907774003", retryInSql: "+1 hour" }); // cooldown pending
        seedIdentity(db, s.acc, { phone: "84907774004" });
        seedIdentity(db, s.acc, { phone: "84907774005", avatar: "   " }); // blank counts as missing
        seedIdentity(db, s.acc, { phone: "84907774006" });
        seedIdentity(db, s.acc, { phone: "84907774007" });
      } finally {
        db.close();
      }
      await pollUntil(() => s.requests.length >= 2, 15000, 50, "first window");
      await sleep(2000); // many pass intervals: the cap keeps the rest back
      expect(s.requests.length).toBe(2);
      expect(s.requests.map((r) => r.to)).toEqual(["84907774004@s.whatsapp.net", "84907774005@s.whatsapp.net"]);
      for (const r of s.requests) {
        expect(["84907774001", "84907774002", "84907774003"].some((p) => r.to.startsWith(p))).toBe(false);
      }
      expect(row<{ a: string }>(s.dbPath, "SELECT avatar_url a FROM channel_identities WHERE external_id = '84907774001'").a).toBe(
        "https://pps.whatsapp.net/v/existing.jpg",
      );
      expect(row<{ a: string }>(s.dbPath, "SELECT avatar_url a FROM channel_identities WHERE external_id = '84907774005'").a).toBe(url);
      expect(s.worker.proc.exitCode).toBeNull();
    } finally {
      await stopScenario(s);
    }
  }, 45000);

  test("fetch can be switched off (RUSTSALE_WA_AVATAR_FETCH=0): no IQ is ever sent", async () => {
    if (skipIfNoWorker("avatar off")) return;
    const s = await startScenario("off", () => ({ url: "https://pps.whatsapp.net/v/x.jpg" }), { ...FAST, RUSTSALE_WA_AVATAR_FETCH: "0" }, "84901234606");
    try {
      const db = openSqlite(s.dbPath);
      try {
        seedIdentity(db, s.acc, { phone: "84907775001" });
      } finally {
        db.close();
      }
      await sleep(2000);
      expect(s.requests.length).toBe(0);
      expect(s.worker.proc.exitCode).toBeNull();
    } finally {
      await stopScenario(s);
    }
  }, 30000);
});
