/**
 * RS #465: WhatsApp group list sync (`w:g2` `<participating/>`), group-change notifications (`w:gp2`) and the safety nets around them.
 *
 * Before this change the worker never asked the server which groups the account is in: a group got its title only from a
 * HistorySync conversation that carried at least one message, so a live-only account showed every group as "WhatsApp Group".
 * whatsapp-rust (`features/groups.rs::get_participating`, wacore `iq/groups.rs::build_participating_iq`) sends
 *   <iq type="get" xmlns="w:g2" to="g.us"><participating>[<participants/>][<description/>]</participating></iq>
 * and reads `<groups><group id subject>[<participant jid/>..]</group>..</groups>`.
 *
 *   RUSTSALE_WA_WORKER_BIN=/path/rsale-wa-worker bun test rul-core/wa/tests/wa_groups_sync_rs465.test.ts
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
  suiteTmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "rs465-wagrp-"));
  waWorkerBin = resolveWaWorkerBin(path.join(suiteTmpDir, "bin"));
  if (!waWorkerBin) console.log("[wa_groups_sync_rs465] no rsale-wa-worker binary (set RUSTSALE_WA_WORKER_BIN): skipping");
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
const OWN_LID = "9988776644";
const G1 = "120363000000000001@g.us";
const G2 = "120363000000000002@g.us";
const G3 = "120363000000000003@g.us";
const MEMBER_A = "84911111111@s.whatsapp.net";
const MEMBER_B = "84922222222@s.whatsapp.net";
const MEMBER_LID = "5550001112@lid";

async function pair(worker: ReturnType<typeof spawnWaWorker>, edge: MockWaEdgeServer, attemptId: string) {
  const idAcctPriv = crypto.randomBytes(32);
  worker.send({ id: `qr-${attemptId}`, op: "conversationNetwork.startWhatsappQr", args: { attempt_id: attemptId } });
  const startReply = await worker.waitFor((m) => m.id === `qr-${attemptId}`, 10000);
  expect(startReply.ok).toBeNull();
  const conn0 = await edge.waitForConnection(0, 10000);
  const iq = conn0.sendPairDevice(["REF-G-1", "REF-G-2", "REF-G-3"], `pd-${attemptId}`);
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

interface RigOpts {
  groups?: Array<{ jid: string; subject: string; participants?: string[] }>;
  reply?: "ok" | "error" | "ignore" | "drop";
  env?: Record<string, string>;
  compress?: boolean;
  rich?: boolean;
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
  if (o.reply) edge.participatingReply = o.reply;
  if (o.compress) edge.participatingCompress = true;
  if (o.rich) edge.participatingRich = true;
  const worker = spawnWaWorker(
    waWorkerBin!,
    dataDir,
    edge.workerEnv({ RUSTSALE_WA_GROUPS_WARMUP_MS: "300", RUSTSALE_WA_GROUPS_GAP_MS: "1000", ...(o.env ?? {}) }),
  );
  const { conn1, accountId } = await pair(worker, edge, `p-${name}`);
  const db = openSqlite(dbPath);
  db.exec("PRAGMA busy_timeout = 5000;");
  return {
    edge,
    worker,
    conn: conn1,
    accountId,
    db,
    dataDir,
    sess: (jid: string) => MockSignalSession.initAlice(edge.getOrCreatePeerKeys(jid), noOpkBundle(edge)),
    stop: async () => {
      db.close();
      await worker.close().catch(() => {});
      await edge.close();
    },
  };
}
type Rig = Awaited<ReturnType<typeof makeRig>>;

const conv = (db: Database, jid: string) =>
  db.query("SELECT id, title, kind, last_message_at lm FROM channel_conversations WHERE external_thread_id = ?1").get(jid) as
    | { id: number; title: string | null; kind: string; lm: string | null }
    | null;
const waitTitle = (rig: Rig, jid: string, title: string, ms = 15000) =>
  pollUntil(() => conv(rig.db, jid)?.title === title, ms, 50, `title of ${jid} = ${title}`);
const dlog = (rig: Rig) => {
  const f = path.join(rig.dataDir, "logs", "wa-worker.log");
  return fs.existsSync(f) ? fs.readFileSync(f, "utf8") : "";
};

describe("RS #465 WhatsApp group list sync (wa-worker real binary, temp DB)", () => {
  test("after login the worker asks `participating` once and stores EVERY group with its real subject (0 messages needed)", async () => {
    if (skip()) return;
    const rig = await makeRig("list", {
      groups: [
        { jid: G1, subject: "Nhom Khach Si" },
        { jid: G2, subject: "Chợ Đầu Mối 🛒" },
        { jid: G3, subject: "Khách 'sỉ'; DROP TABLE messages;--" },
      ],
    });
    try {
      await pollUntil(() => rig.edge.participatingRequests.length >= 1, 15000, 50, "participating IQ");
      await waitTitle(rig, G1, "Nhom Khach Si");
      await waitTitle(rig, G2, "Chợ Đầu Mối 🛒");
      await waitTitle(rig, G3, "Khách 'sỉ'; DROP TABLE messages;--");
      for (const g of [G1, G2, G3]) {
        const c = conv(rig.db, g)!;
        expect(c.kind).toBe("group");
      }
      const n = rig.db.query("SELECT COUNT(*) c FROM messages").get() as { c: number };
      expect(n.c).toBe(0);
      // the request goes to the group server and is the LIGHT variant (the 64 KiB frame cap of the worker: no member lists / descriptions)
      const rq = rig.edge.participatingRequests[0]!;
      expect(rq.to).toBe("g.us");
      expect(rq.participants).toBe(false);
      expect(rq.description).toBe(false);
      // one request per connection while nothing asks for a refresh
      await sleep(2500);
      expect(rig.edge.participatingRequests.length).toBe(1);
      // the diagnostic log carries the outcome (counters only, no JID / subject)
      const lg = dlog(rig);
      expect(/ ev=gs_list ok=1 n=3 /.test(lg)).toBe(true);
      expect(lg.includes("Nhom Khach Si")).toBe(false);
    } finally {
      await rig.stop();
    }
  }, T);

  test("a group that only exists as 'WhatsApp Group' (live message first) is renamed, a real title is never downgraded", async () => {
    if (skip()) return;
    const rig = await makeRig("rename", { groups: [] });
    try {
      // the first (warm-up) list is empty: the edge does not know the group yet
      await pollUntil(() => rig.edge.participatingRequests.length >= 1, 15000, 50, "first participating IQ");
      const group = new MockSenderKeyGroup(G1, 0x465001);
      rig.conn.sendInboundGroupWithSkdm({
        id: "G465-1",
        groupJid: G1,
        participant: MEMBER_A,
        notify: "Anh A",
        peerSession: rig.sess(MEMBER_A),
        group,
        protoBytes: encodeWaTextMessage("hang ve chua"),
      });
      await pollUntil(() => conv(rig.db, G1) !== null, 15000, 50, "group conversation");
      expect(conv(rig.db, G1)!.title).toBe("WhatsApp Group");
      // the edge learns the group only now: the first (warm-up) list is empty, the message hint asks again after the gap
      rig.edge.participatingGroups.push({ jid: G1, subject: "Nhom Khach Si" });
      await waitTitle(rig, G1, "Nhom Khach Si", 20000);
      expect(rig.edge.participatingRequests.length).toBeGreaterThanOrEqual(2);
      // the message is still there and still in that conversation
      const m = rig.db.query("SELECT COUNT(*) c FROM messages WHERE provider_message_id = 'G465-1'").get() as { c: number };
      expect(m.c).toBe(1);
      // an empty / generic answer later never wipes the real title
      rig.edge.participatingGroups.length = 0;
      rig.edge.participatingGroups.push({ jid: G1, subject: "" });
      const before = rig.edge.participatingRequests.length;
      rig.conn.sendNode({
        tag: "notification",
        attrs: { id: "N465-9", from: G1, type: "w:gp2", participant: MEMBER_A, t: "1700000900" },
        content: [{ tag: "promote", attrs: {}, content: [{ tag: "participant", attrs: { jid: MEMBER_B } }] }],
      });
      await pollUntil(() => rig.edge.participatingRequests.length > before, 15000, 50, "list asked again after a w:gp2 change");
      await sleep(300);
      expect(conv(rig.db, G1)!.title).toBe("Nhom Khach Si");
    } finally {
      await rig.stop();
    }
  }, T);

  test("RUSTSALE_WA_GROUPS_FULL=1 asks for members too and stores them as participants (LID members need a phone number)", async () => {
    if (skip()) return;
    const rig = await makeRig("full", {
      groups: [{ jid: G1, subject: "Nhom Co Thanh Vien", participants: [MEMBER_A, MEMBER_B, MEMBER_LID] }],
      env: { RUSTSALE_WA_GROUPS_FULL: "1" },
    });
    try {
      await waitTitle(rig, G1, "Nhom Co Thanh Vien");
      const rq = rig.edge.participatingRequests[0]!;
      expect(rq.participants).toBe(true);
      await pollUntil(
        () =>
          (rig.db
            .query(
              `SELECT COUNT(*) c FROM conversation_participants cp JOIN channel_conversations c ON c.id = cp.conversation_id WHERE c.external_thread_id = ?1`,
            )
            .get(G1) as { c: number }).c === 2,
        15000,
        50,
        "2 participants",
      );
      const ids = rig.db
        .query(`SELECT external_id e FROM channel_identities WHERE channel_account_id = ?1 ORDER BY e`)
        .all(rig.accountId) as Array<{ e: string }>;
      expect(ids.map((x) => x.e)).toEqual(["84911111111", "84922222222"]);
    } finally {
      await rig.stop();
    }
  }, T);

  test("an IQ error (406) is survived: no rows, worker alive, later messages still ingested, log has code + Vietnamese sentence", async () => {
    if (skip()) return;
    const rig = await makeRig("err", { groups: [{ jid: G1, subject: "Khong Duoc" }], reply: "error" });
    try {
      await pollUntil(() => rig.edge.participatingRequests.length >= 1, 15000, 50, "participating IQ");
      await pollUntil(() => / ev=gs_err /.test(dlog(rig)), 15000, 50, "gs_err log line");
      const lg = dlog(rig);
      expect(/ ev=gs_err code=GS-E406 /.test(lg)).toBe(true);
      expect(lg.includes("Không lấy được danh sách nhóm")).toBe(true);
      expect(conv(rig.db, G1)).toBeNull();
      const group = new MockSenderKeyGroup(G2, 0x465002);
      rig.conn.sendInboundGroupWithSkdm({
        id: "G465-2",
        groupJid: G2,
        participant: MEMBER_A,
        notify: "Anh A",
        peerSession: rig.sess(MEMBER_A),
        group,
        protoBytes: encodeWaTextMessage("van nhan duoc tin"),
      });
      await pollUntil(() => conv(rig.db, G2) !== null, 15000, 50, "live message after the error");
    } finally {
      await rig.stop();
    }
  }, T);

  test("the link dropping while the list is in flight twice (oversize frame) stops the asking: never an endless reconnect loop", async () => {
    if (skip()) return;
    const rig = await makeRig("drop", { groups: [{ jid: G1, subject: "Qua Lon" }], reply: "drop" });
    try {
      await pollUntil(() => rig.edge.participatingRequests.length >= 2, 40000, 100, "second participating IQ after reconnect");
      // third connection: the worker must NOT ask again
      await pollUntil(() => rig.edge.connections.length >= 3, 40000, 100, "third connection");
      await sleep(3000);
      expect(rig.edge.participatingRequests.length).toBe(2);
      expect(/ ev=gs_err code=GS-E503 /.test(dlog(rig))).toBe(true);
    } finally {
      await rig.stop();
    }
  }, 120_000);

  test("<notification type=w:gp2><subject> renames a group (and creates it when it is not stored yet); other w:gp2 children are only acked", async () => {
    if (skip()) return;
    const rig = await makeRig("gp2", { groups: [], env: { RUSTSALE_WA_GROUPS_WARMUP_MS: "600000" } });
    try {
      rig.conn.sendNode({
        tag: "notification",
        attrs: { id: "N465-1", from: G1, type: "w:gp2", participant: MEMBER_A, t: "1700000100" },
        content: [{ tag: "subject", attrs: { subject: "Ten Moi Cua Nhom", s_o: MEMBER_A, s_t: "1700000100" } }],
      });
      await waitTitle(rig, G1, "Ten Moi Cua Nhom");
      expect(conv(rig.db, G1)!.kind).toBe("group");
      rig.conn.sendNode({
        tag: "notification",
        attrs: { id: "N465-2", from: G1, type: "w:gp2", participant: MEMBER_A, t: "1700000200" },
        content: [{ tag: "subject", attrs: { subject: "Ten Lan Hai", s_o: MEMBER_A, s_t: "1700000200" } }],
      });
      await waitTitle(rig, G1, "Ten Lan Hai");
      // a w:gp2 notification without a subject (e.g. promote) changes nothing and never breaks the loop
      rig.conn.sendNode({
        tag: "notification",
        attrs: { id: "N465-3", from: G1, type: "w:gp2", participant: MEMBER_A, t: "1700000300" },
        content: [{ tag: "promote", attrs: {}, content: [{ tag: "participant", attrs: { jid: MEMBER_B } }] }],
      });
      // the acks of all three notifications reach the edge (class="notification")
      const want = new Set(["N465-1", "N465-2", "N465-3"]);
      const deadline = Date.now() + 15000;
      while (want.size > 0 && Date.now() < deadline) {
        const n = await rig.conn.nextNode(Math.max(200, deadline - Date.now())).catch(() => null);
        if (n && n.tag === "ack" && n.attrs.class === "notification") want.delete(String(n.attrs.id));
      }
      expect([...want]).toEqual([]);
      expect(conv(rig.db, G1)!.title).toBe("Ten Lan Hai");
    } finally {
      await rig.stop();
    }
  }, T);
});

// ---------------------------------------------------------------------------------------------------------------------------------
// RS #465 round 2 (QA block on PR #477): a REAL oversize `participating` answer (no stream:error stand-in). The worker used to decode every
// stanza into a 64 KiB tape and to close the link on any decode error, so >~300 groups saved nothing and the retry loop dropped the link again.
// Now: Noise frame buffer 2 MiB, inflate 2 MiB, tape 4 MiB; a frame beyond that is dropped, the link kept, and logged as GS-E413.
// ---------------------------------------------------------------------------------------------------------------------------------
const gjid = (i: number) => `1203630${String(i).padStart(11, "0")}@g.us`;
const manyGroups = (n: number, subj: (i: number) => string = (i) => `Nhom so ${i} - Khach si Ha Noi`) =>
  Array.from({ length: n }, (_, i) => ({ jid: gjid(i + 1), subject: subj(i + 1) }));
const countGroups = (db: Database) => (db.query("SELECT COUNT(*) c FROM channel_conversations WHERE kind = 'group'").get() as { c: number }).c;

describe("RS #465 round 2: oversize `participating` answers (real frames), B1/B2/N1/N2/N3", () => {
  for (const compress of [false, true]) {
    test(`B1 ~40 KB answer (520 minimal groups, decodes to a tape far above the old 64 KiB${compress ? ", zlib" : ""}): all groups saved, link kept`, async () => {
      if (skip()) return;
      const rig = await makeRig(`b1-40-${compress ? "z" : "p"}`, { groups: manyGroups(520), rich: false, compress });
      try {
        await pollUntil(() => countGroups(rig.db) >= 520, 30000, 100, "520 groups saved");
        const sent = rig.edge.participatingSent[0]!;
        // the Noise payload the worker had to take in is bigger than the old 64 KiB tape allowed once decoded (tape ~ 2x binary)
        expect(sent.rawBytes).toBeGreaterThan(36_000);
        expect(sent.rawBytes).toBeLessThan(48_000);
        expect(rig.edge.participatingRequests.length).toBe(1);
        expect(rig.edge.connections.length).toBe(2); // pairing connection + the one login reconnect: the answer never cost a reconnect
        expect(/ ev=gs_list ok=1 n=520 /.test(dlog(rig))).toBe(true);
      } finally {
        await rig.stop();
      }
    }, 120_000);

    test(`B1 ~500 KB answer (1000 groups with the whatsapp-rust fields${compress ? ", zlib" : ""}): all 1000 groups saved, link kept`, async () => {
      if (skip()) return;
      const rig = await makeRig(`b1-500-${compress ? "z" : "p"}`, { groups: manyGroups(1000), rich: true, compress });
      try {
        await pollUntil(() => countGroups(rig.db) >= 1000, 60000, 200, "1000 groups saved");
        const sent = rig.edge.participatingSent[0]!;
        expect(sent.rawBytes).toBeGreaterThan(450_000);
        expect(sent.rawBytes).toBeLessThan(700_000);
        expect(rig.edge.participatingRequests.length).toBe(1);
        expect(rig.edge.connections.length).toBe(2);
        expect(/ ev=gs_list ok=1 n=1000 /.test(dlog(rig))).toBe(true);
        expect(/ ev=frame_drop /.test(dlog(rig))).toBe(false);
      } finally {
        await rig.stop();
      }
    }, 150_000);
  }

  for (const [label, compress, n] of [
    ["decoded size over the 2 MiB inflate cap (zlib bomb: small on the wire)", true, 9000],
    ["wire size over the 2 MiB Noise frame cap (uncompressed)", false, 9000],
  ] as const) {
    test(`B1/N3 over-cap answer, ${label}: dropped ONCE with GS-E413 + Vietnamese sentence, link kept, no repeated disconnect, worker still ingests`, async () => {
      if (skip()) return;
      const rig = await makeRig(`b1-cap-${compress ? "z" : "p"}`, { groups: manyGroups(n), rich: true, compress });
      try {
        await pollUntil(() => / ev=gs_err code=GS-E413 /.test(dlog(rig)), 60000, 200, "GS-E413 log line");
        const sent = rig.edge.participatingSent[0]!;
        if (compress) expect(sent.rawBytes).toBeGreaterThan(2 * 1024 * 1024);
        else expect(sent.wireBytes).toBeGreaterThan(2 * 1024 * 1024);
        const lg = dlog(rig);
        expect(lg.includes("Danh sách nhóm WhatsApp trả về quá lớn")).toBe(true);
        expect(/ ev=frame_drop code=WS-E413 /.test(lg)).toBe(true);
        // wait well beyond the gap (1 s) and the guard: the worker neither re-asks nor reconnects
        await sleep(4000);
        expect(rig.edge.participatingRequests.length).toBe(1);
        expect(rig.edge.connections.length).toBe(2);
        expect(countGroups(rig.db)).toBe(0);
        // the link is alive: a live group message is still ingested
        const group = new MockSenderKeyGroup(G2, 0x465003);
        rig.conn.sendInboundGroupWithSkdm({
          id: "G465-413",
          groupJid: G2,
          participant: MEMBER_A,
          notify: "Anh A",
          peerSession: rig.sess(MEMBER_A),
          group,
          protoBytes: encodeWaTextMessage("van song sau goi qua lon"),
        });
        await pollUntil(() => conv(rig.db, G2) !== null, 15000, 50, "live message after the dropped frame");
      } finally {
        await rig.stop();
      }
    }, 180_000);
  }

  test("B2: with GROUPS_FULL=1 the first full query lost turns members off until restart; a light success never turns them back on", async () => {
    if (skip()) return;
    const rig = await makeRig("b2", {
      groups: [{ jid: G1, subject: "Nhom B2", participants: [MEMBER_A] }],
      reply: "drop",
      env: { RUSTSALE_WA_GROUPS_FULL: "1" },
    });
    try {
      await pollUntil(() => rig.edge.participatingRequests.length >= 1, 20000, 50, "first (full) query");
      expect(rig.edge.participatingRequests[0]!.participants).toBe(true);
      rig.edge.participatingReply = "ok"; // the next answers are fine
      await pollUntil(() => rig.edge.participatingRequests.length >= 2, 40000, 100, "second query after the reconnect");
      await waitTitle(rig, G1, "Nhom B2", 20000);
      expect(rig.edge.participatingRequests[1]!.participants).toBe(false); // light
      // a light success must not re-arm the full query: hint again (w:gp2 change) and look at the next request
      const before = rig.edge.participatingRequests.length;
      rig.conn.sendNode({ tag: "notification", attrs: { id: "N465-B2", from: G1, type: "w:gp2", participant: MEMBER_A, t: "1700000900" }, content: [{ tag: "promote", attrs: {}, content: [{ tag: "participant", attrs: { jid: MEMBER_B } }] }] });
      // the worker reconnected after the drop: the live connection is the latest one
      const live = rig.edge.connections[rig.edge.connections.length - 1]!;
      live.sendNode({ tag: "notification", attrs: { id: "N465-B2b", from: G1, type: "w:gp2", participant: MEMBER_A, t: "1700000901" }, content: [{ tag: "promote", attrs: {}, content: [{ tag: "participant", attrs: { jid: MEMBER_B } }] }] });
      await pollUntil(() => rig.edge.participatingRequests.length > before, 20000, 100, "third query after the hint");
      for (const r of rig.edge.participatingRequests.slice(1)) expect(r.participants).toBe(false);
    } finally {
      await rig.stop();
    }
  }, 120_000);

  test("N1: a subject of 300 bytes (100 accented capitals) is stored; N2: only ids ending in @g.us are stored as groups", async () => {
    if (skip()) return;
    const long = "Ẫ".repeat(100); // 100 characters, 300 bytes of UTF-8
    const rig = await makeRig("n1n2", {
      groups: [
        { jid: G1, subject: long },
        { jid: "84901234999@s.whatsapp.net", subject: "Khong phai nhom" },
        { jid: "120363999999999999@newsletter", subject: "Kenh khong luu nhu nhom" },
        { jid: G2, subject: "Nhom Hop Le" },
      ],
    });
    try {
      await waitTitle(rig, G2, "Nhom Hop Le");
      await waitTitle(rig, G1, long);
      expect(conv(rig.db, "84901234999@s.whatsapp.net")).toBeNull();
      expect(conv(rig.db, "120363999999999999@newsletter")).toBeNull();
      expect(countGroups(rig.db)).toBe(2);
    } finally {
      await rig.stop();
    }
  }, T);
});
