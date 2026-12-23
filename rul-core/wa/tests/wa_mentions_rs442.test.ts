/**
 * RS #442 (Track A, WhatsApp): `contextInfo.mentionedJid` -> `message_mentions` + `conversation-message-delta.message.mentions`.
 *
 * `rsale-wa-worker` (real Rul) against `mock_wa_edge.ts` (real Noise / Signal / SenderKey / binary protocol), temp DB only.
 *   (1) live 1:1 extended text: UTF-16 pos/len (emoji before the mention), repeated mention, whole-word match (a longer number is not a
 *       mention), unknown number -> identity_id NULL, @lid jid resolved through whatsapp_lid_pn_mappings, delta carries `mentions`
 *   (2) live group (SenderKey) text and an image caption with mentions
 *   (3) HistorySync (inline zlib) messages with mentionedJid -> rows (no live delta); a message without mentions -> 0 rows, `mentions: []`
 *   (4) robustness: hostile jids (quotes, huge user part, not in the text) never break the ingest and write no row
 *
 *   RUSTSALE_WA_WORKER_BIN=/path/rsale-wa-worker bun test rul-core/wa/tests/wa_mentions_rs442.test.ts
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
  encodeWaExtendedTextMessage,
  encodeWaImageMessage,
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
  suiteTmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "rs442-wa-"));
  waWorkerBin = resolveWaWorkerBin(path.join(suiteTmpDir, "bin"));
  if (!waWorkerBin) console.log("[wa_mentions_rs442] no rsale-wa-worker binary (set RUSTSALE_WA_WORKER_BIN): skipping");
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
const PEER_A_PN = "84911111111";
const PEER_A = `${PEER_A_PN}@s.whatsapp.net`;
const PEER_B_PN = "84922222222";
const PEER_B = `${PEER_B_PN}@s.whatsapp.net`;
const GROUP = "120363000000000442@g.us";
const T_BASE = Math.floor(Date.now() / 1000) - 3600;

interface HMsg {
  id: string;
  fromMe?: boolean;
  participant?: string;
  ts: number;
  text: string;
  mentionedJids?: string[];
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
  const body = m.mentionedJids ? encodeWaExtendedTextMessage(m.text, { mentionedJids: m.mentionedJids }) : encodeWaTextMessage(m.text);
  return Buffer.concat([
    pbBytes(1, key),
    pbBytes(2, body),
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
// harness

interface Rig {
  dbPath: string;
  edge: MockWaEdgeServer;
  worker: ReturnType<typeof spawnWaWorker>;
  accountId: number;
  conn: Awaited<ReturnType<typeof pair>>["conn1"];
  ownSess: MockSignalSession;
  db: Database;
  msgSeq: number;
  history: (hs: Buffer) => void;
  peerSession: (jid: string) => MockSignalSession;
  /** live 1:1 extended text with contextInfo.mentionedJid */
  liveMention: (from: string, sess: MockSignalSession, id: string, text: string, jids: string[], notify?: string) => void;
  deltaOf: (pmid: string) => Promise<any>;
  stop: () => Promise<void>;
}

async function makeRig(name: string): Promise<Rig> {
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
  const ownKeys = edge.getOrCreatePeerKeys(OWN_JID);
  const ownSess = MockSignalSession.initAlice(ownKeys, noOpkBundle(edge));
  const db = openSqlite(dbPath);
  db.exec("PRAGMA busy_timeout = 5000;");
  const rig: Rig = {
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
    peerSession: (jid) => MockSignalSession.initAlice(edge.getOrCreatePeerKeys(jid), noOpkBundle(edge)),
    liveMention: (from, sess, id, text, jids, notify) =>
      conn1.sendInboundSignal1to1({
        id,
        from,
        session: sess,
        protoBytes: encodeWaExtendedTextMessage(text, { mentionedJids: jids }),
        ...(notify ? { notify } : {}),
      }),
    deltaOf: (pmid) =>
      worker.waitFor((m) => m.event === "conversation-message-delta" && m.data?.message?.providerMessageId === pmid, 15000),
    stop: async () => {
      db.close();
      await worker.close().catch(() => {});
      await edge.close();
    },
  };
  return rig;
}

function rows(db: Database, pmid: string): Array<{ pos: number; len: number; ext: string | null; ident: number | null; disp: string }> {
  return db
    .query(
      `SELECT mm.start_utf16 pos, mm.length_utf16 len, mm.external_id ext, mm.identity_id ident, mm.display_text disp
       FROM message_mentions mm JOIN messages m ON m.id = mm.message_id WHERE m.provider_message_id = ?1 ORDER BY mm.start_utf16, mm.length_utf16`,
    )
    .all(pmid) as any[];
}
/** every UTF-16 offset of `token` in `text` (JS strings are UTF-16: the oracle for the worker's pos/len) */
function occurrences(text: string, token: string): number[] {
  const out: number[] = [];
  for (let i = text.indexOf(token); i >= 0; i = text.indexOf(token, i + 1)) out.push(i);
  return out;
}
const identId = (db: Database, ext: string): number | null =>
  (db.query("SELECT id FROM channel_identities WHERE channel = 'whatsapp' AND external_id = ?1").get(ext) as { id: number } | null)?.id ?? null;

describe("RS #442 WhatsApp: mentionedJid -> message_mentions + delta.mentions (wa-worker real binary, temp DB)", () => {
  test("live 1:1: UTF-16 pos/len, repeated + whole-word, unknown number, @lid via mapping, delta mentions, none -> []", async () => {
    if (skip()) return;
    const rig = await makeRig("live");
    try {
      const sa = rig.peerSession(PEER_A);
      // an @lid contact that maps to a known phone identity
      const t = new Date().toISOString();
      rig.db.query("INSERT INTO whatsapp_lid_pn_mappings (lid, phone_e164, created_at, updated_at) VALUES ('5550001112', '+84955555555', ?1, ?1)").run(new Date().toISOString());
      rig.db.query(
        `INSERT INTO channel_identities (channel, channel_account_id, identity_namespace, external_id, normalized_address, display_name, created_at, updated_at)
         VALUES ('whatsapp', ?1, 'phone', '84955555555', '84955555555', 'Chi Lan', ?2, ?2)`,
      ).run(rig.accountId, t);

      const text = `Chào 😀 @${PEER_A_PN} nhờ @84944444444 xem, @${PEER_A_PN} ơi, đừng nhầm @849111111119 và @5550001112!`;
      rig.liveMention(PEER_A, sa, "M442-1", text, [PEER_A, "84944444444@s.whatsapp.net", `5550001112@lid`], "Anh A");
      const d = await rig.deltaOf("M442-1");
      const rs = rows(rig.db, "M442-1");
      const expA = occurrences(text, `@${PEER_A_PN}`).filter((p) => !/\d/.test(text[p + 1 + PEER_A_PN.length] ?? ""));
      const exp44 = occurrences(text, "@84944444444");
      const expLid = occurrences(text, "@5550001112");
      expect(expA.length).toBe(2); // the oracle itself: the "@849111111119" lookalike is excluded
      const aId = identId(rig.db, PEER_A_PN)!;
      expect(aId).toBeGreaterThan(0);
      expect(rs).toEqual(
        [
          ...expA.map((p) => ({ pos: p, len: 1 + PEER_A_PN.length, ext: PEER_A_PN, ident: aId, disp: `@${PEER_A_PN}` })),
          ...exp44.map((p) => ({ pos: p, len: 12, ext: "84944444444", ident: null, disp: "@84944444444" })),
          ...expLid.map((p) => ({ pos: p, len: 11, ext: "84955555555", ident: identId(rig.db, "84955555555"), disp: "@5550001112" })),
        ].sort((x, y) => x.pos - y.pos),
      );
      // the emoji is 2 UTF-16 units: the first mention starts after "Chào 😀 " (8 units), not 7
      expect(rs[0]!.pos).toBe(text.indexOf(`@${PEER_A_PN}`));
      expect(rs[0]!.pos).toBe(8);

      const ms = d.data.message.mentions as any[];
      expect(ms.length).toBe(rs.length);
      expect(ms.map((m) => [m.pos, m.len])).toEqual(rs.map((r) => [r.pos, r.len]));
      expect(ms[0]).toMatchObject({ identityId: aId, externalId: PEER_A_PN, targetIdentityId: aId, targetExternalId: PEER_A_PN, isAll: false });
      expect(ms[0].displayName).toBe("Anh A");
      expect(ms.find((m) => m.externalId === "84944444444")).toMatchObject({ identityId: null, isAll: false });
      expect(ms.find((m) => m.externalId === "84955555555")).toMatchObject({ displayName: "Chi Lan", isAll: false });
      // a durable copy of the same payload exists in conversation_deltas
      const stored = JSON.parse(
        (rig.db.query("SELECT payload_json p FROM conversation_deltas d JOIN messages m ON m.id = d.message_id WHERE m.provider_message_id = 'M442-1'").get() as any).p,
      );
      expect(stored.message.mentions.length).toBe(rs.length);

      // plain message: no rows, `mentions: []`
      rig.conn.sendInboundSignal1to1({ id: "M442-2", from: PEER_A, session: sa, protoBytes: encodeWaTextMessage("khong tag ai @84911111111") });
      const d2 = await rig.deltaOf("M442-2");
      expect(d2.data.message.mentions).toEqual([]);
      expect(rows(rig.db, "M442-2")).toEqual([]);

      // extended text with contextInfo but no mentionedJid: still none
      rig.conn.sendInboundSignal1to1({ id: "M442-3", from: PEER_A, session: sa, protoBytes: encodeWaExtendedTextMessage("tra loi @84911111111", { stanzaId: "M442-1", participant: PEER_A }) });
      const d3 = await rig.deltaOf("M442-3");
      expect(d3.data.message.mentions).toEqual([]);

      // re-delivery of M442-1 (same id): never duplicates a row
      rig.liveMention(PEER_A, sa, "M442-1", text, [PEER_A, "84944444444@s.whatsapp.net", `5550001112@lid`]);
      await sleep(1500);
      expect(rows(rig.db, "M442-1").length).toBe(rs.length);
      expect(rig.db.query("SELECT COUNT(*) c FROM message_mentions").get()).toEqual({ c: rs.length });
    } finally {
      await rig.stop();
    }
  }, T);

  test("live group (SenderKey) text + image caption carry mentions; hostile jids write nothing and never break the ingest", async () => {
    if (skip()) return;
    const rig = await makeRig("group");
    try {
      const sa = rig.peerSession(PEER_A);
      const group = new MockSenderKeyGroup(GROUP, 0x442442);
      const text = `@${PEER_A_PN} và @${PEER_B_PN} họp 9h`;
      rig.conn.sendInboundGroupWithSkdm({
        id: "G442-1",
        groupJid: GROUP,
        participant: PEER_A,
        notify: "Anh A",
        peerSession: sa,
        group,
        protoBytes: encodeWaExtendedTextMessage(text, { mentionedJids: [PEER_A, PEER_B] }),
      });
      const d = await rig.deltaOf("G442-1");
      expect(rows(rig.db, "G442-1")).toEqual([
        { pos: 0, len: 12, ext: PEER_A_PN, ident: identId(rig.db, PEER_A_PN), disp: `@${PEER_A_PN}` },
        { pos: text.indexOf(`@${PEER_B_PN}`), len: 12, ext: PEER_B_PN, ident: null, disp: `@${PEER_B_PN}` },
      ]);
      expect(d.data.message.mentions.map((m: any) => [m.pos, m.len, m.externalId])).toEqual([
        [0, 12, PEER_A_PN],
        [text.indexOf(`@${PEER_B_PN}`), 12, PEER_B_PN],
      ]);

      // image caption with mentions (contextInfo lives inside the image message)
      const cap = `Xem @${PEER_B_PN} nhé`;
      rig.conn.sendInboundGroupWithSkdm({
        id: "G442-2",
        groupJid: GROUP,
        participant: PEER_A,
        notify: "Anh A",
        group,
        includeSkdm: false,
        type: "media",
        protoBytes: encodeWaImageMessage({
          url: "https://mmg.whatsapp.net/v/t62/x.enc",
          mimetype: "image/jpeg",
          caption: cap,
          directPath: "/v/t62/x.enc",
          fileLength: 1234,
          fileSha256: crypto.randomBytes(32),
          fileEncSha256: crypto.randomBytes(32),
          mediaKey: crypto.randomBytes(32),
          contextInfo: { mentionedJids: [PEER_B] },
        }),
      });
      const d2 = await rig.deltaOf("G442-2");
      expect(d2.data.message.textContent).toBe(cap);
      expect(rows(rig.db, "G442-2").map((r) => [r.pos, r.len, r.ext])).toEqual([[cap.indexOf(`@${PEER_B_PN}`), 12, PEER_B_PN]]);
      expect(d2.data.message.mentions.length).toBe(1);

      // hostile / useless jids: quote + SQL, absurd user part, a number that is not in the text, device suffix, non-digit user
      const evil = [
        `84'); DROP TABLE messages;--@s.whatsapp.net`,
        `${"9".repeat(40)}@s.whatsapp.net`,
        "84970000000@s.whatsapp.net", // valid but absent from the text
        `${PEER_B_PN}:7@s.whatsapp.net`, // device suffix: still the user PEER_B
        "abc@s.whatsapp.net",
        '"}]@s.whatsapp.net',
      ];
      const t3 = `chi @${PEER_B_PN} thoi, @84'); khong phai`;
      rig.conn.sendInboundGroupWithSkdm({
        id: "G442-3",
        groupJid: GROUP,
        participant: PEER_A,
        group,
        includeSkdm: false,
        protoBytes: encodeWaExtendedTextMessage(t3, { mentionedJids: evil }),
      });
      const d3 = await rig.deltaOf("G442-3");
      expect(rows(rig.db, "G442-3").map((r) => [r.pos, r.len, r.ext])).toEqual([[4, 12, PEER_B_PN]]);
      expect(d3.data.message.mentions.length).toBe(1);
      expect(rig.db.query("SELECT COUNT(*) c FROM messages").get()).toEqual({ c: 3 });
    } finally {
      await rig.stop();
    }
  }, T);

  test("HistorySync: mentions written (no live delta); message without mentions -> 0 rows; unresolved identity -> NULL", async () => {
    if (skip()) return;
    const rig = await makeRig("hist");
    try {
      const text = `😀😀 @${PEER_B_PN} xem giúp @${PEER_A_PN}`;
      const conv: HConv = {
        id: PEER_B,
        name: "Khach B",
        msgs: [
          { id: "H442-1", ts: T_BASE + 1, text, mentionedJids: [PEER_B, PEER_A] },
          { id: "H442-2", ts: T_BASE + 2, text: `thuong @${PEER_B_PN}` },
          { id: "H442-3", fromMe: true, ts: T_BASE + 3, text: `toi tag @${PEER_B_PN}`, mentionedJids: [PEER_B] },
        ],
      };
      const deltasBefore = rig.worker.eventsByName("conversation-message-delta").length;
      rig.history(pbHistorySync([conv], [[PEER_B, "Khach B"]]));
      await pollUntil(() => rig.worker.eventsByName("conversation-invalidated").some((m) => m.data?.reason === "history_sync"), 20000, 50, "history_sync event");
      expect(rows(rig.db, "H442-1").map((r) => [r.pos, r.len, r.ext, r.disp])).toEqual([
        [text.indexOf(`@${PEER_B_PN}`), 12, PEER_B_PN, `@${PEER_B_PN}`],
        [text.indexOf(`@${PEER_A_PN}`), 12, PEER_A_PN, `@${PEER_A_PN}`],
      ]);
      expect(rows(rig.db, "H442-1")[0]!.pos).toBe(5); // two emoji = 4 UTF-16 units + space
      expect(rows(rig.db, "H442-2")).toEqual([]);
      expect(rows(rig.db, "H442-3").map((r) => [r.pos, r.len, r.ext])).toEqual([[8, 12, PEER_B_PN]]);
      // PEER_A never wrote in this chat: no identity -> identity_id NULL; PEER_B's identity exists after the history ingest
      expect(rows(rig.db, "H442-1")[1]!.ident).toBeNull();
      expect(rig.worker.eventsByName("conversation-message-delta").length).toBe(deltasBefore);
    } finally {
      await rig.stop();
    }
  }, T);
});
