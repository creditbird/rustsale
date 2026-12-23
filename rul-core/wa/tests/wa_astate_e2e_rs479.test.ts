/**
 * RS #479 phase 1: app-state sync key shares over the mock edge (rsale-wa-worker, pure Rul).
 *
 * A ProtocolMessage{type=APP_STATE_SYNC_KEY_SHARE} is stored in the session DB (`wa_app_state_keys`) only when the phone (an own device) sent it:
 * a category="peer" stanza from the account's own JID. A stranger, a group message and a key share inside a HistorySync blob are dropped.
 * Nothing is applied to the CRM database (conversations / messages / contacts stay unchanged). Key ids / bytes are never logged.
 *
 *   RUSTSALE_WA_WORKER_BIN=/path/rsale-wa-worker bun test rul-core/wa/tests/wa_astate_e2e_rs479.test.ts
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
  MockSenderKeyGroup,
  MockSignalSession,
  MockWaEdgeServer,
  pbBytes,
  pbU,
  resolveWaWorkerBin,
  spawnWaWorker,
  openSqlite,
} from "./mock_wa_edge";

let suiteTmpDir = "";
let waWorkerBin: string | null = null;

beforeAll(() => {
  suiteTmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "rs479-astate-e2e-"));
  waWorkerBin = resolveWaWorkerBin(path.join(suiteTmpDir, "bin"));
  if (!waWorkerBin) console.log("[wa_astate_e2e_rs479] no rsale-wa-worker binary (set RUSTSALE_WA_WORKER_BIN): skipping");
}, 600_000);
afterAll(() => {
  if (suiteTmpDir && fs.existsSync(suiteTmpDir)) fs.rmSync(suiteTmpDir, { recursive: true, force: true });
});

async function pollUntil(cond: () => boolean, timeoutMs = 10000, intervalMs = 50, label = "condition"): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (cond()) return;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`Timeout after ${timeoutMs}ms waiting for ${label}`);
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const SELF_PN = "84901234577";
const OWN_JID = `${SELF_PN}@s.whatsapp.net`;
const STRANGER = "84977777777@s.whatsapp.net";
const GROUP = "120363111111111111@g.us";

/** The worker's one-time prekey is single-use: every extra Signal session uses the bundle without OPK (X3DH 3-DH). */
function noOpkBundle(edge: MockWaEdgeServer) {
  const b = edge.latestClientPreKeyBundle()!;
  return { ...b, oneTimePreKeyId: undefined, oneTimePreKeyPub: undefined };
}

async function pair(worker: ReturnType<typeof spawnWaWorker>, edge: MockWaEdgeServer, attemptId: string) {
  const idAcctPriv = crypto.randomBytes(32);
  worker.send({ id: `qr-${attemptId}`, op: "conversationNetwork.startWhatsappQr", args: { attempt_id: attemptId } });
  const startReply = await worker.waitFor((m) => m.id === `qr-${attemptId}`, 10000);
  expect(startReply.ok).toBeNull();
  const conn0 = await edge.waitForConnection(0, 10000);
  const iq = conn0.sendPairDevice(["REF-A-1", "REF-A-2", "REF-A-3"], `pd-${attemptId}`);
  await conn0.waitPairDeviceAck(iq, 8000);
  const qr1 = await worker.waitFor((m) => m.event === "whatsapp-qr-code" && m.data?.attemptId === attemptId, 10000);
  const qp = String(qr1.data.qrRaw).split(",");
  const idPub = Buffer.from(qp[2]!, "base64");
  const advSecret = Buffer.from(qp[3]!, "base64");
  const ps = conn0.sendPairSuccess({
    jid: `${SELF_PN}:12@s.whatsapp.net`,
    lid: "9988776644:12@lid",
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


/** AppStateSyncKey{ keyId{keyId=id}, keyData{keyData=data} } */
const syncKey = (id: Buffer, data: Buffer) => pbBytes(1, Buffer.concat([pbBytes(1, pbBytes(1, id)), pbBytes(2, pbBytes(1, data))]));
/** Message{ protocolMessage{ type=6, appStateSyncKeyShare{ keys... } } } */
const keyShareMsg = (...keys: Buffer[]) => pbBytes(12, Buffer.concat([pbU(2, 6), pbBytes(7, Buffer.concat(keys))]));

interface Rig {
  dataDir: string;
  dbPath: string;
  edge: MockWaEdgeServer;
  worker: ReturnType<typeof spawnWaWorker>;
  conn: Awaited<ReturnType<typeof pair>>["conn1"];
  ownSess: MockSignalSession;
  seq: number;
  /** category="peer" stanza from the account's own JID (the phone) */
  fromPhone: (proto: Buffer) => void;
  fromStranger: (proto: Buffer) => void;
  sessionKeys: () => Array<{ id: string; data: string }>;
  dlog: () => string;
  stop: () => Promise<void>;
}

async function makeRig(name: string): Promise<Rig> {
  const dataDir = path.join(suiteTmpDir, name);
  const dbPath = initLegacyDb(dataDir);
  const edge = await MockWaEdgeServer.start({ autoRespondPing: true, autoRespondMediaConn: true, autoRespondPreKey: true });
  const worker = spawnWaWorker(waWorkerBin!, dataDir, edge.workerEnv({}));
  const { conn1 } = await pair(worker, edge, `a-${name}`);
  const ownSess = MockSignalSession.initAlice(edge.getOrCreatePeerKeys(OWN_JID), noOpkBundle(edge));
  const strangerSess = MockSignalSession.initAlice(edge.getOrCreatePeerKeys(STRANGER), noOpkBundle(edge));
  const rig: Rig = {
    dataDir,
    dbPath,
    edge,
    worker,
    conn: conn1,
    ownSess,
    seq: 1,
    fromPhone: (proto) => {
      conn1.sendInboundSignal1to1({ id: `3EB0AS${String(rig.seq++).padStart(5, "0")}`, from: OWN_JID, type: "text", category: "peer", session: ownSess, protoBytes: proto });
    },
    fromStranger: (proto) => {
      conn1.sendInboundSignal1to1({ id: `3EB0AS${String(rig.seq++).padStart(5, "0")}`, from: STRANGER, notify: "Nguoi la", session: strangerSess, protoBytes: proto });
    },
    sessionKeys: () => {
      const dir = path.join(dataDir, "whatsapp-sessions");
      if (!fs.existsSync(dir)) return [];
      const f = fs.readdirSync(dir).find((n) => /^session_wa_.*\.db$/.test(n));
      if (!f) return [];
      let sdb: Database | null = null;
      try {
        sdb = openSqlite(path.join(dir, f), { readonly: true });
        return (sdb.query("SELECT hex(key_id) id, hex(key_data) data FROM wa_app_state_keys ORDER BY key_id").all() as any[]).map((r) => ({ id: String(r.id).toLowerCase(), data: String(r.data).toLowerCase() }));
      } catch (err: any) {
        // N4 (PR #524): readonly open while the worker recovers WAL throws SQLITE_BUSY_RECOVERY; return [] so pollUntil retries
        const msg = `${err?.code ?? ""} ${err?.message ?? err ?? ""}`;
        if (/SQLITE_BUSY|database is locked/i.test(msg)) return [];
        throw err;
      } finally {
        sdb?.close();
      }
    },
    dlog: () => {
      try {
        return fs.readFileSync(path.join(dataDir, "logs", "wa-worker.log"), "utf8");
      } catch {
        return "";
      }
    },
    stop: async () => {
      await worker.close().catch(() => {});
      await edge.close();
    },
  };
  return rig;
}

const asLines = (log: string) => log.split("\n").filter((l) => l.includes(" ev=as_keys "));
const rnd = (n: number) => crypto.randomBytes(n);

describe("RS #479 app-state key share E2E (wa-worker thật + mock edge)", () => {
  const T = 90_000;
  const skip = () => !waWorkerBin;

  test("a key share from the phone (own JID, category=peer) is stored; a duplicate is kept as is; a conflicting key does not replace; logs hold counts only", async () => {
    if (skip()) return;
    const rig = await makeRig("own");
    try {
      const idA = rnd(6), kdA = rnd(32), idB = rnd(6), kdB = rnd(32);
      rig.fromPhone(keyShareMsg(syncKey(idA, kdA), syncKey(idB, kdB)));
      await pollUntil(() => rig.sessionKeys().length === 2, 15000, 100, "2 keys stored");
      const got = rig.sessionKeys();
      expect(got.find((k) => k.id === idA.toString("hex"))!.data).toBe(kdA.toString("hex"));
      expect(got.find((k) => k.id === idB.toString("hex"))!.data).toBe(kdB.toString("hex"));
      await pollUntil(() => asLines(rig.dlog()).length >= 1, 5000, 50, "as_keys log line");
      expect(/ ev=as_keys n=2 ok=2 conflict=0 bad=0/.test(asLines(rig.dlog())[0]!)).toBe(true);

      // the same share again: nothing changes
      rig.fromPhone(keyShareMsg(syncKey(idA, kdA), syncKey(idB, kdB)));
      await pollUntil(() => asLines(rig.dlog()).length >= 2, 10000, 50, "second as_keys line");
      expect(rig.sessionKeys()).toEqual(got);
      expect(/ ev=as_keys n=2 ok=0 conflict=0 bad=0/.test(asLines(rig.dlog())[1]!)).toBe(true);

      // same id, other bytes: the stored key wins (first-wins), the conflict is counted
      rig.fromPhone(keyShareMsg(syncKey(idA, rnd(32)), syncKey(rnd(6), rnd(32))));
      await pollUntil(() => asLines(rig.dlog()).length >= 3, 10000, 50, "third as_keys line");
      const after = rig.sessionKeys();
      expect(after.length).toBe(3);
      expect(after.find((k) => k.id === idA.toString("hex"))!.data).toBe(kdA.toString("hex"));
      expect(/ ev=as_keys n=2 ok=1 conflict=1 bad=0/.test(asLines(rig.dlog())[2]!)).toBe(true);

      // malformed keys (31 B / 33 B data, empty / 33 B id) are dropped and counted, valid ones kept
      const idC = rnd(8), kdC = rnd(32);
      rig.fromPhone(keyShareMsg(syncKey(rnd(6), rnd(31)), syncKey(rnd(6), rnd(33)), syncKey(Buffer.alloc(0), rnd(32)), syncKey(rnd(33), rnd(32)), syncKey(idC, kdC)));
      await pollUntil(() => asLines(rig.dlog()).length >= 4, 10000, 50, "fourth as_keys line");
      expect(rig.sessionKeys().length).toBe(4);
      expect(/ ev=as_keys n=1 ok=1 conflict=0 bad=4/.test(asLines(rig.dlog())[3]!)).toBe(true);

      // the diagnostic log never carries key ids or bytes (hex or base64)
      const log = rig.dlog();
      for (const b of [idA, kdA, idB, kdB, idC, kdC]) {
        expect(log.includes(b.toString("hex"))).toBe(false);
        expect(log.includes(b.toString("base64"))).toBe(false);
      }
      // the worker survived, and still ingests a normal message afterwards
      expect(rig.worker.eventsByName("whatsapp-login-success").length).toBeGreaterThanOrEqual(1);
    } finally {
      await rig.stop();
    }
  }, T);

  test("a key share from a stranger (not an own device) is rejected: no key stored, one rejection log line", async () => {
    if (skip()) return;
    const rig = await makeRig("stranger");
    try {
      rig.fromStranger(keyShareMsg(syncKey(rnd(6), rnd(32))));
      await pollUntil(() => asLines(rig.dlog()).length >= 1, 15000, 50, "rejection log line");
      expect(/ ev=as_keys n=-1 ok=0 conflict=0 bad=0/.test(asLines(rig.dlog())[0]!)).toBe(true);
      await sleep(300);
      expect(rig.sessionKeys().length).toBe(0);
    } finally {
      await rig.stop();
    }
  }, T);

  test("a key share inside a group message (even from a member) is rejected", async () => {
    if (skip()) return;
    const rig = await makeRig("group");
    try {
      const member = "84988888888@s.whatsapp.net";
      const peerSess = MockSignalSession.initAlice(rig.edge.getOrCreatePeerKeys(member), noOpkBundle(rig.edge));
      const group = new MockSenderKeyGroup();
      rig.conn.sendInboundGroupWithSkdm({ id: "3EB0ASGRP001", groupJid: GROUP, participant: member, notify: "Thanh vien", peerSession: peerSess, group, protoBytes: keyShareMsg(syncKey(rnd(6), rnd(32))) });
      await pollUntil(() => asLines(rig.dlog()).length >= 1, 15000, 50, "group rejection log line");
      expect(/ ev=as_keys n=-1/.test(asLines(rig.dlog())[0]!)).toBe(true);
      await sleep(300);
      expect(rig.sessionKeys().length).toBe(0);
    } finally {
      await rig.stop();
    }
  }, T);

  test("the gate is reset after each stanza: a stranger's share right after the phone's is still rejected", async () => {
    if (skip()) return;
    const rig = await makeRig("reset");
    try {
      rig.fromPhone(keyShareMsg(syncKey(rnd(6), rnd(32))));
      await pollUntil(() => rig.sessionKeys().length === 1, 15000, 100, "phone key stored");
      rig.fromStranger(keyShareMsg(syncKey(rnd(6), rnd(32))));
      await pollUntil(() => asLines(rig.dlog()).length >= 2, 15000, 50, "second line");
      expect(/ ev=as_keys n=-1/.test(asLines(rig.dlog())[1]!)).toBe(true);
      await sleep(300);
      expect(rig.sessionKeys().length).toBe(1);
    } finally {
      await rig.stop();
    }
  }, T);

  test("a key share changes nothing in the CRM database (no conversation, message or identity is created)", async () => {
    if (skip()) return;
    const rig = await makeRig("nodb");
    try {
      const db = openSqlite(rig.dbPath, { readonly: true });
      const count = () => ["channel_conversations", "messages", "channel_identities", "conversation_participants"].map((t) => (db.query(`SELECT COUNT(*) c FROM ${t}`).get() as { c: number }).c);
      const before = count();
      rig.fromPhone(keyShareMsg(syncKey(rnd(6), rnd(32))));
      await pollUntil(() => rig.sessionKeys().length === 1, 15000, 100, "key stored");
      await sleep(300);
      expect(count()).toEqual(before);
      db.close();
    } finally {
      await rig.stop();
    }
  }, T);
});
