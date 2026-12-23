/**
 * RS #424 (Phần 2 + 3): WhatsApp HistorySync hai đầu thật.
 *
 * `rsale-wa-worker` (Rul thật) nhận một `ProtocolMessage{type=HISTORY_SYNC_NOTIFICATION}` qua Signal (stanza
 * `category="peer"` từ chính JID của tài khoản), tải blob mã hoá từ CDN loopback HTTPS (strict TLS), kiểm
 * sha256(enc) -> HKDF("WhatsApp History Keys") -> HMAC-SHA256 -> AES-256-CBC -> sha256(plain) -> zlib, rồi ingest
 * 1:1 + nhóm vào DB tạm trong /tmp. Sau đó `rsale-rul-worker` (Rul thật) đọc `conversations.inboxTop` và
 * `conversations.timeline`. Mã hoá/nén dùng node:crypto + node:zlib thật (không mock crypto).
 *
 *   RUSTSALE_WA_WORKER_BIN=/path/rsale-wa-worker RS424_RUL_WORKER_BIN=/path/rsale-rul-worker \
 *     bun test rul-core/wa/tests/wa_history_sync_e2e.test.ts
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
  encodeWaTextMessage,
  initLegacyDb,
  MockSignalSession,
  MockWaEdgeServer,
  pbBool,
  pbBytes,
  pbU,
  resolveWaWorkerBin,
  spawnWaWorker,
  openSqlite,
} from "./mock_wa_edge";

const REPO_ROOT = path.resolve(import.meta.dir, "..", "..", "..");
const RUL_BUILD_SCRIPT = path.join(REPO_ROOT, "scripts", "v4", "build-rul-worker.sh");

let suiteTmpDir = "";
let waWorkerBin: string | null = null;
let rulBin = "";

beforeAll(async () => {
  suiteTmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "rs424-wahist-"));
  waWorkerBin = resolveWaWorkerBin(path.join(suiteTmpDir, "bin"));
  if (!waWorkerBin) console.log("[wa_history_sync_e2e] no rsale-wa-worker binary (set RUSTSALE_WA_WORKER_BIN): skipping");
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
/** RS #465: the account's own LID (pair-success `lid`): current phones send their category="peer" stanzas from it */
const OWN_LID_JID = "9988776644@lid";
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

async function makeRig(name: string, peerFrom: string = OWN_JID): Promise<Rig> {
  const dataDir = path.join(suiteTmpDir, name);
  const dbPath = initLegacyDb(dataDir);
  const edge = await MockWaEdgeServer.start({ autoRespondPing: true, autoRespondMediaConn: true, autoRespondPreKey: true });
  const cdn = startHistoryCdn(edge.certPath, edge.keyPath);
  const env = edge.workerEnv({
    RUSTSALE_WA_WS_INSECURE_LOOPBACK: "0",
    RUSTSALE_WA_CDN_BASE_URL: `https://localhost:${cdn.server.port}`,
  });
  const worker = spawnWaWorker(waWorkerBin!, dataDir, env);
  const { conn1, accountId } = await pair(worker, edge, `h-${name}`);
  const ownKeys = edge.getOrCreatePeerKeys(peerFrom);
  const ownSess = MockSignalSession.initAlice(ownKeys, noOpkBundle(edge));
  const db = openSqlite(dbPath);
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
        from: peerFrom,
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

function histEvent(rig: Rig, n = 1): any {
  return rig.worker.eventsByName("whatsapp-history-sync")[n - 1];
}

/** n-th (1-based) `whatsapp-history-sync` event, polled (events are never consumed, order-independent). */
async function waitHist(rig: Rig, n = 1, timeoutMs = 20000): Promise<any> {
  await pollUntil(() => histEvent(rig, n) !== undefined, timeoutMs, 50, `whatsapp-history-sync event #${n}`);
  return histEvent(rig, n);
}

const FIXTURE: HConv[] = [
  {
    id: PEER_A,
    msgs: [
      { id: "HA1", ts: T_BASE + 10, text: "Chao shop, minh can bao gia" },
      { id: "HA2", ts: T_BASE + 20, fromMe: true, text: "Da, shop gui bao gia ngay a" },
      { id: "HA3", ts: T_BASE + 30, text: "Ok cam on shop" },
    ],
  },
  { id: PEER_B, msgs: [{ id: "HB1", ts: T_BASE + 15, text: "Cho minh hoi giao hang Ha Noi" }] },
  {
    id: GROUP,
    name: "Nhom Khach Si",
    msgs: [
      { id: "HG1", ts: T_BASE + 40, participant: GP1, text: "Moi nguoi oi co hang moi chua", pushName: "Anh Ba" },
      { id: "HG2", ts: T_BASE + 50, fromMe: true, text: "Co roi a, shop dang cap nhat" },
      { id: "HG3", ts: T_BASE + 60, participant: GP2, text: "Cho em xin gia si", pushName: "Chi Tu" },
    ],
  },
];
const FIXTURE_MSGS = 7;
const FIXTURE_PUSHNAMES: Array<[string, string]> = [[PEER_A, "Khach Lich Su A"]];

function assertTimelineTexts(items: any[], texts: string[]) {
  const got = items.map((m) => String(m.text ?? m.textContent ?? m.text_content ?? ""));
  for (const t of texts) expect(got.some((g) => g.includes(t))).toBe(true);
}

describe("WhatsApp HistorySync E2E: wa-worker thật + CDN HTTPS thật + rul-worker inboxTop/timeline", () => {
  const T = 90_000;
  const skip = () => !waWorkerBin;

  test("1:1 + nhóm đủ lịch sử (zlib+AES-CBC+HMAC thật), tin live vẫn vào, inboxTop/timeline thấy hết, idempotent", async () => {
    if (skip()) return;
    const rig = await makeRig("full");
    try {
      const blob = buildBlob(pbHistorySync(FIXTURE, FIXTURE_PUSHNAMES));
      const directPath = `/v/t62.7118-24/${crypto.randomBytes(6).toString("hex")}_n.enc?ccb=11-4&oh=01_AbCd-12&oe=65F0A1B2&_nc_sid=5e03e0`;
      rig.cdn.blobs.set(directPath.split("?")[0]!, blob.enc);
      rig.notify(blob, directPath);

      const ev = await waitHist(rig, 1);
      expect(ev.data.stage).toBe("done");
      expect(ev.data.conversations).toBe(3);
      expect(ev.data.messages).toBe(FIXTURE_MSGS);
      // RS #465: the diagnostic log has the HistorySync stages (counters only, no JID / content)
      const dlog = fs.readFileSync(path.join(rig.dataDir, "logs", "wa-worker.log"), "utf8");
      expect(/ ev=hs_chunk n=1 type=\d+ inline=0\n/.test(dlog)).toBe(true);
      expect(new RegExp(` ev=hs_done type=\\d+ conv=3 msgs=${FIXTURE_MSGS} skip=\\d+\\n`).test(dlog)).toBe(true);
      // chỉ 1 GET tới CDN (strict TLS, Origin web.whatsapp.com)
      expect(rig.cdn.hits.length).toBe(1);
      expect(rig.cdn.hits[0]!.method).toBe("GET");
      expect(rig.cdn.hits[0]!.origin).toBe("https://web.whatsapp.com");
      await pollUntil(
        () => rig.worker.eventsByName("conversation-invalidated").some((m) => m.data?.reason === "history_sync"),
        5000, 50, "conversation-invalidated(history_sync)",
      );

      const acc = rig.accountId;
      expect(scalar(rig.db, "SELECT COUNT(*) c FROM channel_conversations WHERE channel_account_id = ?", acc)).toBe(3);
      expect(scalar(rig.db, "SELECT COUNT(*) c FROM messages")).toBe(FIXTURE_MSGS);
      expect(scalar(rig.db, "SELECT COUNT(*) c FROM channel_conversations WHERE kind='group' AND title = 'Nhom Khach Si'")).toBe(1);
      expect(scalar(rig.db, "SELECT COUNT(*) c FROM channel_conversations WHERE kind='direct'")).toBe(2);
      // 1:1 có participant (inboxTop JOIN conversation_participants), nhóm có >= 2 thành viên
      const parts = rig.db.query(
        "SELECT cc.external_thread_id t, COUNT(cp.conversation_id) n FROM channel_conversations cc LEFT JOIN conversation_participants cp ON cp.conversation_id = cc.id GROUP BY cc.id",
      ).all() as Array<{ t: string; n: number }>;
      for (const p of parts) expect(p.n).toBeGreaterThan(0);
      expect(parts.find((p) => p.t === GROUP)!.n).toBeGreaterThanOrEqual(2);
      // hướng + trạng thái
      const dirs = rig.db.query("SELECT direction d, COUNT(*) n FROM messages GROUP BY direction").all() as Array<{ d: string; n: number }>;
      expect(dirs.find((x) => x.d === "inbound")!.n).toBe(5);
      expect(dirs.find((x) => x.d === "outbound")!.n).toBe(2);
      expect(scalar(rig.db, "SELECT COUNT(*) c FROM messages WHERE direction='inbound' AND status != 'read'")).toBe(0);
      // pushname điền tên khách 1:1 chưa có tên
      expect(scalar(rig.db, "SELECT COUNT(*) c FROM channel_identities WHERE display_name = 'Khach Lich Su A'")).toBeGreaterThanOrEqual(1);
      // last_message_at = tin mới nhất
      const lastA = rig.db.query("SELECT last_message_at l FROM channel_conversations WHERE external_thread_id = ?").get(PEER_A) as { l: string };
      expect(Date.parse(lastA.l) / 1000).toBeGreaterThanOrEqual(T_BASE + 30 - 1);

      // idempotent: gửi lại đúng notification => không thêm tin / hội thoại
      const nMsgs = scalar(rig.db, "SELECT COUNT(*) c FROM messages");
      rig.notify(blob, directPath);
      const ev2 = await waitHist(rig, 2);
      expect(ev2.data.stage).toBe("done");
      expect(scalar(rig.db, "SELECT COUNT(*) c FROM messages")).toBe(nMsgs);
      expect(scalar(rig.db, "SELECT COUNT(*) c FROM channel_conversations")).toBe(3);

      // tin live sau lịch sử vẫn ingest bình thường
      const liveKeys = rig.edge.getOrCreatePeerKeys(PEER_LIVE);
      const liveSess = MockSignalSession.initAlice(liveKeys, noOpkBundle(rig.edge));
      rig.conn.sendInboundSignal1to1({ id: "3EB0LIVE0001", from: PEER_LIVE, notify: "Khach Live", session: liveSess, protoBytes: encodeWaTextMessage("tin nhan live sau lich su") });
      await pollUntil(() => scalar(rig.db, "SELECT COUNT(*) c FROM messages WHERE text_content = 'tin nhan live sau lich su'") === 1, 10000, 100, "live message ingested");

      // ---- hai đầu: rsale-rul-worker đọc inboxTop + timeline ----
      const r = await readerFor(rig.dbPath);
      try {
        const top = await r.top(100);
        expect(top.total).toBeGreaterThanOrEqual(4);
        const shown = new Set<number>();
        for (const it of top.items) {
          shown.add(it.conversationId);
          for (const rt of it.replyTargets ?? []) shown.add(rt.conversationId);
        }
        const convs = rig.db.query("SELECT id, external_thread_id t FROM channel_conversations").all() as Array<{ id: number; t: string }>;
        for (const c of convs) expect(shown.has(c.id)).toBe(true);
        const idOf = (t: string) => convs.find((c) => c.t === t)!.id;
        const tlA = await r.timeline(idOf(PEER_A));
        expect(tlA.length).toBe(3);
        assertTimelineTexts(tlA, ["Chao shop, minh can bao gia", "Da, shop gui bao gia ngay a", "Ok cam on shop"]);
        const tlB = await r.timeline(idOf(PEER_B));
        expect(tlB.length).toBe(1);
        const tlG = await r.timeline(idOf(GROUP));
        expect(tlG.length).toBe(3);
        assertTimelineTexts(tlG, ["Moi nguoi oi co hang moi chua", "Co roi a, shop dang cap nhat", "Cho em xin gia si"]);
        const tlL = await r.timeline(idOf(PEER_LIVE));
        expect(tlL.length).toBe(1);
      } finally {
        r.rw.close();
      }

      // log không lộ nội dung/khoá: stdout/stderr của worker không chứa mediaKey hay văn bản tin nhắn
      const outAll = worker_text(rig);
      expect(outAll.includes(blob.mediaKey.toString("hex"))).toBe(false);
      expect(outAll.includes(blob.mediaKey.toString("base64"))).toBe(false);
      expect(outAll.includes("Chao shop, minh can bao gia")).toBe(false);
      expect(rig.edge.errors).toEqual([]);
    } finally {
      await rig.stop();
    }
  }, T);

  test("RS #465: thông báo HistorySync category=peer gửi từ LID của chính tài khoản (điện thoại hiện đại) vẫn được nhận và ingest", async () => {
    if (skip()) return;
    const rig = await makeRig("ownlid", OWN_LID_JID);
    try {
      const blob = buildBlob(pbHistorySync(FIXTURE, FIXTURE_PUSHNAMES));
      const directPath = `/v/t62.7118-24/${crypto.randomBytes(6).toString("hex")}_n.enc?ccb=11-4&oh=01_AbCd-12&oe=65F0A1B2&_nc_sid=5e03e0`;
      rig.cdn.blobs.set(directPath.split("?")[0]!, blob.enc);
      rig.notify(blob, directPath);
      const ev = await waitHist(rig, 1);
      expect(ev.data.stage).toBe("done");
      expect(ev.data.conversations).toBe(3);
      expect(ev.data.messages).toBe(FIXTURE_MSGS);
      expect(scalar(rig.db, "SELECT COUNT(*) c FROM channel_conversations WHERE channel_account_id = ?", rig.accountId)).toBe(3);
      // the own-LID chat itself is never created as a customer conversation
      expect(scalar(rig.db, "SELECT COUNT(*) c FROM channel_conversations WHERE external_thread_id LIKE '9988776644%'")).toBe(0);
    } finally {
      await rig.stop();
    }
  }, T);

  test("RS #465: sau khi khởi động lại app (supervisor đọc LID từ blob thiết bị) thông báo peer từ LID vẫn được nhận", async () => {
    if (skip()) return;
    const rig = await makeRig("ownlid-restart", OWN_LID_JID);
    try {
      await rig.worker.close().catch(() => {});
      const env = rig.edge.workerEnv({
        RUSTSALE_WA_WS_INSECURE_LOOPBACK: "0",
        RUSTSALE_WA_CDN_BASE_URL: `https://localhost:${rig.cdn.server.port}`,
      });
      rig.worker = spawnWaWorker(waWorkerBin!, rig.dataDir, env);
      const conn2 = await rig.edge.waitForConnection(2, 15000);
      const blob = buildBlob(pbHistorySync(FIXTURE, FIXTURE_PUSHNAMES));
      const directPath = `/v/t62.7118-24/${crypto.randomBytes(6).toString("hex")}_n.enc?ccb=11-4&oh=01_AbCd-12&oe=65F0A1B2&_nc_sid=5e03e0`;
      rig.cdn.blobs.set(directPath.split("?")[0]!, blob.enc);
      conn2.sendInboundSignal1to1({
        id: "3EB0HISTRST1",
        from: OWN_LID_JID,
        type: "text",
        category: "peer",
        session: rig.ownSess,
        protoBytes: pbHistoryNotification(blob, directPath, 2, 0, undefined),
      });
      const ev = await waitHist(rig, 1);
      expect(ev.data.stage).toBe("done");
      expect(ev.data.messages).toBe(FIXTURE_MSGS);
      expect(scalar(rig.db, "SELECT COUNT(*) c FROM channel_conversations WHERE channel_account_id = ?", rig.accountId)).toBe(3);
    } finally {
      await rig.stop();
    }
  }, T);

  test("RS #465: nhóm có tên nhưng 0 tin trong HistorySync vẫn được lưu theo tên; chat 1-1 rỗng, broadcast và newsletter không bị tạo", async () => {
    if (skip()) return;
    const rig = await makeRig("emptygrp");
    try {
      const EMPTY_G1 = "120363222222222222@g.us";
      const EMPTY_G2 = "120363333333333333@g.us";
      const EMPTY_DM = "84966666666@s.whatsapp.net";
      const hs = pbHistorySync(
        [
          { id: EMPTY_G1, name: "Nhom Khong Tin Nhan", msgs: [] },
          { id: EMPTY_G2, msgs: [] }, // no name: nothing to store
          { id: EMPTY_DM, name: "Khach Rong", msgs: [] }, // direct chat without messages: not created
          { id: "status@broadcast", name: "Status", msgs: [] },
          { id: "120363444444444444@newsletter", name: "Kenh Tin", msgs: [] },
          ...FIXTURE,
        ],
        FIXTURE_PUSHNAMES,
      );
      const blob = buildBlob(hs);
      const dp = `/v/t62.7118-24/${crypto.randomBytes(6).toString("hex")}_n.enc?ccb=11-4`;
      rig.cdn.blobs.set(dp.split("?")[0]!, blob.enc);
      rig.notify(blob, dp);
      const ev = await waitHist(rig, 1);
      expect(ev.data.stage).toBe("done");
      expect(ev.data.messages).toBe(FIXTURE_MSGS);
      const row = rig.db
        .query("SELECT kind, title, last_message_at lm FROM channel_conversations WHERE channel_account_id = ?1 AND external_thread_id = ?2")
        .get(rig.accountId, EMPTY_G1) as { kind: string; title: string; lm: string | null } | null;
      expect(row?.kind).toBe("group");
      expect(row?.title).toBe("Nhom Khong Tin Nhan");
      expect(row?.lm).toBeNull();
      for (const j of [EMPTY_G2, EMPTY_DM, "status@broadcast", "120363444444444444@newsletter"]) {
        expect(scalar(rig.db, "SELECT COUNT(*) c FROM channel_conversations WHERE external_thread_id = ?", j)).toBe(0);
      }
      // the same blob again is idempotent
      rig.notify(blob, dp);
      await waitHist(rig, 2);
      expect(scalar(rig.db, "SELECT COUNT(*) c FROM channel_conversations WHERE external_thread_id = ?", EMPTY_G1)).toBe(1);
    } finally {
      await rig.stop();
    }
  }, T);

  test("blob hỏng bị từ chối an toàn: sha256(enc) sai (8), MAC sai (11), sha256(plain) sai (13), 404 (6) => 0 tin được ingest", async () => {
    if (skip()) return;
    const rig = await makeRig("neg");
    try {
      const cases: Array<{ tamper: "mac" | "plainsha" | "encsha" | "missing"; code: number }> = [
        { tamper: "encsha", code: 8 },
        { tamper: "mac", code: 11 },
        { tamper: "plainsha", code: 13 },
        { tamper: "missing", code: 6 },
      ];
      let seen = 0;
      for (const c of cases) {
        const blob = buildBlob(pbHistorySync(FIXTURE, FIXTURE_PUSHNAMES), c.tamper === "missing" ? "none" : c.tamper);
        const dp = `/v/t62.7118-24/${crypto.randomBytes(6).toString("hex")}_n.enc?ccb=11-4`;
        if (c.tamper !== "missing") rig.cdn.blobs.set(dp.split("?")[0]!, blob.enc);
        rig.notify(blob, dp);
        seen++;
        const ev = await waitHist(rig, seen);
        expect(ev.data.stage).toBe("error");
        expect(ev.data.code).toBe(c.code);
        expect(histEvent(rig, seen)).toBe(ev);
        expect(scalar(rig.db, "SELECT COUNT(*) c FROM messages")).toBe(0);
        expect(scalar(rig.db, "SELECT COUNT(*) c FROM channel_conversations")).toBe(0);
      }
      // worker vẫn sống và vẫn trả ping
      rig.worker.send({ id: "ping-after-neg", op: "ping" });
      await rig.worker.waitFor((m) => m.id === "ping-after-neg" && m.ok === "pong", 8000);
      // sau các lỗi, một blob hợp lệ vẫn ingest được
      const good = buildBlob(pbHistorySync(FIXTURE, FIXTURE_PUSHNAMES));
      const gp = `/v/t62.7118-24/${crypto.randomBytes(6).toString("hex")}_n.enc`;
      rig.cdn.blobs.set(gp, good.enc);
      rig.notify(good, gp);
      await pollUntil(() => histEvent(rig, 5)?.data?.stage === "done", 20000, 100, "valid blob after errors");
      expect(scalar(rig.db, "SELECT COUNT(*) c FROM messages")).toBe(FIXTURE_MSGS);
      expect(rig.edge.errors).toEqual([]);
    } finally {
      await rig.stop();
    }
  }, T);

  test("directPath không an toàn (SSRF / ký tự lạ) bị từ chối, không có request nào tới CDN", async () => {
    if (skip()) return;
    const rig = await makeRig("ssrf");
    try {
      const blob = buildBlob(pbHistorySync(FIXTURE, FIXTURE_PUSHNAMES));
      rig.cdn.blobs.set("/v/x", blob.enc);
      for (const bad of ["http://127.0.0.1:1/v/x", "/v/x\r\nHost: evil", "/v/x y", "v/x", "//evil.example/v/x"]) {
        const before = histEvent(rig, 1) ? rig.worker.eventsByName("whatsapp-history-sync").length : 0;
        rig.notify(blob, bad);
        await pollUntil(() => rig.worker.eventsByName("whatsapp-history-sync").length > before, 10000, 50, `error event for ${JSON.stringify(bad)}`);
      }
      for (const ev of rig.worker.eventsByName("whatsapp-history-sync")) expect(ev.data.stage).toBe("error");
      expect(rig.cdn.hits.length).toBe(0);
      expect(scalar(rig.db, "SELECT COUNT(*) c FROM messages")).toBe(0);
    } finally {
      await rig.stop();
    }
  }, T);

  test("initialHistBootstrapInlinePayload (zlib, không mã hoá, không cần CDN) ingest đủ", async () => {
    if (skip()) return;
    const rig = await makeRig("inline");
    try {
      const hs = pbHistorySync(FIXTURE, FIXTURE_PUSHNAMES, 0);
      const blob = buildBlob(hs);
      rig.notify(blob, null, 0, 0, zlib.deflateSync(hs));
      const ev = await waitHist(rig, 1);
      expect(ev.data.stage).toBe("done");
      expect(ev.data.messages).toBe(FIXTURE_MSGS);
      expect(/ ev=hs_chunk n=1 type=\d+ inline=1\n/.test(fs.readFileSync(path.join(rig.dataDir, "logs", "wa-worker.log"), "utf8"))).toBe(true);
      expect(rig.cdn.hits.length).toBe(0);
      expect(scalar(rig.db, "SELECT COUNT(*) c FROM messages")).toBe(FIXTURE_MSGS);
      const r = await readerFor(rig.dbPath);
      try {
        const top = await r.top(50);
        expect(top.total).toBeGreaterThanOrEqual(3);
      } finally {
        r.rw.close();
      }
    } finally {
      await rig.stop();
    }
  }, T);

  test("lịch sử lớn (1 nhóm 1500 tin + 40 hội thoại 1:1) ingest trọn vẹn, worker không chết", async () => {
    if (skip()) return;
    const rig = await makeRig("big");
    try {
      const convs: HConv[] = [];
      const big: HMsg[] = [];
      for (let i = 0; i < 1500; i++) {
        big.push({ id: `BG${i}`, ts: T_BASE + 1000 + i, participant: i % 2 ? GP1 : GP2, text: `tin nhom so ${i} ` + "x".repeat(120), pushName: i % 2 ? "Anh Ba" : "Chi Tu" });
      }
      convs.push({ id: GROUP, name: "Nhom Lon", msgs: big });
      for (let k = 0; k < 40; k++) {
        const jid = `8496${String(1000000 + k)}@s.whatsapp.net`;
        convs.push({ id: jid, msgs: [{ id: `B1_${k}`, ts: T_BASE + 100 + k, text: `hoi ${k}` }, { id: `B2_${k}`, ts: T_BASE + 200 + k, fromMe: true, text: `dap ${k}` }] });
      }
      const blob = buildBlob(pbHistorySync(convs, []));
      const dp = `/v/t62.7118-24/${crypto.randomBytes(6).toString("hex")}_n.enc`;
      rig.cdn.blobs.set(dp, blob.enc);
      rig.notify(blob, dp);
      const ev = await waitHist(rig, 1, 45000);
      expect(ev.data.stage).toBe("done");
      expect(ev.data.conversations).toBe(41);
      expect(ev.data.messages).toBe(1580);
      expect(scalar(rig.db, "SELECT COUNT(*) c FROM messages")).toBe(1580);
      rig.worker.send({ id: "ping-big", op: "ping" });
      await rig.worker.waitFor((m) => m.id === "ping-big" && m.ok === "pong", 8000);
      const r = await readerFor(rig.dbPath);
      try {
        const g = rig.db.query("SELECT id FROM channel_conversations WHERE kind='group'").get() as { id: number };
        const tl = await r.timeline(g.id);
        expect(tl.length).toBe(1500);
        const top = await r.top(100);
        expect(top.total).toBeGreaterThanOrEqual(41);
      } finally {
        r.rw.close();
      }
    } finally {
      await rig.stop();
    }
  }, 120_000);

  // ---- RS #478: tin kênh (newsletter / channel) ----
  const NL_JID = "120363555555555555@newsletter";
  const NL2_JID = "120363666666666666@newsletter";
  const nlStanza = (id: string, text: string, from: string = NL_JID) => ({
    tag: "message",
    attrs: { from, id, t: String(Math.floor(Date.now() / 1000)), type: "text", server_id: "1001" },
    content: [
      { tag: "plaintext", attrs: {}, content: encodeWaTextMessage(text) },
      { tag: "views_count", attrs: { count: "12" } },
    ],
  });
  const wlog = (rig: Rig) => fs.readFileSync(path.join(rig.dataDir, "logs", "wa-worker.log"), "utf8");
  const histBlob = (rig: Rig, convs: HConv[]) => {
    const blob = buildBlob(pbHistorySync(convs, FIXTURE_PUSHNAMES));
    const dp = `/v/t62.7118-24/${crypto.randomBytes(6).toString("hex")}_n.enc?ccb=11-4`;
    rig.cdn.blobs.set(dp.split("?")[0]!, blob.enc);
    return { blob, dp };
  };

  test("RS #478 (1/3): tin newsletter live được lưu kind='newsletter', không tạo identity, idempotent; status@broadcast vẫn bị bỏ", async () => {
    if (skip()) return;
    const rig = await makeRig("nl-live");
    try {
      rig.conn.sendNode(nlStanza("NLMSG0001", "Khuyen mai kenh thang 12") as any);
      await pollUntil(() => scalar(rig.db, "SELECT COUNT(*) c FROM messages WHERE text_content = 'Khuyen mai kenh thang 12'") === 1, 10000, 100, "newsletter live ingest");
      const c = rig.db
        .query("SELECT kind, title FROM channel_conversations WHERE channel_account_id = ?1 AND external_thread_id = ?2")
        .get(rig.accountId, NL_JID) as { kind: string; title: string } | null;
      expect(c?.kind).toBe("newsletter");
      expect(c?.title).toBe("WhatsApp Channel");
      const m = rig.db
        .query("SELECT direction, provider_message_id pid FROM messages WHERE text_content = 'Khuyen mai kenh thang 12'")
        .get() as { direction: string; pid: string };
      expect(m.direction).toBe("inbound");
      expect(m.pid).toBe("NLMSG0001");
      // kênh không phải người: không tạo identity cho JID kênh
      expect(scalar(rig.db, "SELECT COUNT(*) c FROM channel_identities WHERE external_id LIKE '%@newsletter%'")).toBe(0);
      // gửi lại cùng id: vẫn 1 dòng
      rig.conn.sendNode(nlStanza("NLMSG0001", "Khuyen mai kenh thang 12") as any);
      // tin thứ hai cùng kênh + một status@broadcast (phải bị bỏ)
      rig.conn.sendNode(nlStanza("NLMSG0002", "Tin thu hai cua kenh") as any);
      rig.conn.sendNode(nlStanza("BCAST0001", "status khong luu", "status@broadcast") as any);
      await pollUntil(() => scalar(rig.db, "SELECT COUNT(*) c FROM messages WHERE text_content = 'Tin thu hai cua kenh'") === 1, 10000, 100, "second newsletter message");
      expect(scalar(rig.db, "SELECT COUNT(*) c FROM messages WHERE text_content = 'Khuyen mai kenh thang 12'")).toBe(1);
      expect(scalar(rig.db, "SELECT COUNT(*) c FROM channel_conversations WHERE external_thread_id = ?", NL_JID)).toBe(1);
      expect(scalar(rig.db, "SELECT COUNT(*) c FROM messages WHERE text_content = 'status khong luu'")).toBe(0);
      expect(scalar(rig.db, "SELECT COUNT(*) c FROM channel_conversations WHERE external_thread_id = 'status@broadcast'")).toBe(0);
      // worker vẫn sống, log không có nl_skip, không lộ nội dung/JID
      const log = wlog(rig);
      expect(log.includes("nl_skip")).toBe(false);
      expect(log.includes("Khuyen mai")).toBe(false);
      expect(log.includes("120363555555555555")).toBe(false);
      expect(rig.edge.errors).toEqual([]);
    } finally {
      await rig.stop();
    }
  }, T);

  test("RS #478 (2/3): tin newsletter trong HistorySync được lưu (kind='newsletter', tên kênh), kênh rỗng vẫn không tạo, 1:1 + nhóm không đổi, idempotent", async () => {
    if (skip()) return;
    const rig = await makeRig("nl-hist");
    try {
      const { blob, dp } = histBlob(rig, [
        {
          id: NL_JID,
          name: "Kenh Tin",
          msgs: [
            { id: "NLH1", ts: T_BASE + 100, text: "Ban tin kenh so 1" },
            { id: "NLH2", ts: T_BASE + 110, text: "Ban tin kenh so 2" },
          ],
        },
        { id: NL2_JID, name: "Kenh Rong", msgs: [] },
        ...FIXTURE,
      ]);
      rig.notify(blob, dp);
      const ev = await waitHist(rig, 1);
      expect(ev.data.stage).toBe("done");
      expect(ev.data.messages).toBe(FIXTURE_MSGS + 2);
      const c = rig.db
        .query("SELECT kind, title FROM channel_conversations WHERE channel_account_id = ?1 AND external_thread_id = ?2")
        .get(rig.accountId, NL_JID) as { kind: string; title: string } | null;
      expect(c?.kind).toBe("newsletter");
      expect(c?.title).toBe("Kenh Tin");
      expect(
        scalar(
          rig.db,
          "SELECT COUNT(*) c FROM messages m JOIN channel_conversations c ON c.id = m.conversation_id WHERE c.external_thread_id = ? AND m.direction = 'inbound'",
          NL_JID,
        ),
      ).toBe(2);
      expect(scalar(rig.db, "SELECT COUNT(*) c FROM channel_identities WHERE external_id LIKE '%@newsletter%'")).toBe(0);
      expect(scalar(rig.db, "SELECT COUNT(*) c FROM channel_conversations WHERE external_thread_id = ?", NL2_JID)).toBe(0);
      // phần 1:1 + nhóm vẫn đủ
      expect(scalar(rig.db, "SELECT COUNT(*) c FROM messages WHERE text_content = 'Cho em xin gia si'")).toBe(1);
      expect(scalar(rig.db, "SELECT COUNT(*) c FROM channel_conversations WHERE kind = 'group'")).toBe(1);
      // cùng blob lần hai: idempotent
      rig.notify(blob, dp);
      await waitHist(rig, 2);
      expect(scalar(rig.db, "SELECT COUNT(*) c FROM messages WHERE text_content = 'Ban tin kenh so 1'")).toBe(1);
      expect(scalar(rig.db, "SELECT COUNT(*) c FROM channel_conversations WHERE kind = 'newsletter'")).toBe(1);
      const log = wlog(rig);
      expect(log.includes("nl_skip")).toBe(false);
      expect(log.includes("Ban tin kenh")).toBe(false);
      expect(log.includes("120363555555555555")).toBe(false);
      expect(rig.edge.errors).toEqual([]);
    } finally {
      await rig.stop();
    }
  }, T);

  test("RS #478 (3/3): DB schema cũ (CHECK chưa có 'newsletter') -> bỏ tin kênh, ghi ĐÚNG 1 dòng log chỉ có số đếm, worker không chết, 1:1/nhóm vẫn ingest", async () => {
    if (skip()) return;
    const rig = await makeRig("nl-oldschema");
    try {
      // hạ schema: bỏ 'newsletter' khỏi CHECK(kind) của channel_conversations (giống DB trước migration #516)
      const w = openSqlite(rig.dbPath);
      try {
        const before = (w.query("SELECT sql FROM sqlite_master WHERE name = 'channel_conversations'").get() as { sql: string }).sql;
        expect(before.includes("'newsletter'")).toBe(true);
        // bun:sqlite chạy defensive (cấm sửa sqlite_master): dựng lại bảng với CHECK cũ
        const aux = w
          .query("SELECT sql FROM sqlite_master WHERE tbl_name = 'channel_conversations' AND type IN ('index', 'trigger') AND sql IS NOT NULL")
          .all() as Array<{ sql: string }>;
        const oldSql = before.replace(", 'newsletter'", "").replace("CREATE TABLE channel_conversations", "CREATE TABLE channel_conversations_old").replace('CREATE TABLE "channel_conversations"', 'CREATE TABLE "channel_conversations_old"');
        w.exec("PRAGMA foreign_keys = OFF;");
        w.exec("BEGIN;");
        w.exec(oldSql);
        w.exec("INSERT INTO channel_conversations_old SELECT * FROM channel_conversations;");
        w.exec("DROP TABLE channel_conversations;");
        w.exec("ALTER TABLE channel_conversations_old RENAME TO channel_conversations;");
        for (const x of aux) w.exec(x.sql);
        w.exec("COMMIT;");
        w.exec("PRAGMA foreign_keys = ON;");
      } finally {
        w.close();
      }
      const chk = openSqlite(rig.dbPath);
      let after = "";
      try {
        after = (chk.query("SELECT sql FROM sqlite_master WHERE name = 'channel_conversations'").get() as { sql: string }).sql;
      } finally {
        chk.close();
      }
      expect(after.includes("'newsletter'")).toBe(false);

      // (a) live: tin kênh bị chặn, không crash; tin 1:1 sau đó vẫn vào
      rig.conn.sendNode(nlStanza("NLOLD0001", "tin kenh schema cu") as any);
      const liveKeys = rig.edge.getOrCreatePeerKeys(PEER_LIVE);
      const liveSess = MockSignalSession.initAlice(liveKeys, noOpkBundle(rig.edge));
      rig.conn.sendInboundSignal1to1({ id: "3EB0OLD00001", from: PEER_LIVE, notify: "Khach Live", session: liveSess, protoBytes: encodeWaTextMessage("tin 1-1 sau tin kenh") });
      await pollUntil(() => scalar(rig.db, "SELECT COUNT(*) c FROM messages WHERE text_content = 'tin 1-1 sau tin kenh'") === 1, 10000, 100, "direct message after blocked newsletter");
      expect(scalar(rig.db, "SELECT COUNT(*) c FROM messages WHERE text_content = 'tin kenh schema cu'")).toBe(0);
      expect(scalar(rig.db, "SELECT COUNT(*) c FROM channel_conversations WHERE external_thread_id = ?", NL_JID)).toBe(0);

      // (b) history: kênh bị bỏ, FIXTURE vẫn đủ
      const { blob, dp } = histBlob(rig, [
        { id: NL_JID, name: "Kenh Tin", msgs: [{ id: "NLH1", ts: T_BASE + 100, text: "Ban tin kenh cu" }] },
        ...FIXTURE,
      ]);
      rig.notify(blob, dp);
      const ev = await waitHist(rig, 1);
      expect(ev.data.stage).toBe("done");
      expect(ev.data.messages).toBe(FIXTURE_MSGS);
      expect(scalar(rig.db, "SELECT COUNT(*) c FROM messages WHERE text_content = 'Ban tin kenh cu'")).toBe(0);
      expect(scalar(rig.db, "SELECT COUNT(*) c FROM messages WHERE text_content = 'Cho em xin gia si'")).toBe(1);

      // log: có dòng nl_skip chỉ với số đếm, không lộ JID/nội dung
      const log = wlog(rig);
      const lines = log.split("\n").filter((l) => l.includes("ev=nl_skip"));
      expect(lines.length).toBeGreaterThanOrEqual(1);
      for (const l of lines) expect(/ ev=nl_skip n=\d+$/.test(l)).toBe(true);
      expect(log.includes("120363555555555555")).toBe(false);
      expect(log.includes("tin kenh schema cu")).toBe(false);
      expect(log.includes("Ban tin kenh cu")).toBe(false);
      expect(rig.edge.errors).toEqual([]);
    } finally {
      await rig.stop();
    }
  }, T);
});

function worker_text(rig: Rig): string {
  return `${rig.worker.rawStdout()}\n${rig.worker.rawStderr()}`;
}
