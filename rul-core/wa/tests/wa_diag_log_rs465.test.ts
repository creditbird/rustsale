/**
 * RS #465: wa-worker diagnostic log (<data-dir>/logs/wa-worker.log).
 *   (1) redaction: the log has stage lines (rx / dec / ingest / ack / retry / hb ...) and masked JIDs only. Neither message text, push name,
 *       message id, a full phone number / LID, the account's own number, nor any key- or blob-looking token ever reaches the file.
 *   (2) size limit: a flood of stanzas keeps the active file <= RUSTSALE_WA_LOG_MAX (clamped to >= 4 KiB), the previous file is kept as
 *       wa-worker.log.1 (<= the same limit), every line stays whole, the worker keeps ingesting afterwards.
 *   (3) failure codes: an undecryptable <enc> is logged with its stage code and a retry line; the counters line (ev=hb) adds them up.
 *
 *   RUSTSALE_WA_WORKER_BIN=/path/rsale-wa-worker bun test rul-core/wa/tests/wa_diag_log_rs465.test.ts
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
  MockSignalSession,
  MockWaEdgeServer,
  resolveWaWorkerBin,
  spawnWaWorker,
  openSqlite,
} from "./mock_wa_edge";

let suiteTmpDir = "";
let waWorkerBin: string | null = null;

beforeAll(() => {
  suiteTmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "rs465-dlog-"));
  waWorkerBin = resolveWaWorkerBin(path.join(suiteTmpDir, "bin"));
  if (!waWorkerBin) console.log("[wa_diag_log_rs465] no rsale-wa-worker binary (set RUSTSALE_WA_WORKER_BIN): skipping");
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

const SELF_PN = "84901234577";
const OWN_LID = "9988776644";
const CONTACT_PN = "84911111111";
const CONTACT_PN_JID = `${CONTACT_PN}@s.whatsapp.net`;
const CONTACT_LID = "5550001112";
const CONTACT_LID_JID = `${CONTACT_LID}@lid`;
const STRANGER_PN_JID = "84922222222@s.whatsapp.net";
const SECRET_TEXT = "NOI-DUNG-BI-MAT-465";
const SECRET_NAME = "Khach Bi Mat";

async function pair(worker: ReturnType<typeof spawnWaWorker>, edge: MockWaEdgeServer, attemptId: string) {
  const idAcctPriv = crypto.randomBytes(32);
  worker.send({ id: `qr-${attemptId}`, op: "conversationNetwork.startWhatsappQr", args: { attempt_id: attemptId } });
  const startReply = await worker.waitFor((m) => m.id === `qr-${attemptId}`, 10000);
  expect(startReply.ok).toBeNull();
  const conn0 = await edge.waitForConnection(0, 10000);
  const iq = conn0.sendPairDevice(["REF-L-1", "REF-L-2", "REF-L-3"], `pd-${attemptId}`);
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


async function makeRig(name: string, env: Record<string, string>) {
  const dataDir = path.join(suiteTmpDir, name);
  const dbPath = initLegacyDb(dataDir);
  const edge = await MockWaEdgeServer.start({
    autoRespondPing: true,
    autoRespondMediaConn: true,
    autoRespondPreKey: true,
    profilePicture: () => ({ error: 404 }),
  });
  const worker = spawnWaWorker(waWorkerBin!, dataDir, edge.workerEnv(env));
  const { conn1, accountId } = await pair(worker, edge, `p-${name}`);
  const db = openSqlite(dbPath);
  db.exec("PRAGMA busy_timeout = 5000;");
  const logFile = path.join(dataDir, "logs", "wa-worker.log");
  return {
    edge,
    worker,
    conn: conn1,
    accountId,
    db,
    logFile,
    sess: (jid: string) => MockSignalSession.initAlice(edge.getOrCreatePeerKeys(jid), noOpkBundle(edge)),
    log: () => (fs.existsSync(logFile) ? fs.readFileSync(logFile, "utf8") : ""),
    logOld: () => (fs.existsSync(`${logFile}.1`) ? fs.readFileSync(`${logFile}.1`, "utf8") : ""),
    stop: async () => {
      db.close();
      await worker.close().catch(() => {});
      await edge.close();
    },
  };
}
type Rig = Awaited<ReturnType<typeof makeRig>>;

const hasMsg = (rig: Rig, pmid: string) =>
  rig.db.query("SELECT 1 x FROM messages WHERE provider_message_id = ?1").get(pmid) !== null;

// every log line is "t=<epoch ms> ev=<word>" followed by " key=value" pairs; a value is a number, a word or a masked JID
const LINE_RE = /^t=\d{13} ev=[a-z_]+( [a-z_]+=(-?\d+|[a-z_]+|(pn|lid|g|bc|nl|x):\*\*\*[0-9*]{0,4}))*$/;
const lines = (s: string) => s.split("\n").filter((l) => l.length > 0);

function assertNoLeaks(text: string) {
  for (const bad of [
    CONTACT_PN, CONTACT_PN.slice(2), "84922222222", CONTACT_LID, SELF_PN, SELF_PN.slice(2), OWN_LID, SECRET_TEXT, SECRET_NAME, "Chu Shop", "RustSale",
    "whatsapp.net", "@lid", "@g.us", "DLOG-", "REF-L-",
  ]) {
    expect(text.includes(bad)).toBe(false);
  }
  // no key / blob looking token (base64 / hex run of 20+ chars)
  expect(/[A-Za-z0-9+\/=]{20,}/.test(text)).toBe(false);
}

describe("RS #465 wa-worker diagnostic log (wa-worker real binary, temp DB, mock edge)", () => {
  test("stage lines + masked JIDs + counters; no message text, name, id, full number, key or blob", async () => {
    if (skip()) return;
    const rig = await makeRig("redact", { RUSTSALE_WA_LOG_HB_MS: "1000" });
    try {
      rig.conn.sendInboundSignal1to1({
        id: "DLOG-1",
        from: CONTACT_PN_JID,
        notify: SECRET_NAME,
        session: rig.sess(CONTACT_PN_JID),
        protoBytes: encodeWaTextMessage(SECRET_TEXT),
      });
      await pollUntil(() => hasMsg(rig, "DLOG-1"), 15000, 50, "DLOG-1 ingested");
      rig.conn.sendInboundSignal1to1({
        id: "DLOG-2",
        from: CONTACT_LID_JID,
        notify: SECRET_NAME,
        session: rig.sess(CONTACT_LID_JID),
        protoBytes: encodeWaTextMessage(SECRET_TEXT),
        extraAttrs: { sender_pn: CONTACT_PN_JID, addressing_mode: "lid" },
      });
      await pollUntil(() => hasMsg(rig, "DLOG-2"), 15000, 50, "DLOG-2 ingested");
      // undecryptable: random ciphertext, (3) a sender without any stored session, (4) a sender whose session exists
      rig.conn.sendInboundMessage({
        id: "DLOG-3",
        from: STRANGER_PN_JID,
        protoBytes: encodeWaTextMessage(SECRET_TEXT),
        encType: "msg",
        encryptFn: () => crypto.randomBytes(80),
      });
      rig.conn.sendInboundMessage({
        id: "DLOG-4",
        from: CONTACT_PN_JID,
        protoBytes: encodeWaTextMessage(SECRET_TEXT),
        encType: "msg",
        encryptFn: () => crypto.randomBytes(80),
      });
      // the heartbeat shows the counters of everything above
      await pollUntil(() => /ev=hb .*dec_ok=2 dec_fail=2 ingest_ok=2 ingest_err=0 retry=2/.test(rig.log()), 20000, 100, "heartbeat counters");
      const log = rig.log();
      const ls = lines(log);
      for (const l of ls) expect(LINE_RE.test(l)).toBe(true);
      expect(ls.some((l) => / ev=log_start /.test(l))).toBe(true);
      expect(ls.some((l) => / ev=online acc=\d+$/.test(l))).toBe(true);
      expect(ls.some((l) => / ev=rx tag=message n=\d+$/.test(l))).toBe(true);
      expect(ls.some((l) => / ev=rx tag=iq n=\d+$/.test(l))).toBe(true);
      // the decrypt lines carry only the masked sender: the last 4 digits of the number, never the whole number
      expect(ls.some((l) => / ev=dec from=pn:\*\*\*1111 grp=0 peer=0 mine=0 encs=1 ok=1 fail=0 kind=0$/.test(l))).toBe(true);
      expect(ls.some((l) => / ev=dec from=lid:\*\*\*1112 grp=0 peer=0 mine=0 encs=1 ok=1 fail=0 kind=0$/.test(l))).toBe(true);
      expect(ls.filter((l) => / ev=ingest kind=0 rc=0$/.test(l)).length).toBe(2);
      expect(ls.filter((l) => / ev=ack rc=0$/.test(l)).length).toBeGreaterThanOrEqual(2);
      // failure stages: no stored session for a plain "msg" -> ecode 11; a stored session that cannot decrypt it -> ecode 12; both get a retry receipt
      expect(ls.some((l) => / ev=dec from=pn:\*\*\*2222 grp=0 peer=0 mine=0 encs=1 ok=0 fail=1 kind=-1 ecode=11 edet=\d+ etype=2$/.test(l))).toBe(true);
      expect(ls.some((l) => / ev=dec from=pn:\*\*\*1111 grp=0 peer=0 mine=0 encs=1 ok=0 fail=1 kind=-1 ecode=12 edet=\d+ etype=2$/.test(l))).toBe(true);
      expect(ls.filter((l) => / ev=retry rc=0$/.test(l)).length).toBe(2);
      assertNoLeaks(log);
      // owner-only file
      expect(fs.statSync(rig.logFile).mode & 0o777).toBe(0o600);
      // stdout events of the worker are unchanged by the log (no diagnostic line leaks into the NDJSON channel)
      for (const m of rig.worker.allLines()) expect(String(m.event ?? "").startsWith("wa-diag")).toBe(false);
    } finally {
      await rig.stop();
    }
  }, T);

  test("size limit: flood keeps the file <= the limit (clamped to 4 KiB), rotates to .1, lines stay whole, worker keeps ingesting", async () => {
    if (skip()) return;
    // RUSTSALE_WA_LOG_MAX=1 is below the floor -> clamped to 4096
    const rig = await makeRig("limit", { RUSTSALE_WA_LOG_MAX: "1", RUSTSALE_WA_LOG_HB_MS: "1000" });
    const LIMIT = 4096;
    try {
      for (let i = 0; i < 150; i++) {
        rig.conn.sendInboundMessage({
          id: `DLOG-F${i}`,
          from: CONTACT_PN_JID,
          protoBytes: encodeWaTextMessage(SECRET_TEXT),
          encType: "msg",
          encryptFn: () => crypto.randomBytes(80),
        });
      }
      await pollUntil(() => fs.existsSync(`${rig.logFile}.1`), 30000, 100, "rotation to wa-worker.log.1");
      // the worker still ingests real messages after the flood
      rig.conn.sendInboundSignal1to1({
        id: "DLOG-OK",
        from: CONTACT_PN_JID,
        session: rig.sess(CONTACT_PN_JID),
        protoBytes: encodeWaTextMessage(SECRET_TEXT),
      });
      await pollUntil(() => hasMsg(rig, "DLOG-OK"), 30000, 100, "message after the flood ingested");
      // let the remaining flood drain, then check the bounds on both files
      await pollUntil(() => / ev=ingest kind=0 rc=0$/m.test(rig.log()) || / ev=ingest kind=0 rc=0$/m.test(rig.logOld()), 30000, 100, "ingest line");
      for (let k = 0; k < 5; k++) {
        expect(fs.statSync(rig.logFile).size).toBeLessThanOrEqual(LIMIT);
        expect(fs.statSync(`${rig.logFile}.1`).size).toBeLessThanOrEqual(LIMIT);
        await new Promise((r) => setTimeout(r, 200));
      }
      expect(fs.statSync(rig.logFile).size).toBeGreaterThan(0);
      expect(fs.statSync(`${rig.logFile}.1`).size).toBeGreaterThan(LIMIT / 2);
      for (const f of [rig.log(), rig.logOld()]) {
        expect(f.length === 0 || f.endsWith("\n")).toBe(true);
        for (const l of lines(f)) expect(LINE_RE.test(l)).toBe(true);
        assertNoLeaks(f);
      }
      // nothing but the two files in logs/ (no unbounded rotation chain)
      const names = fs.readdirSync(path.dirname(rig.logFile)).filter((n) => n.startsWith("wa-worker.log")).sort();
      expect(names).toEqual(["wa-worker.log", "wa-worker.log.1"]);
    } finally {
      await rig.stop();
    }
  }, 120_000);
});
