/**
 * RS #469 (audit 3): WhatsApp worker protocol gaps, real binary + mock WA edge, temp DB only.
 *   (4) prekey top-up: `<notification type="encrypt"><count value="3"/>` makes the worker upload a fresh PK batch (not only once at login)
 *   (1) multi-device 1:1: usync device list, <participants> fan-out incl. the account owner's own phone (DeviceSentMessage), device-identity on pkmsg
 *   (2) group send: w:g2 members + usync, SKDM pairwise (pkmsg) + skmsg verified with an independent SenderKey decryptor; SKDM not repeated
 *   (3) N2 retry receipt: count grows 1,2,3.. per message id (stops after 5); from count 2 on it carries <keys> (type, identity, key, skey, device-identity)
 *
 *   RUSTSALE_WA_WORKER_BIN=/path/rsale-wa-worker bun test rul-core/wa/tests/wa_rs469.test.ts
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
  pbMap,
  waUnpad,
  decodeWaMessageSummary,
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

async function makeRig(name: string, edgeOpts: { autoRespondUsync?: boolean } = {}) {
  const dataDir = path.join(suiteTmpDir, name);
  const dbPath = initLegacyDb(dataDir);
  const edge = await MockWaEdgeServer.start({
    autoRespondPing: true,
    autoRespondMediaConn: true,
    autoRespondPreKey: true,
    autoAckOutbound: true,
    ...edgeOpts,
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

const OWN_PN_JID = `${SELF_PN}@s.whatsapp.net`;
const PEER2_JID = "84922222222@s.whatsapp.net";

/** queues an outbound text for `thread` and returns its message row id */
function enqueue(rig: Rig, thread: string, kind: "direct" | "group", text: string): number {
  const now = new Date().toISOString();
  let conv = rig.db
    .query("SELECT id FROM channel_conversations WHERE channel_account_id = ? AND external_thread_id = ?")
    .get(rig.accountId, thread) as { id: number } | null;
  if (!conv) {
    conv = {
      id: Number(
        rig.db
          .query(
            `INSERT INTO channel_conversations (channel_account_id, external_thread_id, kind, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?)`,
          )
          .run(rig.accountId, thread, kind, now, now).lastInsertRowid,
      ),
    };
  }
  const mid = Number(
    rig.db
      .query(
        `INSERT INTO messages (conversation_id, direction, content_type, text_content, ingested_at, status)
         VALUES (?, 'outbound', 'text', ?, ?, 'queued')`,
      )
      .run(conv.id, text, now).lastInsertRowid,
  );
  rig.db
    .query(
      `INSERT INTO message_outbox_jobs (id, message_id, channel_account_id, status, attempt_count, created_at, updated_at)
       VALUES (?, ?, ?, 'pending', 0, ?, ?)`,
    )
    .run(`job-469-${mid}`, mid, rig.accountId, now, now);
  return mid;
}
const jobState = (rig: Rig, mid: number) =>
  rig.db.query("SELECT status, last_error FROM message_outbox_jobs WHERE message_id = ?").get(mid) as { status: string; last_error: string | null };
const encOf = (n: any): any[] => kids(n).filter((c: any) => c.tag === "enc");
const toNodes = (msg: any): any[] => {
  const pt = kids(msg).find((c: any) => c.tag === "participants");
  return pt ? kids(pt).filter((c: any) => c.tag === "to") : [];
};
/** decrypts the (single) <enc> inside a <to> with the mock peer that owns `jid`; keeps the session for the next message */
function openTo(rig: Rig, to: any, sessions: Map<string, any>): { type: string; plain: Buffer } {
  const jid = to.attrs.jid as string;
  const enc = encOf(to)[0];
  if (enc.attrs.type === "pkmsg") {
    const r = MockSignalSession.initBobAndDecrypt(rig.edge.getOrCreatePeerKeys(jid), enc.content as Buffer);
    sessions.set(jid, r.session);
    return { type: "pkmsg", plain: waUnpad(r.plaintext) };
  }
  const sess = sessions.get(jid);
  if (!sess) throw new Error(`no session for ${jid}`);
  return { type: "msg", plain: waUnpad(sess.decryptSignalMessage(enc.content as Buffer)) };
}

describe("RS #469 multi-device 1:1 send", () => {
  test("usync device list -> <participants> for the contact's devices + the owner's own phone (DeviceSentMessage); sessions reused", async () => {
    if (skip()) return;
    const rig = await makeRig("md-11");
    try {
      rig.edge.usyncDevices.set(CONTACT_PN_JID, [0, 5]);
      rig.edge.usyncDevices.set(OWN_PN_JID, [0, 12]);
      const m1 = enqueue(rig, CONTACT_PN_JID, "direct", "xin chao da thiet bi");
      const msg = (await rig.edge.waitForOutboundMessage(1, 15000)).node;
      expect(msg.attrs.to).toBe(CONTACT_PN_JID);
      // one usync (contact + own), ONE batched prekey fetch for the 3 new devices
      expect(rig.edge.usyncRequests.length).toBe(1);
      expect(rig.edge.usyncRequests[0]!.devicesVersion).toBe("2"); // <devices version="2"/>, as WhatsApp Web / whatsmeow / Baileys
      expect(rig.edge.usyncRequests[0]!.jids.sort()).toEqual([CONTACT_PN_JID, OWN_PN_JID].sort());
      expect(rig.edge.preKeyFetchRequests.length).toBe(1);
      expect(rig.edge.preKeyFetchRequests[0]!.jids.slice().sort()).toEqual([CONTACT_PN_JID, "84911111111:5@s.whatsapp.net", OWN_PN_JID].sort());
      const tos = toNodes(msg);
      expect(tos.map((t: any) => t.attrs.jid).sort()).toEqual([CONTACT_PN_JID, "84911111111:5@s.whatsapp.net", OWN_PN_JID].sort());
      expect(encOf(msg).length).toBe(0); // no direct enc in the fan-out layout
      expect(kids(msg).some((c: any) => c.tag === "device-identity")).toBe(true);
      const sessions = new Map<string, any>();
      for (const t of tos) {
        expect(encOf(t)[0].attrs.type).toBe("pkmsg");
        const { plain } = openTo(rig, t, sessions);
        if (t.attrs.jid === OWN_PN_JID) {
          // DeviceSentMessage { destinationJid 1, message 2 } in Message field 31
          const dsm = pbMap(pbMap(plain).get(31)!.bytes!);
          expect(dsm.get(1)!.bytes!.toString()).toBe(CONTACT_PN_JID);
          expect(decodeWaMessageSummary(dsm.get(2)!.bytes!).text).toBe("xin chao da thiet bi");
        } else {
          expect(decodeWaMessageSummary(plain).text).toBe("xin chao da thiet bi");
        }
      }
      await pollUntil(() => jobState(rig, m1).status === "completed", 10000, 50, "job 1 completed");

      // second message: sessions + device list are reused (no new usync / prekey fetch); until the peer answers Signal keeps sending pkmsg (+ device-identity)
      const m2 = enqueue(rig, CONTACT_PN_JID, "direct", "tin thu hai");
      const msg2 = (await rig.edge.waitForOutboundMessage(2, 15000)).node;
      expect(rig.edge.usyncRequests.length).toBe(1);
      expect(rig.edge.preKeyFetchRequests.length).toBe(1);
      const tos2 = toNodes(msg2);
      expect(tos2.length).toBe(3);
      for (const t of tos2) {
        const { type, plain } = openTo(rig, t, sessions);
        expect(type).toBe("pkmsg");
        if (t.attrs.jid !== OWN_PN_JID) expect(decodeWaMessageSummary(plain).text).toBe("tin thu hai");
      }
      expect(kids(msg2).some((c: any) => c.tag === "device-identity")).toBe(true);
      await pollUntil(() => jobState(rig, m2).status === "completed", 10000, 50, "job 2 completed");
    } finally {
      await rig.stop();
    }
  }, T);

  test("a contact with a single device and no other own device keeps the legacy direct <enc> (no <participants>)", async () => {
    if (skip()) return;
    const rig = await makeRig("md-single");
    try {
      const m = enqueue(rig, CONTACT_PN_JID, "direct", "mot thiet bi");
      const msg = (await rig.edge.waitForOutboundMessage(1, 15000)).node;
      expect(toNodes(msg).length).toBe(0);
      const enc = encOf(msg);
      expect(enc.length).toBe(1);
      expect(enc[0].attrs.type).toBe("pkmsg");
      expect(kids(msg).some((c: any) => c.tag === "device-identity")).toBe(true);
      const r = MockSignalSession.initBobAndDecrypt(rig.edge.getOrCreatePeerKeys(CONTACT_PN_JID), enc[0].content as Buffer);
      expect(decodeWaMessageSummary(waUnpad(r.plaintext)).text).toBe("mot thiet bi");
      await pollUntil(() => jobState(rig, m).status === "completed", 10000, 50, "job completed");
    } finally {
      await rig.stop();
    }
  }, T);

  test("usync error -> falls back to the chat's own device, the message is still sent", async () => {
    if (skip()) return;
    const rig = await makeRig("md-usync-err", { autoRespondUsync: false });
    try {
      const m = enqueue(rig, CONTACT_PN_JID, "direct", "usync loi");
      await pollUntil(() => rig.edge.usyncRequests.length === 1, 10000, 50, "usync request");
      rig.conn.sendNode({ tag: "iq", attrs: { id: rig.edge.usyncRequests[0]!.iqId, type: "error", from: "s.whatsapp.net" }, content: [{ tag: "error", attrs: { code: "500", text: "internal-server-error" } }] });
      const msg = (await rig.edge.waitForOutboundMessage(1, 15000)).node;
      expect(toNodes(msg).length).toBe(0);
      expect(encOf(msg).length).toBe(1);
      await pollUntil(() => jobState(rig, m).status === "completed", 10000, 50, "job completed");
    } finally {
      await rig.stop();
    }
  }, T);
});

describe("RS #469 group send (SenderKey)", () => {
  test("w:g2 members + usync -> SKDM to every device (pkmsg), skmsg decrypts with the SKDM; the SKDM is not repeated", async () => {
    if (skip()) return;
    const rig = await makeRig("grp");
    try {
      rig.edge.groupParticipants.set(GROUP, [OWN_PN_JID, CONTACT_PN_JID, PEER2_JID]);
      rig.edge.usyncDevices.set(CONTACT_PN_JID, [0]);
      rig.edge.usyncDevices.set(PEER2_JID, [0, 3]);
      rig.edge.usyncDevices.set(OWN_PN_JID, [0, 12]);
      const m1 = enqueue(rig, GROUP, "group", "chao ca nhom");
      const msg = (await rig.edge.waitForOutboundMessage(1, 20000)).node;
      expect(msg.attrs.to).toBe(GROUP);
      expect(rig.edge.groupRequests.length).toBe(1);
      expect(rig.edge.groupRequests[0]!.groupJid).toBe(GROUP);
      expect(rig.edge.usyncRequests.length).toBe(1);
      const tos = toNodes(msg);
      expect(tos.map((t: any) => t.attrs.jid).sort()).toEqual([CONTACT_PN_JID, "84922222222:3@s.whatsapp.net", PEER2_JID, OWN_PN_JID].sort());
      const sk = encOf(msg);
      expect(sk.length).toBe(1);
      expect(sk[0].attrs.type).toBe("skmsg");
      expect(kids(msg).some((c: any) => c.tag === "device-identity")).toBe(true);
      const sessions = new Map<string, any>();
      let skdm: Buffer | null = null;
      for (const t of tos) {
        const { type, plain } = openTo(rig, t, sessions);
        expect(type).toBe("pkmsg");
        // Message { senderKeyDistributionMessage 2 { groupId 1, axolotlSenderKeyDistributionMessage 2 } }
        const inner = pbMap(pbMap(plain).get(2)!.bytes!);
        expect(inner.get(1)!.bytes!.toString()).toBe(GROUP);
        const one = inner.get(2)!.bytes!;
        if (skdm) expect(one.equals(skdm)).toBe(true);
        skdm = Buffer.from(one);
      }
      const skm = Buffer.from(sk[0].content as Buffer);
      const plain1 = waUnpad(MockSenderKeyGroup.decryptWithSkdm(skdm!, skm));
      expect(decodeWaMessageSummary(plain1).text).toBe("chao ca nhom");
      await pollUntil(() => jobState(rig, m1).status === "completed", 10000, 50, "group job 1");

      // second message: no SKDM fan-out again, the same chain continues
      const m2 = enqueue(rig, GROUP, "group", "tin thu hai trong nhom");
      const msg2 = (await rig.edge.waitForOutboundMessage(2, 15000)).node;
      expect(toNodes(msg2).length).toBe(0);
      const sk2 = encOf(msg2);
      expect(sk2.length).toBe(1);
      expect(sk2[0].attrs.type).toBe("skmsg");
      const plain2 = waUnpad(MockSenderKeyGroup.decryptWithSkdm(skdm!, Buffer.from(sk2[0].content as Buffer)));
      expect(decodeWaMessageSummary(plain2).text).toBe("tin thu hai trong nhom");
      expect(rig.edge.groupRequests.length).toBe(1); // cached
      await pollUntil(() => jobState(rig, m2).status === "completed", 10000, 50, "group job 2");
    } finally {
      await rig.stop();
    }
  }, T);

  test("a group whose metadata has no participants fails with a clear error (no stanza sent)", async () => {
    if (skip()) return;
    const rig = await makeRig("grp-empty");
    try {
      const m = enqueue(rig, GROUP, "group", "nhom rong");
      await pollUntil(() => ["failed", "retry_wait"].includes(jobState(rig, m).status), 15000, 50, "job fails");
      expect(jobState(rig, m).last_error ?? "").toContain("no participants");
      expect(rig.edge.outboundMessages.length).toBe(0);
    } finally {
      await rig.stop();
    }
  }, T);
});

describe("RS #469 QA fixes (B1-B3, N1)", () => {
  test("B2: no bundle for any device of the contact (IQ error 406) -> the job FAILS, no half message with only the own copy", async () => {
    if (skip()) return;
    const rig = await makeRig("qa-b2");
    try {
      rig.edge.usyncDevices.set(CONTACT_PN_JID, [0, 5]);
      rig.edge.usyncDevices.set(OWN_PN_JID, [0, 12]);
      rig.edge.failPreKeyFetch = true;
      const m = enqueue(rig, CONTACT_PN_JID, "direct", "se mat neu khong bao loi");
      await pollUntil(() => jobState(rig, m).status === "failed", 15000, 50, "job fails");
      expect(jobState(rig, m).last_error ?? "").toContain("no usable prekey bundle");
      expect(rig.edge.outboundMessages.length).toBe(0);
      // contact absent from the bundle list: same
      rig.edge.failPreKeyFetch = false;
      rig.edge.skipBundleFor.add(CONTACT_PN_JID);
      rig.edge.skipBundleFor.add("84911111111:5@s.whatsapp.net");
      const m2 = enqueue(rig, CONTACT_PN_JID, "direct", "vang trong danh sach");
      await pollUntil(() => jobState(rig, m2).status === "failed", 15000, 50, "job 2 fails");
      expect(rig.edge.outboundMessages.length).toBe(0);
    } finally {
      await rig.stop();
    }
  }, T);

  test("B3: a group device skipped (no bundle) is NOT marked as having the SKDM; it gets it on the next send, others are not repeated", async () => {
    if (skip()) return;
    const rig = await makeRig("qa-b3");
    try {
      rig.edge.groupParticipants.set(GROUP, [OWN_PN_JID, CONTACT_PN_JID, PEER2_JID]);
      rig.edge.skipBundleFor.add(PEER2_JID);
      const m1 = enqueue(rig, GROUP, "group", "lan dau");
      const msg1 = (await rig.edge.waitForOutboundMessage(1, 20000)).node;
      expect(toNodes(msg1).map((t: any) => t.attrs.jid)).toEqual([CONTACT_PN_JID]);
      await pollUntil(() => jobState(rig, m1).status === "completed", 10000, 50, "group job 1");
      rig.edge.skipBundleFor.clear();
      const m2 = enqueue(rig, GROUP, "group", "lan hai");
      const msg2 = (await rig.edge.waitForOutboundMessage(2, 20000)).node;
      // only the device that missed the SKDM gets it now
      expect(toNodes(msg2).map((t: any) => t.attrs.jid)).toEqual([PEER2_JID]);
      await pollUntil(() => jobState(rig, m2).status === "completed", 10000, 50, "group job 2");
      const m3 = enqueue(rig, GROUP, "group", "lan ba");
      const msg3 = (await rig.edge.waitForOutboundMessage(3, 20000)).node;
      expect(toNodes(msg3).length).toBe(0);
    } finally {
      await rig.stop();
    }
  }, T);

  test("B4: first group message with NO usable bundle (IQ 406 or every device absent) FAILS instead of sending an unreadable skmsg; recovers next time", async () => {
    if (skip()) return;
    const rig = await makeRig("qa-b4");
    try {
      rig.edge.groupParticipants.set(GROUP, [OWN_PN_JID, CONTACT_PN_JID, PEER2_JID]);
      rig.edge.failPreKeyFetch = true;
      const m1 = enqueue(rig, GROUP, "group", "nhom loi 406");
      await pollUntil(() => jobState(rig, m1).status === "failed", 15000, 50, "406 job fails");
      expect(jobState(rig, m1).last_error ?? "").toContain("prekey bundle");
      rig.edge.failPreKeyFetch = false;
      rig.edge.skipBundleFor.add(CONTACT_PN_JID);
      rig.edge.skipBundleFor.add(PEER2_JID);
      const m2 = enqueue(rig, GROUP, "group", "nhom vang het");
      await pollUntil(() => jobState(rig, m2).status === "failed", 15000, 50, "absent job fails");
      expect(rig.edge.outboundMessages.length).toBe(0);
      // bundles back: the skmsg + SKDM go out
      rig.edge.skipBundleFor.clear();
      const m3 = enqueue(rig, GROUP, "group", "da phuc hoi");
      const msg = (await rig.edge.waitForOutboundMessage(1, 20000)).node;
      expect(toNodes(msg).length).toBe(2);
      expect(encOf(msg)[0].attrs.type).toBe("skmsg");
      await pollUntil(() => jobState(rig, m3).status === "completed", 10000, 50, "recovered job");
    } finally {
      await rig.stop();
    }
  }, T);

  test("N1: a 30000-char text to several devices fails cleanly before overflowing the stanza buffer; the next small message still goes out", async () => {
    if (skip()) return;
    const rig = await makeRig("qa-n1");
    try {
      rig.edge.usyncDevices.set(CONTACT_PN_JID, [0, 5]);
      rig.edge.usyncDevices.set(OWN_PN_JID, [0, 12]);
      const big = enqueue(rig, CONTACT_PN_JID, "direct", "x".repeat(30000));
      await pollUntil(() => ["failed", "retry_wait"].includes(jobState(rig, big).status), 15000, 50, "big job fails");
      expect(jobState(rig, big).last_error ?? "").toMatch(/too large|too long/);
      expect(rig.edge.outboundMessages.length).toBe(0);
      const ok = enqueue(rig, CONTACT_PN_JID, "direct", "tin nho");
      const msg = (await rig.edge.waitForOutboundMessage(1, 15000)).node;
      expect(toNodes(msg).length).toBe(3);
      await pollUntil(() => jobState(rig, ok).status === "completed", 10000, 50, "small job completed");
    } finally {
      await rig.stop();
    }
  }, T);
});
