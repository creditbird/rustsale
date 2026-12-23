/**
 * RS #465: live WhatsApp stanzas on a LID-addressed account (current phones) -> rustsale.db.
 *   (1) 1:1 from `<lid>@lid` + sender_pn  -> ONE conversation keyed by the phone JID (same as HistorySync), never by the LID
 *   (2) the user's own phone sends in a 1:1 (`from` = own LID, `recipient` = contact) -> outbound message in the contact's conversation,
 *       the push name of the stanza (our own name) never renames the contact
 *   (3) the user's own phone sends in a group (participant = own LID) -> outbound message in the group, no identity for the account itself
 *   (4) a message to the account itself (`recipient` = own number) is not ingested
 *
 *   RUSTSALE_WA_WORKER_BIN=/path/rsale-wa-worker bun test rul-core/wa/tests/wa_live_lid_rs465.test.ts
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
  resolveWaWorkerBin,
  spawnWaWorker,
  openSqlite,
} from "./mock_wa_edge";

let suiteTmpDir = "";
let waWorkerBin: string | null = null;

beforeAll(() => {
  suiteTmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "rs465-wa-"));
  waWorkerBin = resolveWaWorkerBin(path.join(suiteTmpDir, "bin"));
  if (!waWorkerBin) console.log("[wa_live_lid_rs465] no rsale-wa-worker binary (set RUSTSALE_WA_WORKER_BIN): skipping");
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
  const db = openSqlite(dbPath);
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

describe("RS #465 live LID-addressed WhatsApp stanzas (wa-worker real binary, temp DB)", () => {
  test("1:1 from <lid>@lid + sender_pn -> one conversation keyed by the phone JID", async () => {
    if (skip()) return;
    const rig = await makeRig("lid-in");
    try {
      rig.conn.sendInboundSignal1to1({
        id: "L465-1",
        from: CONTACT_LID_JID,
        notify: "Khach LID",
        session: rig.sess(CONTACT_LID_JID),
        protoBytes: encodeWaTextMessage("xin chao tu tai khoan LID"),
        extraAttrs: { sender_pn: CONTACT_PN_JID, addressing_mode: "lid" },
      });
      await waitMsg(rig, "L465-1");
      const r = msgRow(rig.db, "L465-1")!;
      expect(r.d).toBe("inbound");
      expect(r.t).toBe("xin chao tu tai khoan LID");
      expect(r.thread).toBe(CONTACT_PN_JID);
      expect(r.k).toBe("direct");
      expect(r.title).toBe("Khach LID");
      const n = rig.db.query("SELECT COUNT(*) c FROM channel_conversations WHERE external_thread_id LIKE '%@lid'").get() as { c: number };
      expect(n.c).toBe(0);
      // a second message of the same contact (history style PN jid, no LID) lands in the same conversation
      rig.conn.sendInboundSignal1to1({
        id: "L465-1b",
        from: CONTACT_LID_JID,
        notify: "Khach LID",
        session: rig.sess(CONTACT_LID_JID),
        protoBytes: encodeWaTextMessage("tin thu hai"),
        extraAttrs: { sender_pn: CONTACT_PN_JID },
      });
      await waitMsg(rig, "L465-1b");
      expect((rig.db.query("SELECT COUNT(*) c FROM channel_conversations").get() as { c: number }).c).toBe(1);
    } finally {
      await rig.stop();
    }
  }, T);

  test("1:1 sent from the user's own phone (from own LID, recipient = contact) -> outbound in the contact's conversation", async () => {
    if (skip()) return;
    const rig = await makeRig("own-out");
    try {
      // the contact exists first (named by their own message)
      rig.conn.sendInboundSignal1to1({
        id: "L465-2a",
        from: CONTACT_PN_JID,
        notify: "Anh Khach",
        session: rig.sess(CONTACT_PN_JID),
        protoBytes: encodeWaTextMessage("shop con hang khong"),
      });
      await waitMsg(rig, "L465-2a");
      // now the phone answers (our own push name is "Chu Shop")
      rig.conn.sendInboundSignal1to1({
        id: "L465-2b",
        from: OWN_LID_JID,
        notify: "Chu Shop",
        session: rig.sess(OWN_LID_JID),
        protoBytes: encodeWaTextMessage("con a, shop bao gia ngay"),
        extraAttrs: { recipient: CONTACT_LID_JID, recipient_pn: CONTACT_PN_JID, addressing_mode: "lid" },
      });
      await waitMsg(rig, "L465-2b");
      const r = msgRow(rig.db, "L465-2b")!;
      expect(r.d).toBe("outbound");
      expect(r.t).toBe("con a, shop bao gia ngay");
      expect(r.thread).toBe(CONTACT_PN_JID);
      expect(r.sid).toBeNull();
      expect(r.title).toBe("Anh Khach");
      expect((rig.db.query("SELECT COUNT(*) c FROM channel_conversations").get() as { c: number }).c).toBe(1);
      expect((rig.db.query("SELECT COUNT(*) c FROM channel_identities WHERE display_name = 'Chu Shop'").get() as { c: number }).c).toBe(0);
      // phone-number addressing (older phones): from = own number, recipient = contact number
      rig.conn.sendInboundSignal1to1({
        id: "L465-2c",
        from: `${SELF_PN}@s.whatsapp.net`,
        session: rig.sess(`${SELF_PN}@s.whatsapp.net`),
        protoBytes: encodeWaTextMessage("dang giao nhe"),
        extraAttrs: { recipient: CONTACT_PN_JID },
      });
      await waitMsg(rig, "L465-2c");
      expect(msgRow(rig.db, "L465-2c")!.d).toBe("outbound");
      expect(msgRow(rig.db, "L465-2c")!.thread).toBe(CONTACT_PN_JID);
    } finally {
      await rig.stop();
    }
  }, T);

  test("group message sent from the user's own phone (participant = own LID) -> outbound in the group, no own identity; self-chat ignored", async () => {
    if (skip()) return;
    const rig = await makeRig("own-group");
    try {
      const group = new MockSenderKeyGroup(GROUP, 0x465465);
      rig.conn.sendInboundGroupWithSkdm({
        id: "L465-3",
        groupJid: GROUP,
        participant: OWN_LID_JID,
        notify: "Chu Shop",
        peerSession: rig.sess(OWN_LID_JID),
        group,
        protoBytes: encodeWaTextMessage("moi nguoi chu y gio giao hang"),
      });
      await waitMsg(rig, "L465-3");
      const r = msgRow(rig.db, "L465-3")!;
      expect(r.d).toBe("outbound");
      expect(r.thread).toBe(GROUP);
      expect(r.k).toBe("group");
      expect((rig.db.query("SELECT COUNT(*) c FROM channel_identities WHERE external_id IN (?1, ?2)").get(SELF_PN, OWN_LID) as { c: number }).c).toBe(0);
      // message to the account itself: not ingested
      rig.conn.sendInboundSignal1to1({
        id: "L465-3b",
        from: OWN_LID_JID,
        session: rig.sess(OWN_LID_JID),
        protoBytes: encodeWaTextMessage("ghi chu cho chinh minh"),
        extraAttrs: { recipient: `${SELF_PN}@s.whatsapp.net` },
      });
      // a following normal message proves the worker is alive and processed the earlier stanza first
      rig.conn.sendInboundSignal1to1({
        id: "L465-3c",
        from: CONTACT_PN_JID,
        session: rig.sess(CONTACT_PN_JID),
        protoBytes: encodeWaTextMessage("sau do"),
      });
      await waitMsg(rig, "L465-3c");
      expect(msgRow(rig.db, "L465-3b")).toBeNull();
    } finally {
      await rig.stop();
    }
  }, T);

  test("B1/N1/N2: self-chat lẫn SĐT->LID, sender_pn không số, liên hệ trùng chữ số LID của mình", async () => {
    if (skip()) return;
    const rig = await makeRig("self-edges");
    try {
      // from own phone number, recipient = own LID: self-chat, never ingested
      rig.conn.sendInboundSignal1to1({
        id: "L465-4a",
        from: `${SELF_PN}@s.whatsapp.net`,
        session: rig.sess(`${SELF_PN}@s.whatsapp.net`),
        protoBytes: encodeWaTextMessage("tu ghi chu 1"),
        extraAttrs: { recipient: OWN_LID_JID },
      });
      // sender_pn without digits: the LID stays the key
      rig.conn.sendInboundSignal1to1({
        id: "L465-4b",
        from: CONTACT_LID_JID,
        session: rig.sess(CONTACT_LID_JID),
        protoBytes: encodeWaTextMessage("pn hong"),
        extraAttrs: { sender_pn: "abc@s.whatsapp.net" },
      });
      // a PHONE-NUMBER contact whose digits equal our LID is NOT our own device
      rig.conn.sendInboundSignal1to1({
        id: "L465-4c",
        from: `${OWN_LID}@s.whatsapp.net`,
        session: rig.sess(`${OWN_LID}@s.whatsapp.net`),
        protoBytes: encodeWaTextMessage("khach trung so"),
      });
      await waitMsg(rig, "L465-4c");
      expect(msgRow(rig.db, "L465-4a")).toBeNull();
      expect(msgRow(rig.db, "L465-4b")!.thread).toBe(CONTACT_LID_JID);
      const c = msgRow(rig.db, "L465-4c")!;
      expect(c.d).toBe("inbound");
      expect(c.thread).toBe(`${OWN_LID}@s.whatsapp.net`);
    } finally {
      await rig.stop();
    }
  }, T);
});

describe("RS #467 notification ack, retry receipt, hosted own device", () => {
  async function nodeWhere(rig: Rig, pred: (n: any) => boolean, ms = 10000): Promise<any> {
    const deadline = Date.now() + ms;
    while (Date.now() < deadline) {
      const n = await rig.conn.nextNode(Math.max(200, deadline - Date.now()));
      if (pred(n)) return n;
    }
    throw new Error("node not seen");
  }

  test("<notification> is acked with class=notification and the same type", async () => {
    if (skip()) return;
    const rig = await makeRig("notif-ack");
    try {
      rig.conn.sendNode({ tag: "notification", attrs: { id: "N467-1", from: "s.whatsapp.net", type: "server_sync", t: "1700000000" } });
      const a = await nodeWhere(rig, (n) => n.tag === "ack" && n.attrs.id === "N467-1");
      expect(a.attrs.class).toBe("notification");
      expect(a.attrs.type).toBe("server_sync");
      expect(a.attrs.to).toBe("s.whatsapp.net");
    } finally {
      await rig.stop();
    }
  }, T);

  test("an undecryptable message gets a retry receipt (count, id, registration) and is not receipted as delivered", async () => {
    if (skip()) return;
    const rig = await makeRig("retry");
    try {
      rig.conn.sendInboundMessage({
        id: "R467-1",
        from: CONTACT_PN_JID,
        protoBytes: encodeWaTextMessage("khong giai ma duoc"),
        encType: "msg",
        encryptFn: () => crypto.randomBytes(80),
      });
      const r = await nodeWhere(rig, (n) => n.tag === "receipt" && n.attrs.id === "R467-1");
      expect(r.attrs.type).toBe("retry");
      expect(r.attrs.to).toBe(CONTACT_PN_JID);
      const kids = Array.isArray(r.content) ? r.content : [];
      const retry = kids.find((c: any) => c.tag === "retry");
      expect(retry?.attrs.count).toBe("1");
      expect(retry?.attrs.id).toBe("R467-1");
      expect(retry?.attrs.v).toBe("1");
      const reg = kids.find((c: any) => c.tag === "registration");
      expect(Buffer.from(reg?.content as Uint8Array).length).toBe(4);
      expect(msgRow(rig.db, "R467-1")).toBeNull();
      // a decryptable message afterwards still works and is receipted normally (no type)
      rig.conn.sendInboundSignal1to1({
        id: "R467-2",
        from: CONTACT_PN_JID,
        session: rig.sess(CONTACT_PN_JID),
        protoBytes: encodeWaTextMessage("tin sau"),
      });
      await waitMsg(rig, "R467-2");
    } finally {
      await rig.stop();
    }
  }, T);

  test("N3: a hosted device of the own account (<pn>:99@hosted) is the user's own message", async () => {
    if (skip()) return;
    const rig = await makeRig("hosted");
    try {
      rig.conn.sendInboundSignal1to1({
        id: "H467-1",
        from: `${SELF_PN}:99@hosted`,
        session: rig.sess(`${SELF_PN}:99@hosted`),
        protoBytes: encodeWaTextMessage("gui tu thiet bi hosted"),
        extraAttrs: { recipient: CONTACT_PN_JID },
      });
      await waitMsg(rig, "H467-1");
      const r = msgRow(rig.db, "H467-1")!;
      expect(r.d).toBe("outbound");
      expect(r.thread).toBe(CONTACT_PN_JID);
      expect((rig.db.query("SELECT COUNT(*) c FROM channel_conversations WHERE external_thread_id LIKE '%@hosted'").get() as { c: number }).c).toBe(0);
    } finally {
      await rig.stop();
    }
  }, T);

  test("N1: a hosted.lid device carrying the own LID is outbound; a hosted.lid contact whose digits equal the own phone is not", async () => {
    if (skip()) return;
    const rig = await makeRig("hosted-lid");
    try {
      rig.conn.sendInboundSignal1to1({
        id: "H467-2",
        from: `${OWN_LID}:99@hosted.lid`,
        session: rig.sess(`${OWN_LID}:99@hosted.lid`),
        protoBytes: encodeWaTextMessage("tu thiet bi hosted.lid cua minh"),
        extraAttrs: { recipient: CONTACT_PN_JID },
      });
      await waitMsg(rig, "H467-2");
      const mine = msgRow(rig.db, "H467-2")!;
      expect(mine.d).toBe("outbound");
      expect(mine.thread).toBe(CONTACT_PN_JID);
      rig.conn.sendInboundSignal1to1({
        id: "H467-3",
        from: `${SELF_PN}@hosted.lid`,
        session: rig.sess(`${SELF_PN}@hosted.lid`),
        protoBytes: encodeWaTextMessage("nguoi la trung so"),
      });
      await waitMsg(rig, "H467-3");
      expect(msgRow(rig.db, "H467-3")!.d).toBe("inbound");
    } finally {
      await rig.stop();
    }
  }, T);
});
