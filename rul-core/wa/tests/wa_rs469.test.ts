/**
 * RS #469 (audit 3): WhatsApp worker protocol gaps, real binary + mock WA edge, temp DB only.
 *   (4) prekey top-up: `<notification type="encrypt"><count value="3"/>` makes the worker upload a fresh PK batch (not only once at login)
 *   (3) N2 retry receipt: count grows 1,2,3.. per message id (stops after 5); from count 2 on it carries <keys> (type, identity, key, skey, device-identity)
 *
 *   RUSTSALE_WA_WORKER_BIN=/path/rustsale-wa-worker bun test rul-core/wa/tests/wa_rs469.test.ts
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
  resolveWaWorkerBin,
  spawnWaWorker,
  pbDecodeAll,
} from "./mock_wa_edge";

let suiteTmpDir = "";
let waWorkerBin: string | null = null;

beforeAll(() => {
  suiteTmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "rs465-wa-"));
  waWorkerBin = resolveWaWorkerBin(path.join(suiteTmpDir, "bin"));
  if (!waWorkerBin) console.log("[wa_live_lid_rs465] no rustsale-wa-worker binary (set RUSTSALE_WA_WORKER_BIN): skipping");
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
const OWN_LID_JID = `${OWN_LID}@lid`;
const CONTACT_PN = "84911111111";
const CONTACT_PN_JID = `${CONTACT_PN}@s.whatsapp.net`;
const CONTACT_LID_JID = "5550001112@lid";
const GROUP = "120363000000000465@g.us";

async function pair(worker: ReturnType<typeof spawnWaWorker>, edge: MockWaEdgeServer, attemptId: string) {
  const idAcctPriv = crypto.randomBytes(32);
  worker.send({ id: `qr-${attemptId}`, op: "conversationNetwork.startWhatsappQr", args: { attempt_id: attemptId } });
  const startReply = await worker.waitFor((m) => m.id === `qr-${attemptId}`, 10000);
  expect(startReply.ok).toBeNull();
  const conn0 = await edge.waitForConnection(0, 10000);
  const iq = conn0.sendPairDevice(["REF-L-1", "REF-L-2", "REF-L-3"], `pd-${attemptId}`);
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

function noOpkBundle(edge: MockWaEdgeServer) {
  const b = edge.latestClientPreKeyBundle()!;
  return { ...b, oneTimePreKeyId: undefined, oneTimePreKeyPub: undefined };
}

async function makeRig(name: string) {
  const dataDir = path.join(suiteTmpDir, name);
  const dbPath = initLegacyDb(dataDir);
  const edge = await MockWaEdgeServer.start({
    autoRespondPing: true,
    autoRespondMediaConn: true,
    autoRespondPreKey: true,
    profilePicture: () => ({ error: 404 }),
  });
  const worker = spawnWaWorker(waWorkerBin!, dataDir, edge.workerEnv({}));
  const { conn1, accountId } = await pair(worker, edge, `p-${name}`);
  const db = new Database(dbPath);
  db.exec("PRAGMA busy_timeout = 5000;");
  return {
    edge,
    worker,
    conn: conn1,
    accountId,
    db,
    sess: (jid: string) => MockSignalSession.initAlice(edge.getOrCreatePeerKeys(jid), noOpkBundle(edge)),
    stop: async () => {
      db.close();
      await worker.close().catch(() => {});
      await edge.close();
    },
  };
}
type Rig = Awaited<ReturnType<typeof makeRig>>;

const msgRow = (db: Database, pmid: string) =>
  db
    .query(
      `SELECT m.direction d, m.text_content t, m.status s, c.external_thread_id thread, c.kind k, c.title title, m.sender_identity_id sid
       FROM messages m JOIN channel_conversations c ON c.id = m.conversation_id WHERE m.provider_message_id = ?1`,
    )
    .get(pmid) as { d: string; t: string; s: string; thread: string; k: string; title: string | null; sid: number | null } | null;
const waitMsg = (rig: Rig, pmid: string) => pollUntil(() => msgRow(rig.db, pmid) !== null, 15000, 50, `message ${pmid} ingested`);

async function nodeWhere(rig: Rig, pred: (n: any) => boolean, ms = 10000): Promise<any> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const n = await rig.conn.nextNode(Math.max(200, deadline - Date.now()));
    if (pred(n)) return n;
  }
  throw new Error("node not seen");
}
const kids = (n: any): any[] => (Array.isArray(n.content) ? n.content : []);

describe("RS #469 prekey top-up", () => {
  const notif = (rig: Rig, id: string, kidsList: any[]) =>
    rig.conn.sendNode({ tag: "notification", attrs: { id, from: "s.whatsapp.net", type: "encrypt", t: "1700000000" }, content: kidsList });
  const uploads = (rig: Rig) => rig.edge.preKeyUploadKeyCounts.length;
  const opkIds = (rig: Rig) => rig.edge.uploadedPreKeys.filter((b) => b.oneTimePreKeyId !== undefined).map((b) => b.oneTimePreKeyId);
  // the login flow uploads once per connection; wait until the count is stable
  async function settled(rig: Rig): Promise<number> {
    await pollUntil(() => uploads(rig) >= 1, 10000, 50, "login upload");
    await new Promise((r) => setTimeout(r, 400));
    return uploads(rig);
  }

  test("a low <count> in an encrypt notification uploads a fresh batch of 30 one-time prekeys with new ids", async () => {
    if (skip()) return;
    const rig = await makeRig("pk-low");
    try {
      const base = await settled(rig);
      const idsBefore = opkIds(rig);
      notif(rig, "PK469-1", [{ tag: "count", attrs: { value: "3" } }]);
      const ack = await nodeWhere(rig, (n) => n.tag === "ack" && n.attrs.id === "PK469-1");
      expect(ack.attrs.class).toBe("notification");
      expect(ack.attrs.type).toBe("encrypt");
      await pollUntil(() => uploads(rig) >= base + 1, 10000, 50, "top-up upload");
      expect(rig.edge.preKeyUploadKeyCounts[base]).toBe(30);
      const idsAfter = opkIds(rig);
      expect(idsAfter.length).toBe(idsBefore.length + 1);
      expect(idsBefore.includes(idsAfter[idsAfter.length - 1])).toBe(false);
      // a second low-stock notice tops up again (not only once)
      notif(rig, "PK469-1b", [{ tag: "count", attrs: { value: "0" } }]);
      await pollUntil(() => uploads(rig) >= base + 2, 10000, 50, "second top-up");
    } finally {
      await rig.stop();
    }
  }, T);

  test("a healthy <count> (>= 30), no <count> or a non-encrypt notification uploads nothing", async () => {
    if (skip()) return;
    const rig = await makeRig("pk-ok");
    try {
      const base = await settled(rig);
      notif(rig, "PK469-2", [{ tag: "count", attrs: { value: "812" } }]);
      notif(rig, "PK469-3", [{ tag: "identity", attrs: {} }]);
      rig.conn.sendNode({ tag: "notification", attrs: { id: "PK469-4", from: "s.whatsapp.net", type: "server_sync", t: "1700000000" }, content: [{ tag: "count", attrs: { value: "1" } }] });
      await nodeWhere(rig, (n) => n.tag === "ack" && n.attrs.id === "PK469-4");
      await new Promise((r) => setTimeout(r, 500));
      expect(uploads(rig)).toBe(base);
    } finally {
      await rig.stop();
    }
  }, T);
});

describe("RS #469 N2 retry receipt count and keys", () => {
  const undecryptable = (rig: Rig, id: string) =>
    rig.conn.sendInboundMessage({ id, from: CONTACT_PN_JID, protoBytes: encodeWaTextMessage("khong giai ma"), encType: "msg", encryptFn: () => crypto.randomBytes(80) });
  const retryOf = (r: any) => kids(r).find((c: any) => c.tag === "retry");

  test("count grows per message id, keys appear from the 2nd retry, stops after 5", async () => {
    if (skip()) return;
    const rig = await makeRig("retry-n2");
    try {
      const seen: any[] = [];
      for (let i = 1; i <= 6; i++) {
        undecryptable(rig, "N2-1");
        if (i <= 5) seen.push(await nodeWhere(rig, (n) => n.tag === "receipt" && n.attrs.id === "N2-1" && n.attrs.type === "retry"));
      }
      expect(seen.map((r) => retryOf(r).attrs.count)).toEqual(["1", "2", "3", "4", "5"]);
      expect(kids(seen[0]).some((c: any) => c.tag === "keys")).toBe(false);
      for (const r of seen.slice(1)) {
        const keys = kids(r).find((c: any) => c.tag === "keys");
        expect(keys).toBeTruthy();
        const tags = kids(keys).map((c: any) => c.tag);
        expect(tags).toEqual(["type", "identity", "key", "skey", "device-identity"]);
        expect(Buffer.from(kids(keys)[0].content)[0]).toBe(5);
        expect(Buffer.from(kids(keys)[1].content).length).toBe(32);
        expect(Buffer.from(kids(kids(keys)[2]).find((x: any) => x.tag === "value").content).length).toBe(32);
        const sk = kids(keys)[3];
        expect(Buffer.from(kids(sk).find((x: any) => x.tag === "signature").content).length).toBe(64);
        // device-identity = ADVSignedDeviceIdentity { details 1, accountSignatureKey 2, accountSignature 3, deviceSignature 4 }
        const di = pbDecodeAll(Buffer.from(kids(keys)[4].content));
        expect(di.map((f) => f.field)).toEqual([1, 2, 3, 4]);
      }
      // the 6th time nothing more is sent: a different message still gets its own count 1
      undecryptable(rig, "N2-2");
      const other = await nodeWhere(rig, (n) => n.tag === "receipt" && (n.attrs.id === "N2-2" || n.attrs.id === "N2-1") && n.attrs.type === "retry");
      expect(other.attrs.id).toBe("N2-2");
      expect(retryOf(other).attrs.count).toBe("1");
    } finally {
      await rig.stop();
    }
  }, T);
});
