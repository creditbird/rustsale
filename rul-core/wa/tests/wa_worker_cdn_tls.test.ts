// RS #385 M4a: outbound Media CDN upload over HTTPS (TLS via the linked tls.rul) + DNS hostname resolution.
// Drives the real `rsale-wa-worker` against the loopback MockWaEdgeServer (WSS) and a loopback HTTPS CDN (Bun.serve + tls).
//   RUSTSALE_WA_WORKER_BIN=/path/to/rsale-wa-worker bun test rul-core/wa/tests/wa_worker_cdn_tls.test.ts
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
  openSqlite,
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

async function pingWorker(worker: ReturnType<typeof spawnWaWorker>, tag: string): Promise<void> {
  const id = `ping-${tag}`;
  worker.send({ id, op: "ping" });
  await worker.waitFor((m) => m.id === id && m.ok === "pong", 8000);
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
  /** failing cases: substring expected in message_outbox_jobs.last_error (default "media upload failed") */
  expectErr?: string;
  /** attachment local_path of job k (the default writes a JPEG into attachments-spool and returns its path) */
  attach?: (c: { spool: string; dataDir: string; k: number }) => string;
  /** answer the <media_conn> iq with this (untrusted) host/auth instead of the mock's own CDN; a plain-HTTP spy counts hits */
  mediaConn?: (c: { spyPort: number; cdnPort: number }) => { host: string; auth: string };
}

async function runCase(o: CaseOpts) {
  const dataDir = path.join(suiteTmpDir, o.name);
  const dbPath = initLegacyDb(dataDir);
  const edge = await MockWaEdgeServer.start({
    autoRespondPing: true,
    autoRespondMediaConn: !o.mediaConn,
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
  let spyHits = 0;
  const spy = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch() { spyHits++; return new Response("spy"); } });
  let stopResponder = false;
  let db: Database | null = null;
  try {
    const { conn1, accountId } = await pair(worker, edge, `att-${o.name}`);
    if (o.mediaConn) {
      const mc = o.mediaConn({ spyPort: spy.port!, cdnPort: cdn.server.port! });
      void (async () => {
        while (!stopResponder) {
          const n = await conn1.nextNode(1500).catch(() => null);
          if (n && n.tag === "iq" && n.attrs.xmlns === "w:m") conn1.sendMediaConnResult(n.attrs.id ?? "mc", mc.host, mc.auth);
        }
      })();
    }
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
    const sdb = openSqlite(dbPath);
    db = sdb;
    let convId = 0;
    await pollUntil(
      () => {
        const c = sdb
          .query("SELECT id FROM channel_conversations WHERE channel_account_id = ? AND external_thread_id = ?")
          .get(accountId, peerJid) as { id: number } | null;
        if (c) convId = c.id;
        return !!c;
      },
      10000,
      100,
      "conversation created",
    );

    await pingWorker(worker, `base-${o.name}`);
    const baselineFds = fdCount(pid);
    const spool = path.join(dataDir, "attachments-spool");
    fs.mkdirSync(spool, { recursive: true, mode: 0o700 });
    const jobs = o.jobs ?? 1;
    const msgIds: number[] = [];
    for (let k = 0; k < jobs; k++) {
      let file = path.join(spool, `cdn-${k}.jpg`);
      if (o.attach) file = o.attach({ spool, dataDir, k });
      else fs.writeFileSync(file, SAMPLE_JPEG_BYTES, { mode: 0o600 });
      const now = new Date().toISOString();
      const mid = Number(
        sdb
          .query(
            `INSERT INTO messages (conversation_id, direction, content_type, text_content, content_json, ingested_at, status)
             VALUES (?, 'outbound', 'image', 'cdn tls', ?, ?, 'queued')`,
          )
          .run(convId, JSON.stringify({ local_path: file, caption: "cdn tls" }), now).lastInsertRowid,
      );
      sdb.query(
        `INSERT INTO message_attachments (message_id, attachment_type, file_name, mime_type, local_path, metadata_json, created_at)
         VALUES (?, 'image', ?, 'image/jpeg', ?, '{}', ?)`,
      ).run(mid, `cdn-${k}.jpg`, file, now);
      sdb.query(
        `INSERT INTO message_outbox_jobs (id, message_id, channel_account_id, status, attempt_count, created_at, updated_at)
         VALUES (?, ?, ?, 'pending', 0, ?, ?)`,
      ).run(`job-cdn-${k}`, mid, accountId, now, now);
      msgIds.push(mid);
      if (o.expectUploads) {
        await pollUntil(
          () => (sdb.query("SELECT COUNT(*) c FROM message_outbox_jobs WHERE status='completed'").get() as { c: number }).c === k + 1,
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
      const rows = sdb.query("SELECT status FROM messages WHERE id IN (" + msgIds.join(",") + ")").all() as Array<{ status: string }>;
      for (const r of rows) expect(["sent", "delivered", "read"]).toContain(r.status);
    } else {
      await pollUntil(
        () =>
          (sdb.query("SELECT COUNT(*) c FROM message_outbox_jobs WHERE last_error LIKE ?").get(`%${o.expectErr ?? "media upload failed"}%`) as { c: number }).c >= 1,
        12000,
        100,
        "upload failure recorded",
      );
      const j = sdb.query("SELECT status FROM message_outbox_jobs WHERE id = 'job-cdn-0'").get() as { status: string };
      expect(j.status).not.toBe("completed");
      expect(cdn.uploads.length).toBe(0); // fail-closed: no HTTP request ever reached the server
      expect(edge.cdnUploads.length).toBe(0);
      expect(spyHits).toBe(0); // the SSRF spy (plain HTTP on loopback) was never contacted
    }
    await pingWorker(worker, `settle-${o.name}`);
    await pollUntil(() => fdCount(pid) <= baselineFds, 3000, 50, "worker fd count back to baseline");
    // 0 leaked FD (socket / TLS ctx / session slots are released on success and on every error branch)
    expect(fdCount(pid)).toBe(baselineFds);
    return { uploads: cdn.uploads };
  } finally {
    stopResponder = true;
    try { db?.close(); } catch { /* handle already closed */ }
    await worker.close().catch(() => {});
    cdn.server.stop(true);
    spy.stop(true);
    await edge.close();
  }
}

beforeAll(() => {
  suiteTmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "rsv4-wa-cdntls-"));
  waWorkerBin = resolveWaWorkerBin(path.join(suiteTmpDir, "bin"));
  if (!waWorkerBin) console.log("[wa_worker_cdn_tls] no rsale-wa-worker binary (set RUSTSALE_WA_WORKER_BIN): skipping");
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

  // ---------------- P1-2: attachment path containment (arbitrary file read / exfil) ----------------
  const PATH_ERR = "attachment path missing";
  const seedOutside = (dataDir: string) => {
    const out = path.join(dataDir, "outside.jpg");
    fs.writeFileSync(out, SAMPLE_JPEG_BYTES, { mode: 0o600 });
    return out;
  };

  test("P1-2: absolute path outside attachments-spool (/etc/passwd) is rejected: nothing read, nothing uploaded", async () => {
    if (skip()) return;
    await runCase({ name: "p12-passwd", cdnHost: "localhost", serverCert: "edge", expectUploads: false, expectErr: PATH_ERR, attach: () => "/etc/passwd" });
  }, T);

  test("P1-2: <spool>/../rustsale.db (dot-dot escape to the CRM database) is rejected", async () => {
    if (skip()) return;
    await runCase({
      name: "p12-dotdot",
      cdnHost: "localhost",
      serverCert: "edge",
      expectUploads: false,
      expectErr: PATH_ERR,
      attach: ({ spool }) => `${spool}/../rustsale.db`,
    });
  }, T);

  test("P1-2: a symlink inside attachments-spool pointing outside the data dir / to a sibling file is rejected (O_NOFOLLOW + realpath)", async () => {
    if (skip()) return;
    await runCase({
      name: "p12-symlink",
      cdnHost: "localhost",
      serverCert: "edge",
      expectUploads: false,
      expectErr: PATH_ERR,
      attach: ({ spool, dataDir }) => {
        const target = seedOutside(dataDir); // a perfectly valid JPEG: it WOULD be uploaded if the link were followed
        const link = path.join(spool, "link.jpg");
        fs.symlinkSync(target, link);
        return link;
      },
    });
  }, T);

  test("P1-2: relative path, directory and FIFO inside the spool are rejected (not regular files)", async () => {
    if (skip()) return;
    await runCase({ name: "p12-relative", cdnHost: "localhost", serverCert: "edge", expectUploads: false, expectErr: PATH_ERR, attach: () => "attachments-spool/cdn-0.jpg" });
    await runCase({
      name: "p12-dir",
      cdnHost: "localhost",
      serverCert: "edge",
      expectUploads: false,
      expectErr: PATH_ERR,
      attach: ({ spool }) => {
        const d = path.join(spool, "subdir");
        fs.mkdirSync(d, { recursive: true });
        return d;
      },
    });
    await runCase({
      name: "p12-fifo",
      cdnHost: "localhost",
      serverCert: "edge",
      expectUploads: false,
      expectErr: PATH_ERR,
      attach: ({ spool }) => {
        const f = path.join(spool, "pipe.jpg");
        const r = spawnSync("mkfifo", [f]);
        if (r.status !== 0) throw new Error("mkfifo failed");
        return f;
      },
    });
  }, 3 * T);

  // ---------------- P2-1: media_conn auth token + SSRF guard ----------------
  test("P2-1: media_conn auth with '&', '#', space or CR/LF is refused: no HTTP request is built", async () => {
    if (skip()) return;
    for (const [i, auth] of ["abc&evil=1", "a b", "tok#frag", "tok?x=1"].entries()) {
      await runCase({
        name: `p21-auth-${i}`,
        cdnHost: "localhost",
        serverCert: "edge",
        expectUploads: false,
        expectErr: "CDN endpoint unsupported",
        mediaConn: ({ cdnPort }) => ({ host: `localhost:${cdnPort}`, auth }),
      });
    }
  }, 4 * T);

  test("P2-1: SSRF - untrusted media_conn host resolving to loopback is never dialed when RUSTSALE_WA_CDN_BASE_URL is unset", async () => {
    if (skip()) return;
    for (const [i, h] of ["127.0.0.1", "localhost"].entries()) {
      await runCase({
        name: `p21-ssrf-${i}`,
        cdnHost: "localhost",
        serverCert: "edge",
        expectUploads: false,
        env: () => ({ RUSTSALE_WA_CDN_BASE_URL: "" }),
        mediaConn: ({ spyPort }) => ({ host: `${h}:${spyPort}`, auth: "ok-token_1.2~3+4/5=6-7" }),
      });
    }
  }, 2 * T);

  // ---------------- P2-2: NDJSON request id validated byte by byte ----------------
  test("P2-2: malformed request id (123abc, raw control byte, bad escape, 01, 1.5, -, ...) -> error with id:null, never echoed; NDJSON framing stays intact", async () => {
    if (skip()) return;
    const dataDir = path.join(suiteTmpDir, "p22-id");
    initLegacyDb(dataDir);
    const worker = spawnWaWorker(waWorkerBin!, dataDir, {});
    try {
      // raw JSON tokens placed after "id":
      const bad = [
        "123abc",
        '"a\u0001b"', // raw control byte inside the string
        '"a\\qb"', // invalid escape
        "01",
        "1.5",
        "-",
        '"abc\\u12G4"', // bad \\u escape
        "nul",
        "-0x1",
        '"a\\u12"', // truncated \\u escape
      ];
      for (const id of bad) worker.sendRaw(`{"id":${id},"op":"ping"}\n`);
      worker.sendRaw('{"id":"ok-\\u00e9-1","op":"ping"}\n');
      worker.sendRaw('{"id":-7,"op":"ping"}\n');
      worker.sendRaw('{"id":null,"op":"ping"}\n');
      await worker.waitFor((m) => m.id === null && m.ok === "pong", 8000); // last request: all earlier replies are in allLines()
      const goodIds = worker.allLines().filter((m) => m && m.ok === "pong").map((m) => m.id);
      expect(goodIds).toEqual(["ok-é-1", -7, null]); // valid ids are echoed verbatim, in order
      const errs = worker.allLines().filter((m) => m && m.err && m.id === null);
      expect(errs.length).toBe(bad.length);
      for (const e of errs) expect([-100, -107]).toContain(e.err.code);
      expect(errs.filter((e) => e.err.code === -107).length).toBeGreaterThanOrEqual(6);
      // every stdout line is one well-formed JSON document: an echoed raw id could never break the framing
      for (const l of worker.rawStdout().split("\n").filter((x) => x.length)) JSON.parse(l);
    } finally {
      await worker.close().catch(() => {});
    }
  }, T);
});
