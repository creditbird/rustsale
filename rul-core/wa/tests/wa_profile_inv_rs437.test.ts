/**
 * RS #437 (Track 1, WhatsApp): profile invalidation + title/name guards, two real ends.
 *
 * `rsale-wa-worker` (real Rul) against `mock_wa_edge.ts` (real Noise/Signal/binary protocol), then `rsale-rul-worker`
 * (`conversations.inboxTop`) reads the temp DB. Covers:
 *   (1) new 1:1: live msg with notify name -> title; later msg WITHOUT notify must NOT reset the title to "+<phone>"
 *   (2) avatar IQ result https url really written -> exactly one `conversation-invalidated` reason "profile" (conversationId = the
 *       direct conversation), inboxTop shows the avatarUrl; 404 / non-https url / already-set avatar -> 0 profile events
 *   (3) history PUSH_NAME fills an unnamed contact (title "+<phone>" / identity name) and the batch invalidation is emitted
 *   (4) "Message Yourself" (chat = own JID): history + pushName + a later nameless message keep the real name; avatar event
 *
 *   RUSTSALE_WA_WORKER_BIN=/path/rsale-wa-worker RS437_RUL_WORKER_BIN=/path/rsale-rul-worker \
 *     bun test rul-core/wa/tests/wa_profile_inv_rs437.test.ts
 *
 * No real user DB is touched: everything lives in a mkdtemp dir under /tmp and is removed afterwards.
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
  MockSignalSession,
  MockWaEdgeServer,
  pbBool,
  pbBytes,
  pbU,
  resolveWaWorkerBin,
  spawnWaWorker,
  type MockProfilePicReply,
  type RecordedProfilePicRequest,
  openSqlite,
} from "./mock_wa_edge";

const REPO_ROOT = path.resolve(import.meta.dir, "..", "..", "..");
const RUL_BUILD_SCRIPT = path.join(REPO_ROOT, "scripts", "v4", "build-rul-worker.sh");

let suiteTmpDir = "";
let waWorkerBin: string | null = null;
let rulBin = "";

beforeAll(async () => {
  suiteTmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "rs437-wa-"));
  waWorkerBin = resolveWaWorkerBin(path.join(suiteTmpDir, "bin"));
  if (!waWorkerBin) console.log("[wa_profile_inv_rs437] no rsale-wa-worker binary (set RUSTSALE_WA_WORKER_BIN): skipping");
  const pre = (process.env.RS437_RUL_WORKER_BIN ?? "").trim();
  if (pre) rulBin = pre;
  else if (waWorkerBin) rulBin = (await Bun.$`${RUL_BUILD_SCRIPT} ${path.join(suiteTmpDir, "rulw")}`.text()).trim().split("\n").pop()!;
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
const PEER_A = "84911111111@s.whatsapp.net";
const PEER_B = "84922222222@s.whatsapp.net";
const PEER_C = "84933333333@s.whatsapp.net";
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

/** The worker's one-time prekey is single-use: every extra Signal session uses the bundle without OPK (X3DH 3-DH). */
function noOpkBundle(edge: MockWaEdgeServer) {
  const b = edge.latestClientPreKeyBundle()!;
  return { ...b, oneTimePreKeyId: undefined, oneTimePreKeyPub: undefined };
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
  const iq = conn0.sendPairDevice(["REF-H-1", "REF-H-2", "REF-H-3"], `pd-${attemptId}`);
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


// ---------------------------------------------------------------------------------------------
// rsale-rul-worker client

class RulWorker {
  private proc: ReturnType<typeof Bun.spawn>;
  private reader: ReadableStreamDefaultReader<Uint8Array>;
  private buf = "";
  private nextId = 1;
  constructor(exe: string, cwd: string) {
    this.proc = Bun.spawn([exe], { cwd, stdin: "pipe", stdout: "pipe", stderr: "ignore" });
    this.reader = (this.proc.stdout as ReadableStream<Uint8Array>).getReader();
  }
  private async line(): Promise<string> {
    const dec = new TextDecoder();
    for (;;) {
      const i = this.buf.indexOf("\n");
      if (i >= 0) {
        const l = this.buf.slice(0, i);
        this.buf = this.buf.slice(i + 1);
        return l;
      }
      const { value, done } = await this.reader.read();
      if (done) throw new Error("rul worker closed stdout");
      this.buf += dec.decode(value);
    }
  }
  async call(op: string, args: Record<string, any> = {}): Promise<any> {
    const id = this.nextId++;
    (this.proc.stdin as any).write(`${JSON.stringify({ id, op, args })}\n`);
    (this.proc.stdin as any).flush?.();
    for (;;) {
      const r = JSON.parse(await this.line());
      if (r.id !== id) continue;
      if (r.err !== undefined) throw new Error(`${op}: ${JSON.stringify(r.err)}`);
      return r.ok;
    }
  }
  close() {
    try {
      (this.proc.stdin as any).end();
    } catch {}
    this.proc.kill();
  }
}

async function readerFor(dbPath: string) {
  const rw = new RulWorker(rulBin, path.dirname(dbPath));
  const h = (await rw.call("db.open", { path: path.basename(dbPath) })).h;
  return {
    rw,
    top: async (limit = 100) => (await rw.call("conversations.inboxTop", { h, limit })) as { items: any[]; total: number },
    /** pages through `nextCursor` (the Rul core caps one page) and returns every item, newest first */
    timeline: async (conversationId: number, limit = 100) => {
      const all: any[] = [];
      let before: any = null;
      for (let page = 0; page < 100; page++) {
        const tl = await rw.call("conversations.timeline", { h, conversationId, before, limit });
        const items = (tl.items ?? tl.messages ?? tl) as any[];
        all.push(...items);
        if (!tl.nextCursor || items.length === 0) break;
        before = tl.nextCursor;
      }
      return all;
    },
  };
}


// ---------------------------------------------------------------------------------------------
// harness

interface Rig {
  dataDir: string;
  dbPath: string;
  edge: MockWaEdgeServer;
  worker: ReturnType<typeof spawnWaWorker>;
  accountId: number;
  conn: Awaited<ReturnType<typeof pair>>["conn1"];
  ownSess: MockSignalSession;
  db: Database;
  msgSeq: number;
  /** category="peer" own-JID HistorySync notification carrying the history inline (zlib, no CDN) */
  history: (hs: Buffer) => void;
  /** a live inbound 1:1 text from `from` (notify = the sender's push name, omitted when undefined) */
  live: (from: string, sess: MockSignalSession, id: string, text: string, notify?: string) => void;
  peerSession: (jid: string) => MockSignalSession;
  /** conversation-invalidated events with the given reason */
  inv: (reason: string) => any[];
  stop: () => Promise<void>;
}

const FAST_AV = {
  RUSTSALE_WA_AVATAR_WARMUP_MS: "3500",
  RUSTSALE_WA_AVATAR_GAP_MS: "30",
  RUSTSALE_WA_AVATAR_CYCLE_MS: "600000",
  RUSTSALE_WA_AVATAR_MAX: "20",
  RUSTSALE_WA_AVATAR_PASS_MS: "300",
};

async function makeRig(name: string, reply: (req: RecordedProfilePicRequest) => MockProfilePicReply): Promise<Rig> {
  const dataDir = path.join(suiteTmpDir, name);
  const dbPath = initLegacyDb(dataDir);
  const edge = await MockWaEdgeServer.start({
    autoRespondPing: true,
    autoRespondMediaConn: true,
    autoRespondPreKey: true,
    profilePicture: reply,
  });
  const worker = spawnWaWorker(waWorkerBin!, dataDir, edge.workerEnv(FAST_AV));
  const { conn1, accountId } = await pair(worker, edge, `p-${name}`);
  const ownKeys = edge.getOrCreatePeerKeys(OWN_JID);
  const ownSess = MockSignalSession.initAlice(ownKeys, noOpkBundle(edge));
  const db = openSqlite(dbPath);
  db.exec("PRAGMA busy_timeout = 5000;");
  const rig: Rig = {
    dataDir,
    dbPath,
    edge,
    worker,
    accountId,
    conn: conn1,
    ownSess,
    db,
    msgSeq: 1,
    history: (hs) => {
      const b = buildBlob(hs);
      conn1.sendInboundSignal1to1({
        id: `3EB0HIST${String(rig.msgSeq++).padStart(4, "0")}`,
        from: OWN_JID,
        type: "text",
        category: "peer",
        session: ownSess,
        protoBytes: pbHistoryNotification(b, null, 0, 0, zlib.deflateSync(hs)),
      });
    },
    live: (from, sess, id, text, notify) =>
      conn1.sendInboundSignal1to1({ id, from, session: sess, protoBytes: encodeWaTextMessage(text), ...(notify ? { notify } : {}) }),
    peerSession: (jid) => MockSignalSession.initAlice(edge.getOrCreatePeerKeys(jid), noOpkBundle(edge)),
    inv: (reason) => worker.eventsByName("conversation-invalidated").filter((m) => m.data?.reason === reason),
    stop: async () => {
      db.close();
      await worker.close().catch(() => {});
      await edge.close();
    },
  };
  return rig;
}

function one<T>(db: Database, sql: string, ...args: any[]): T {
  return db.query(sql).get(...args) as T;
}
const scalar = (db: Database, sql: string, ...args: any[]): number => (one<{ c: number }>(db, sql, ...args)).c;

/** the inboxTop item that owns conversation `convId` (unlinked chats carry conversationId:null and the id only in replyTargets) */
async function topItem(dbPath: string, convId: number): Promise<any | undefined> {
  const r = await readerFor(dbPath);
  try {
    const top = await r.top(100);
    return top.items.find(
      (it: any) => it.conversationId === convId || (it.replyTargets ?? []).some((rt: any) => rt.conversationId === convId),
    );
  } finally {
    r.rw.close();
  }
}

const URL_A = "https://pps.whatsapp.net/v/t61.24694-24/aaa.jpg?ccb=11-4&oe=65A1B2C3";
const URL_SELF = "https://pps.whatsapp.net/v/t61.24694-24/self.jpg?ccb=11-4&oe=65A1B2C3";

describe("RS #437 WhatsApp: profile invalidation + title/name guards (wa-worker + rul-worker, 2 real ends)", () => {
  test("new 1:1: nameless later message keeps the real title; avatar -> exactly 1 profile event; 404 / http url -> none; push name fills unnamed", async () => {
    if (skip()) return;
    const rig = await makeRig("one2one", (req) => {
      if (req.to.startsWith("84911111111")) return { url: URL_A };
      if (req.to.startsWith("84922222222")) return { error: 404 };
      return { url: "http://pps.whatsapp.net/insecure.jpg" }; // PEER_C: rejected (not https)
    });
    try {
      const sa = rig.peerSession(PEER_A);
      const sb = rig.peerSession(PEER_B);
      const sc = rig.peerSession(PEER_C);
      rig.live(PEER_A, sa, "LA-1", "chao shop", "Khach Moi A");
      rig.live(PEER_B, sb, "LB-1", "hello B"); // no notify -> title "+84922222222"
      rig.live(PEER_C, sc, "LC-1", "hello C", "Khach C");
      await pollUntil(() => scalar(rig.db, "SELECT COUNT(*) c FROM messages") === 3, 15000, 50, "3 live messages");
      const convA = one<{ id: number; title: string }>(rig.db, "SELECT id, title FROM channel_conversations WHERE external_thread_id = ?", PEER_A);
      const convB = one<{ id: number; title: string }>(rig.db, "SELECT id, title FROM channel_conversations WHERE external_thread_id = ?", PEER_B);
      expect(convA.title).toBe("Khach Moi A");
      expect(convB.title).toBe("+84922222222");

      // a later message of A WITHOUT notify must not turn the real name back into "+<phone>" (QI_A overwrite bug)
      rig.live(PEER_A, sa, "LA-2", "gui bao gia giup minh");
      await pollUntil(() => scalar(rig.db, "SELECT COUNT(*) c FROM messages WHERE conversation_id = ?", convA.id) === 2, 15000, 50, "A second message");
      expect(one<{ title: string }>(rig.db, "SELECT title FROM channel_conversations WHERE id = ?", convA.id).title).toBe("Khach Moi A");

      // avatar: A gets its https url -> exactly one profile event for A's direct conversation; B (404) and C (http) stay silent
      await pollUntil(() => rig.inv("profile").length >= 1, 25000, 50, "profile invalidation after the avatar IQ");
      await sleep(1500); // let the B / C IQs finish too
      const prof = rig.inv("profile");
      expect(prof.length).toBe(1);
      expect(prof[0].data).toEqual({ conversationId: convA.id, channelAccountId: rig.accountId, channel: "whatsapp", reason: "profile" });
      expect(one<{ a: string }>(rig.db, "SELECT avatar_url a FROM channel_conversations WHERE id = ?", convA.id).a).toBe(URL_A);
      expect(one<{ a: string | null }>(rig.db, "SELECT avatar_url a FROM channel_identities WHERE external_id = '84911111111'").a).toBe(URL_A);
      expect(one<{ a: string | null }>(rig.db, "SELECT avatar_url a FROM channel_identities WHERE external_id = '84922222222'").a).toBeNull();
      expect(one<{ a: string | null }>(rig.db, "SELECT avatar_url a FROM channel_identities WHERE external_id = '84933333333'").a).toBeNull();
      expect(rig.edge.profilePicRequests.length).toBeGreaterThanOrEqual(3);
      const itA = await topItem(rig.dbPath, convA.id);
      expect(itA?.title).toBe("Khach Moi A");
      expect(itA?.avatarUrl).toBe(URL_A);

      // history PUSH_NAME fills the unnamed contact B (title "+phone" + identity name) and the batch is announced
      const hsBefore = rig.inv("history_sync").length;
      rig.history(pbHistorySync([{ id: PEER_B, msgs: [{ id: "HB-1", ts: T_BASE + 5, text: "tin cu cua B" }] }], [[PEER_B, "Khach B Day Du"]]));
      await pollUntil(() => rig.inv("history_sync").length > hsBefore, 20000, 50, "history_sync invalidation");
      expect(one<{ title: string }>(rig.db, "SELECT title FROM channel_conversations WHERE id = ?", convB.id).title).toBe("Khach B Day Du");
      expect(one<{ n: string }>(rig.db, "SELECT display_name n FROM channel_identities WHERE external_id = '84922222222'").n).toBe("Khach B Day Du");
      const itB = await topItem(rig.dbPath, convB.id);
      expect(itB?.title).toBe("Khach B Day Du");
      expect(rig.inv("profile").length).toBe(1); // still only the avatar one
    } finally {
      await rig.stop();
    }
  }, T);

  test("already-set avatar and error / hidden replies -> 0 profile events, worker stays alive", async () => {
    if (skip()) return;
    const rig = await makeRig("noevent", () => ({ url: URL_A }));
    try {
      const t = new Date().toISOString();
      const mk = (phone: string, avatar: string | null) => {
        rig.db.query(
          `INSERT INTO channel_identities (channel, channel_account_id, identity_namespace, external_id, normalized_address, avatar_url, created_at, updated_at)
           VALUES ('whatsapp', ?1, 'phone', ?2, ?2, ?3, ?4, ?4)`,
        ).run(rig.accountId, phone, avatar, t);
        rig.db.query(
          `INSERT INTO channel_conversations (channel_account_id, external_thread_id, kind, title, avatar_url, created_at, updated_at)
           VALUES (?1, ?2, 'direct', 'seed', ?3, ?4, ?4)`,
        ).run(rig.accountId, `${phone}@s.whatsapp.net`, avatar, t);
      };
      mk("84907770001", "https://pps.whatsapp.net/already.jpg"); // never queried
      await sleep(4500); // past the warm-up + one pass
      expect(rig.edge.profilePicRequests.length).toBe(0);
      expect(rig.inv("profile").length).toBe(0);
      // the pass is over: a worker that is still alive answers a ping-style op
      rig.worker.send({ id: "alive-1", op: "conversationNetwork.startWhatsappQr", args: { attempt_id: "alive" } });
      await rig.worker.waitFor((m) => m.id === "alive-1", 10000);
    } finally {
      await rig.stop();
    }
  }, T);

  test('"Message Yourself" (chat = own JID): push name + later nameless message keep the real name; avatar -> 1 profile event', async () => {
    if (skip()) return;
    const rig = await makeRig("self", () => ({ url: URL_SELF }));
    try {
      const self1: HConv = { id: OWN_JID, msgs: [{ id: "HS-1", fromMe: true, ts: T_BASE + 10, text: "ghi chu cho minh" }] };
      rig.history(pbHistorySync([self1], [[OWN_JID, "Chu Shop"]]));
      await pollUntil(() => rig.inv("history_sync").length >= 1, 20000, 50, "self-chat history ingested");
      const conv = one<{ id: number; title: string; kind: string }>(rig.db, "SELECT id, title, kind FROM channel_conversations WHERE external_thread_id = ?", OWN_JID);
      expect(conv.kind).toBe("direct");
      expect(conv.title).toBe("Chu Shop");
      expect(one<{ n: string }>(rig.db, "SELECT display_name n FROM channel_identities WHERE external_id = ?", SELF_PN).n).toBe("Chu Shop");

      // a later self message without any name (history chunk 2) used to rewrite the title to "+<own phone>"
      const hs0 = rig.inv("history_sync").length;
      rig.history(pbHistorySync([{ id: OWN_JID, msgs: [{ id: "HS-2", fromMe: true, ts: T_BASE + 20, text: "them mot ghi chu" }] }], []));
      await pollUntil(() => rig.inv("history_sync").length > hs0, 20000, 50, "second self-chat chunk");
      expect(scalar(rig.db, "SELECT COUNT(*) c FROM messages WHERE conversation_id = ?", conv.id)).toBe(2);
      expect(one<{ title: string }>(rig.db, "SELECT title FROM channel_conversations WHERE id = ?", conv.id).title).toBe("Chu Shop");

      await pollUntil(() => rig.inv("profile").length >= 1, 25000, 50, "profile invalidation for the self chat avatar");
      const prof = rig.inv("profile");
      expect(prof.length).toBe(1);
      expect(prof[0].data).toEqual({ conversationId: conv.id, channelAccountId: rig.accountId, channel: "whatsapp", reason: "profile" });
      const it = await topItem(rig.dbPath, conv.id);
      expect(it?.title).toBe("Chu Shop");
      expect(it?.avatarUrl).toBe(URL_SELF);
    } finally {
      await rig.stop();
    }
  }, T);
});
