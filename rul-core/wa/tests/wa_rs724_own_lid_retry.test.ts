/**
 * RS #724: WhatsApp mobile kept "Waiting for this message. This may take a while." on messages sent from RSale
 * (real `rsale-wa-worker` ELF64 + MockWaEdgeServer, temp DB and sample data only).
 *
 *  A. Own-device copy. The account's phone keeps its Signal session under `<own lid>@lid`. When a chat keyed by phone number ends up on
 *     `@lid`, every own device must be addressed as `<own lid>[:dev]@lid` and get a DeviceSentMessage; one stanza never mixes namespaces.
 *  B. `<receipt type="retry">` from an own device or from the customer: the stored message is encrypted again for that one device and sent
 *     with the same id, `<enc count=N>` directly under `<message>`, at most 5 times, and only to a device of that chat.
 *
 *   RUSTSALE_WA_WORKER_BIN=/path/rsale-wa-worker bun test rul-core/wa/tests/wa_rs724_own_lid_retry.test.ts
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  decodeWaMessageSummary,
  encodeWaTextMessage,
  generateSignalPeerKeys,
  initLegacyDb,
  MockSignalSession,
  MockWaEdgeServer,
  openSqlite,
  pbMap,
  peerKeysToBundle,
  resolveWaWorkerBin,
  SAMPLE_PNG_BYTES,
  type SignalPeerKeys,
  spawnWaWorker,
  type WaNode,
  waUnpad,
  x25519Pub,
} from "./mock_wa_edge";

let suiteTmpDir = "";
let waWorkerBin: string | null = null;

beforeAll(() => {
  suiteTmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "rs724-wa-"));
  waWorkerBin = resolveWaWorkerBin(path.join(suiteTmpDir, "bin"));
  if (!waWorkerBin) console.log("[wa_rs724] no rsale-wa-worker binary (set RUSTSALE_WA_WORKER_BIN): skipping");
}, 600_000);
afterAll(() => {
  if (suiteTmpDir && fs.existsSync(suiteTmpDir)) fs.rmSync(suiteTmpDir, { recursive: true, force: true });
});

const skip = () => !waWorkerBin;
const T = 90_000;

async function pollUntil(cond: () => boolean, timeoutMs = 10000, intervalMs = 25, label = "condition"): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (cond()) return;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`Timeout after ${timeoutMs}ms waiting for ${label}`);
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const SELF_PN = "84900000724";
const OWN_LID = "9000000724";
const OWN_PN_JID = `${SELF_PN}@s.whatsapp.net`;
const OWN_LID_JID = `${OWN_LID}@lid`;
const C_PN_JID = "971500000724@s.whatsapp.net";
const C_LID_JID = "1000000724001@lid";
const D_PN_JID = "971500000725@s.whatsapp.net";
const D_LID_JID = "1000000724002@lid";
const GROUP = "120363000000000724@g.us";

const u32be = (v: number) => {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(v >>> 0);
  return b;
};
const u24be = (v: number) => Buffer.from([(v >>> 16) & 255, (v >>> 8) & 255, v & 255]);

interface UsyncUser {
  jid: string;
  devices: number[];
  /** `<lid val>` child: the LID of a phone-number user */
  lid?: string;
  /** the answer renamed the user: `pn_jid` holds the number that was asked */
  pnJid?: string;
}
const usyncNode = (iqId: string, users: UsyncUser[]): WaNode => ({
  tag: "iq",
  attrs: { id: iqId, from: "s.whatsapp.net", type: "result" },
  content: [
    {
      tag: "usync",
      attrs: { sid: iqId, mode: "query", last: "true", index: "0", context: "message" },
      content: [
        {
          tag: "list",
          attrs: {},
          content: users.map((u) => ({
            tag: "user",
            attrs: { jid: u.jid, ...(u.pnJid ? { pn_jid: u.pnJid } : {}) },
            content: [
              ...(u.lid ? [{ tag: "lid", attrs: { val: u.lid } }] : []),
              {
                tag: "devices",
                attrs: {},
                content: [{ tag: "device-list", attrs: {}, content: u.devices.map((d) => ({ tag: "device", attrs: { id: String(d) } })) }],
              },
            ],
          })),
        },
      ],
    },
  ],
});

async function pair(worker: ReturnType<typeof spawnWaWorker>, edge: MockWaEdgeServer, attemptId: string) {
  const idAcctPriv = crypto.randomBytes(32);
  worker.send({ id: `qr-${attemptId}`, op: "conversationNetwork.startWhatsappQr", args: { attempt_id: attemptId } });
  const startReply = await worker.waitFor((m) => m.id === `qr-${attemptId}`, 10000);
  expect(startReply.ok).toBeNull();
  const conn0 = await edge.waitForConnection(0, 10000);
  const iq = conn0.sendPairDevice(["REF-724-1", "REF-724-2"], `pd-${attemptId}`);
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
    bizName: "RSale 724 Test",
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

/** `users` answers every device query; default: the asked jids, own devices [0, 12] (phone + this worker), everybody else [0]. */
async function makeRig(name: string, users?: (jids: string[]) => UsyncUser[]) {
  const dataDir = path.join(suiteTmpDir, name);
  const dbPath = initLegacyDb(dataDir);
  const edge = await MockWaEdgeServer.start({
    autoRespondPing: true,
    autoRespondMediaConn: true,
    autoRespondPreKey: true,
    autoRespondUsync: false,
    autoAckOutbound: true,
    profilePicture: () => ({ error: 404 }),
  });
  const env = edge.workerEnv({});
  const worker = spawnWaWorker(waWorkerBin!, dataDir, env);
  const { conn1, accountId } = await pair(worker, edge, `p-${name}`);
  const db = openSqlite(dbPath);
  const rig = {
    dataDir,
    edge,
    env,
    worker,
    conn: conn1,
    accountId,
    db,
    users: users ?? ((jids: string[]) => jids.map((jid) => ({ jid, devices: jid.startsWith(SELF_PN) || jid.startsWith(OWN_LID) ? [0, 12] : [0] }))),
    logPath: path.join(dataDir, "logs", "wa-worker.log"),
    stop: async () => {
      clearInterval(pump);
      db.close();
      await rig.worker.close().catch(() => {});
      await edge.close();
    },
  };
  let answered = 0;
  let groups = 0;
  const pump = setInterval(() => {
    while (answered < edge.usyncRequests.length) {
      const q = edge.usyncRequests[answered++]!;
      rig.conn.sendNode(usyncNode(q.iqId, rig.users(q.jids)));
    }
    while (groups < edge.groupRequests.length) {
      const g = edge.groupRequests[groups++]!;
      rig.conn.sendGroupResult(g.iqId, g.groupJid, edge.groupParticipants.get(g.groupJid) ?? [], edge.groupAddressingMode);
    }
  }, 10);
  await pollUntil(() => edge.uploadedPreKeys.length > 0, 10000, 25, "login prekey upload");
  return rig;
}
type Rig = Awaited<ReturnType<typeof makeRig>>;

/** the edge of an account that moved to LID: a batch that names any phone-number address is refused as a whole */
const pnRefused = (rig: Rig) => {
  rig.edge.preKeyReply = (jids) => (jids.some((j) => j.endsWith("@s.whatsapp.net")) ? 400 : undefined);
};
const lidOf: Record<string, string> = { [C_PN_JID]: C_LID_JID, [D_PN_JID]: D_LID_JID };
/** device query answer that also tells the customer's LID, as the live server does */
const withLid = (ownDevices: number[]) => (jids: string[]) =>
  jids.map((jid) => ({ jid, devices: jid === OWN_PN_JID ? ownDevices : [0], lid: lidOf[jid] }));

const kids = (n: any): any[] => (Array.isArray(n?.content) ? n.content : []);
const encOf = (n: any): any[] => kids(n).filter((c: any) => c.tag === "enc");
const toNodes = (msg: any): any[] => kids(kids(msg).find((c: any) => c.tag === "participants")).filter((c: any) => c.tag === "to");
const toJids = (msg: any): string[] => toNodes(msg).map((t: any) => t.attrs.jid as string);
const hasDevId = (msg: any) => kids(msg).some((c: any) => c.tag === "device-identity");
const domain = (jid: string) => jid.slice(jid.indexOf("@"));

type Sessions = Map<string, MockSignalSession>;
/** decrypts one <enc> with the keys / session of the mock device `who` */
function open(rig: Rig, who: string, enc: any, sessions: Sessions, keys: SignalPeerKeys = rig.edge.getOrCreatePeerKeys(who)): Buffer {
  if (enc.attrs.type === "pkmsg") {
    const r = MockSignalSession.initBobAndDecrypt(keys, enc.content as Buffer);
    sessions.set(who, r.session);
    return waUnpad(r.plaintext);
  }
  expect(enc.attrs.type).toBe("msg");
  const s = sessions.get(who);
  if (!s) throw new Error(`no session for ${domain(who)} device`);
  return waUnpad(s.decryptSignalMessage(enc.content as Buffer));
}
const textOf = (plain: Buffer) => decodeWaMessageSummary(plain).text;
/** DeviceSentMessage (Message field 31): { destinationJid 1, message 2 } */
function dsmOf(plain: Buffer): { dest: string; body: Buffer } {
  const f = pbMap(plain).get(31);
  expect(f).toBeTruthy();
  const d = pbMap(f!.bytes!);
  return { dest: d.get(1)!.bytes!.toString(), body: Buffer.from(d.get(2)!.bytes!) };
}

/** the account's own phone writes to somebody: the worker then holds that phone's Signal session, stored under `<own lid>@lid` only */
async function phoneSession(rig: Rig): Promise<MockSignalSession> {
  const b = rig.edge.latestClientPreKeyBundle()!;
  const phone = MockSignalSession.initAlice(rig.edge.getOrCreatePeerKeys(OWN_LID_JID), { ...b, oneTimePreKeyId: undefined, oneTimePreKeyPub: undefined });
  rig.conn.sendInboundSignal1to1({
    id: "P724-0",
    from: OWN_LID_JID,
    session: phone,
    protoBytes: encodeWaTextMessage("sent from the phone"),
    extraAttrs: { recipient: "1000000724900@lid", recipient_pn: "971500000900@s.whatsapp.net", addressing_mode: "lid" },
  });
  await pollUntil(() => rowOf(rig, "P724-0") !== null, 15000, 25, "phone message ingested");
  return phone;
}
const rowOf = (rig: Rig, pmid: string) =>
  rig.db.query("SELECT id, status, text_content t FROM messages WHERE provider_message_id = ?").get(pmid) as { id: number; status: string; t: string } | null;

function convOf(rig: Rig, thread: string, kind: "direct" | "group"): number {
  const now = new Date().toISOString();
  const c = rig.db.query("SELECT id FROM channel_conversations WHERE channel_account_id = ? AND external_thread_id = ?").get(rig.accountId, thread) as {
    id: number;
  } | null;
  if (c) return c.id;
  return Number(
    rig.db
      .query("INSERT INTO channel_conversations (channel_account_id, external_thread_id, kind, title, status, created_at, updated_at) VALUES (?, ?, ?, 'sample', 'active', ?, ?)")
      .run(rig.accountId, thread, kind, now, now).lastInsertRowid,
  );
}
function enqueue(rig: Rig, thread: string, text: string, o: { kind?: "direct" | "group"; file?: string } = {}): number {
  const now = new Date().toISOString();
  const conv = convOf(rig, thread, o.kind ?? "direct");
  const mid = Number(
    rig.db
      .query("INSERT INTO messages (conversation_id, direction, content_type, text_content, content_json, ingested_at, status) VALUES (?, 'outbound', ?, ?, '{}', ?, 'queued')")
      .run(conv, o.file ? "image" : "text", text, now).lastInsertRowid,
  );
  if (o.file) {
    rig.db
      .query("INSERT INTO message_attachments (message_id, attachment_type, mime_type, file_name, size_bytes, local_path, metadata_json, created_at) VALUES (?, 'image', 'image/png', 'sample.png', ?, ?, '{}', ?)")
      .run(mid, fs.statSync(o.file).size, o.file, now);
  }
  rig.db
    .query("INSERT INTO message_outbox_jobs (id, message_id, channel_account_id, status, attempt_count, next_attempt_at, created_at, updated_at) VALUES (?, ?, ?, 'pending', 0, ?, ?, ?)")
    .run(`job-724-${mid}`, mid, rig.accountId, now, now, now);
  return mid;
}
const job = (rig: Rig, mid: number) =>
  rig.db.query("SELECT status, attempt_count n, last_error e FROM message_outbox_jobs WHERE message_id = ?").get(mid) as { status: string; n: number; e: string | null };
const done = (rig: Rig, mid: number) => pollUntil(() => job(rig, mid).status === "completed", 15000, 25, "job completed");
/** sends one text and returns its stanza once the job is completed */
async function sendText(rig: Rig, thread: string, text: string, kind: "direct" | "group" = "direct"): Promise<{ mid: number; id: string; node: any }> {
  const n = rig.edge.outboundMessages.length;
  const mid = enqueue(rig, thread, text, { kind });
  const node = (await rig.edge.waitForOutboundMessage(n + 1, 20000)).node as any;
  await done(rig, mid);
  return { mid, id: node.attrs.id as string, node };
}
const readLog = (rig: Rig) => (fs.existsSync(rig.logPath) ? fs.readFileSync(rig.logPath, "utf8") : "");

interface Retry {
  id: string;
  from: string;
  count?: number;
  recipient?: string;
  participant?: string;
  senderPn?: string;
  participantPn?: string;
  /** keys of the asking device: registration id, and the bundle when `withKeys` */
  keys: SignalPeerKeys;
  withKeys?: boolean;
}
/** `<receipt type="retry">` as a phone / companion sends it (keys from the 2nd request on) */
function sendRetry(rig: Rig, r: Retry) {
  const k = r.keys;
  const attrs: Record<string, string> = { id: r.id, from: r.from, type: "retry", t: "1700000000" };
  if (r.recipient) attrs.recipient = r.recipient;
  if (r.participant) attrs.participant = r.participant;
  if (r.senderPn) attrs.sender_pn = r.senderPn;
  if (r.participantPn) attrs.participant_pn = r.participantPn;
  const content: WaNode[] = [
    { tag: "retry", attrs: { v: "1", count: String(r.count ?? 1), id: r.id, t: "1700000000" } },
    { tag: "registration", attrs: {}, content: u32be(k.registrationId) },
  ];
  if (r.withKeys) {
    content.push({
      tag: "keys",
      attrs: {},
      content: [
        { tag: "type", attrs: {}, content: Buffer.from([5]) },
        { tag: "identity", attrs: {}, content: k.identityPub },
        {
          tag: "key",
          attrs: {},
          content: [
            { tag: "id", attrs: {}, content: u24be(k.oneTimePreKeyId) },
            { tag: "value", attrs: {}, content: k.oneTimePreKeyPub },
          ],
        },
        {
          tag: "skey",
          attrs: {},
          content: [
            { tag: "id", attrs: {}, content: u24be(k.signedPreKeyId) },
            { tag: "value", attrs: {}, content: k.signedPreKeyPub },
            { tag: "signature", attrs: {}, content: k.signedPreKeySig },
          ],
        },
        { tag: "device-identity", attrs: {}, content: Buffer.from([10, 1, 0]) },
      ],
    });
  }
  rig.conn.sendNode({ tag: "receipt", attrs, content });
}
/** the same device with a fresh one-time prekey (what `<keys>` of a real retry carries) */
function freshOpk(k: SignalPeerKeys, id = 777): SignalPeerKeys {
  const priv = crypto.randomBytes(32);
  return { ...k, oneTimePreKeyId: id, oneTimePreKeyPriv: priv, oneTimePreKeyPub: x25519Pub(priv) };
}
const outCount = (rig: Rig) => rig.edge.outboundMessages.length;
const nextOut = async (rig: Rig, n: number, ms = 10000) => (await rig.edge.waitForOutboundMessage(n, ms)).node as any;
/** proves that nothing was resent: a normal message queued afterwards is the next stanza on the wire, and nothing follows it */
async function nothingResent(rig: Rig, before: number, thread: string) {
  await sleep(400);
  const m = await sendText(rig, thread, "probe");
  await sleep(400);
  expect(outCount(rig)).toBe(before + 1);
  expect(rig.edge.outboundMessages[before]!.node.attrs.id).toBe(m.id);
}
/** the resend layout: same id, the asking device in `to`, one <enc count> directly under <message>, never a fan-out wrapper */
function expectResend(node: any, w: { id: string; to: string; count: number; participant?: string; recipient?: string }) {
  expect(node.attrs.id).toBe(w.id);
  expect(node.attrs.to).toBe(w.to);
  expect(node.attrs.participant).toBe(w.participant as any);
  expect(node.attrs.recipient).toBe(w.recipient as any);
  expect(kids(node).some((c: any) => c.tag === "participants")).toBe(false);
  expect(encOf(node).length).toBe(1);
  expect(encOf(node)[0].attrs.v).toBe("2");
  expect(encOf(node)[0].attrs.count).toBe(String(w.count));
  expect(hasDevId(node)).toBe(encOf(node)[0].attrs.type === "pkmsg");
}

describe("RS #724 A: own devices get their copy when a phone-number chat is sent on @lid", () => {
  test("PN prekeys refused (400) -> @lid: <participants> = customer + own phone, own session at @lid reused, DSM names the @lid chat; 2nd message too", async () => {
    if (skip()) return;
    const rig = await makeRig("a-session", withLid([0, 12]));
    try {
      const sessions: Sessions = new Map([[OWN_LID_JID, await phoneSession(rig)]]);
      pnRefused(rig);
      for (const text of ["first on lid", "second on lid"]) {
        const m = await sendText(rig, C_PN_JID, text);
        expect(m.node.attrs.to).toBe(C_LID_JID);
        expect(toJids(m.node).sort()).toEqual([C_LID_JID, OWN_LID_JID].sort());
        expect(encOf(m.node).length).toBe(0);
        const own = toNodes(m.node).find((t: any) => t.attrs.jid === OWN_LID_JID);
        expect(encOf(own)[0].attrs.type).toBe("msg"); // the session the phone opened
        const d = dsmOf(open(rig, OWN_LID_JID, encOf(own)[0], sessions));
        expect(d.dest).toBe(C_LID_JID); // same address as <message to>, or the server refuses the stanza / the phone opens a second chat
        expect(textOf(d.body)).toBe(text);
        const cust = toNodes(m.node).find((t: any) => t.attrs.jid === C_LID_JID);
        expect(textOf(open(rig, C_LID_JID, encOf(cust)[0], sessions))).toBe(text);
      }
      // the phone's session was there: no prekey was asked for it on @lid
      expect(rig.edge.preKeyFetchRequests.some((r) => r.jids.includes(OWN_LID_JID))).toBe(false);
    } finally {
      await rig.stop();
    }
  }, T);

  test("own phone without a session: one own-only prekey IQ on @lid -> pkmsg + <device-identity>; the 2nd message needs no other own IQ", async () => {
    if (skip()) return;
    const rig = await makeRig("a-nosession", withLid([0, 12]));
    try {
      pnRefused(rig);
      const sessions: Sessions = new Map();
      const m = await sendText(rig, C_PN_JID, "own prekey needed");
      expect(m.node.attrs.to).toBe(C_LID_JID);
      expect(toJids(m.node).sort()).toEqual([C_LID_JID, OWN_LID_JID].sort());
      expect(hasDevId(m.node)).toBe(true);
      const own = toNodes(m.node).find((t: any) => t.attrs.jid === OWN_LID_JID);
      expect(encOf(own)[0].attrs.type).toBe("pkmsg");
      const d = dsmOf(open(rig, OWN_LID_JID, encOf(own)[0], sessions));
      expect(d.dest).toBe(C_LID_JID);
      expect(textOf(d.body)).toBe("own prekey needed");
      const ownIqs = () => rig.edge.preKeyFetchRequests.filter((r) => r.jids.includes(OWN_LID_JID));
      expect(ownIqs().map((r) => r.jids)).toEqual([[OWN_LID_JID]]); // never batched with the customer
      const m2 = await sendText(rig, C_PN_JID, "session known now");
      expect(toJids(m2.node).sort()).toEqual([C_LID_JID, OWN_LID_JID].sort());
      const own2 = toNodes(m2.node).find((t: any) => t.attrs.jid === OWN_LID_JID);
      expect(textOf(dsmOf(open(rig, OWN_LID_JID, encOf(own2)[0], sessions)).body)).toBe("session known now");
      expect(ownIqs().length).toBe(1);
    } finally {
      await rig.stop();
    }
  }, T);

  test("own prekeys refused: the customer still gets the message, and the next message does not ask again", async () => {
    if (skip()) return;
    const rig = await makeRig("a-ownerr", withLid([0, 12]));
    try {
      rig.edge.preKeyReply = (jids) => (jids.some((j) => j.endsWith("@s.whatsapp.net")) ? 400 : jids.includes(OWN_LID_JID) ? 406 : undefined);
      const sessions: Sessions = new Map();
      for (const text of ["customer first", "customer second"]) {
        const m = await sendText(rig, C_PN_JID, text);
        expect(m.node.attrs.to).toBe(C_LID_JID);
        expect(job(rig, m.mid).n).toBeLessThanOrEqual(1);
        const enc = encOf(m.node)[0] ?? encOf(toNodes(m.node)[0])[0];
        expect(textOf(open(rig, C_LID_JID, enc, sessions))).toBe(text);
      }
      expect(rig.edge.preKeyFetchRequests.filter((r) => r.jids.includes(OWN_LID_JID)).length).toBe(1);
    } finally {
      await rig.stop();
    }
  }, T);

  test("own prekey IQ never answered: the customer gets the message after a short wait, not after a failed attempt", async () => {
    if (skip()) return;
    const rig = await makeRig("a-ownsilent", withLid([0, 12]));
    try {
      rig.edge.preKeyReply = (jids) => (jids.some((j) => j.endsWith("@s.whatsapp.net")) ? 400 : jids.includes(OWN_LID_JID) ? "ignore" : undefined);
      const t0 = Date.now();
      const m = await sendText(rig, C_PN_JID, "do not wait for me");
      expect(Date.now() - t0).toBeLessThan(12000);
      expect(m.node.attrs.to).toBe(C_LID_JID);
      const enc = encOf(m.node)[0] ?? encOf(toNodes(m.node)[0])[0];
      expect(textOf(open(rig, C_LID_JID, enc, new Map()))).toBe("do not wait for me");
      expect(rig.edge.preKeyFetchRequests.filter((r) => r.jids.includes(OWN_LID_JID)).length).toBe(1);
    } finally {
      await rig.stop();
    }
  }, T);

  test("PN chat that stays on PN: the own phone is addressed by number but encrypted with its @lid session", async () => {
    if (skip()) return;
    const rig = await makeRig("a-pn", withLid([0, 12]));
    try {
      const sessions: Sessions = new Map([[OWN_PN_JID, await phoneSession(rig)]]);
      const m = await sendText(rig, C_PN_JID, "plain phone number path");
      expect(m.node.attrs.to).toBe(C_PN_JID);
      expect(toJids(m.node).sort()).toEqual([C_PN_JID, OWN_PN_JID].sort()); // one namespace per stanza
      const own = toNodes(m.node).find((t: any) => t.attrs.jid === OWN_PN_JID);
      expect(encOf(own)[0].attrs.type).toBe("msg");
      const d = dsmOf(open(rig, OWN_PN_JID, encOf(own)[0], sessions));
      expect(d.dest).toBe(C_PN_JID);
      expect(textOf(d.body)).toBe("plain phone number path");
      expect(rig.edge.preKeyFetchRequests.map((r) => r.jids)).toEqual([[C_PN_JID]]);
    } finally {
      await rig.stop();
    }
  }, T);

  test("PN batch refused because of the own devices: the customer is served on PN and the own phone still gets its copy (prekeys via @lid)", async () => {
    if (skip()) return;
    const rig = await makeRig("a-pnsolo", withLid([0, 12]));
    try {
      rig.edge.preKeyReply = (jids) => (jids.includes(OWN_PN_JID) ? 400 : undefined);
      const m = await sendText(rig, C_PN_JID, "own number refused");
      expect(m.node.attrs.to).toBe(C_PN_JID);
      expect(toJids(m.node).sort()).toEqual([C_PN_JID, OWN_PN_JID].sort());
      const own = toNodes(m.node).find((t: any) => t.attrs.jid === OWN_PN_JID);
      const d = dsmOf(open(rig, OWN_LID_JID, encOf(own)[0], new Map())); // keys of the @lid bundle
      expect(d.dest).toBe(C_PN_JID);
      expect(textOf(d.body)).toBe("own number refused");
    } finally {
      await rig.stop();
    }
  }, T);

  test("device query answers the customer as @lid: own devices follow to @lid for the 1st and the cached 2nd message", async () => {
    if (skip()) return;
    const rig = await makeRig("a-usynclid", (jids) =>
      jids.map((jid) => (jid === C_PN_JID ? { jid: C_LID_JID, pnJid: C_PN_JID, devices: [0, 2] } : { jid, devices: [0, 12] })),
    );
    try {
      const phone = await phoneSession(rig);
      const sessions: Sessions = new Map([[OWN_LID_JID, phone]]);
      const dev2 = C_LID_JID.replace("@", ":2@");
      for (const text of ["usync said lid", "cached list"]) {
        const m = await sendText(rig, C_PN_JID, text);
        expect(m.node.attrs.to).toBe(C_LID_JID);
        expect(toJids(m.node).sort()).toEqual([C_LID_JID, dev2, OWN_LID_JID].sort());
        const own = toNodes(m.node).find((t: any) => t.attrs.jid === OWN_LID_JID);
        const d = dsmOf(open(rig, OWN_LID_JID, encOf(own)[0], sessions));
        expect(d.dest).toBe(C_LID_JID);
        expect(textOf(d.body)).toBe(text);
      }
      expect(rig.edge.usyncRequests.length).toBe(1);
    } finally {
      await rig.stop();
    }
  }, T);

  test("several own devices: device ids are kept, and a companion without a usable bundle never costs the phone or the customer their copy", async () => {
    if (skip()) return;
    const rig = await makeRig("a-multi", withLid([0, 3, 4, 12]));
    try {
      const sessions: Sessions = new Map([[OWN_LID_JID, await phoneSession(rig)]]);
      pnRefused(rig);
      const own3 = `${OWN_LID}:3@lid`;
      const own4 = `${OWN_LID}:4@lid`;
      rig.edge.skipBundleFor.add(own4);
      const m = await sendText(rig, C_PN_JID, "all my devices");
      expect(toJids(m.node).sort()).toEqual([C_LID_JID, OWN_LID_JID, own3].sort());
      for (const j of [OWN_LID_JID, own3]) {
        const t = toNodes(m.node).find((x: any) => x.attrs.jid === j);
        expect(textOf(dsmOf(open(rig, j, encOf(t)[0], sessions)).body)).toBe("all my devices");
      }
      const own = rig.edge.preKeyFetchRequests.filter((r) => r.jids.some((j) => j.startsWith(OWN_LID)));
      expect(own.map((r) => r.jids.slice().sort())).toEqual([[own3, own4].sort()]);
    } finally {
      await rig.stop();
    }
  }, T);
});

describe("RS #724 B: <receipt type='retry'> sends the message again to the device that asked", () => {
  test("own phone, 1st request without <keys>: DeviceSentMessage on the known session; the row and the job stay as they were; 0-PII log", async () => {
    if (skip()) return;
    const rig = await makeRig("b-own1", withLid([0, 12]));
    try {
      const sessions: Sessions = new Map([[OWN_LID_JID, await phoneSession(rig)]]);
      pnRefused(rig);
      const text = "RS724_SECRET_BODY";
      const m = await sendText(rig, C_PN_JID, text);
      const before = rowOf(rig, m.id)!;
      sendRetry(rig, { id: m.id, from: OWN_LID_JID, recipient: C_LID_JID, keys: rig.edge.getOrCreatePeerKeys(OWN_LID_JID) });
      const again = await nextOut(rig, 2);
      expectResend(again, { id: m.id, to: OWN_LID_JID, recipient: C_LID_JID, count: 1 });
      expect(again.attrs.type).toBe("text");
      expect(encOf(again)[0].attrs.type).toBe("msg");
      const d = dsmOf(open(rig, OWN_LID_JID, encOf(again)[0], sessions));
      expect(d.dest).toBe(C_LID_JID);
      expect(textOf(d.body)).toBe(text);
      await sleep(300);
      expect(rowOf(rig, m.id)).toEqual(before);
      expect(job(rig, m.mid).status).toBe("completed");
      const log = readLog(rig);
      expect(log).toContain("ev=ob_retry_rx");
      expect(log).toContain("ev=ob_retry_tx");
      for (const secret of [text, m.id, SELF_PN, OWN_LID, C_PN_JID.split("@")[0]!, C_LID_JID.split("@")[0]!]) expect(log).not.toContain(secret);
    } finally {
      await rig.stop();
    }
  }, T);

  test("own phone, 2nd request with <keys>: a new session is built from the receipt -> pkmsg + <device-identity>", async () => {
    if (skip()) return;
    const rig = await makeRig("b-own2", withLid([0, 12]));
    try {
      await phoneSession(rig);
      pnRefused(rig);
      const m = await sendText(rig, C_PN_JID, "with keys");
      const nIq = rig.edge.preKeyFetchRequests.length;
      const k = freshOpk(rig.edge.getOrCreatePeerKeys(OWN_LID_JID));
      sendRetry(rig, { id: m.id, from: OWN_LID_JID, recipient: C_LID_JID, count: 2, keys: k, withKeys: true });
      const again = await nextOut(rig, 2);
      expectResend(again, { id: m.id, to: OWN_LID_JID, recipient: C_LID_JID, count: 2 });
      expect(encOf(again)[0].attrs.type).toBe("pkmsg");
      const sessions: Sessions = new Map();
      const d = dsmOf(open(rig, OWN_LID_JID, encOf(again)[0], sessions, k));
      expect(d.dest).toBe(C_LID_JID);
      expect(textOf(d.body)).toBe("with keys");
      expect(rig.edge.preKeyFetchRequests.length).toBe(nIq); // the bundle came with the receipt
      // the new session is the one used from now on
      const m2 = await sendText(rig, C_PN_JID, "after the repair");
      const own = toNodes(m2.node).find((t: any) => t.attrs.jid === OWN_LID_JID);
      expect(textOf(dsmOf(open(rig, OWN_LID_JID, encOf(own)[0], sessions, k)).body)).toBe("after the repair");
    } finally {
      await rig.stop();
    }
  }, T);

  test("customer: 1st request on the known session, 2nd with <keys> on a new one; plain Message, never a DeviceSentMessage", async () => {
    if (skip()) return;
    const rig = await makeRig("b-cust", withLid([12]));
    try {
      const m = await sendText(rig, C_PN_JID, "for the customer");
      const k = rig.edge.getOrCreatePeerKeys(C_PN_JID);
      sendRetry(rig, { id: m.id, from: C_PN_JID, keys: k });
      const r1 = await nextOut(rig, 2);
      expectResend(r1, { id: m.id, to: C_PN_JID, count: 1 });
      const p1 = open(rig, C_PN_JID, encOf(r1)[0], new Map());
      expect(pbMap(p1).has(31)).toBe(false);
      expect(textOf(p1)).toBe("for the customer");
      const k2 = freshOpk(k);
      sendRetry(rig, { id: m.id, from: C_PN_JID, count: 2, keys: k2, withKeys: true });
      const r2 = await nextOut(rig, 3);
      expectResend(r2, { id: m.id, to: C_PN_JID, count: 2 });
      expect(encOf(r2)[0].attrs.type).toBe("pkmsg");
      expect(textOf(open(rig, C_PN_JID, encOf(r2)[0], new Map(), k2))).toBe("for the customer");
      expect(rig.edge.preKeyFetchRequests.length).toBe(1);
    } finally {
      await rig.stop();
    }
  }, T);

  test("customer on @lid: accepted for the chat the message was sent to, refused for any other id", async () => {
    if (skip()) return;
    const rig = await makeRig("b-custlid", withLid([12]));
    try {
      pnRefused(rig);
      const m = await sendText(rig, C_PN_JID, "sent on lid");
      expect(m.node.attrs.to).toBe(C_LID_JID);
      const other = await sendText(rig, D_PN_JID, "somebody else's message");
      // the customer asks for a message of another chat
      sendRetry(rig, { id: other.id, from: C_LID_JID, keys: rig.edge.getOrCreatePeerKeys(C_LID_JID) });
      // a device that belongs to nobody we wrote to
      sendRetry(rig, { id: m.id, from: "1000000724777@lid", count: 2, keys: generateSignalPeerKeys("x"), withKeys: true });
      sendRetry(rig, { id: m.id, from: C_LID_JID, keys: rig.edge.getOrCreatePeerKeys(C_LID_JID) });
      const r1 = await nextOut(rig, 3);
      expectResend(r1, { id: m.id, to: C_LID_JID, count: 1 });
      expect(textOf(open(rig, C_LID_JID, encOf(r1)[0], new Map()))).toBe("sent on lid");
      await nothingResent(rig, 3, C_PN_JID);
    } finally {
      await rig.stop();
    }
  }, T);

  test("count above 5 is dropped (still acked), and a device that keeps asking gets at most 5 resends", async () => {
    if (skip()) return;
    const rig = await makeRig("b-cap", withLid([0, 12]));
    try {
      const sessions: Sessions = new Map([[OWN_LID_JID, await phoneSession(rig)]]);
      pnRefused(rig);
      const m = await sendText(rig, C_PN_JID, "no endless loop");
      const keys = rig.edge.getOrCreatePeerKeys(OWN_LID_JID);
      sendRetry(rig, { id: m.id, from: OWN_LID_JID, recipient: C_LID_JID, count: 6, keys: freshOpk(keys), withKeys: true });
      await rig.conn.sendNode({ tag: "ib", attrs: { from: "s.whatsapp.net" } });
      let acked = false;
      for (let i = 0; i < 200 && !acked; i++) {
        const n = await rig.conn.nextNode(5000);
        acked = n.tag === "ack" && n.attrs.id === m.id && n.attrs.class === "receipt" && n.attrs.type === "retry";
      }
      expect(acked).toBe(true);
      await sleep(500);
      expect(outCount(rig)).toBe(1);
      for (let i = 1; i <= 5; i++) {
        sendRetry(rig, { id: m.id, from: OWN_LID_JID, recipient: C_LID_JID, count: 1, keys });
        const r = await nextOut(rig, 1 + i);
        expectResend(r, { id: m.id, to: OWN_LID_JID, recipient: C_LID_JID, count: 1 });
        expect(textOf(dsmOf(open(rig, OWN_LID_JID, encOf(r)[0], sessions)).body)).toBe("no endless loop");
      }
      for (let i = 0; i < 3; i++) sendRetry(rig, { id: m.id, from: OWN_LID_JID, recipient: C_LID_JID, count: 1, keys });
      await nothingResent(rig, 6, C_PN_JID);
    } finally {
      await rig.stop();
    }
  }, T);

  test("unknown id, removed message, inbound message or a receipt without <retry>: acked, nothing sent, worker keeps working", async () => {
    if (skip()) return;
    const rig = await makeRig("b-skip", withLid([12]));
    try {
      const m = await sendText(rig, C_PN_JID, "will be removed");
      rig.db.query("UPDATE messages SET status = 'removed' WHERE id = ?").run(m.mid);
      const keys = rig.edge.getOrCreatePeerKeys(C_PN_JID);
      sendRetry(rig, { id: m.id, from: C_PN_JID, keys });
      sendRetry(rig, { id: "3EB0UNKNOWN724", from: C_PN_JID, keys });
      rig.db
        .query("INSERT INTO messages (conversation_id, provider_message_id, direction, content_type, text_content, content_json, ingested_at, status) VALUES (?, 'IN724', 'inbound', 'text', 'their words', '{}', ?, 'read')")
        .run(convOf(rig, C_PN_JID, "direct"), new Date().toISOString());
      sendRetry(rig, { id: "IN724", from: C_PN_JID, keys });
      rig.conn.sendNode({ tag: "receipt", attrs: { id: m.id, from: C_PN_JID, type: "retry", t: "1700000000" } });
      await nothingResent(rig, 1, D_PN_JID);
    } finally {
      await rig.stop();
    }
  }, T);

  test("own device with another identity or registration id is refused and the known session survives", async () => {
    if (skip()) return;
    const rig = await makeRig("b-ownident", withLid([0, 12]));
    try {
      const sessions: Sessions = new Map([[OWN_LID_JID, await phoneSession(rig)]]);
      pnRefused(rig);
      const m = await sendText(rig, C_PN_JID, "only for my phone");
      const mine = rig.edge.getOrCreatePeerKeys(OWN_LID_JID);
      const foreign = generateSignalPeerKeys("x", mine.registrationId);
      sendRetry(rig, { id: m.id, from: OWN_LID_JID, recipient: C_LID_JID, count: 2, keys: foreign, withKeys: true });
      await sleep(500);
      sendRetry(rig, { id: m.id, from: OWN_LID_JID, recipient: C_LID_JID, count: 3, keys: { ...freshOpk(mine), registrationId: (mine.registrationId % 16000) + 1 }, withKeys: true });
      await sleep(500);
      expect(outCount(rig)).toBe(1);
      sendRetry(rig, { id: m.id, from: OWN_LID_JID, recipient: C_LID_JID, count: 1, keys: mine });
      const r = await nextOut(rig, 2);
      expect(encOf(r)[0].attrs.type).toBe("msg");
      // one message of the session was skipped (the copy sent with the original), the mock follows the counter
      expect(textOf(dsmOf(open(rig, OWN_LID_JID, encOf(r)[0], sessions)).body)).toBe("only for my phone");
    } finally {
      await rig.stop();
    }
  }, T);

  test("no session: prekeys are fetched for the asking phone; an unknown companion without <keys> is ignored", async () => {
    if (skip()) return;
    const rig = await makeRig("b-nosess", withLid([12]));
    try {
      const m = await sendText(rig, C_PN_JID, "never opened a session");
      const comp = generateSignalPeerKeys(`${OWN_LID}:7@lid`);
      sendRetry(rig, { id: m.id, from: `${OWN_LID}:7@lid`, recipient: C_LID_JID, keys: comp });
      await sleep(500);
      expect(outCount(rig)).toBe(1);
      const nIq = rig.edge.preKeyFetchRequests.length;
      sendRetry(rig, { id: m.id, from: OWN_LID_JID, recipient: C_PN_JID, keys: rig.edge.getOrCreatePeerKeys(OWN_LID_JID) });
      const r = await nextOut(rig, 2);
      expectResend(r, { id: m.id, to: OWN_LID_JID, recipient: C_PN_JID, count: 1 });
      expect(encOf(r)[0].attrs.type).toBe("pkmsg");
      const d = dsmOf(open(rig, OWN_LID_JID, encOf(r)[0], new Map()));
      expect(d.dest).toBe(C_PN_JID);
      expect(textOf(d.body)).toBe("never opened a session");
      expect(rig.edge.preKeyFetchRequests.slice(nIq).map((q) => q.jids)).toEqual([[OWN_LID_JID]]);
    } finally {
      await rig.stop();
    }
  }, T);

  test("media message: the stored CDN reference is sent again, nothing is uploaded twice", async () => {
    if (skip()) return;
    const rig = await makeRig("b-media", withLid([0, 12]));
    try {
      const sessions: Sessions = new Map([[OWN_LID_JID, await phoneSession(rig)]]);
      pnRefused(rig);
      const file = path.join(rig.dataDir, "attachments-spool", "sample.png");
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, SAMPLE_PNG_BYTES);
      const mid = enqueue(rig, C_PN_JID, "a sample picture", { file });
      const first = await nextOut(rig, 1, 20000);
      await done(rig, mid);
      const own = toNodes(first).find((t: any) => t.attrs.jid === OWN_LID_JID);
      const sent = decodeWaMessageSummary(dsmOf(open(rig, OWN_LID_JID, encOf(own)[0], sessions)).body);
      expect(sent.kind).toBe("image");
      const uploads = rig.edge.cdnUploads.length;
      sendRetry(rig, { id: first.attrs.id, from: OWN_LID_JID, recipient: C_LID_JID, keys: rig.edge.getOrCreatePeerKeys(OWN_LID_JID) });
      const again = await nextOut(rig, 2);
      expectResend(again, { id: first.attrs.id, to: OWN_LID_JID, recipient: C_LID_JID, count: 1 });
      expect(again.attrs.type).toBe("media");
      expect(encOf(again)[0].attrs.mediatype).toBe(encOf(own)[0].attrs.mediatype);
      const resent = decodeWaMessageSummary(dsmOf(open(rig, OWN_LID_JID, encOf(again)[0], sessions)).body);
      expect(resent.mediaKeyB64).toBeTruthy();
      expect(resent.directPath).toBeTruthy();
      expect(resent).toEqual(sent);
      expect(rig.edge.cdnUploads.length).toBe(uploads);
    } finally {
      await rig.stop();
    }
  }, T);

  test("group: a member and the own phone get a pairwise copy (participant, plain Message), the member gets the sender key again next time, strangers get nothing", async () => {
    if (skip()) return;
    const rig = await makeRig("b-group");
    try {
      const sessions: Sessions = new Map();
      const phone = await phoneSession(rig);
      rig.edge.groupParticipants.set(GROUP, [C_PN_JID, D_PN_JID]);
      const m = await sendText(rig, GROUP, "hello group", "group");
      expect(toJids(m.node).sort()).toContain(C_PN_JID);
      const skdmTo = toJids(m.node);
      expect(skdmTo).toContain(D_PN_JID);
      const nobody = "971500000799@s.whatsapp.net";
      sendRetry(rig, { id: m.id, from: GROUP, participant: nobody, count: 2, keys: generateSignalPeerKeys(nobody), withKeys: true });
      sendRetry(rig, { id: m.id, from: GROUP, participant: C_PN_JID, keys: rig.edge.getOrCreatePeerKeys(C_PN_JID) });
      const r = await nextOut(rig, 2);
      expectResend(r, { id: m.id, to: GROUP, participant: C_PN_JID, count: 1 });
      expect(r.attrs.addressing_mode).toBe("pn");
      const p = open(rig, C_PN_JID, encOf(r)[0], sessions);
      expect(pbMap(p).has(31)).toBe(false);
      expect(textOf(p)).toBe("hello group");
      // the own phone (it opened its session on @lid) asks as well
      sendRetry(rig, { id: m.id, from: GROUP, participant: OWN_LID_JID, keys: rig.edge.getOrCreatePeerKeys(OWN_LID_JID) });
      const r2 = await nextOut(rig, 3);
      expectResend(r2, { id: m.id, to: GROUP, participant: OWN_LID_JID, count: 1 });
      expect(r2.attrs.addressing_mode).toBe("lid");
      expect(textOf(open(rig, OWN_LID_JID, encOf(r2)[0], new Map([[OWN_LID_JID, phone]])))).toBe("hello group");
      // next group message: the sender key goes again to the member that could not read, not to the other one
      const m2 = await sendText(rig, GROUP, "hello again", "group");
      expect(toJids(m2.node)).toContain(C_PN_JID);
      expect(toJids(m2.node)).not.toContain(D_PN_JID);
      expect(outCount(rig)).toBe(4);
    } finally {
      await rig.stop();
    }
  }, T);

  test("a retry that arrives while a job waits for the server is answered afterwards; neither blocks the other", async () => {
    if (skip()) return;
    const rig = await makeRig("b-busy", withLid([12]));
    try {
      const m = await sendText(rig, C_PN_JID, "asked again");
      let held: { iqId: string; jids: string[] } | null = null;
      rig.edge.preKeyReply = () => "ignore";
      const nIq = rig.edge.preKeyFetchRequests.length;
      const mid = enqueue(rig, D_PN_JID, "waiting for prekeys");
      await pollUntil(() => rig.edge.preKeyFetchRequests.length > nIq, 10000, 20, "prekey IQ of the job");
      held = rig.edge.preKeyFetchRequests[nIq]!;
      sendRetry(rig, { id: m.id, from: C_PN_JID, keys: rig.edge.getOrCreatePeerKeys(C_PN_JID) });
      await sleep(400);
      expect(outCount(rig)).toBe(1);
      rig.edge.preKeyReply = null;
      rig.conn.sendPreKeyFetchResult(held.iqId, held.jids);
      await rig.edge.waitForOutboundMessage(3, 10000);
      await done(rig, mid);
      const ids = rig.edge.outboundMessages.map((o) => o.node.attrs.id);
      expect(ids.filter((x) => x === m.id).length).toBe(2);
      const again = rig.edge.outboundMessages.map((o) => o.node as any).filter((n) => n.attrs.id === m.id)[1];
      expectResend(again, { id: m.id, to: C_PN_JID, count: 1 });
    } finally {
      await rig.stop();
    }
  }, T);

  test("after a restart the message is read back from the database (own phone, and a customer on @lid proven by sender_pn)", async () => {
    if (skip()) return;
    const rig = await makeRig("b-restart", withLid([0, 12]));
    try {
      const sessions: Sessions = new Map([[OWN_LID_JID, await phoneSession(rig)]]);
      pnRefused(rig);
      const m = await sendText(rig, C_PN_JID, "survives a restart");
      const n = rig.edge.connections.length;
      await rig.worker.close();
      rig.worker = spawnWaWorker(waWorkerBin!, rig.dataDir, rig.env);
      rig.conn = await rig.edge.waitForConnection(n, 15000);
      await rig.worker.waitFor((x) => x.event === "channel-status" || x.event === "whatsapp-connected" || x.event !== undefined, 15000).catch(() => null);
      sendRetry(rig, { id: m.id, from: OWN_LID_JID, recipient: C_LID_JID, keys: rig.edge.getOrCreatePeerKeys(OWN_LID_JID) });
      const r = await nextOut(rig, 2, 15000);
      expectResend(r, { id: m.id, to: OWN_LID_JID, recipient: C_LID_JID, count: 1 });
      expect(textOf(dsmOf(open(rig, OWN_LID_JID, encOf(r)[0], sessions)).body)).toBe("survives a restart");
      sendRetry(rig, { id: m.id, from: C_LID_JID, senderPn: C_PN_JID, keys: rig.edge.getOrCreatePeerKeys(C_LID_JID) });
      const r2 = await nextOut(rig, 3, 15000);
      expectResend(r2, { id: m.id, to: C_LID_JID, count: 1 });
      expect(textOf(open(rig, C_LID_JID, encOf(r2)[0], new Map()))).toBe("survives a restart");
    } finally {
      await rig.stop();
    }
  }, T);

  test("the phone opens a chat with 40 unreadable messages: every one is sent again, once", async () => {
    if (skip()) return;
    const rig = await makeRig("b-burst", withLid([0, 12]));
    try {
      const sessions: Sessions = new Map([[OWN_LID_JID, await phoneSession(rig)]]);
      const conv = convOf(rig, C_PN_JID, "direct");
      const now = new Date().toISOString();
      const ids = Array.from({ length: 40 }, (_, i) => `3EB0724B${String(i).padStart(4, "0")}`);
      const ins = rig.db.query(
        "INSERT INTO messages (conversation_id, provider_message_id, direction, content_type, text_content, content_json, ingested_at, sent_at, status) VALUES (?, ?, 'outbound', 'text', ?, '{}', ?, ?, 'sent')",
      );
      for (const id of ids) ins.run(conv, id, `old ${id}`, now, now);
      const keys = rig.edge.getOrCreatePeerKeys(OWN_LID_JID);
      for (const id of ids) sendRetry(rig, { id, from: OWN_LID_JID, recipient: C_LID_JID, keys });
      await rig.edge.waitForOutboundMessage(40, 40000);
      await sleep(500);
      expect(outCount(rig)).toBe(40);
      for (const o of rig.edge.outboundMessages) {
        const n = o.node as any;
        expect(textOf(dsmOf(open(rig, OWN_LID_JID, encOf(n)[0], sessions)).body)).toBe(`old ${n.attrs.id}`);
      }
      expect(new Set(rig.edge.outboundMessages.map((o) => o.node.attrs.id)).size).toBe(40);
    } finally {
      await rig.stop();
    }
  }, T);
});

describe("RS #724 QA security & performance regressions (B1-B6)", () => {
  test("B1: sender_pn and participant_pn are ignored on non-@lid JIDs (no cross-chat or group bypass)", async () => {
    if (skip()) return;
    const rig = await makeRig("qa-b1", withLid([12]));
    try {
      const m = await sendText(rig, C_PN_JID, "sample direct secret");
      // 1:1 PN requester spoofs sender_pn pointing to C_PN_JID with <keys>
      sendRetry(rig, { id: m.id, from: D_PN_JID, senderPn: C_PN_JID, count: 2, keys: generateSignalPeerKeys(D_PN_JID), withKeys: true });
      await nothingResent(rig, 1, C_PN_JID);

      rig.edge.groupParticipants.set(GROUP, [C_PN_JID]);
      const gm = await sendText(rig, GROUP, "sample group secret", "group");
      const stranger = "971500000799@s.whatsapp.net";
      // Group PN stranger spoofs participant_pn pointing to real member C_PN_JID with <keys>
      sendRetry(rig, { id: gm.id, from: GROUP, participant: stranger, participantPn: C_PN_JID, count: 2, keys: generateSignalPeerKeys(stranger), withKeys: true });
      await nothingResent(rig, 3, C_PN_JID);
    } finally {
      await rig.stop();
    }
  }, T);

  test("B2: removed group member (left_at IS NOT NULL, no SKDM marker) cannot request post-removal messages", async () => {
    if (skip()) return;
    const rig = await makeRig("qa-b2", withLid([12]));
    try {
      const now = new Date().toISOString();
      const exMember = "971500000798@s.whatsapp.net";
      const exPhone = "971500000798";
      const convId = convOf(rig, GROUP, "group");
      const idRow = Number(
        rig.db
          .query(
            "INSERT INTO channel_identities (channel, channel_account_id, identity_namespace, external_id, normalized_address, display_name, link_source, created_at, updated_at) VALUES ('whatsapp', ?, 'phone', ?, ?, 'Sample Ex', 'unlinked', ?, ?)",
          )
          .run(rig.accountId, exPhone, exPhone, now, now).lastInsertRowid,
      );
      rig.db
        .query("INSERT INTO conversation_participants (conversation_id, identity_id, participant_role, joined_at, left_at) VALUES (?, ?, 'member', ?, ?)")
        .run(convId, idRow, now, now);
      rig.edge.groupParticipants.set(GROUP, [C_PN_JID]);
      const gm = await sendText(rig, GROUP, "post removal sample", "group");
      sendRetry(rig, { id: gm.id, from: GROUP, participant: exMember, count: 2, keys: generateSignalPeerKeys(exMember), withKeys: true });
      await nothingResent(rig, 1, C_PN_JID);
    } finally {
      await rig.stop();
    }
  }, T);

  test("B3: own PN retry with <keys> cannot bypass identity pin stored under @lid when session is deleted", async () => {
    if (skip()) return;
    const rig = await makeRig("qa-b3", withLid([0, 12]));
    try {
      await phoneSession(rig);
      const m = await sendText(rig, C_PN_JID, "identity pin sample");
      // Delete the Signal session for OWN_LID_JID while keeping wa_identities pinned under OWN_LID_JID
      const sessFile = fs.readdirSync(path.join(rig.dataDir, "whatsapp-sessions")).find((f) => f.startsWith("session_") && f.endsWith(".db"))!;
      const sdb = openSqlite(path.join(rig.dataDir, "whatsapp-sessions", sessFile));
      sdb.query("DELETE FROM wa_sessions WHERE address = ?").run(OWN_LID_JID);
      sdb.close();
      const mine = rig.edge.getOrCreatePeerKeys(OWN_LID_JID);
      const foreign = generateSignalPeerKeys("foreign", mine.registrationId);
      sendRetry(rig, { id: m.id, from: OWN_PN_JID, recipient: C_PN_JID, count: 2, keys: foreign, withKeys: true });
      await nothingResent(rig, 1, D_PN_JID);
    } finally {
      await rig.stop();
    }
  }, T);

  test("B4: own PN retries falling back to @lid session share the strict <= 5 resend cap", async () => {
    if (skip()) return;
    const rig = await makeRig("qa-b4", withLid([0, 12]));
    try {
      const sessions: Sessions = new Map([[OWN_LID_JID, await phoneSession(rig)]]);
      const m = await sendText(rig, C_PN_JID, "shared cap sample");
      const keys = rig.edge.getOrCreatePeerKeys(OWN_LID_JID);
      for (let i = 1; i <= 5; i++) {
        sendRetry(rig, { id: m.id, from: OWN_PN_JID, recipient: C_PN_JID, count: 1, keys });
        const r = await nextOut(rig, 1 + i);
        expectResend(r, { id: m.id, to: OWN_PN_JID, recipient: C_PN_JID, count: 1 });
        expect(textOf(dsmOf(open(rig, OWN_LID_JID, encOf(r)[0], sessions)).body)).toBe("shared cap sample");
      }
      // 3 more via PN + 2 via LID must all be dropped (cap already reached)
      for (let i = 0; i < 3; i++) sendRetry(rig, { id: m.id, from: OWN_PN_JID, recipient: C_PN_JID, count: 1, keys });
      for (let i = 0; i < 2; i++) sendRetry(rig, { id: m.id, from: OWN_LID_JID, recipient: C_PN_JID, count: 1, keys });
      await nothingResent(rig, 6, D_PN_JID);
    } finally {
      await rig.stop();
    }
  }, T);

  test("B5: MD_OCD cooldown is respected on usync-@lid 2nd+ sends and silent own prekey IQ never blocks or fails the contact", async () => {
    if (skip()) return;
    const rig = await makeRig("qa-b5", (jids) =>
      jids.map((jid) => (jid === C_PN_JID ? { jid: C_LID_JID, pnJid: C_PN_JID, devices: [0] } : { jid, devices: [0, 12] })),
    );
    try {
      rig.edge.preKeyReply = (jids) => (jids.includes(OWN_LID_JID) ? 406 : undefined);
      const m1 = await sendText(rig, C_PN_JID, "b5 first");
      expect(m1.node.attrs.to).toBe(C_LID_JID);
      const ownCount1 = rig.edge.preKeyFetchRequests.filter((r) => r.jids.includes(OWN_LID_JID)).length;
      expect(ownCount1).toBe(1);
      // 2nd send: contact already has session, MD_OCD cooldown active -> 0 extra own IQ
      const m2 = await sendText(rig, C_PN_JID, "b5 second under cooldown");
      expect(m2.node.attrs.to).toBe(C_LID_JID);
      expect(rig.edge.preKeyFetchRequests.filter((r) => r.jids.includes(OWN_LID_JID)).length).toBe(1);
    } finally {
      await rig.stop();
    }

    // Separate rig: contact has session (m1 had own=406 cleared by reconnect -> MD_OCD reset), m2 hits silent own IQ -> completes in <10s
    const rig2 = await makeRig("qa-b5-silent", (jids) =>
      jids.map((jid) => (jid === C_PN_JID ? { jid: C_LID_JID, pnJid: C_PN_JID, devices: [0] } : { jid, devices: [0, 12] })),
    );
    try {
      let mode: "ok" | "ignore" = "ignore";
      rig2.edge.preKeyReply = (jids) => (jids.includes(OWN_LID_JID) ? (mode === "ignore" ? "ignore" : undefined) : undefined);
      const t0 = Date.now();
      const m1 = await sendText(rig2, C_PN_JID, "b5 silent first");
      expect(Date.now() - t0).toBeLessThan(12000);
      expect(m1.node.attrs.to).toBe(C_LID_JID);
      expect(job(rig2, m1.mid).status).toBe("completed");
      // 2nd message right after silent timeout: MD_OCD is now active, completes fast without waiting 5s or 20s
      const t1 = Date.now();
      const m2 = await sendText(rig2, C_PN_JID, "b5 fast after silent");
      expect(Date.now() - t1).toBeLessThan(4000);
      expect(m2.node.attrs.to).toBe(C_LID_JID);
      expect(job(rig2, m2.mid).status).toBe("completed");
    } finally {
      await rig2.stop();
    }
  }, T);

  test("B6: own retry rejects mismatched @c.us, mismatched @lid, mismatched cached mto, and malformed recipient", async () => {
    if (skip()) return;
    const rig = await makeRig("qa-b6", withLid([0, 12]));
    try {
      await phoneSession(rig);
      pnRefused(rig);
      const mPn = await sendText(rig, C_PN_JID, "b6 pn-to-lid sample");
      const mLid = await sendText(rig, C_LID_JID, "b6 direct-lid sample");
      const keys = rig.edge.getOrCreatePeerKeys(OWN_LID_JID);
      // Mismatched @c.us against C_PN_JID
      sendRetry(rig, { id: mPn.id, from: OWN_LID_JID, recipient: "971500000725@c.us", count: 1, keys });
      // Mismatched @lid against cached mto C_LID_JID
      sendRetry(rig, { id: mPn.id, from: OWN_LID_JID, recipient: D_LID_JID, count: 1, keys });
      // Garbage recipient string
      sendRetry(rig, { id: mPn.id, from: OWN_LID_JID, recipient: "garbage-not-a-jid", count: 1, keys });
      // Mismatched @lid against direct @lid thread C_LID_JID
      sendRetry(rig, { id: mLid.id, from: OWN_LID_JID, recipient: D_LID_JID, count: 1, keys });
      await nothingResent(rig, 2, D_PN_JID);
    } finally {
      await rig.stop();
    }
  }, T);
});
