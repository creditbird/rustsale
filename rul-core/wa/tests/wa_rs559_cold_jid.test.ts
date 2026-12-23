/**
 * RS #559 (Bug 1): WhatsApp cold-JID prekey & PII-safe outbox diagnostics regression tests
 * (real `rsale-wa-worker` ELF64 + MockWaEdgeServer, temp DB only).
 *
 * Verifies:
 *  1. Prekey <user jid="digits:0@s.whatsapp.net"> matches stored bare JID and delivers pkmsg cleanly.
 *  2. Nested <keys> wrapper + 33-byte 0x05-prefixed Curve25519 keys + missing optional <key> + .0:0 JID delivers pkmsg cleanly.
 *  3. Cold PN with usync <lid val="...@lid"/> automatically falls back to @lid prekey when PN prekey returns <error code="406"/>.
 *  4. Batch-wide prekey <iq type="error"><error code="406"/></iq> with own device batched automatically retries recipient-only (solo=1) & succeeds.
 *  5. IQ-level 404 on solo batch -> not_on_whatsapp + suppression; per-user 406 -> OE_PKE (not suppressed); wa-worker.log logs ev=ob_usync/ob_pk/ob_pke with 0 PII.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  generateSignalPeerKeys,
  initLegacyDb,
  MockWaEdgeServer,
  resolveWaWorkerBin,
  spawnWaWorker,
  type WaNode,
  openSqlite,
} from "./mock_wa_edge";

let suiteTmpDir = "";
let waWorkerBin: string | null = null;

beforeAll(() => {
  suiteTmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "rs559-wa-"));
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

const SELF_PN = "84901234588";
const OWN_LID = "9988776655";

function u32be(v: number): Buffer {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(v >>> 0, 0);
  return b;
}

function u24be(v: number): Buffer {
  return Buffer.from([(v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff]);
}

async function pair(worker: ReturnType<typeof spawnWaWorker>, edge: MockWaEdgeServer, attemptId: string) {
  const idAcctPriv = crypto.randomBytes(32);
  worker.send({ id: `qr-${attemptId}`, op: "conversationNetwork.startWhatsappQr", args: { attempt_id: attemptId } });
  const startReply = await worker.waitFor((m) => m.id === `qr-${attemptId}`, 10000);
  expect(startReply.ok).toBeNull();
  const conn0 = await edge.waitForConnection(0, 10000);
  const iq = conn0.sendPairDevice(["REF-559-1", "REF-559-2"], `pd-${attemptId}`);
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
    bizName: "RSale 559 Test",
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
    dataDir,
    edge,
    worker,
    conn: conn1,
    accountId,
    db,
    logPath: path.join(dataDir, "logs", "wa-worker.log"),
    stop: async () => {
      db.close();
      await worker.close().catch(() => {});
      await edge.close();
    },
  };
}
type Rig = Awaited<ReturnType<typeof makeRig>>;

function enqueue(rig: Rig, thread: string, text: string, kind: "direct" | "group" = "direct"): number {
  const now = new Date().toISOString();
  let conv = rig.db
    .query("SELECT id FROM channel_conversations WHERE channel_account_id = ? AND external_thread_id = ?")
    .get(rig.accountId, thread) as { id: number } | null;
  if (!conv) {
    rig.db
      .query(
        "INSERT INTO channel_conversations (channel_account_id, external_thread_id, kind, title, status, created_at, updated_at) VALUES (?, ?, ?, ?, 'active', ?, ?)",
      )
      .run(rig.accountId, thread, kind, thread, now, now);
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
    .run(`job-559-${msg.id}`, msg.id, rig.accountId, now, now, now);
  return msg.id;
}

const jobState = (rig: Rig, mid: number) =>
  rig.db
    .query("SELECT status, last_error FROM message_outbox_jobs WHERE message_id = ?")
    .get(mid) as { status: string; last_error: string | null };

function readLog(rig: Rig): string {
  return fs.existsSync(rig.logPath) ? fs.readFileSync(rig.logPath, "utf8") : "";
}

function buildUserBundleNode(
  jid: string,
  opts: { nestedKeys?: boolean; djbPrefix?: boolean; omitOpk?: boolean } = {},
): WaNode {
  const k = generateSignalPeerKeys(jid);
  const idBytes = opts.djbPrefix ? Buffer.concat([Buffer.from([0x05]), k.identityPub]) : k.identityPub;
  const skBytes = opts.djbPrefix ? Buffer.concat([Buffer.from([0x05]), k.signedPreKeyPub]) : k.signedPreKeyPub;
  const opkBytes = opts.djbPrefix ? Buffer.concat([Buffer.from([0x05]), k.oneTimePreKeyPub]) : k.oneTimePreKeyPub;
  const keyChildren: WaNode[] = [
    { tag: "identity", attrs: {}, content: idBytes },
    {
      tag: "skey",
      attrs: {},
      content: [
        { tag: "id", attrs: {}, content: u24be(k.signedPreKeyId) },
        { tag: "value", attrs: {}, content: skBytes },
        { tag: "signature", attrs: {}, content: k.signedPreKeySig },
      ],
    },
  ];
  if (!opts.omitOpk) {
    keyChildren.push({
      tag: "key",
      attrs: {},
      content: [
        { tag: "id", attrs: {}, content: u24be(k.oneTimePreKeyId) },
        { tag: "value", attrs: {}, content: opkBytes },
      ],
    });
  }
  const userChildren: WaNode[] = [
    { tag: "registration", attrs: {}, content: u32be(k.registrationId) },
    ...(opts.nestedKeys ? [{ tag: "keys", attrs: {}, content: keyChildren }] : keyChildren),
  ];
  return { tag: "user", attrs: { jid }, content: userChildren };
}

describe("RS #559 Bug 1: WhatsApp cold-JID prekey matching, bundle shapes, solo/LID retry & 0-PII diagnostics", () => {
  test("1. Prekey response <user jid='digits:0@s.whatsapp.net'> matches bare JID & delivers pkmsg cleanly (0-PII logs)", async () => {
    if (skip()) return;
    const rig = await makeRig("colon-zero", { autoRespondPreKey: false });
    try {
      const target = "971554288910@s.whatsapp.net";
      const secretText = "RS559_SECRET_BODY_COLON_ZERO";
      const mid = enqueue(rig, target, secretText);
      await pollUntil(() => rig.edge.preKeyFetchRequests.length >= 1, 10000, 50, "prekey fetch");
      const pkReq = rig.edge.preKeyFetchRequests[0]!;
      rig.conn.sendNode({
        tag: "iq",
        attrs: { id: pkReq.iqId, from: "s.whatsapp.net", type: "result" },
        content: [
          {
            tag: "list",
            attrs: {},
            content: [buildUserBundleNode("971554288910:0@s.whatsapp.net")],
          },
        ],
      });
      const sent = await rig.edge.waitForOutboundMessage(1, 15000);
      expect(sent.node.attrs.to).toBe(target);
      await pollUntil(() => jobState(rig, mid).status === "completed", 10000, 50, "job completed");
      const log = readLog(rig);
      expect(log).toContain("ev=ob_usync");
      expect(log).toContain("ev=ob_pk");
      expect(log).toContain("ok=1");
      expect(log).toContain("miss=0");
      expect(log).not.toContain("971554288910");
      expect(log).not.toContain(secretText);
    } finally {
      await rig.stop();
    }
  }, T);

  test("2. Nested <keys> wrapper + 33-byte 0x05 keys + missing optional <key> + .0:0 JID delivers pkmsg cleanly", async () => {
    if (skip()) return;
    const rig = await makeRig("nested-keys", { autoRespondPreKey: false });
    try {
      const target = "971554288911@s.whatsapp.net";
      const mid = enqueue(rig, target, "Nested keys & 0x05 prefix test");
      await pollUntil(() => rig.edge.preKeyFetchRequests.length >= 1, 10000, 50, "prekey fetch");
      const pkReq = rig.edge.preKeyFetchRequests[0]!;
      rig.conn.sendNode({
        tag: "iq",
        attrs: { id: pkReq.iqId, from: "s.whatsapp.net", type: "result" },
        content: [
          {
            tag: "list",
            attrs: {},
            content: [
              buildUserBundleNode("971554288911.0:0@s.whatsapp.net", {
                nestedKeys: true,
                djbPrefix: true,
                omitOpk: true,
              }),
            ],
          },
        ],
      });
      const sent = await rig.edge.waitForOutboundMessage(1, 15000);
      expect(sent.node.attrs.to).toBe(target);
      await pollUntil(() => jobState(rig, mid).status === "completed", 10000, 50, "nested-keys completed");
    } finally {
      await rig.stop();
    }
  }, T);

  test("3. Cold PN with usync <lid val='...@lid'/> falls back to @lid prekey when PN prekey returns 406", async () => {
    if (skip()) return;
    const rig = await makeRig("lid-fallback", { autoRespondUsync: false, autoRespondPreKey: false });
    try {
      const target = "971554288912@s.whatsapp.net";
      const targetLid = "1000000559012@lid";
      const mid = enqueue(rig, target, "LID fallback message");
      await pollUntil(() => rig.edge.usyncRequests.length >= 1, 10000, 50, "usync req");
      const usReq = rig.edge.usyncRequests[0]!;
      rig.conn.sendNode({
        tag: "iq",
        attrs: { id: usReq.iqId, from: "s.whatsapp.net", type: "result" },
        content: [
          {
            tag: "usync",
            attrs: { sid: usReq.iqId, mode: "query", last: "true", index: "0", context: "message" },
            content: [
              {
                tag: "list",
                attrs: {},
                content: [
                  {
                    tag: "user",
                    attrs: { jid: target },
                    content: [
                      { tag: "lid", attrs: { val: targetLid } },
                      {
                        tag: "devices",
                        attrs: {},
                        content: [{ tag: "device-list", attrs: {}, content: [{ tag: "device", attrs: { id: "0" } }] }],
                      },
                    ],
                  },
                ],
              },
            ],
          },
        ],
      });
      await pollUntil(() => rig.edge.preKeyFetchRequests.length >= 1, 10000, 50, "PN prekey req");
      const pk1 = rig.edge.preKeyFetchRequests[0]!;
      expect(pk1.jids).toContain(target);
      rig.conn.sendNode({
        tag: "iq",
        attrs: { id: pk1.iqId, from: "s.whatsapp.net", type: "result" },
        content: [
          {
            tag: "list",
            attrs: {},
            content: [{ tag: "user", attrs: { jid: target }, content: [{ tag: "error", attrs: { code: "406" } }] }],
          },
        ],
      });
      await pollUntil(() => rig.edge.preKeyFetchRequests.length >= 2, 10000, 50, "LID prekey retry");
      const pk2 = rig.edge.preKeyFetchRequests[1]!;
      expect(pk2.jids).toEqual([targetLid]);
      rig.conn.sendNode({
        tag: "iq",
        attrs: { id: pk2.iqId, from: "s.whatsapp.net", type: "result" },
        content: [
          {
            tag: "list",
            attrs: {},
            content: [buildUserBundleNode("1000000559012:0@lid")],
          },
        ],
      });
      const sent = await rig.edge.waitForOutboundMessage(1, 15000);
      expect(sent.node.attrs.to).toBe(targetLid);
      await pollUntil(() => jobState(rig, mid).status === "completed", 10000, 50, "LID fallback completed");
      const log = readLog(rig);
      expect(log).toContain("lid=1");
      expect(log).toContain("lid_try=1");
      expect(log).not.toContain("971554288912");
      expect(log).not.toContain("1000000559012");
    } finally {
      await rig.stop();
    }
  }, T);

  test("4. Batch-wide prekey <iq type='error' code='406'/> with own device batched retries recipient-only (solo=1) & succeeds", async () => {
    if (skip()) return;
    const rig = await makeRig("solo-retry", { autoRespondPreKey: false });
    try {
      const target = "971554288913@s.whatsapp.net";
      rig.edge.usyncDevices.set(target, [0]);
      rig.edge.usyncDevices.set(`${SELF_PN}@s.whatsapp.net`, [0]);
      const mid = enqueue(rig, target, "Solo retry on batch 406");
      await pollUntil(() => rig.edge.preKeyFetchRequests.length >= 1, 10000, 50, "initial batched prekey req");
      const pk1 = rig.edge.preKeyFetchRequests[0]!;
      expect(pk1.jids.length).toBe(2);
      rig.conn.sendNode({
        tag: "iq",
        attrs: { id: pk1.iqId, from: "s.whatsapp.net", type: "error" },
        content: [{ tag: "error", attrs: { code: "406", text: "not-acceptable" } }],
      });
      await pollUntil(() => rig.edge.preKeyFetchRequests.length >= 2, 10000, 50, "recipient-only solo retry");
      const pk2 = rig.edge.preKeyFetchRequests[1]!;
      expect(pk2.jids).toEqual([target]);
      rig.conn.sendNode({
        tag: "iq",
        attrs: { id: pk2.iqId, from: "s.whatsapp.net", type: "result" },
        content: [{ tag: "list", attrs: {}, content: [buildUserBundleNode(target)] }],
      });
      const sent = await rig.edge.waitForOutboundMessage(1, 15000);
      expect(sent.node.attrs.to).toBe(target);
      await pollUntil(() => jobState(rig, mid).status === "completed", 10000, 50, "solo retry completed");
      const log = readLog(rig);
      expect(log).toContain("iq_err=406");
      expect(log).toContain("solo=1");
      expect(log).not.toContain("971554288913");
    } finally {
      await rig.stop();
    }
  }, T);

  test("5. Solo IQ 404 -> not_on_whatsapp + suppress; per-user 406 -> OE_PKE (no suppress) with PII-safe ev=ob_pke log", async () => {
    if (skip()) return;
    const rig = await makeRig("diag-pke", { autoRespondPreKey: false });
    try {
      const target404 = "971554288914@s.whatsapp.net";
      rig.edge.usyncDevices.set(`${SELF_PN}@s.whatsapp.net`, []);
      rig.edge.usyncDevices.set(target404, []);
      const mid1 = enqueue(rig, target404, "RS559_SECRET_404");
      await pollUntil(() => rig.edge.preKeyFetchRequests.length >= 1, 10000, 50, "pk req 404");
      const pk1 = rig.edge.preKeyFetchRequests[0]!;
      expect(pk1.jids).toEqual([target404]);
      rig.conn.sendNode({
        tag: "iq",
        attrs: { id: pk1.iqId, from: "s.whatsapp.net", type: "error" },
        content: [{ tag: "error", attrs: { code: "404", text: "item-not-found" } }],
      });
      await pollUntil(() => jobState(rig, mid1).status === "failed", 15000, 50, "job1 failed 404");
      expect(jobState(rig, mid1).last_error ?? "").toContain("not_on_whatsapp");
      const supp1 = rig.db
        .query("SELECT reason FROM contact_suppression_list WHERE channel='whatsapp' AND phone_or_email='971554288914'")
        .get() as { reason: string } | null;
      expect(supp1?.reason).toBe("invalid_number");

      const target406 = "971554288915@s.whatsapp.net";
      rig.edge.usyncDevices.set(target406, [0]);
      const mid2 = enqueue(rig, target406, "RS559_SECRET_406");
      await pollUntil(() => rig.edge.preKeyFetchRequests.length >= 2, 10000, 50, "pk req 406");
      const pk2 = rig.edge.preKeyFetchRequests[1]!;
      rig.conn.sendNode({
        tag: "iq",
        attrs: { id: pk2.iqId, from: "s.whatsapp.net", type: "result" },
        content: [
          {
            tag: "list",
            attrs: {},
            content: [{ tag: "user", attrs: { jid: target406 }, content: [{ tag: "error", attrs: { code: "406" } }] }],
          },
        ],
      });
      await pollUntil(() => jobState(rig, mid2).status === "failed", 15000, 50, "job2 failed 406");
      const err2 = jobState(rig, mid2).last_error ?? "";
      expect(err2).toContain("no usable prekey bundle");
      expect(err2).not.toContain("not_on_whatsapp");
      const supp2 = rig.db
        .query("SELECT reason FROM contact_suppression_list WHERE channel='whatsapp' AND phone_or_email='971554288915'")
        .get() as { reason: string } | null;
      expect(supp2).toBeNull();

      const log = readLog(rig);
      expect(log).toContain("ev=ob_pke");
      expect(log).toContain("pk_404=1");
      expect(log).toContain("uerr=406");
      expect(log).toContain("why_code=1");
      expect(log).not.toContain("971554288914");
      expect(log).not.toContain("971554288915");
      expect(log).not.toContain("RS559_SECRET_404");
      expect(log).not.toContain("RS559_SECRET_406");
    } finally {
      await rig.stop();
    }
  }, T);

  test("6. RS #559 QA B1: cached MD_CEXP msg #1 + msg #2 on PN chat where usync returns @lid both align outer <message to='...@lid'>", async () => {
    if (skip()) return;
    const rig = await makeRig("b1-cache-usync-lid", { autoRespondUsync: false, autoRespondPreKey: false });
    try {
      const targetPn = "971554288916@s.whatsapp.net";
      const targetLid = "1000000559016@lid";
      const targetLidDev2 = "1000000559016:2@lid";
      const mid1 = enqueue(rig, targetPn, "B1 cached usync-lid msg #1");
      await pollUntil(() => rig.edge.usyncRequests.length >= 1, 10000, 50, "usync req #1");
      const us1 = rig.edge.usyncRequests[0]!;
      rig.conn.sendNode({
        tag: "iq",
        attrs: { id: us1.iqId, from: "s.whatsapp.net", type: "result" },
        content: [
          {
            tag: "usync",
            attrs: { sid: us1.iqId, mode: "query", last: "true", index: "0", context: "message" },
            content: [
              {
                tag: "list",
                attrs: {},
                content: [
                  {
                    tag: "user",
                    attrs: { jid: targetLid, pn_jid: targetPn },
                    content: [
                      {
                        tag: "devices",
                        attrs: {},
                        content: [
                          {
                            tag: "device-list",
                            attrs: {},
                            content: [
                              { tag: "device", attrs: { id: "0" } },
                              { tag: "device", attrs: { id: "2" } },
                            ],
                          },
                        ],
                      },
                    ],
                  },
                ],
              },
            ],
          },
        ],
      });
      await pollUntil(() => rig.edge.preKeyFetchRequests.length >= 1, 10000, 50, "pk req #1");
      const pk1 = rig.edge.preKeyFetchRequests[0]!;
      expect(pk1.jids.sort()).toEqual([targetLid, targetLidDev2].sort());
      rig.conn.sendNode({
        tag: "iq",
        attrs: { id: pk1.iqId, from: "s.whatsapp.net", type: "result" },
        content: [
          {
            tag: "list",
            attrs: {},
            content: [buildUserBundleNode(targetLid), buildUserBundleNode(targetLidDev2)],
          },
        ],
      });
      const sent1 = await rig.edge.waitForOutboundMessage(1, 15000);
      expect(sent1.node.attrs.to).toBe(targetLid);
      await pollUntil(() => jobState(rig, mid1).status === "completed", 10000, 50, "msg #1 completed");

      // Msg #2 inside 120s MD_CEXP cache window: 0 new usync, 0 new prekey, STILL aligns outer <message to> to bare @lid!
      const mid2 = enqueue(rig, targetPn, "B1 cached usync-lid msg #2");
      const sent2 = await rig.edge.waitForOutboundMessage(2, 15000);
      expect(sent2.node.attrs.to).toBe(targetLid);
      await pollUntil(() => jobState(rig, mid2).status === "completed", 10000, 50, "msg #2 completed");
      expect(rig.edge.usyncRequests.length).toBe(1);
      expect(rig.edge.preKeyFetchRequests.length).toBe(1);
    } finally {
      await rig.stop();
    }
  }, T);

  test("7. RS #559 QA B1+N1: via_lid=1 prekey rewrite strips :dev from <lid val>, clears MD_CEXP, and keeps msg #1 + msg #2 aligned to bare @lid", async () => {
    if (skip()) return;
    const rig = await makeRig("b1-via-lid-msg2", { autoRespondUsync: false, autoRespondPreKey: false });
    try {
      const targetPn = "971554288917@s.whatsapp.net";
      const targetLid = "1000000559017@lid";
      const respondUsync = (iqId: string) =>
        rig.conn.sendNode({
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
                  content: [
                    {
                      tag: "user",
                      attrs: { jid: targetPn },
                      content: [
                        // N1: :3 device suffix on <lid val> must be stripped to bare @lid
                        { tag: "lid", attrs: { val: "1000000559017:3@lid" } },
                        {
                          tag: "devices",
                          attrs: {},
                          content: [{ tag: "device-list", attrs: {}, content: [{ tag: "device", attrs: { id: "0" } }] }],
                        },
                      ],
                    },
                  ],
                },
              ],
            },
          ],
        });

      const mid1 = enqueue(rig, targetPn, "B1 via_lid msg #1");
      await pollUntil(() => rig.edge.usyncRequests.length >= 1, 10000, 50, "via_lid usync #1");
      respondUsync(rig.edge.usyncRequests[0]!.iqId);
      await pollUntil(() => rig.edge.preKeyFetchRequests.length >= 1, 10000, 50, "via_lid pk #1");
      rig.conn.sendNode({
        tag: "iq",
        attrs: { id: rig.edge.preKeyFetchRequests[0]!.iqId, from: "s.whatsapp.net", type: "result" },
        content: [{ tag: "list", attrs: {}, content: [buildUserBundleNode(targetLid)] }],
      });
      const sent1 = await rig.edge.waitForOutboundMessage(1, 15000);
      expect(sent1.node.attrs.to).toBe(targetLid);
      await pollUntil(() => jobState(rig, mid1).status === "completed", 10000, 50, "via_lid msg #1 completed");

      // Msg #2 immediately after: MD_CEXP was cleared by via_lid, runs fresh usync+pk and still sends to bare @lid
      const mid2 = enqueue(rig, targetPn, "B1 via_lid msg #2");
      await pollUntil(() => rig.edge.usyncRequests.length >= 2, 10000, 50, "via_lid usync #2");
      respondUsync(rig.edge.usyncRequests[1]!.iqId);
      await pollUntil(() => rig.edge.preKeyFetchRequests.length >= 2, 10000, 50, "via_lid pk #2");
      rig.conn.sendNode({
        tag: "iq",
        attrs: { id: rig.edge.preKeyFetchRequests[1]!.iqId, from: "s.whatsapp.net", type: "result" },
        content: [{ tag: "list", attrs: {}, content: [buildUserBundleNode(targetLid)] }],
      });
      const sent2 = await rig.edge.waitForOutboundMessage(2, 15000);
      expect(sent2.node.attrs.to).toBe(targetLid);
      await pollUntil(() => jobState(rig, mid2).status === "completed", 10000, 50, "via_lid msg #2 completed");
    } finally {
      await rig.stop();
    }
  }, T);

  test("8. RS #559 QA B2: group send with 2 members carrying <lid val> does not overwrite MD_DEV[0] & delivers SKDM to both members", async () => {
    if (skip()) return;
    const rig = await makeRig("b2-group-lid", { autoRespondUsync: false, autoRespondPreKey: false });
    try {
      const grp = "120363559001@g.us";
      const memA = "84901110001@s.whatsapp.net";
      const memB = "84901110002@s.whatsapp.net";
      const lidA = "1000000559901@lid";
      const lidB = "1000000559902@lid";
      rig.edge.groupParticipants.set(grp, [memA, memB]);
      const mid = enqueue(rig, grp, "B2 group send with lid tags", "group");
      await pollUntil(() => rig.edge.groupRequests.length >= 1, 10000, 50, "group metadata req");
      const gm = rig.edge.groupRequests[0]!;
      rig.conn.sendGroupResult(gm.iqId, grp, [memA, memB]);
      await pollUntil(() => rig.edge.usyncRequests.length >= 1, 10000, 50, "group usync req");
      const us = rig.edge.usyncRequests[0]!;
      rig.conn.sendNode({
        tag: "iq",
        attrs: { id: us.iqId, from: "s.whatsapp.net", type: "result" },
        content: [
          {
            tag: "usync",
            attrs: { sid: us.iqId, mode: "query", last: "true", index: "0", context: "message" },
            content: [
              {
                tag: "list",
                attrs: {},
                content: [
                  {
                    tag: "user",
                    attrs: { jid: memA },
                    content: [
                      { tag: "lid", attrs: { val: lidA } },
                      {
                        tag: "devices",
                        attrs: {},
                        content: [{ tag: "device-list", attrs: {}, content: [{ tag: "device", attrs: { id: "0" } }] }],
                      },
                    ],
                  },
                  {
                    tag: "user",
                    attrs: { jid: memB },
                    content: [
                      { tag: "lid", attrs: { val: lidB } },
                      {
                        tag: "devices",
                        attrs: {},
                        content: [{ tag: "device-list", attrs: {}, content: [{ tag: "device", attrs: { id: "0" } }] }],
                      },
                    ],
                  },
                ],
              },
            ],
          },
        ],
      });
      await pollUntil(() => rig.edge.preKeyFetchRequests.length >= 1, 10000, 50, "group prekey req");
      const pk = rig.edge.preKeyFetchRequests[0]!;
      expect(pk.jids.sort()).toEqual([memA, memB].sort());
      // Place lidB FIRST in <list> before memA/memB: without B2's grp==0 guard, lidB would overwrite MD_DEV[0] (memA)!
      rig.conn.sendNode({
        tag: "iq",
        attrs: { id: pk.iqId, from: "s.whatsapp.net", type: "result" },
        content: [
          {
            tag: "list",
            attrs: {},
            content: [
              buildUserBundleNode(lidB),
              buildUserBundleNode(memA),
              buildUserBundleNode(memB),
            ],
          },
        ],
      });
      const sent = await rig.edge.waitForOutboundMessage(1, 15000);
      expect(sent.node.attrs.to).toBe(grp);
      const children = Array.isArray(sent.node.content) ? sent.node.content : [];
      const parts = children.find((c: any) => c.tag === "participants") as any;
      expect(parts).toBeDefined();
      const toJids = (Array.isArray(parts.content) ? parts.content : [])
        .filter((c: any) => c.tag === "to")
        .map((c: any) => c.attrs.jid)
        .sort();
      expect(toJids).toEqual([memA, memB].sort());
      expect(children.some((c: any) => c.tag === "enc" && c.attrs.type === "skmsg")).toBe(true);
      await pollUntil(() => jobState(rig, mid).status === "completed", 10000, 50, "group msg completed");
    } finally {
      await rig.stop();
    }
  }, T);
});
