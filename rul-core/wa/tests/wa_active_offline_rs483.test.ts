/**
 * RS #483: a WhatsApp companion that stays PASSIVE gets no phone message at all. whatsapp-rust 0.7.0 (client/node_io.rs:1139 set_passive(false),
 * handlers/ib.rs offline_preview, client/offline_resume.rs) leaves passive mode with <iq xmlns="passive" type="set"><active/></iq> and then pulls the
 * backlog with <ib><offline_batch count="200"/></ib> after every batch ("without those requests the backlog is silently dropped after the primer").
 * The mock edge behaves like the real one: NOTHING is sent before the active IQ, only a primer after it, the rest per offline_batch.
 *   (1) the active IQ goes out on the login connection (and the unified session ib before it); its answer is logged (active_iq ok=1)
 *   (2) a backlog of 12 stanzas (primer 3, batches of 4) is fully ingested; offline_batch is sent once per batch; <ib><offline/> ends it; the log says so
 *   (3) live messages that the edge sends only after the backlog are ingested too
 *   (4) a refused active IQ is logged (active_iq ok=0 code=406) and the worker stays alive
 *   (5) each reconnect (515 / drop) leaves passive mode again (active IQ + a fresh pull on the new connection)
 *
 *   RUSTSALE_WA_WORKER_BIN=/path/rustsale-wa-worker bun test rul-core/wa/tests/wa_active_offline_rs483.test.ts
 * Everything lives in a mkdtemp dir under /tmp (no real user data).
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  encodeWaTextMessage,
  initLegacyDb,
  MockSignalSession,
  MockWaEdgeServer,
  resolveWaWorkerBin,
  spawnWaWorker,
  type MockWaEdgeConn,
  type MockWaEdgeOptions,
  openSqlite,
} from "./mock_wa_edge";

let suiteTmpDir = "";
let waWorkerBin: string | null = null;

beforeAll(() => {
  suiteTmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "rs483-wa-"));
  waWorkerBin = resolveWaWorkerBin(path.join(suiteTmpDir, "bin"));
  if (!waWorkerBin) console.log("[wa_active_offline_rs483] no rustsale-wa-worker binary (set RUSTSALE_WA_WORKER_BIN): skipping");
}, 600_000);
afterAll(() => {
  if (suiteTmpDir && fs.existsSync(suiteTmpDir)) fs.rmSync(suiteTmpDir, { recursive: true, force: true });
});

const skip = () => !waWorkerBin;
const T = 90_000;

async function pollUntil(cond: () => boolean, timeoutMs = 10000, intervalMs = 50, label = "condition"): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (cond()) return;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`Timeout after ${timeoutMs}ms waiting for ${label}`);
}

const SELF_PN = "84901234577";
const OWN_LID = "9988776644";
const CONTACT_PN = "84911111111";
const CONTACT_JID = `${CONTACT_PN}@s.whatsapp.net`;

async function pair(worker: ReturnType<typeof spawnWaWorker>, edge: MockWaEdgeServer, attemptId: string) {
  const idAcctPriv = crypto.randomBytes(32);
  worker.send({ id: `qr-${attemptId}`, op: "conversationNetwork.startWhatsappQr", args: { attempt_id: attemptId } });
  const startReply = await worker.waitFor((m) => m.id === `qr-${attemptId}`, 10000);
  expect(startReply.ok).toBeNull();
  const conn0 = await edge.waitForConnection(0, 10000);
  const iq = conn0.sendPairDevice(["REF-O-1", "REF-O-2", "REF-O-3"], `pd-${attemptId}`);
  await conn0.waitPairDeviceAck(iq, 8000);
  const qr1 = await worker.waitFor((m) => m.event === "whatsapp-qr-code" && m.data?.attemptId === attemptId, 10000);
  const qp = String(qr1.data.qrRaw).split(",");
  const idPub = Buffer.from(qp[2]!, "base64");
  const advSecret = Buffer.from(qp[3]!, "base64");
  const ps = conn0.sendPairSuccess({
    jid: `${SELF_PN}:12@s.whatsapp.net`,
    lid: `${OWN_LID}:12@lid`,
    idPub,
    advSecret,
    acctPriv: idAcctPriv,
    keyIndex: 5,
    bizName: "RustSale Shop",
    platform: "android",
  });
  await conn0.waitPairDeviceSign(
    { verifyIdPub: idPub, verifyInnerDetails: ps.innerDetails, verifyAcctPub: ps.acctPub, isHosted: false },
    10000,
  );
  conn0.sendStreamError(515);
  const conn1 = await edge.waitForConnection(1, 10000);
  const loginOk = await worker.waitFor((m) => m.event === "whatsapp-login-success" && m.data?.attemptId === attemptId, 10000);
  return { conn1, accountId: Number(loginOk.data.accountId) };
}

type Script = NonNullable<MockWaEdgeOptions["offlineSync"]>;

async function makeRig(name: string, mk: (sendText: (c: MockWaEdgeConn, id: string, text: string, extra?: Record<string, string>) => void) => Script, extra: Partial<MockWaEdgeOptions> = {}) {
  const dataDir = path.join(suiteTmpDir, name);
  const dbPath = initLegacyDb(dataDir);
  let edgeRef: MockWaEdgeServer | null = null;
  const sendText = (c: MockWaEdgeConn, id: string, text: string, extraAttrs?: Record<string, string>) => {
    const e = edgeRef!;
    const b = e.latestClientPreKeyBundle()!;
    const sess = MockSignalSession.initAlice(e.getOrCreatePeerKeys(CONTACT_JID), { ...b, oneTimePreKeyId: undefined, oneTimePreKeyPub: undefined });
    c.sendInboundSignal1to1({ id, from: CONTACT_JID, notify: "Khach RS483", session: sess, protoBytes: encodeWaTextMessage(text), extraAttrs });
  };
  const edge = await MockWaEdgeServer.start({
    autoRespondPing: true,
    autoRespondMediaConn: true,
    autoRespondPreKey: true,
    profilePicture: () => ({ error: 404 }),
    offlineSync: mk(sendText),
    ...extra,
  });
  edgeRef = edge;
  const worker = spawnWaWorker(waWorkerBin!, dataDir, edge.workerEnv({ RUSTSALE_WA_GROUPS_SYNC: "0" }));
  const { conn1, accountId } = await pair(worker, edge, `p-${name}`);
  const db = openSqlite(dbPath);
  return {
    edge,
    worker,
    conn: conn1,
    accountId,
    db,
    dataDir,
    stop: async () => {
      db.close();
      await worker.close().catch(() => {});
      await edge.close();
    },
  };
}
type Rig = Awaited<ReturnType<typeof makeRig>>;

const hasMsg = (db: Database, pmid: string) =>
  db.query("SELECT 1 x FROM messages WHERE provider_message_id = ?1").get(pmid) !== null;
const countMsgs = (db: Database, prefix: string) =>
  (db.query("SELECT COUNT(*) c FROM messages WHERE provider_message_id LIKE ?1").get(`${prefix}%`) as { c: number }).c;
const dlog = (rig: Rig) => {
  const f = path.join(rig.dataDir, "logs", "wa-worker.log");
  return fs.existsSync(f) ? fs.readFileSync(f, "utf8") : "";
};

describe("RS #483 active IQ + offline pull (wa-worker real binary, temp DB, mock edge that stays silent while passive)", () => {
  test("the worker leaves passive mode: unified_session ib, then <iq xmlns=passive><active/></iq> on the login connection; the answer is logged", async () => {
    if (skip()) return;
    const rig = await makeRig("active", (send) => ({
      backlog: [],
      live: [(c) => send(c, "RS483-LIVE-1", "tin live sau active")],
    }));
    try {
      await pollUntil(() => hasMsg(rig.db, "RS483-LIVE-1"), 15000, 50, "live message sent by the edge only after the active IQ");
      const act = rig.edge.passiveIqs.filter((x) => x.child === "active");
      expect(act.length).toBeGreaterThanOrEqual(1);
      expect(act[0]!.connIndex).toBe(1); // the login connection, not the pairing one
      expect(rig.edge.passiveIqs.filter((x) => x.connIndex === 0).length).toBe(0);
      const us = rig.edge.ibReceived.find((x) => x.child === "unified_session");
      expect(us).toBeDefined();
      expect(us!.attrs.id).toMatch(/^\d+$/);
      expect(Number(us!.attrs.id)).toBeLessThan(604800000);
      expect(us!.atMs).toBeLessThanOrEqual(act[0]!.atMs);
      await pollUntil(() => / ev=active_iq ok=1 code=0\n/.test(dlog(rig)), 10000, 50, "active_iq ok=1 log line");
    } finally {
      await rig.stop();
    }
  }, T);

  test("backlog of 12 (primer 3, batches of 4): every stanza arrives, one offline_batch per batch, then <ib><offline/> and the live message", async () => {
    if (skip()) return;
    const N = 12;
    const rig = await makeRig("backlog", (send) => ({
      backlog: Array.from({ length: N }, (_, i) => (c: MockWaEdgeConn) => send(c, `RS483-B${String(i).padStart(2, "0")}`, `tin offline ${i}`, { offline: String(N - i) })),
      live: [(c) => send(c, "RS483-LIVE-2", "tin live sau backlog")],
      primer: 3,
      batchSize: 4,
    }));
    try {
      await pollUntil(() => countMsgs(rig.db, "RS483-B") === N, 25000, 50, "all 12 backlog messages ingested");
      await pollUntil(() => hasMsg(rig.db, "RS483-LIVE-2"), 15000, 50, "live message after the backlog");
      // primer 3 -> 7 -> 11 -> 12: at least three batch requests (every request releases at most 4 stanzas), each asking for 200.
      // The worker schedules the next request 100 ms (wall clock) after the first stanza of the previous batch is COUNTED, so a slow
      // runner can fire it before the rest of the previous batch is counted, and a late stanza of an older batch can arm one more
      // request: the exact number of requests and the exact `proc` at each request are timing, not contract (RS #583).
      // every request the worker logged has reached the edge (a request is logged when sent, the edge records it when read)
      const loggedBatches = () => (dlog(rig).match(/ ev=offline_batch n=\d+ total=12 /g) ?? []).length;
      const edgeBatches = () => rig.edge.ibReceived.filter((x) => x.child === "offline_batch");
      await pollUntil(() => edgeBatches().length === loggedBatches(), 5000, 20, "edge saw every offline_batch the worker logged");
      const batches = edgeBatches();
      expect(batches.length).toBeGreaterThanOrEqual(3);
      for (const b of batches) expect(b.attrs.count).toBe("200");
      expect(rig.edge.offlineSent.get(1)).toBe(N);
      const lg = dlog(rig);
      expect(/ ev=ib child=offline_preview n=12 msgs=12\n/.test(lg)).toBe(true);
      expect(/ ev=offline_batch n=1 total=12 proc=0\n/.test(lg)).toBe(true);
      // Deterministic contract of `proc` (stanzas counted when request n was sent): request 1 comes from the preview (0); every later request
      // is armed by a counted stanza (>= 1), cannot exceed what the edge had released when the request arrived, grows strictly, and stays
      // below the total (at proc >= total the sync is over and no request is sent).
      const procs = [...lg.matchAll(/ ev=offline_batch n=(\d+) total=12 proc=(\d+)\n/g)].map((m) => [Number(m[1]), Number(m[2])] as const);
      expect(procs.map((x) => x[0])).toEqual(batches.map((_, i) => i + 1));
      expect(procs[0]![1]).toBe(0);
      for (let i = 1; i < procs.length; i++) {
        expect(procs[i]![1]).toBeGreaterThanOrEqual(1);
        expect(procs[i]![1]).toBeLessThanOrEqual(batches[i]!.offlineSentBefore!);
        expect(procs[i]![1]).toBeGreaterThan(procs[i - 1]![1]);
        expect(procs[i]![1]).toBeLessThan(N);
      }
      // Debounce (RS #590): request k+1 is scheduled OF_DEBOUNCE_MS (100 ms) after a stanza that arrived AFTER request k was sent, so the worker's own
      // `t=` stamps (CLOCK_REALTIME ms) of two consecutive offline_batch lines are >= 100 apart whatever the runner speed. A worker that lost the
      // debounce (offline_batch after every stanza, 12 requests) still reaches the edge and ingests all 12, but breaks this spacing.
      const stamps = [...lg.matchAll(/^t=(\d+) ev=offline_batch n=\d+ total=12 proc=\d+$/gm)].map((m) => Number(m[1]));
      expect(stamps.length).toBe(procs.length);
      for (let i = 1; i < stamps.length; i++) expect(stamps[i]! - stamps[i - 1]!).toBeGreaterThanOrEqual(100);
      expect(new RegExp(` ev=offline_done total=12 proc=12 n=${batches.length}\\n`).test(lg)).toBe(true);
      expect(/ ev=ib child=offline n=12 msgs=12\n/.test(lg)).toBe(true);
      // the heartbeat counters see the messages (the field report showed msg=0 forever)
      expect((rig.db.query("SELECT COUNT(*) c FROM channel_conversations").get() as { c: number }).c).toBe(1);
    } finally {
      await rig.stop();
    }
  }, T);

  test("a refused active IQ is logged (ok=0 code=406) and the worker stays up", async () => {
    if (skip()) return;
    const rig = await makeRig("refused", () => ({ backlog: [] }), { activeIqReply: "error" });
    try {
      await pollUntil(() => / ev=active_iq ok=0 code=406\n/.test(dlog(rig)), 15000, 50, "active_iq ok=0 code=406");
      // still alive: it answers a request
      rig.worker.send({ id: "ping-483", op: "ping", args: {} });
      const r = await rig.worker.waitFor((m) => m.id === "ping-483", 10000);
      expect(r).toBeDefined();
    } finally {
      await rig.stop();
    }
  }, T);

  test("a reconnect leaves passive mode again and pulls a fresh backlog on the new connection", async () => {
    if (skip()) return;
    const rig = await makeRig("reconnect", (send) => ({
      backlog: [(c: MockWaEdgeConn) => send(c, "RS483-R0", "tin offline lan 1", { offline: "1" })],
    }));
    try {
      await pollUntil(() => hasMsg(rig.db, "RS483-R0"), 15000, 50, "backlog of the first login connection");
      expect(rig.edge.passiveIqs.filter((x) => x.child === "active" && x.connIndex === 1).length).toBe(1);
      rig.conn.sendStreamError(515);
      const conn2 = await rig.edge.waitForConnection(2, 15000);
      expect(conn2.index).toBe(2);
      await pollUntil(() => rig.edge.passiveIqs.some((x) => x.child === "active" && x.connIndex === 2), 15000, 50, "active IQ on the reconnected socket");
      await pollUntil(() => /ev=active_iq ok=1 code=0\n[\s\S]*ev=active_iq ok=1 code=0\n/.test(dlog(rig)), 10000, 50, "second active_iq ok=1");
    } finally {
      await rig.stop();
    }
  }, T);
});
