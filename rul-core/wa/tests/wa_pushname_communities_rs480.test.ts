/**
 * RS #480 (follow-up of #465, Alice N4 on PR #477): WhatsApp push names of senders that are NOT in the address book, and
 * `<communities>` in the `w:g2` `participating` answer. Real `rsale-wa-worker` against `mock_wa_edge.ts` (real Noise / Signal / binary protocol).
 *
 *   (1) whatsapp-rust (wacore `iq/groups.rs::GroupParticipatingIq`) reads `<groups><group/></groups>` AND `<communities><community/></communities>`
 *       from the same answer (a community parent group is a group of the account): both are stored, an account that is only in communities
 *       (no `<groups>` at all) is a success, not an error.
 *   (2) a HistorySync PUSH_NAME of a number that has no identity yet used to be dropped: the number would show "+<phone>" for good.
 *       Now it is kept in a side table (`whatsapp_pushnames`) WITHOUT creating an identity / conversation / lead (contacts stay clean) and
 *       the first message / group member row of that number picks it up. A name that already exists is never overwritten.
 *
 *   RUSTSALE_WA_WORKER_BIN=/path/rsale-wa-worker bun test rul-core/wa/tests/wa_pushname_communities_rs480.test.ts
 * Everything lives in a mkdtemp dir under /tmp (no real user data).
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import {
  encodeWaTextMessage,
  initLegacyDb,
  MockSenderKeyGroup,
  MockSignalSession,
  MockWaEdgeServer,
  pbBool,
  pbBytes,
  pbU,
  resolveWaWorkerBin,
  spawnWaWorker,
  openSqlite,
} from "./mock_wa_edge";

let suiteTmpDir = "";
let waWorkerBin: string | null = null;

beforeAll(() => {
  suiteTmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "rs480-wa-"));
  waWorkerBin = resolveWaWorkerBin(path.join(suiteTmpDir, "bin"));
  if (!waWorkerBin) console.log("[wa_pushname_communities_rs480] no rsale-wa-worker binary (set RUSTSALE_WA_WORKER_BIN): skipping");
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
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const SELF_PN = "84901234577";
const OWN_JID = `${SELF_PN}@s.whatsapp.net`;
const PEER_B = "84922222222@s.whatsapp.net";
const STRANGER = "84955555555@s.whatsapp.net"; // never in the address book, no identity yet
const STRANGER2 = "84966666666@s.whatsapp.net";
const BOOK = "84977777777@s.whatsapp.net"; // a contact that already has a real name
const MEMBER = "84988888888@s.whatsapp.net";
const G1 = "120363000000000001@g.us";
const C1 = "120363000000000011@g.us";
const C2 = "120363000000000012@g.us";
const T_BASE = Math.floor(Date.now() / 1000) - 3600;

interface HMsg {
  id: string;
  fromMe?: boolean;
  participant?: string;
  ts: number;
  text: string;
  pushName?: string;
}
interface HConv {
  id: string;
  name?: string;
  msgs: HMsg[];
}

function pbWebMessage(remote: string, m: HMsg): Buffer {
  const key = Buffer.concat([
    pbBytes(1, remote),
    pbBool(2, !!m.fromMe),
    pbBytes(3, m.id),
    ...(m.participant ? [pbBytes(4, m.participant)] : []),
  ]);
  return Buffer.concat([
    pbBytes(1, key),
    pbBytes(2, encodeWaTextMessage(m.text)),
    pbU(3, m.ts),
    ...(m.participant ? [pbBytes(5, m.participant)] : []),
    ...(m.pushName ? [pbBytes(19, m.pushName)] : []),
  ]);
}

function pbHistorySync(convs: HConv[], pushnames: Array<[string, string]>, syncType = 2): Buffer {
  const parts: Buffer[] = [pbU(1, syncType)];
  for (const c of convs) {
    const msgs = c.msgs.map((m) => pbBytes(2, pbBytes(1, pbWebMessage(c.id, m))));
    parts.push(pbBytes(2, Buffer.concat([pbBytes(1, c.id), ...msgs, ...(c.name ? [pbBytes(13, c.name)] : [])])));
  }
  for (const [id, pn] of pushnames) parts.push(pbBytes(7, Buffer.concat([pbBytes(1, id), pbBytes(2, pn)])));
  return Buffer.concat(parts);
}


function sha256(b: Buffer): Buffer {
  return crypto.createHash("sha256").update(b).digest();
}

interface Blob {
  enc: Buffer; // ciphertext || mac10
  fileSha256: Buffer;
  fileEncSha256: Buffer;
  mediaKey: Buffer;
  fileLength: number;
  deflated: Buffer;
}

function buildBlob(hs: Buffer, tamper: "none" | "mac" | "plainsha" | "encsha" = "none"): Blob {
  const deflated = zlib.deflateSync(hs);
  const mediaKey = crypto.randomBytes(32);
  const der = Buffer.from(crypto.hkdfSync("sha256", mediaKey, Buffer.alloc(0), "WhatsApp History Keys", 112));
  const iv = der.subarray(0, 16);
  const cipherKey = der.subarray(16, 48);
  const macKey = der.subarray(48, 80);
  const c = crypto.createCipheriv("aes-256-cbc", cipherKey, iv);
  const ct = Buffer.concat([c.update(deflated), c.final()]);
  let mac = crypto.createHmac("sha256", macKey).update(Buffer.concat([iv, ct])).digest().subarray(0, 10);
  if (tamper === "mac") mac = Buffer.from(mac.map((b) => b ^ 0xff));
  const enc = Buffer.concat([ct, mac]);
  let fileSha256 = sha256(deflated);
  if (tamper === "plainsha") fileSha256 = sha256(Buffer.from("not the plaintext"));
  let fileEncSha256 = sha256(enc);
  if (tamper === "encsha") fileEncSha256 = sha256(Buffer.from("not the blob"));
  return { enc, fileSha256, fileEncSha256, mediaKey, fileLength: deflated.length, deflated };
}

/** `Message{ protocolMessage{ type=5, historySyncNotification{...} } }` */
function pbHistoryNotification(b: Blob, directPath: string | null, syncType: number, chunkOrder: number, inline?: Buffer): Buffer {
  const hsn = Buffer.concat([
    pbBytes(1, b.fileSha256),
    pbU(2, b.fileLength),
    pbBytes(3, b.mediaKey),
    pbBytes(4, b.fileEncSha256),
    ...(directPath ? [pbBytes(5, directPath)] : []),
    pbU(6, syncType),
    pbU(7, chunkOrder),
    ...(inline ? [pbBytes(11, inline)] : []),
  ]);
  return pbBytes(12, Buffer.concat([pbU(2, 5), pbBytes(6, hsn)]));
}

async function pair(worker: ReturnType<typeof spawnWaWorker>, edge: MockWaEdgeServer, attemptId: string) {
  const idAcctPriv = crypto.randomBytes(32);
  worker.send({ id: `qr-${attemptId}`, op: "conversationNetwork.startWhatsappQr", args: { attempt_id: attemptId } });
  const startReply = await worker.waitFor((m) => m.id === `qr-${attemptId}`, 10000);
  expect(startReply.ok).toBeNull();
  const conn0 = await edge.waitForConnection(0, 10000);
  const iq = conn0.sendPairDevice(["REF-N-1", "REF-N-2", "REF-N-3"], `pd-${attemptId}`);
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



function noOpkBundle(edge: MockWaEdgeServer) {
  const b = edge.latestClientPreKeyBundle()!;
  return { ...b, oneTimePreKeyId: undefined, oneTimePreKeyPub: undefined };
}


interface RigOpts {
  groups?: Array<{ jid: string; subject: string }>;
  communities?: Array<{ jid: string; subject: string }>;
  omitGroups?: boolean;
}

async function makeRig(name: string, o: RigOpts = {}) {
  const dataDir = path.join(suiteTmpDir, name);
  const dbPath = initLegacyDb(dataDir);
  const edge = await MockWaEdgeServer.start({
    autoRespondPing: true,
    autoRespondMediaConn: true,
    autoRespondPreKey: true,
    profilePicture: () => ({ error: 404 }),
  });
  for (const g of o.groups ?? []) edge.participatingGroups.push(g);
  for (const c of o.communities ?? []) edge.participatingCommunities.push(c);
  if (o.omitGroups) edge.participatingOmitGroups = true;
  const worker = spawnWaWorker(
    waWorkerBin!,
    dataDir,
    edge.workerEnv({ RUSTSALE_WA_GROUPS_WARMUP_MS: "300", RUSTSALE_WA_GROUPS_GAP_MS: "1000" }),
  );
  const { conn1, accountId } = await pair(worker, edge, `p-${name}`);
  const ownSess = MockSignalSession.initAlice(edge.getOrCreatePeerKeys(OWN_JID), noOpkBundle(edge));
  const db = openSqlite(dbPath);
  db.exec("PRAGMA busy_timeout = 5000;");
  let seq = 1;
  return {
    edge,
    worker,
    conn: conn1,
    accountId,
    db,
    dataDir,
    sess: (jid: string) => MockSignalSession.initAlice(edge.getOrCreatePeerKeys(jid), noOpkBundle(edge)),
    /** own-JID HistorySync notification carrying the history inline (zlib, no CDN) */
    history: (hs: Buffer) => {
      const b = buildBlob(hs);
      conn1.sendInboundSignal1to1({
        id: `3EB0HIST${String(seq++).padStart(4, "0")}`,
        from: OWN_JID,
        type: "text",
        category: "peer",
        session: ownSess,
        protoBytes: pbHistoryNotification(b, null, 0, 0, zlib.deflateSync(hs)),
      });
    },
    inv: (reason: string) => worker.eventsByName("conversation-invalidated").filter((m) => m.data?.reason === reason),
    stop: async () => {
      db.close();
      await worker.close().catch(() => {});
      await edge.close();
    },
  };
}
type Rig = Awaited<ReturnType<typeof makeRig>>;

const conv = (db: Database, jid: string) =>
  db.query("SELECT id, title, kind FROM channel_conversations WHERE external_thread_id = ?1").get(jid) as
    | { id: number; title: string | null; kind: string }
    | null;
const ident = (db: Database, phone: string) =>
  db.query("SELECT id, display_name n, lead_id FROM channel_identities WHERE channel = 'whatsapp' AND external_id = ?1").get(phone) as
    | { id: number; n: string | null; lead_id: number | null }
    | null;
const count = (db: Database, sql: string, ...a: any[]): number => (db.query(sql).get(...a) as { c: number }).c;
const waitTitle = (rig: Rig, jid: string, title: string, ms = 15000) =>
  pollUntil(() => conv(rig.db, jid)?.title === title, ms, 50, `title of ${jid} = ${title}`);
const dlog = (rig: Rig) => {
  const f = path.join(rig.dataDir, "logs", "wa-worker.log");
  return fs.existsSync(f) ? fs.readFileSync(f, "utf8") : "";
};
/** history that carries `pushnames`; a conversation of B rides along so that the batch is announced (the sentinel that it was processed) */
async function historyDone(rig: Rig, pushnames: Array<[string, string]>, tag: string) {
  const before = rig.inv("history_sync").length;
  rig.history(pbHistorySync([{ id: PEER_B, msgs: [{ id: `HB-${tag}`, ts: T_BASE + 5, text: `tin cu ${tag}` }] }], pushnames));
  await pollUntil(() => rig.inv("history_sync").length > before, 20000, 50, "history_sync invalidation");
}

describe("RS #480 WhatsApp: <communities> in the group list (wa-worker real binary, temp DB)", () => {
  test("groups AND communities of one answer are stored with their real subjects (kind 'group')", async () => {
    if (skip()) return;
    const rig = await makeRig("comm", {
      groups: [{ jid: G1, subject: "Nhom Khach Si" }],
      communities: [
        { jid: C1, subject: "Cong Dong Dau Moi" },
        { jid: C2, subject: "Cộng đồng 🛒 'sỉ'; DROP TABLE messages;--" },
      ],
    });
    try {
      await waitTitle(rig, G1, "Nhom Khach Si");
      await waitTitle(rig, C1, "Cong Dong Dau Moi");
      await waitTitle(rig, C2, "Cộng đồng 🛒 'sỉ'; DROP TABLE messages;--");
      for (const j of [G1, C1, C2]) expect(conv(rig.db, j)!.kind).toBe("group");
      expect(count(rig.db, "SELECT COUNT(*) c FROM messages")).toBe(0);
      expect(count(rig.db, "SELECT COUNT(*) c FROM channel_conversations WHERE kind = 'group'")).toBe(3);
      expect(/ ev=gs_list ok=1 n=3 /.test(dlog(rig))).toBe(true);
    } finally {
      await rig.stop();
    }
  }, T);

  test("an account that is ONLY in communities (answer has no <groups>) is a success, not an error", async () => {
    if (skip()) return;
    const rig = await makeRig("commonly", {
      communities: [
        { jid: C1, subject: "Cong Dong Dau Moi" },
        { jid: C2, subject: "Cong Dong Hai" },
      ],
      omitGroups: true,
    });
    try {
      await waitTitle(rig, C1, "Cong Dong Dau Moi");
      await waitTitle(rig, C2, "Cong Dong Hai");
      const lg = dlog(rig);
      expect(/ ev=gs_list ok=1 n=2 /.test(lg)).toBe(true);
      expect(/ ev=gs_err /.test(lg)).toBe(false);
    } finally {
      await rig.stop();
    }
  }, T);
});

describe("RS #480 WhatsApp: push name of a sender that is not in the address book (wa-worker real binary, temp DB)", () => {
  test("history PUSH_NAME of a stranger creates NO contact; the first message of that number picks the name up (title + identity)", async () => {
    if (skip()) return;
    const rig = await makeRig("pn1");
    try {
      const evil = "Khách Lạ 'x'; DROP TABLE messages;--";
      await historyDone(rig, [[STRANGER, evil]], "1");
      // contacts are NOT polluted: only B (it has a message) exists, nothing for the stranger
      expect(ident(rig.db, "84955555555")).toBeNull();
      expect(conv(rig.db, STRANGER)).toBeNull();
      expect(count(rig.db, "SELECT COUNT(*) c FROM channel_identities WHERE channel = 'whatsapp'")).toBe(1);
      expect(count(rig.db, "SELECT COUNT(*) c FROM leads")).toBe(0);
      // the first message of the stranger carries no notify (a forward / a business reply): the stored push name is used
      rig.conn.sendInboundSignal1to1({ id: "S480-1", from: STRANGER, session: rig.sess(STRANGER), protoBytes: encodeWaTextMessage("cho minh hoi gia") });
      await pollUntil(() => conv(rig.db, STRANGER) !== null && count(rig.db, "SELECT COUNT(*) c FROM messages WHERE provider_message_id = 'S480-1'") === 1, 15000, 50, "stranger message");
      expect(conv(rig.db, STRANGER)!.title).toBe(evil);
      expect(ident(rig.db, "84955555555")!.n).toBe(evil);
      expect(count(rig.db, "SELECT COUNT(*) c FROM messages")).toBe(2); // B's history message + the stranger's, the table survived
    } finally {
      await rig.stop();
    }
  }, T);

  test("a later push name replaces an earlier one; an existing real name (address book) is never overwritten", async () => {
    if (skip()) return;
    const rig = await makeRig("pn2");
    try {
      const t = new Date().toISOString();
      // a contact that is already named and has a conversation
      rig.db.query(
        `INSERT INTO channel_identities (channel, channel_account_id, identity_namespace, external_id, normalized_address, display_name, created_at, updated_at)
         VALUES ('whatsapp', ?1, 'phone', '84977777777', '84977777777', 'Ten Trong Danh Ba', ?2, ?2)`,
      ).run(rig.accountId, t);
      rig.db.query(
        `INSERT INTO channel_conversations (channel_account_id, external_thread_id, kind, title, created_at, updated_at)
         VALUES (?1, ?2, 'direct', 'Ten Trong Danh Ba', ?3, ?3)`,
      ).run(rig.accountId, BOOK, t);
      await historyDone(rig, [[BOOK, "Ten Tu Dat"], [STRANGER2, "Ten Cu"]], "2");
      await historyDone(rig, [[STRANGER2, "Ten Moi"]], "3");
      expect(ident(rig.db, "84977777777")!.n).toBe("Ten Trong Danh Ba");
      expect(conv(rig.db, BOOK)!.title).toBe("Ten Trong Danh Ba");
      // A1 (Alice, PR #505 B1): a message WITHOUT notify from a contact that already has a real name must not swap it for the stored push name
      rig.conn.sendInboundSignal1to1({ id: "S480-A1", from: BOOK, session: rig.sess(BOOK), protoBytes: encodeWaTextMessage("chao shop") });
      await pollUntil(() => count(rig.db, "SELECT COUNT(*) c FROM messages WHERE provider_message_id = 'S480-A1'") === 1, 15000, 50, "A1 message");
      expect(ident(rig.db, "84977777777")!.n).toBe("Ten Trong Danh Ba");
      expect(conv(rig.db, BOOK)!.title).toBe("Ten Trong Danh Ba");
      expect(ident(rig.db, "84966666666")).toBeNull();
      rig.conn.sendInboundSignal1to1({ id: "S480-2", from: STRANGER2, session: rig.sess(STRANGER2), protoBytes: encodeWaTextMessage("alo") });
      await waitTitle(rig, STRANGER2, "Ten Moi", 15000);
      expect(ident(rig.db, "84966666666")!.n).toBe("Ten Moi");
      // the notify of a later message still wins over the stored push name
      rig.conn.sendInboundSignal1to1({ id: "S480-3", from: STRANGER2, session: rig.sess(STRANGER2), protoBytes: encodeWaTextMessage("alo 2"), notify: "Ten Notify" });
      await pollUntil(() => count(rig.db, "SELECT COUNT(*) c FROM messages WHERE provider_message_id = 'S480-3'") === 1, 15000, 50, "second message");
      expect(ident(rig.db, "84966666666")!.n).toBe("Ten Notify");
      // A2 (Alice, PR #505 B1): the live notify is newer than the stored (history) push name: a later HistorySync with the OLD name and a
      // later message without notify never bring the old name back; the table follows the live notify
      expect(rig.db.query("SELECT name FROM whatsapp_pushnames WHERE external_id = '84966666666'").get()).toEqual({ name: "Ten Notify" });
      await historyDone(rig, [[STRANGER2, "Ten Cu Lich Su"]], "5");
      rig.conn.sendInboundSignal1to1({ id: "S480-A2", from: STRANGER2, session: rig.sess(STRANGER2), protoBytes: encodeWaTextMessage("alo 3") });
      await pollUntil(() => count(rig.db, "SELECT COUNT(*) c FROM messages WHERE provider_message_id = 'S480-A2'") === 1, 15000, 50, "A2 message");
      expect(ident(rig.db, "84966666666")!.n).toBe("Ten Notify");
      expect(conv(rig.db, STRANGER2)!.title).toBe("Ten Notify");
    } finally {
      await rig.stop();
    }
  }, T);

  test("a group member without notify gets the stored push name (not '+<phone>')", async () => {
    if (skip()) return;
    const rig = await makeRig("pn3");
    try {
      await historyDone(rig, [[MEMBER, "Anh Thanh Vien"]], "4");
      expect(ident(rig.db, "84988888888")).toBeNull();
      const group = new MockSenderKeyGroup(G1, 0x480001);
      rig.conn.sendInboundGroupWithSkdm({
        id: "G480-1",
        groupJid: G1,
        participant: MEMBER,
        peerSession: rig.sess(MEMBER),
        group,
        protoBytes: encodeWaTextMessage("hang ve chua"),
      });
      await pollUntil(() => count(rig.db, "SELECT COUNT(*) c FROM messages WHERE provider_message_id = 'G480-1'") === 1, 15000, 50, "group message");
      expect(ident(rig.db, "84988888888")!.n).toBe("Anh Thanh Vien");
      expect(conv(rig.db, G1)!.kind).toBe("group");
    } finally {
      await rig.stop();
    }
  }, T);
});
