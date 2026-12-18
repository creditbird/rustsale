/**
 * RS #432 (Track R1, WhatsApp): reaction hai đầu thật.
 *
 * `rustsale-wa-worker` (Rul thật) ingest reaction (1) live qua Signal, (2) trong HistorySync (WebMessageInfo.message
 * reactionMessage kind==2, fromMe => actor self; và WebMessageInfo.reactions field 32), rồi (3) gửi reaction đi
 * (`conversationNetwork.setReaction`): protobuf Message.reactionMessage field 46 qua Signal thật tới mock edge.
 *
 *   RUSTSALE_WA_WORKER_BIN=/path/rustsale-wa-worker RS424_RUL_WORKER_BIN=/path/rustsale-rul-worker \
 *     bun test rul-core/wa/tests/wa_reactions_rs432.test.ts
 *
 * Không đụng DB thật của người dùng: toàn bộ dữ liệu ở /tmp và bị xoá sau test.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import {
  encodeWaReactionMessage,
  encodeWaTextMessage,
  initLegacyDb,
  MockSignalSession,
  MockWaEdgeServer,
  pbBool,
  pbMap,
  waUnpad,
  pbBytes,
  pbU,
  resolveWaWorkerBin,
  spawnWaWorker,
} from "./mock_wa_edge";

const REPO_ROOT = path.resolve(import.meta.dir, "..", "..", "..");
const RUL_BUILD_SCRIPT = path.join(REPO_ROOT, "scripts", "v4", "build-rul-worker.sh");

let suiteTmpDir = "";
let waWorkerBin: string | null = null;
let rulBin = "";

beforeAll(async () => {
  suiteTmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "rs432-wareact-"));
  waWorkerBin = resolveWaWorkerBin(path.join(suiteTmpDir, "bin"));
  if (!waWorkerBin) console.log("[wa_history_sync_e2e] no rustsale-wa-worker binary (set RUSTSALE_WA_WORKER_BIN): skipping");
  const pre = (process.env.RS424_RUL_WORKER_BIN ?? "").trim();
  if (pre) rulBin = pre;
  else if (waWorkerBin) rulBin = (await Bun.$`${RUL_BUILD_SCRIPT} ${path.join(suiteTmpDir, "rulw")}`.text()).trim().split("\n").pop()!;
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

// ---------------------------------------------------------------------------------------------
// History blob builder (real zlib + AES-256-CBC + HMAC-SHA256 + HKDF, node:crypto)

const SELF_PN = "84901234577";
const OWN_JID = `${SELF_PN}@s.whatsapp.net`;
const PEER_A = "84911111111@s.whatsapp.net";
const PEER_B = "84922222222@s.whatsapp.net";
const PEER_LIVE = "84933333333@s.whatsapp.net";
const GROUP = "120363111111111111@g.us";
const GP1 = "84944444444@s.whatsapp.net";
const GP2 = "84955555555@s.whatsapp.net";
const T_BASE = Math.floor(Date.now() / 1000) - 7 * 86400;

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

// ---------------------------------------------------------------------------------------------
// HTTPS CDN (strict TLS, the cert the worker trusts via RUSTSALE_WA_CA_CERT)

interface CdnHit {
  method: string;
  path: string;
  host: string | null;
  origin: string | null;
}

function startHistoryCdn(certFile: string, keyFile: string) {
  const blobs = new Map<string, Buffer>();
  const hits: CdnHit[] = [];
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    tls: { cert: Bun.file(certFile), key: Bun.file(keyFile) },
    fetch(req) {
      const u = new URL(req.url);
      hits.push({ method: req.method, path: u.pathname + u.search, host: req.headers.get("host"), origin: req.headers.get("origin") });
      const hit = req.method === "GET" ? blobs.get(u.pathname) : undefined;
      if (!hit) return new Response("not found", { status: 404 });
      return new Response(hit, { status: 200, headers: { "content-type": "application/octet-stream" } });
    },
  });
  return { server, blobs, hits };
}

// ---------------------------------------------------------------------------------------------
// QR pairing (same flow as the other WA suites)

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
// rustsale-rul-worker client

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
  cdn: ReturnType<typeof startHistoryCdn>;
  worker: ReturnType<typeof spawnWaWorker>;
  accountId: number;
  conn: Awaited<ReturnType<typeof pair>>["conn1"];
  ownSess: MockSignalSession;
  db: Database;
  msgSeq: number;
  /** send a category="peer" own-JID HistorySync notification and return after the worker has acked it */
  notify: (b: Blob, directPath: string | null, syncType?: number, chunk?: number, inline?: Buffer) => void;
  stop: () => Promise<void>;
}

async function makeRig(name: string, autoAckOutbound = false): Promise<Rig> {
  const dataDir = path.join(suiteTmpDir, name);
  const dbPath = initLegacyDb(dataDir);
  const edge = await MockWaEdgeServer.start({ autoRespondPing: true, autoRespondMediaConn: true, autoRespondPreKey: true, autoAckOutbound });
  const cdn = startHistoryCdn(edge.certPath, edge.keyPath);
  const env = edge.workerEnv({
    RUSTSALE_WA_WS_INSECURE_LOOPBACK: "0",
    RUSTSALE_WA_CDN_BASE_URL: `https://localhost:${cdn.server.port}`,
  });
  const worker = spawnWaWorker(waWorkerBin!, dataDir, env);
  const { conn1, accountId } = await pair(worker, edge, `h-${name}`);
  const ownKeys = edge.getOrCreatePeerKeys(OWN_JID);
  const ownSess = MockSignalSession.initAlice(ownKeys, noOpkBundle(edge));
  const db = new Database(dbPath);
  db.exec("PRAGMA busy_timeout = 5000;");
  const rig: Rig = {
    dataDir,
    dbPath,
    edge,
    cdn,
    worker,
    accountId,
    conn: conn1,
    ownSess,
    db,
    msgSeq: 1,
    notify: (b, directPath, syncType = 2, chunk = 0, inline) => {
      conn1.sendInboundSignal1to1({
        id: `3EB0HIST${String(rig.msgSeq++).padStart(4, "0")}`,
        from: OWN_JID,
        type: "text",
        category: "peer",
        session: ownSess,
        protoBytes: pbHistoryNotification(b, directPath, syncType, chunk, inline),
      });
    },
    stop: async () => {
      db.close();
      await worker.close().catch(() => {});
      cdn.server.stop(true);
      await edge.close();
    },
  };
  return rig;
}

function scalar(db: Database, sql: string, ...args: any[]): number {
  return (db.query(sql).get(...args) as { c: number }).c;
}

// ---------------------------------------------------------------------------------------------
// reaction-specific builders

/** WebMessageInfo whose `message` is a reactionMessage (field 46) — what a real HistorySync carries. */
function pbReactionWebMessage(remote: string, id: string, ts: number, r: {
  fromMe: boolean; participant?: string; targetId: string; targetFromMe: boolean; emoji: string;
}): Buffer {
  const key = Buffer.concat([
    pbBytes(1, remote),
    pbBool(2, r.fromMe),
    pbBytes(3, id),
    ...(r.participant ? [pbBytes(4, r.participant)] : []),
  ]);
  const msg = encodeWaReactionMessage({
    remoteJid: remote,
    fromMe: r.targetFromMe,
    targetId: r.targetId,
    emoji: r.emoji,
    senderTimestampMs: ts * 1000,
  });
  return Buffer.concat([
    pbBytes(1, key),
    pbBytes(2, msg),
    pbU(3, ts),
    ...(r.participant ? [pbBytes(5, r.participant)] : []),
  ]);
}

/** WebMessageInfo text message carrying `reactions` (field 32: Reaction{key, text, senderTimestampMs}). */
function pbTextWithReactions(remote: string, m: HMsg, reactions: Array<{ fromMe: boolean; participant?: string; text: string; tsMs: number }>): Buffer {
  const base = pbWebMessage(remote, m);
  const rs = reactions.map((r) =>
    pbBytes(32, Buffer.concat([
      pbBytes(1, Buffer.concat([
        pbBytes(1, remote),
        pbBool(2, r.fromMe),
        pbBytes(3, `RX-${r.text.codePointAt(0)}`),
        ...(r.participant ? [pbBytes(4, r.participant)] : []),
      ])),
      pbBytes(2, r.text),
      pbU(4, r.tsMs),
    ])),
  );
  return Buffer.concat([base, ...rs]);
}

function pbHistoryRaw(convs: Array<{ id: string; name?: string; wms: Buffer[] }>): Buffer {
  const parts: Buffer[] = [pbU(1, 2)];
  for (const c of convs) {
    const msgs = c.wms.map((w) => pbBytes(2, pbBytes(1, w)));
    parts.push(pbBytes(2, Buffer.concat([pbBytes(1, c.id), ...msgs, ...(c.name ? [pbBytes(13, c.name)] : [])])));
  }
  return Buffer.concat(parts);
}

function histEvent(rig: Rig, n = 1): any {
  return rig.worker.eventsByName("whatsapp-history-sync")[n - 1];
}

async function waitHist(rig: Rig, n = 1, timeoutMs = 20000): Promise<any> {
  await pollUntil(() => histEvent(rig, n) !== undefined, timeoutMs, 50, `whatsapp-history-sync event #${n}`);
  return histEvent(rig, n);
}

const PHONE_A = PEER_A.split("@")[0]!;
const PHONE_LIVE = PEER_LIVE.split("@")[0]!;

function activeReactions(db: Database, providerMessageId: string): Array<{ actor: string; reaction: string }> {
  return db.query(
    `SELECT r.actor_external_id actor, r.reaction reaction FROM message_reactions r
       JOIN messages m ON m.id = r.message_id
      WHERE m.provider_message_id = ? AND r.removed_at IS NULL ORDER BY r.actor_external_id, r.reaction`,
  ).all(providerMessageId) as Array<{ actor: string; reaction: string }>;
}

describe("RS #432 WhatsApp reactions E2E: wa-worker thật (live + HistorySync) + rul-worker timeline", () => {
  const T = 90_000;
  const skip = () => !waWorkerBin;

  test("HistorySync kind==2 (1:1 + nhóm, fromMe => actor self) và WebMessageInfo.reactions (field 32) -> message_reactions, timeline hai đầu", async () => {
    if (skip()) return;
    const rig = await makeRig("hist");
    try {
      const t = T_BASE;
      const hs = pbHistoryRaw([
        {
          id: PEER_A,
          wms: [
            pbWebMessage(PEER_A, { id: "HA1", ts: t + 10, text: "Chao shop" }),
            pbWebMessage(PEER_A, { id: "HA2", ts: t + 20, fromMe: true, text: "Da shop day a" }),
            // khách thả tim vào tin của shop (HA2); shop thả like vào tin khách (HA1) — fromMe => self
            pbReactionWebMessage(PEER_A, "HR1", t + 30, { fromMe: false, targetId: "HA2", targetFromMe: true, emoji: "❤️" }),
            pbReactionWebMessage(PEER_A, "HR2", t + 40, { fromMe: true, targetId: "HA1", targetFromMe: false, emoji: "👍" }),
            // field 32 trên tin HA3: khách 😂
            pbTextWithReactions(PEER_A, { id: "HA3", ts: t + 50, text: "Ok cam on" }, [{ fromMe: false, text: "😂", tsMs: (t + 55) * 1000 }]),
          ],
        },
        {
          id: GROUP,
          name: "Nhom Khach Si",
          wms: [
            pbWebMessage(GROUP, { id: "HG1", ts: t + 60, participant: GP1, text: "Co hang moi chua", pushName: "Anh Ba" }),
            pbReactionWebMessage(GROUP, "HR3", t + 70, { fromMe: false, participant: GP2, targetId: "HG1", targetFromMe: false, emoji: "😮" }),
            // reaction rỗng (gỡ) không tạo dòng active
            pbReactionWebMessage(GROUP, "HR4", t + 80, { fromMe: false, participant: GP1, targetId: "HG1", targetFromMe: false, emoji: "" }),
          ],
        },
      ]);
      const blob = buildBlob(hs);
      const directPath = `/v/t62.7118-24/${crypto.randomBytes(6).toString("hex")}_n.enc?ccb=11-4&oh=01_AbCd-12&oe=65F0A1B2&_nc_sid=5e03e0`;
      rig.cdn.blobs.set(directPath.split("?")[0]!, blob.enc);
      rig.notify(blob, directPath);
      const ev = await waitHist(rig, 1);
      expect(ev.data.stage).toBe("done");

      // 1:1: khách ❤️ tin shop (HA2); self 👍 tin khách (HA1); khách 😂 (field 32) tin HA3
      const ha2 = activeReactions(rig.db, "HA2");
      expect(ha2).toEqual([{ actor: PHONE_A, reaction: "❤️" }]);
      const ha1 = activeReactions(rig.db, "HA1");
      expect(ha1.length).toBe(1);
      expect(ha1[0]!.reaction).toBe("👍");
      const selfExt = (rig.db.query("SELECT self_external_id s FROM channel_accounts WHERE id = ?").get(rig.accountId) as { s: string | null }).s;
      expect(ha1[0]!.actor).toBe(selfExt && selfExt !== "" ? selfExt : "self"); // fromMe => chính tài khoản
      expect(ha1[0]!.actor).not.toBe(PHONE_A);
      const ha3 = activeReactions(rig.db, "HA3");
      expect(ha3).toEqual([{ actor: PHONE_A, reaction: "😂" }]);
      // nhóm: GP2 😮 tin HG1; GP1 gỡ (rỗng) => không có dòng active của GP1
      const hg1 = activeReactions(rig.db, "HG1");
      expect(hg1.length).toBe(1);
      expect(hg1[0]!.reaction).toBe("😮");
      expect(hg1[0]!.actor).toContain("84955555555");
      // reaction không sinh dòng messages riêng
      expect(scalar(rig.db, "SELECT COUNT(*) c FROM messages WHERE provider_message_id IN ('HR1','HR2','HR3','HR4')")).toBe(0);
      expect(scalar(rig.db, "SELECT COUNT(*) c FROM messages")).toBe(4);

      // idempotent
      rig.notify(blob, directPath);
      await waitHist(rig, 2);
      expect(activeReactions(rig.db, "HA2")).toEqual([{ actor: PHONE_A, reaction: "❤️" }]);
      expect(scalar(rig.db, "SELECT COUNT(*) c FROM message_reactions WHERE removed_at IS NULL")).toBe(4);

      // ---- hai đầu: rustsale-rul-worker timeline thấy reaction ----
      const cid = (rig.db.query("SELECT id FROM channel_conversations WHERE external_thread_id = ?").get(PEER_A) as { id: number }).id;
      const r = await readerFor(rig.dbPath);
      try {
        const items = await r.timeline(cid);
        const js = JSON.stringify(items);
        expect(js).toContain("❤️");
        expect(js).toContain("😂");
      } finally {
        r.rw.close();
      }
    } finally {
      await rig.stop();
    }
  }, T);

  test("Live: peer thả/đổi/gỡ reaction trên tin 1:1 -> message_reactions + conversation-invalidated(reaction)", async () => {
    if (skip()) return;
    const rig = await makeRig("live");
    try {
      const keys = rig.edge.getOrCreatePeerKeys(PEER_LIVE);
      const sess = MockSignalSession.initAlice(keys, noOpkBundle(rig.edge));
      rig.conn.sendInboundSignal1to1({ id: "LV-MSG-1", from: PEER_LIVE, notify: "Khach Live", session: sess, protoBytes: encodeWaTextMessage("tin de tha tim") });
      await pollUntil(() => scalar(rig.db, "SELECT COUNT(*) c FROM messages WHERE provider_message_id = 'LV-MSG-1'") === 1, 10000, 50, "msg ingested");
      const react = (id: string, emoji: string) =>
        rig.conn.sendInboundSignal1to1({
          id, from: PEER_LIVE, session: sess,
          protoBytes: encodeWaReactionMessage({ remoteJid: PEER_LIVE, fromMe: false, targetId: "LV-MSG-1", emoji, senderTimestampMs: Date.now() }),
        });
      const nInv = () => rig.worker.eventsByName("conversation-invalidated").filter((m) => m.data?.reason === "reaction").length;
      react("LV-R-1", "❤️");
      await pollUntil(() => nInv() >= 1, 10000, 50, "invalidated#1");
      expect(activeReactions(rig.db, "LV-MSG-1")).toEqual([{ actor: PHONE_LIVE, reaction: "❤️" }]);
      react("LV-R-2", "😂"); // đổi
      await pollUntil(() => nInv() >= 2, 10000, 50, "invalidated#2");
      expect(activeReactions(rig.db, "LV-MSG-1")).toEqual([{ actor: PHONE_LIVE, reaction: "😂" }]);
      react("LV-R-3", ""); // gỡ
      await pollUntil(() => nInv() >= 3, 10000, 50, "invalidated#3");
      expect(activeReactions(rig.db, "LV-MSG-1")).toEqual([]);
    } finally {
      await rig.stop();
    }
  }, T);

  test("Gửi đi: conversationNetwork.setReaction (thả/đổi/gỡ) -> Message.reactionMessage field 46 qua Signal thật, message_reactions, {reactions}, invalidated", async () => {
    if (skip()) return;
    const rig = await makeRig("outbound", true);
    try {
      const keys = rig.edge.getOrCreatePeerKeys(PEER_LIVE);
      const sess = MockSignalSession.initAlice(keys, noOpkBundle(rig.edge));
      rig.conn.sendInboundSignal1to1({ id: "OR-MSG-1", from: PEER_LIVE, notify: "Khach Out", session: sess, protoBytes: encodeWaTextMessage("khach nhan tin") });
      await pollUntil(() => scalar(rig.db, "SELECT COUNT(*) c FROM messages WHERE provider_message_id = 'OR-MSG-1'") === 1, 10000, 50, "msg ingested");
      const row = rig.db.query("SELECT id, conversation_id FROM messages WHERE provider_message_id = 'OR-MSG-1'").get() as { id: number; conversation_id: number };
      const ins = (dir: string, ct: string, pmid: string | null, convId = row.conversation_id) =>
        Number(rig.db.query(
          `INSERT INTO messages (conversation_id, direction, content_type, text_content, content_json, provider_message_id, ingested_at, status)
           VALUES (?, ?, ?, 'x', '{}', ?, ?, 'sent')`,
        ).run(convId, dir, ct, pmid, new Date().toISOString()).lastInsertRowid);
      const ownId = ins("outbound", "text", "OR-OWN-1");
      const noPm = ins("outbound", "text", null);
      const sysId = ins("system", "system", "OR-SYS-1");
      const callId = ins("inbound", "call", "OR-CALL-1");
      const grp = Number(rig.db.query(
        `INSERT INTO channel_conversations (channel_account_id, external_thread_id, kind, created_at, updated_at)
         VALUES (?, ?, 'group', ?, ?)`,
      ).run(rig.accountId, GROUP, new Date().toISOString(), new Date().toISOString()).lastInsertRowid);
      const grpMsg = ins("inbound", "text", "OR-GRP-1", grp);

      let rid = 0;
      const call = async (args: Record<string, any>) => {
        const id = `rx-${++rid}`;
        rig.worker.send({ id, op: "conversationNetwork.setReaction", args });
        return rig.worker.waitFor((m) => m.id === id, 10000);
      };
      const nInv = () => rig.worker.eventsByName("conversation-invalidated").filter((m) => m.data?.reason === "reaction").length;
      const decode = async (n: number) => {
        const rec = await rig.edge.waitForOutboundMessage(n, 15000);
        const node = rec.node;
        const enc = (node.content as any[]).find((c) => c.tag === "enc");
        expect(enc).toBeTruthy();
        expect(node.attrs.to).toBe(PEER_LIVE);
        expect(node.attrs.type).toBe("reaction");
        const msg = pbMap(waUnpad(sess.decryptSignalMessage(enc.content as Buffer)));
        expect(msg.has(46)).toBe(true);
        const rm = pbMap(msg.get(46)!.bytes!);
        const key = pbMap(rm.get(1)!.bytes!);
        return {
          remote: key.get(1)!.bytes!.toString("utf8"),
          fromMe: Number(key.get(2)?.val ?? 0n),
          id: key.get(3)!.bytes!.toString("utf8"),
          hasParticipant: key.has(4),
          text: rm.get(2)?.bytes?.toString("utf8") ?? "",
          tsMs: Number(rm.get(4)?.val ?? 0n),
        };
      };
      const selfExt = (rig.db.query("SELECT self_external_id s FROM channel_accounts WHERE id = ?").get(rig.accountId) as { s: string | null }).s;
      const selfActor = selfExt && selfExt !== "" ? selfExt : "self";

      // 1. thả tim vào tin khách (inbound => fromMe=false)
      const r1 = await call({ messageId: row.id, reaction: "heart", clientMutationId: "cm-1" });
      expect(r1.err).toBeUndefined();
      expect(r1.ok.status).toBe("succeeded");
      expect(r1.ok.clientMutationId).toBe("cm-1");
      expect(r1.ok.messageId).toBe(row.id);
      expect(r1.ok.reaction).toBe("heart");
      expect(r1.ok.requestedActive).toBe(true);
      expect(r1.ok.reactions).toEqual([{ reactionIcon: "❤️", count: 1, includesMe: true, actors: [{ externalId: selfActor }] }]);
      await pollUntil(() => nInv() >= 1, 10000, 50, "invalidated#1");
      expect(activeReactions(rig.db, "OR-MSG-1")).toEqual([{ actor: selfActor, reaction: "❤️" }]);
      const p1 = await decode(1);
      expect(p1).toMatchObject({ remote: PEER_LIVE, fromMe: 0, id: "OR-MSG-1", text: "❤️", hasParticipant: false });
      expect(Math.abs(p1.tsMs - Date.now())).toBeLessThan(60_000);

      // 2. đổi sang 👍 (snake_case + emoji thô) — ack của lần 1 đã giải phóng slot
      const r2 = await call({ message_id: row.id, reaction_icon: "👍", client_mutation_id: "cm-2" });
      expect(r2.err).toBeUndefined();
      expect(r2.ok.reactions).toEqual([{ reactionIcon: "👍", count: 1, includesMe: true, actors: [{ externalId: selfActor }] }]);
      const p2 = await decode(2);
      expect(p2).toMatchObject({ id: "OR-MSG-1", text: "👍", fromMe: 0 });
      expect(activeReactions(rig.db, "OR-MSG-1")).toEqual([{ actor: selfActor, reaction: "👍" }]);

      // 3. gỡ (active:false) => text rỗng, removed_at, reactions rỗng
      const r3 = await call({ messageId: row.id, reaction: "like", active: false });
      expect(r3.err).toBeUndefined();
      expect(r3.ok.requestedActive).toBe(false);
      expect(r3.ok.reactions).toEqual([]);
      const p3 = await decode(3);
      expect(p3).toMatchObject({ id: "OR-MSG-1", text: "" });
      expect(activeReactions(rig.db, "OR-MSG-1")).toEqual([]);
      expect(scalar(rig.db, "SELECT COUNT(*) c FROM message_reactions r JOIN messages m ON m.id = r.message_id WHERE m.provider_message_id = 'OR-MSG-1' AND r.removed_at IS NOT NULL")).toBe(1);
      expect(nInv()).toBeGreaterThanOrEqual(3);

      // 4. tin của chính shop (outbound) => key.fromMe=true; mã khác: haha/wow/cry/angry/thanks
      const codes: Array<[string, string]> = [["haha", "😂"], ["wow", "😮"], ["cry", "😢"], ["angry", "😡"], ["thanks", "🙏"]];
      let n = 3;
      for (const [code, emoji] of codes) {
        const r = await call({ messageId: ownId, reaction: code });
        expect(r.err).toBeUndefined();
        expect(r.ok.reactions[0].reactionIcon).toBe(emoji);
        const p = await decode(++n);
        expect(p).toMatchObject({ id: "OR-OWN-1", fromMe: 1, text: emoji });
      }

      // 5. từ chối
      const bad = async (args: Record<string, any>) => {
        const r = await call(args);
        expect(r.ok == null).toBe(true);
        expect(r.err).toBeTruthy();
        return r.err;
      };
      await bad({ messageId: 99999999, reaction: "heart" });
      await bad({ messageId: noPm, reaction: "heart" });
      await bad({ messageId: sysId, reaction: "heart" });
      await bad({ messageId: callId, reaction: "heart" });
      await bad({ messageId: grpMsg, reaction: "heart" });
      await bad({ reaction: "heart" });
      await bad({ messageId: row.id });
      await new Promise((r) => setTimeout(r, 500));
      expect(rig.edge.outboundMessages.length).toBe(n); // không có gói thừa
      expect(scalar(rig.db, "SELECT COUNT(*) c FROM message_reactions r JOIN messages m ON m.id = r.message_id WHERE m.id IN (?, ?, ?, ?)", noPm, sysId, callId, grpMsg)).toBe(0);

      // 6. hai đầu: rul-worker timeline thấy reaction của shop
      const rr = await readerFor(rig.dbPath);
      try {
        const js = JSON.stringify(await rr.timeline(row.conversation_id));
        expect(js).toContain("🙏");
      } finally {
        rr.rw.close();
      }
    } finally {
      await rig.stop();
    }
  }, T);
});
