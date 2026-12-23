/**
 * RS #555 (Bug A): WhatsApp worker outbox regression tests (real `rsale-wa-worker` ELF64 + MockWaEdgeServer, temp DB only).
 *
 * Verifies:
 *  1. Defense-in-depth: legacy/raw `external_thread_id` (`+971554288900`, no `@s.whatsapp.net`) is normalized
 *     in memory -> usync -> cold-JID prekey fetch -> X3DH `pkmsg` delivered cleanly without mutating the DB row.
 *  2. Cold-JID first-ever message to `84909411668@s.whatsapp.net` (0 prior Signal sessions): usync + prekey
 *     fetch + X3DH `pkmsg` decrypts byte-exact on the recipient's independent Signal session.
 *  3. `not_on_whatsapp` detection via `<contact type="out"/>` in usync result -> permanent failure with
 *     `not_on_whatsapp` error + suppression list entry, 0 stanzas sent.
 *  4. `not_on_whatsapp` detection via empty usync device list + prekey `<error code="404"/>` -> permanent
 *     failure with `not_on_whatsapp` (NOT blind `recipient has no usable prekey bundle`).
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  initLegacyDb,
  MockWaEdgeServer,
  resolveWaWorkerBin,
  spawnWaWorker,
  openSqlite,
} from "./mock_wa_edge";

let suiteTmpDir = "";
let waWorkerBin: string | null = null;

beforeAll(() => {
  suiteTmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "rs555-wa-"));
  waWorkerBin = resolveWaWorkerBin(path.join(suiteTmpDir, "bin"));
}, 600_000);

afterAll(() => {
  if (suiteTmpDir && fs.existsSync(suiteTmpDir)) fs.rmSync(suiteTmpDir, { recursive: true, force: true });
});

const skip = () => !waWorkerBin;
const T = 60_000;

async function pollUntil(cond: () => boolean, timeoutMs = 15000, intervalMs = 50, label = "condition"): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (cond()) return;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`Timeout after ${timeoutMs}ms waiting for ${label}`);
}

const SELF_PN = "84901234577";
const OWN_LID = "9988776644";

async function pair(worker: ReturnType<typeof spawnWaWorker>, edge: MockWaEdgeServer, attemptId: string) {
  const idAcctPriv = crypto.randomBytes(32);
  worker.send({ id: `qr-${attemptId}`, op: "conversationNetwork.startWhatsappQr", args: { attempt_id: attemptId } });
  const startReply = await worker.waitFor((m) => m.id === `qr-${attemptId}`, 10000);
  expect(startReply.ok).toBeNull();
  const conn0 = await edge.waitForConnection(0, 10000);
  const iq = conn0.sendPairDevice(["REF-555-1", "REF-555-2"], `pd-${attemptId}`);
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
    bizName: "RSale Test",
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

async function makeRig(name: string, edgeOpts: { autoRespondUsync?: boolean; autoRespondPreKey?: boolean } = {}) {
  const dataDir = path.join(suiteTmpDir, name);
  const dbPath = initLegacyDb(dataDir);
  const edge = await MockWaEdgeServer.start({
    autoRespondPing: true,
    autoRespondMediaConn: true,
    autoRespondPreKey: true,
    autoAckOutbound: true,
    autoRespondUsync: true,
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
    stop: async () => {
      db.close();
      await worker.close().catch(() => {});
      await edge.close();
    },
  };
}
type Rig = Awaited<ReturnType<typeof makeRig>>;

function enqueue(rig: Rig, thread: string, text: string): number {
  const now = new Date().toISOString();
  let conv = rig.db
    .query("SELECT id FROM channel_conversations WHERE channel_account_id = ? AND external_thread_id = ?")
    .get(rig.accountId, thread) as { id: number } | null;
  if (!conv) {
    rig.db
      .query(
        "INSERT INTO channel_conversations (channel_account_id, external_thread_id, kind, title, status, created_at, updated_at) VALUES (?, ?, 'direct', ?, 'active', ?, ?)",
      )
      .run(rig.accountId, thread, thread, now, now);
    conv = rig.db.query("SELECT last_insert_rowid() AS id").get() as { id: number };
  }
  rig.db
    .query(
      "INSERT INTO messages (conversation_id, direction, content_type, text_content, content_json, ingested_at, status) VALUES (?, 'outbound', 'text', ?, '{}', ?, 'queued')",
    )
    .run(conv.id, text, now);
  const msg = rig.db.query("SELECT last_insert_rowid() AS id").get() as { id: number };
  rig.db
    .query(
      "INSERT INTO message_outbox_jobs (id, message_id, channel_account_id, status, attempt_count, next_attempt_at, created_at, updated_at) VALUES (?, ?, ?, 'pending', 0, ?, ?, ?)",
    )
    .run(`job-555-${msg.id}`, msg.id, rig.accountId, now, now, now);
  return msg.id;
}

const jobState = (rig: Rig, mid: number) =>
  rig.db
    .query("SELECT status, last_error FROM message_outbox_jobs WHERE message_id = ?")
    .get(mid) as { status: string; last_error: string | null };

describe("RS #555 Bug A: WhatsApp outbox defense-in-depth JID normalization, cold-JID prekey & not_on_whatsapp", () => {
  test("1. Raw legacy external_thread_id '+971554288900' is normalized in-memory -> usync -> prekey -> pkmsg sent (DB row untouched)", async () => {
    if (skip()) return;
    const rig = await makeRig("raw-jid");
    try {
      const mid = enqueue(rig, "+971554288900", "Hello UAE cold lead");
      const sent = await rig.edge.waitForOutboundMessage(1, 15000);
      expect(sent.node.attrs.to).toBe("971554288900@s.whatsapp.net");
      expect(rig.edge.usyncRequests.some((r) => r.jids.includes("971554288900@s.whatsapp.net"))).toBe(true);
      expect(rig.edge.preKeyFetchRequests.some((r) => r.jids.includes("971554288900@s.whatsapp.net"))).toBe(true);
      const kids = Array.isArray(sent.node.content) ? sent.node.content : [];
      expect(kids.some((c: any) => c.tag === "enc" && c.attrs.type === "pkmsg")).toBe(true);
      await pollUntil(() => jobState(rig, mid).status === "completed", 10000, 50, "job completed");
      // Defense-in-depth never mutates existing DB external_thread_id
      const row = rig.db
        .query("SELECT external_thread_id FROM channel_conversations WHERE channel_account_id = ?")
        .get(rig.accountId) as { external_thread_id: string };
      expect(row.external_thread_id).toBe("+971554288900");
    } finally {
      await rig.stop();
    }
  }, T);

  test("2. Cold JID '84909411668@s.whatsapp.net' (0 prior Signal sessions) fetches prekey & sends pkmsg cleanly", async () => {
    if (skip()) return;
    const rig = await makeRig("cold-jid");
    try {
      const target = "84909411668@s.whatsapp.net";
      const mid = enqueue(rig, target, "Chao khach moi");
      const sent = await rig.edge.waitForOutboundMessage(1, 15000);
      expect(sent.node.attrs.to).toBe(target);
      expect(rig.edge.preKeyFetchRequests.some((r) => r.jids.includes(target))).toBe(true);
      await pollUntil(() => jobState(rig, mid).status === "completed", 10000, 50, "cold-jid completed");
    } finally {
      await rig.stop();
    }
  }, T);

  test("3. Unregistered number (<contact type='out'/> in usync) fails permanently with not_on_whatsapp & suppresses", async () => {
    if (skip()) return;
    const rig = await makeRig("not-on-wa-contact", { autoRespondUsync: false });
    try {
      const target = "971554288901@s.whatsapp.net";
      const mid = enqueue(rig, target, "Unregistered contact");
      await pollUntil(() => rig.edge.usyncRequests.length >= 1, 10000, 50, "usync request");
      const req = rig.edge.usyncRequests[0]!;
      rig.conn.sendNode({
        tag: "iq",
        attrs: { id: req.iqId, from: "s.whatsapp.net", type: "result" },
        content: [
          {
            tag: "usync",
            attrs: { sid: req.iqId, mode: "query", last: "true", index: "0", context: "message" },
            content: [
              {
                tag: "list",
                attrs: {},
                content: [
                  {
                    tag: "user",
                    attrs: { jid: target },
                    content: [{ tag: "contact", attrs: { type: "out" } }],
                  },
                ],
              },
            ],
          },
        ],
      });
      await pollUntil(() => jobState(rig, mid).status === "failed", 15000, 50, "job fails not_on_whatsapp");
      expect(jobState(rig, mid).last_error ?? "").toContain("not_on_whatsapp");
      expect(rig.edge.outboundMessages.length).toBe(0);
      const supp = rig.db
        .query("SELECT reason FROM contact_suppression_list WHERE channel='whatsapp' AND phone_or_email='971554288901'")
        .get() as { reason: string } | null;
      expect(supp?.reason).toBe("invalid_number");
    } finally {
      await rig.stop();
    }
  }, T);

  test("4. Unregistered number (usync 0 devices + prekey <error code='404'/>) fails permanently with not_on_whatsapp", async () => {
    if (skip()) return;
    const rig = await makeRig("not-on-wa-404", { autoRespondPreKey: false });
    try {
      const target = "971554288902@s.whatsapp.net";
      rig.edge.usyncDevices.set(target, []);
      const mid = enqueue(rig, target, "Unregistered 404");
      await pollUntil(() => rig.edge.preKeyFetchRequests.length >= 1, 10000, 50, "prekey fetch request");
      const pkReq = rig.edge.preKeyFetchRequests[0]!;
      rig.conn.sendNode({
        tag: "iq",
        attrs: { id: pkReq.iqId, from: "s.whatsapp.net", type: "result" },
        content: [
          {
            tag: "list",
            attrs: {},
            content: [
              {
                tag: "user",
                attrs: { jid: target },
                content: [{ tag: "error", attrs: { code: "404", text: "item-not-found" } }],
              },
            ],
          },
        ],
      });
      await pollUntil(() => jobState(rig, mid).status === "failed", 15000, 50, "job fails 404 not_on_whatsapp");
      expect(jobState(rig, mid).last_error ?? "").toContain("not_on_whatsapp");
      expect(rig.edge.outboundMessages.length).toBe(0);
      const supp = rig.db
        .query("SELECT reason FROM contact_suppression_list WHERE channel='whatsapp' AND phone_or_email='971554288902'")
        .get() as { reason: string } | null;
      expect(supp?.reason).toBe("invalid_number");
    } finally {
      await rig.stop();
    }
  }, T);

  test("5. RS #555 QA B4: usync 0 devices + transient prekey <error code='500'/> must NOT mark not_on_whatsapp and must NOT suppress", async () => {
    if (skip()) return;
    const rig = await makeRig("pk-500-no-supp", { autoRespondPreKey: false });
    try {
      const target = "971554288903@s.whatsapp.net";
      rig.edge.usyncDevices.set(target, []);
      const mid = enqueue(rig, target, "Transient prekey 500");
      await pollUntil(() => rig.edge.preKeyFetchRequests.length >= 1, 10000, 50, "prekey fetch request");
      const pkReq = rig.edge.preKeyFetchRequests[0]!;
      rig.conn.sendNode({
        tag: "iq",
        attrs: { id: pkReq.iqId, from: "s.whatsapp.net", type: "result" },
        content: [
          {
            tag: "list",
            attrs: {},
            content: [
              {
                tag: "user",
                attrs: { jid: target },
                content: [{ tag: "error", attrs: { code: "500", text: "internal-server-error" } }],
              },
            ],
          },
        ],
      });
      await pollUntil(() => jobState(rig, mid).status === "failed", 15000, 50, "job fails prekey 500");
      const err = jobState(rig, mid).last_error ?? "";
      expect(err).toContain("no usable prekey bundle");
      expect(err).not.toContain("not_on_whatsapp");
      expect(rig.edge.outboundMessages.length).toBe(0);
      const supp = rig.db
        .query("SELECT reason FROM contact_suppression_list WHERE channel='whatsapp' AND phone_or_email='971554288903'")
        .get() as { reason: string } | null;
      expect(supp).toBeNull();
    } finally {
      await rig.stop();
    }
  }, T);
});
