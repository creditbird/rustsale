/**
 * RS #465: WhatsApp group list sync (`w:g2` `<participating/>`), group-change notifications (`w:gp2`) and the safety nets around them.
 *
 * Before this change the worker never asked the server which groups the account is in: a group got its title only from a
 * HistorySync conversation that carried at least one message, so a live-only account showed every group as "WhatsApp Group".
 * whatsapp-rust (`features/groups.rs::get_participating`, wacore `iq/groups.rs::build_participating_iq`) sends
 *   <iq type="get" xmlns="w:g2" to="g.us"><participating>[<participants/>][<description/>]</participating></iq>
 * and reads `<groups><group id subject>[<participant jid/>..]</group>..</groups>`.
 *
 *   RUSTSALE_WA_WORKER_BIN=/path/rustsale-wa-worker bun test rul-core/wa/tests/wa_groups_sync_rs465.test.ts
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
} from "./mock_wa_edge";

let suiteTmpDir = "";
let waWorkerBin: string | null = null;

beforeAll(() => {
  suiteTmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "rs465-wagrp-"));
  waWorkerBin = resolveWaWorkerBin(path.join(suiteTmpDir, "bin"));
  if (!waWorkerBin) console.log("[wa_groups_sync_rs465] no rustsale-wa-worker binary (set RUSTSALE_WA_WORKER_BIN): skipping");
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
  const worker = spawnWaWorker(
    waWorkerBin!,
    dataDir,
    edge.workerEnv({ RUSTSALE_WA_GROUPS_WARMUP_MS: "300", RUSTSALE_WA_GROUPS_GAP_MS: "1000", ...(o.env ?? {}) }),
  );
  const { conn1, accountId } = await pair(worker, edge, `p-${name}`);
  const db = new Database(dbPath);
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
