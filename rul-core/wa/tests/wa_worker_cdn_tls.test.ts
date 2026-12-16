// RS #385 M4a: outbound Media CDN upload over HTTPS (TLS via the linked tls.rul) + DNS hostname resolution.
// Drives the real `rustsale-wa-worker` against the loopback MockWaEdgeServer (WSS) and a loopback HTTPS CDN (Bun.serve + tls).
//   RUSTSALE_WA_WORKER_BIN=/path/to/rustsale-wa-worker bun test rul-core/wa/tests/wa_worker_cdn_tls.test.ts
// Requires ./mock_wa_edge (Elsu's protocol-suite helper). New test file only: the contract / protocol suites are untouched.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import {
  encodeWaTextMessage,
  initLegacyDb,
  MockSignalSession,
  MockWaEdgeServer,
  resolveWaWorkerBin,
  SAMPLE_JPEG_BYTES,
  spawnWaWorker,
} from "./mock_wa_edge";

let suiteTmpDir = "";
let waWorkerBin: string | null = null;

async function pollUntil(cond: () => boolean, timeoutMs = 10000, intervalMs = 50, label = "condition"): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (cond()) return;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`Timeout after ${timeoutMs}ms waiting for ${label}`);
}

function fdCount(pid: number): number {
  return fs.readdirSync(`/proc/${pid}/fd`).length;
}

function makeCert(dir: string, name: string): { cert: string; key: string } {
  const cert = path.join(dir, `${name}.crt`);
  const key = path.join(dir, `${name}.key`);
  const r = spawnSync(
    "openssl",
    [
      "req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-days", "1",
      "-keyout", key, "-out", cert, "-subj", "/CN=localhost",
      "-addext", "subjectAltName=DNS:localhost,DNS:127.0.0.1,IP:127.0.0.1",
    ],
    { encoding: "utf8" },
  );
  if (r.status !== 0) throw new Error(`openssl failed: ${r.stderr}`);
  return { cert, key };
}

interface CdnUpload {
  method: string;
  path: string;
  query: string;
  host: string | null;
  origin: string | null;
  contentLength: number;
  bytes: Buffer;
}

function startHttpsCdn(certFile: string, keyFile: string, hostname = "127.0.0.1") {
  const uploads: CdnUpload[] = [];
  const server = Bun.serve({
    port: 0,
    hostname,
    tls: { cert: Bun.file(certFile), key: Bun.file(keyFile) },
    async fetch(req) {
      const u = new URL(req.url);
      if (req.method !== "POST") return new Response("nope", { status: 405 });
      const bytes = Buffer.from(await req.arrayBuffer());
      uploads.push({
        method: req.method,
        path: u.pathname,
        query: u.search,
        host: req.headers.get("host"),
        origin: req.headers.get("origin"),
        contentLength: Number(req.headers.get("content-length") ?? "-1"),
        bytes,
      });
      const directPath = `/v/t62.7118-24/${crypto.randomBytes(6).toString("hex")}`;
      return Response.json({ url: `https://mmg.example.invalid${directPath}`, direct_path: directPath });
    },
  });
  return { server, uploads };
}

/** QR pairing against the mock edge (same flow as wa_worker_protocol E2E). */
async function pair(worker: ReturnType<typeof spawnWaWorker>, edge: MockWaEdgeServer, attemptId: string) {
  const idAcctPriv = crypto.randomBytes(32);
  worker.send({ id: `qr-${attemptId}`, op: "conversationNetwork.startWhatsappQr", args: { attempt_id: attemptId } });
  const startReply = await worker.waitFor((m) => m.id === `qr-${attemptId}`, 10000);
  expect(startReply.ok).toBeNull();
  const conn0 = await edge.waitForConnection(0, 10000);
  const iq = conn0.sendPairDevice(["REF-CDN-1", "REF-CDN-2", "REF-CDN-3"], `pd-${attemptId}`);
  await conn0.waitPairDeviceAck(iq, 8000);
  const qr1 = await worker.waitFor((m) => m.event === "whatsapp-qr-code" && m.data?.attemptId === attemptId, 10000);
  const qp = String(qr1.data.qrRaw).split(",");
  const idPub = Buffer.from(qp[2]!, "base64");
  const advSecret = Buffer.from(qp[3]!, "base64");
  const ps = conn0.sendPairSuccess({
    jid: "84901234577:12@s.whatsapp.net",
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

interface CaseOpts {
  name: string;
  /** host part of RUSTSALE_WA_CDN_BASE_URL (scheme https://) */
  cdnHost: string;
  /** bind address of the HTTPS CDN */
  bind?: string;
  /** server certificate: "edge" (the one the worker trusts) or "other" (self-signed, untrusted) */
  serverCert: "edge" | "other";
  /** extra worker env (wins over the defaults below) */
  env?: (edge: MockWaEdgeServer, other: { cert: string; key: string }, dir: string) => Record<string, string>;
  /** number of outbound image jobs seeded one after another */
  jobs?: number;
  expectUploads: boolean;
}

async function runCase(o: CaseOpts) {
  const dataDir = path.join(suiteTmpDir, o.name);
  const dbPath = initLegacyDb(dataDir);
  const edge = await MockWaEdgeServer.start({
    autoRespondPing: true,
    autoRespondMediaConn: true,
    autoRespondPreKey: true,
    autoAckOutbound: true,
    autoDeliveryReceiptOutbound: true,
  });
  const other = makeCert(dataDir, "other");
  const srvCert = o.serverCert === "edge" ? { cert: edge.certPath, key: edge.keyPath } : other;
  const cdn = startHttpsCdn(srvCert.cert, srvCert.key, o.bind ?? "127.0.0.1");
  const env = edge.workerEnv({
    RUSTSALE_WA_WS_INSECURE_LOOPBACK: "0", // strict TLS on both legs
    RUSTSALE_WA_CDN_BASE_URL: `https://${o.cdnHost}:${cdn.server.port}`,
    ...(o.env ? o.env(edge, other, dataDir) : {}),
  });
  const worker = spawnWaWorker(waWorkerBin!, dataDir, env);
  const pid = worker.proc.pid;
  try {
    const { conn1, accountId } = await pair(worker, edge, `att-${o.name}`);
    const peerJid = "84909991122@s.whatsapp.net";
    const peerKeys = edge.getOrCreatePeerKeys(peerJid);
    const peerSess = MockSignalSession.initAlice(peerKeys, edge.latestClientPreKeyBundle()!);
    conn1.sendInboundSignal1to1({
      id: "3EB0CDNTLS0001",
      from: peerJid,
      notify: "Khach CDN",
      type: "text",
      session: peerSess,
      protoBytes: encodeWaTextMessage("xin chao"),
    });
    const db = new Database(dbPath);
    let convId = 0;
    await pollUntil(
      () => {
        const c = db
          .query("SELECT id FROM channel_conversations WHERE channel_account_id = ? AND external_thread_id = ?")
          .get(accountId, peerJid) as { id: number } | null;
        if (c) convId = c.id;
        return !!c;
      },
      10000,
      100,
      "conversation created",
    );

    const baselineFds = fdCount(pid);
    const spool = path.join(dataDir, "attachments-spool");
    fs.mkdirSync(spool, { recursive: true, mode: 0o700 });
    const jobs = o.jobs ?? 1;
    const msgIds: number[] = [];
    for (let k = 0; k < jobs; k++) {
      const file = path.join(spool, `cdn-${k}.jpg`);
      fs.writeFileSync(file, SAMPLE_JPEG_BYTES, { mode: 0o600 });
      const now = new Date().toISOString();
      const mid = Number(
        db
          .query(
            `INSERT INTO messages (conversation_id, direction, content_type, text_content, content_json, ingested_at, status)
             VALUES (?, 'outbound', 'image', 'cdn tls', ?, ?, 'queued')`,
          )
          .run(convId, JSON.stringify({ local_path: file, caption: "cdn tls" }), now).lastInsertRowid,
      );
      db.query(
        `INSERT INTO message_attachments (message_id, attachment_type, file_name, mime_type, local_path, metadata_json, created_at)
         VALUES (?, 'image', ?, 'image/jpeg', ?, '{}', ?)`,
      ).run(mid, `cdn-${k}.jpg`, file, now);
      db.query(
        `INSERT INTO message_outbox_jobs (id, message_id, channel_account_id, status, attempt_count, created_at, updated_at)
         VALUES (?, ?, ?, 'pending', 0, ?, ?)`,
      ).run(`job-cdn-${k}`, mid, accountId, now, now);
      msgIds.push(mid);
      if (o.expectUploads) {
        await pollUntil(
          () => (db.query("SELECT COUNT(*) c FROM message_outbox_jobs WHERE status='completed'").get() as { c: number }).c === k + 1,
          12000,
          100,
          `job ${k} completed`,
        );
      }
    }

    if (o.expectUploads) {
      await edge.waitForOutboundMessage(jobs, 10000);
      expect(cdn.uploads.length).toBe(jobs);
      for (const up of cdn.uploads) {
        expect(up.method).toBe("POST");
        expect(up.path.startsWith("/mms/image/")).toBe(true);
        expect(up.query).toContain("auth=");
        expect(up.query).toContain("token=");
        expect(up.origin).toBe("https://web.whatsapp.com");
        expect(up.host).toBe(`${o.cdnHost}:${cdn.server.port}`);
        expect(up.contentLength).toBe(up.bytes.length);
        expect(up.bytes.length).toBeGreaterThan(SAMPLE_JPEG_BYTES.length); // enc || mac(10)
        expect(up.bytes.includes(SAMPLE_JPEG_BYTES.subarray(0, 32))).toBe(false); // ciphertext, not plaintext
      }
      expect(edge.cdnUploads.length).toBe(0); // nothing went to the plain-HTTP mock CDN
      const rows = db.query("SELECT status FROM messages WHERE id IN (" + msgIds.join(",") + ")").all() as Array<{ status: string }>;
      for (const r of rows) expect(["sent", "delivered", "read"]).toContain(r.status);
    } else {
      await pollUntil(
        () =>
          (db.query("SELECT COUNT(*) c FROM message_outbox_jobs WHERE last_error LIKE '%media upload failed%'").get() as { c: number }).c >= 1,
        12000,
        100,
        "upload failure recorded",
      );
      const j = db.query("SELECT status FROM message_outbox_jobs WHERE id = 'job-cdn-0'").get() as { status: string };
      expect(j.status).not.toBe("completed");
      expect(cdn.uploads.length).toBe(0); // fail-closed: no HTTP request ever reached the server
      expect(edge.cdnUploads.length).toBe(0);
    }
    // 0 leaked FD (socket / TLS ctx / session slots are released on success and on every error branch)
    expect(fdCount(pid)).toBe(baselineFds);
    db.close();
    return { uploads: cdn.uploads };
  } finally {
    await worker.close().catch(() => {});
    cdn.server.stop(true);
    await edge.close();
  }
}

beforeAll(() => {
  suiteTmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "rsv4-wa-cdntls-"));
  waWorkerBin = resolveWaWorkerBin(path.join(suiteTmpDir, "bin"));
  if (!waWorkerBin) console.log("[wa_worker_cdn_tls] no rustsale-wa-worker binary (set RUSTSALE_WA_WORKER_BIN): skipping");
});
afterAll(() => {
  if (suiteTmpDir && fs.existsSync(suiteTmpDir)) fs.rmSync(suiteTmpDir, { recursive: true, force: true });
});

describe("outbound Media CDN over HTTPS (tls.rul) + DNS hostname", () => {
  const T = 40000;
  const skip = () => !waWorkerBin;

  test("HTTPS by DNS hostname (https://localhost:port), strict verify with RUSTSALE_WA_CA_CERT: 3 sequential uploads, 0 leaked FD", async () => {
    if (skip()) return;
    await runCase({ name: "dns-ok", cdnHost: "localhost", serverCert: "edge", jobs: 3, expectUploads: true });
  }, T);

  test("HTTPS by IPv4 literal (https://127.0.0.1:port), strict verify", async () => {
    if (skip()) return;
    await runCase({ name: "ip-ok", cdnHost: "127.0.0.1", serverCert: "edge", expectUploads: true });
  }, T);

  test("fail-closed: CDN presents an untrusted self-signed certificate (strict) -> upload fails, nothing sent, 0 leaked FD", async () => {
    if (skip()) return;
    await runCase({ name: "untrusted", cdnHost: "localhost", serverCert: "other", expectUploads: false });
  }, T);

  test("fail-closed: CA missing (only an unrelated CA configured for the CDN leg, no default store)", async () => {
    if (skip()) return;
    await runCase({
      name: "ca-missing",
      cdnHost: "localhost",
      serverCert: "edge",
      env: (_e, other) => ({ RUSTSALE_WA_CA_CERT: other.cert, SSL_CERT_FILE: "/nonexistent/ca.pem" }),
      expectUploads: false,
    });
  }, T);

  test("fail-closed: configured CA file cannot be loaded", async () => {
    if (skip()) return;
    await runCase({
      name: "ca-unreadable",
      cdnHost: "localhost",
      serverCert: "edge",
      env: () => ({ RUSTSALE_WA_CA_CERT: "/nonexistent/ca.pem", SSL_CERT_FILE: "/nonexistent/ca.pem" }),
      expectUploads: false,
    });
  }, T);

  test("fail-closed: hostname mismatch (https://127.0.0.2, SAN has no 127.0.0.2) even with RUSTSALE_WA_WS_INSECURE_LOOPBACK=1 (loopback-only escape hatch)", async () => {
    if (skip()) return;
    await runCase({
      name: "mismatch",
      cdnHost: "127.0.0.2",
      bind: "0.0.0.0",
      serverCert: "edge",
      env: () => ({ RUSTSALE_WA_WS_INSECURE_LOOPBACK: "1" }),
      expectUploads: false,
    });
  }, T);

  test("test mode: RUSTSALE_WA_WS_INSECURE_LOOPBACK=1 accepts an untrusted cert only on loopback (127.0.0.1 / localhost)", async () => {
    if (skip()) return;
    await runCase({
      name: "insecure-loopback",
      cdnHost: "localhost",
      serverCert: "other",
      env: () => ({ RUSTSALE_WA_WS_INSECURE_LOOPBACK: "1" }),
      expectUploads: true,
    });
  }, T);
});
