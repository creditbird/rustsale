/**
 * RS #727 Track 1 (WhatsApp): streaming 64 KiB outbound media encryption + temp-file upload tests.
 * Verifies:
 *  1) Document > 50 MiB (64 MiB synthetic) streams via 64 KiB OpenSSL 3 EVP/HMAC into a 0600 temp file,
 *     uploads over HTTPS CDN, keeps VmRSS flat (no 102 MiB MB_PLAIN+MB_ENC spike), decrypts byte-exact
 *     matching file_sha256 / file_enc_sha256 / HMAC-SHA256, and unlinks .wa-enc-*.tmp immediately.
 *  2) Per-kind outbound caps: image/video/audio > 16 MiB rejected permanently (0 CDN hits);
 *     image/video forced as document (media_type="document", .jpg filename, 20 MiB > 16 MiB) succeeds
 *     under the 100 MiB document cap; document > 100 MiB rejected permanently (0 CDN hits).
 *  3) Startup orphan cleanup removes dead-PID & malformed .wa-enc-*.tmp while sparing live-PID sibling files,
 *     and RAII cleanup unlinks .wa-enc-*.tmp on CDN HTTP 500 failure too.
 *  4) Capabilities JSON preserves maxFileSizeBytes = 104857600.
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
  openSqlite,
  resolveWaWorkerBin,
  spawnWaWorker,
} from "./mock_wa_edge";

let tmpDir = "";
let waBin = "";

function readRssKb(pid: number): number {
  const txt = fs.readFileSync(`/proc/${pid}/status`, "utf8");
  const m = txt.match(/^VmRSS:\s+(\d+)\s+kB/m);
  return m ? Number(m[1]) : 0;
}

async function pollUntil(cond: () => boolean, timeoutMs = 30000, intervalMs = 50, label = "condition"): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (cond()) return;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`Timeout after ${timeoutMs}ms waiting for ${label}`);
}

function makePatternFile(filePath: string, sizeBytes: number): { sha256: string } {
  const block = Buffer.alloc(65536);
  for (let i = 0; i < block.length; i++) block[i] = (i * 31 + (i >> 8) * 17 + 0x5a) & 0xff;
  const hash = crypto.createHash("sha256");
  const fd = fs.openSync(filePath, "w", 0o600);
  try {
    let rem = sizeBytes;
    let idx = 0;
    while (rem > 0) {
      const n = Math.min(rem, block.length);
      // Vary first 4 bytes per block so every 64 KiB block is distinct
      block.writeUInt32LE(idx++, 0);
      const slice = n === block.length ? block : block.subarray(0, n);
      fs.writeSync(fd, slice);
      hash.update(slice);
      rem -= n;
    }
  } finally {
    fs.closeSync(fd);
  }
  return { sha256: hash.digest("hex") };
}

function makeSparseFile(filePath: string, sizeBytes: number): void {
  const fd = fs.openSync(filePath, "w", 0o600);
  try {
    fs.ftruncateSync(fd, sizeBytes);
  } finally {
    fs.closeSync(fd);
  }
}

function verifyWaEncBlob(
  encFilePath: string,
  meta: { media_key: string; file_sha256: string; file_enc_sha256: string; file_length: number },
  hkdfInfo: string,
  expectedPlainSha256: string,
) {
  const mediaKey = Buffer.from(meta.media_key, "base64");
  expect(mediaKey.length).toBe(32);
  const derived = Buffer.from(crypto.hkdfSync("sha256", mediaKey, Buffer.alloc(0), hkdfInfo, 112));
  const iv = derived.subarray(0, 16);
  const cipherKey = derived.subarray(16, 48);
  const macKey = derived.subarray(48, 80);

  const stat = fs.statSync(encFilePath);
  const ctLen = stat.size - 10;
  expect(ctLen).toBeGreaterThan(0);
  expect(ctLen % 16).toBe(0);

  const fd = fs.openSync(encFilePath, "r");
  try {
    const encSha = crypto.createHash("sha256");
    const plainSha = crypto.createHash("sha256");
    const hmac = crypto.createHmac("sha256", macKey);
    hmac.update(iv);
    const decipher = crypto.createDecipheriv("aes-256-cbc", cipherKey, iv);

    const buf = Buffer.alloc(65536);
    let rem = ctLen;
    let decLen = 0;
    while (rem > 0) {
      const want = Math.min(rem, buf.length);
      const r = fs.readSync(fd, buf, 0, want, null);
      if (r <= 0) throw new Error("unexpected EOF reading encrypted blob");
      const chunk = buf.subarray(0, r);
      encSha.update(chunk);
      hmac.update(chunk);
      const pt = decipher.update(chunk);
      plainSha.update(pt);
      decLen += pt.length;
      rem -= r;
    }
    const finalPt = decipher.final();
    plainSha.update(finalPt);
    decLen += finalPt.length;

    const macTail = Buffer.alloc(10);
    expect(fs.readSync(fd, macTail, 0, 10, null)).toBe(10);
    encSha.update(macTail);

    expect(hmac.digest().subarray(0, 10).equals(macTail)).toBe(true);
    expect(encSha.digest("base64")).toBe(meta.file_enc_sha256);
    expect(decLen).toBe(meta.file_length);
    expect(plainSha.digest("hex")).toBe(expectedPlainSha256);
    expect(Buffer.from(expectedPlainSha256, "hex").toString("base64")).toBe(meta.file_sha256);
  } finally {
    fs.closeSync(fd);
  }
}

async function pairWorker(worker: ReturnType<typeof spawnWaWorker>, edge: MockWaEdgeServer, attemptId: string) {
  const idAcctPriv = crypto.randomBytes(32);
  worker.send({ id: `qr-${attemptId}`, op: "conversationNetwork.startWhatsappQr", args: { attempt_id: attemptId } });
  const startReply = await worker.waitFor((m) => m.id === `qr-${attemptId}`, 10000);
  expect(startReply.ok).toBeNull();
  const conn0 = await edge.waitForConnection(0, 10000);
  const iq = conn0.sendPairDevice(["REF-727-1", "REF-727-2", "REF-727-3"], `pd-${attemptId}`);
  await conn0.waitPairDeviceAck(iq, 8000);
  const qr1 = await worker.waitFor((m) => m.event === "whatsapp-qr-code" && m.data?.attemptId === attemptId, 10000);
  const qp = String(qr1.data.qrRaw).split(",");
  const idPub = Buffer.from(qp[2]!, "base64");
  const advSecret = Buffer.from(qp[3]!, "base64");
  const ps = conn0.sendPairSuccess({
    jid: "84900000002:12@s.whatsapp.net",
    lid: "1122334455:12@lid",
    idPub,
    advSecret,
    acctPriv: idAcctPriv,
    keyIndex: 5,
    bizName: "RSale Test 727",
    platform: "android",
  });
  await conn0.waitPairDeviceSign(
    { verifyIdPub: idPub, verifyInnerDetails: ps.innerDetails, verifyAcctPub: ps.acctPub, isHosted: false },
    10000,
  );
  conn0.sendStreamError(515);
  const conn1 = await edge.waitForConnection(1, 10000);
  const loginOk = await worker.waitFor(
    (m) => m.event === "whatsapp-login-success" && m.data?.attemptId === attemptId,
    10000,
  );
  return { conn1, accountId: Number(loginOk.data.accountId) };
}

beforeAll(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "rs727-wa-"));
  const resolved = resolveWaWorkerBin(path.join(tmpDir, "bin"));
  expect(resolved).toBeTruthy();
  waBin = resolved!;
}, 180000);

afterAll(() => {
  if (tmpDir && fs.existsSync(tmpDir)) fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe("RS #727 WhatsApp streaming 64 KiB outbound media upload & defense-in-depth caps", () => {
  test("64 MiB document streams encrypt+upload with flat VmRSS, exact SHA-256 decrypt, 0 orphan .tmp, caps & fail cleanup", async () => {
    const dataDir = path.join(tmpDir, "run1");
    const dbPath = initLegacyDb(dataDir);
    const spool = path.join(dataDir, "attachments-spool");
    fs.mkdirSync(spool, { recursive: true, mode: 0o700 });

    // Seed orphan temp files BEFORE worker startup (dead PID, malformed name, and live sibling PID)
    const orphanDead = path.join(spool, ".wa-enc-9999999-1.tmp");
    const orphanMalformed = path.join(spool, ".wa-enc-stale.tmp");
    const liveSibling = path.join(spool, `.wa-enc-${process.pid}-99.tmp`);
    fs.writeFileSync(orphanDead, "dead-orphan", { mode: 0o600 });
    fs.writeFileSync(orphanMalformed, "malformed-orphan", { mode: 0o600 });
    fs.writeFileSync(liveSibling, "live-sibling", { mode: 0o600 });

    const edge = await MockWaEdgeServer.start({
      autoRespondPing: true,
      autoRespondMediaConn: true,
      autoRespondPreKey: true,
      autoAckOutbound: true,
      autoDeliveryReceiptOutbound: true,
    });

    const uploadDir = path.join(tmpDir, "cdn-uploads");
    fs.mkdirSync(uploadDir, { recursive: true });
    let failNextUpload = false;
    const uploads: Array<{ path: string; size: number; filePath: string }> = [];

    const cdn = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      tls: { cert: Bun.file(edge.certPath), key: Bun.file(edge.keyPath) },
      async fetch(req) {
        const u = new URL(req.url);
        if (req.method !== "POST") return new Response("bad method", { status: 405 });
        if (failNextUpload) {
          // Drain request body before returning 500
          if (req.body) {
            for await (const _ of req.body) { /* drain */ }
          }
          return new Response("simulated cdn 500", { status: 500 });
        }
        const outPath = path.join(uploadDir, `up-${uploads.length}.enc`);
        const fd = fs.openSync(outPath, "w", 0o600);
        let size = 0;
        try {
          if (req.body) {
            const reader = req.body.getReader();
            for (;;) {
              const { done, value } = await reader.read();
              if (done) break;
              fs.writeSync(fd, value);
              size += value.byteLength;
            }
          }
        } finally {
          fs.closeSync(fd);
        }
        uploads.push({ path: u.pathname, size, filePath: outPath });
        const directPath = `/v/t62.7118-24/${crypto.randomBytes(6).toString("hex")}`;
        return Response.json({ url: `https://mmg.example.invalid${directPath}`, direct_path: directPath });
      },
    });

    const worker = spawnWaWorker(
      waBin,
      dataDir,
      edge.workerEnv({
        RUSTSALE_WA_WS_INSECURE_LOOPBACK: "0",
        RUSTSALE_WA_CDN_BASE_URL: `https://localhost:${cdn.port}`,
        RUSTSALE_WA_AVATAR_FETCH: "0",
        RUSTSALE_WA_GROUPS_SYNC: "0",
        RUSTSALE_WA_APPSTATE_SYNC: "0",
      }),
    );

    let db: Database | null = null;
    try {
      // 1. Verify startup orphan cleanup ran (dead + malformed removed; live sibling untouched)
      worker.send({ id: "ping-boot", op: "ping" });
      await worker.waitFor((m) => m.id === "ping-boot" && m.ok === "pong", 8000);
      expect(fs.existsSync(orphanDead)).toBe(false);
      expect(fs.existsSync(orphanMalformed)).toBe(false);
      expect(fs.existsSync(liveSibling)).toBe(true);
      fs.unlinkSync(liveSibling);

      const { conn1, accountId } = await pairWorker(worker, edge, "rs727-main");
      const peerJid = "84900000001@s.whatsapp.net";
      const peerKeys = edge.getOrCreatePeerKeys(peerJid);
      const peerSess = MockSignalSession.initAlice(peerKeys, edge.latestClientPreKeyBundle()!);
      conn1.sendInboundSignal1to1({
        id: "3EB0RS727INIT01",
        from: peerJid,
        notify: "Test Peer 727",
        type: "text",
        session: peerSess,
        protoBytes: encodeWaTextMessage("hello rs727"),
      });

      db = openSqlite(dbPath);
      let convId = 0;
      await pollUntil(
        () => {
          const c = db!
            .query("SELECT id FROM channel_conversations WHERE channel_account_id = ? AND external_thread_id = ?")
            .get(accountId, peerJid) as { id: number } | null;
          if (c) convId = c.id;
          return !!c;
        },
        10000,
        50,
        "conversation created",
      );

      // Verify capabilities_json keeps maxFileSizeBytes = 104857600
      const capRow = db.query("SELECT capabilities_json FROM channel_accounts WHERE id = ?").get(accountId) as {
        capabilities_json: string;
      };
      expect(JSON.parse(capRow.capabilities_json).maxFileSizeBytes).toBe(104857600);

      const enqueueMedia = (
        jobId: string,
        attType: string,
        fileName: string,
        mime: string,
        filePath: string,
      ): number => {
        const now = new Date().toISOString();
        const mid = Number(
          db!
            .query(
              `INSERT INTO messages (conversation_id, direction, content_type, text_content, content_json, ingested_at, status)
               VALUES (?, 'outbound', ?, '', ?, ?, 'queued')`,
            )
            .run(convId, attType, JSON.stringify({ local_path: filePath }), now).lastInsertRowid,
        );
        db!.query(
          `INSERT INTO message_attachments (message_id, attachment_type, file_name, mime_type, local_path, metadata_json, created_at)
           VALUES (?, ?, ?, ?, ?, '{}', ?)`,
        ).run(mid, attType, fileName, mime, filePath, now);
        db!.query(
          `INSERT INTO message_outbox_jobs (id, message_id, channel_account_id, status, attempt_count, created_at, updated_at)
           VALUES (?, ?, ?, 'pending', 0, ?, ?)`,
        ).run(jobId, mid, accountId, now, now);
        return mid;
      };

      const pid = worker.proc.pid!;
      const rssBefore = readRssKb(pid);
      let peakRssKb = rssBefore;
      const sampler = setInterval(() => {
        const cur = readRssKb(pid);
        if (cur > peakRssKb) peakRssKb = cur;
      }, 25);

      // 2. Upload 64 MiB document (exceeds old 50 MiB MB_CAP!)
      const doc64Path = path.join(spool, "doc_64m.bin");
      const doc64Size = 64 * 1024 * 1024;
      const doc64 = makePatternFile(doc64Path, doc64Size);
      const mid64 = enqueueMedia("job-727-doc64", "document", "doc_64m.bin", "application/octet-stream", doc64Path);

      await pollUntil(
        () =>
          (db!.query("SELECT status FROM message_outbox_jobs WHERE id = 'job-727-doc64'").get() as { status: string })
            ?.status === "completed",
        60000,
        50,
        "64 MiB document job completed",
      );
      clearInterval(sampler);

      const rssAfter = readRssKb(pid);
      console.log(
        `[RS #727 WA] 64 MiB doc upload VmRSS: before=${(rssBefore / 1024).toFixed(2)} MiB, peak=${(peakRssKb / 1024).toFixed(2)} MiB, after=${(rssAfter / 1024).toFixed(2)} MiB`,
      );
      // Old non-streaming code allocated ~102 MiB (MB_PLAIN+MB_ENC); streaming 64 KiB stays flat (< +25 MiB delta, peak < 40 MiB).
      expect(peakRssKb - rssBefore).toBeLessThan(25 * 1024);
      expect(peakRssKb).toBeLessThan(40 * 1024);

      expect(uploads.length).toBe(1);
      expect(uploads[0]!.path.startsWith("/mms/document/")).toBe(true);
      const meta64 = JSON.parse(
        (db.query("SELECT metadata_json FROM message_attachments WHERE message_id = ?").get(mid64) as {
          metadata_json: string;
        }).metadata_json,
      );
      expect(meta64.file_length).toBe(doc64Size);
      verifyWaEncBlob(uploads[0]!.filePath, meta64, "WhatsApp Document Keys", doc64.sha256);

      // 0 leftover .wa-enc-*.tmp files
      const leftoverAfter64 = fs.readdirSync(spool).filter((f) => f.startsWith(".wa-enc-"));
      expect(leftoverAfter64).toEqual([]);
      fs.unlinkSync(doc64Path);
      fs.unlinkSync(uploads[0]!.filePath);

      // 3. Forced document (--as-document): 20 MiB .jpg sent with attachment_type='document' (> 16 MiB image cap) SUCCEEDS!
      const rawJpgDocPath = path.join(spool, "raw_photo_20m.jpg");
      const rawJpgSize = 20 * 1024 * 1024;
      const rawJpg = makePatternFile(rawJpgDocPath, rawJpgSize);
      const midDocJpg = enqueueMedia("job-727-docjpg", "document", "raw_photo_20m.jpg", "image/jpeg", rawJpgDocPath);

      await pollUntil(
        () =>
          (db!.query("SELECT status FROM message_outbox_jobs WHERE id = 'job-727-docjpg'").get() as { status: string })
            ?.status === "completed",
        30000,
        50,
        "20 MiB image-as-document completed",
      );
      expect(uploads.length).toBe(2);
      expect(uploads[1]!.path.startsWith("/mms/document/")).toBe(true);
      const metaDocJpg = JSON.parse(
        (db.query("SELECT metadata_json FROM message_attachments WHERE message_id = ?").get(midDocJpg) as {
          metadata_json: string;
        }).metadata_json,
      );
      verifyWaEncBlob(uploads[1]!.filePath, metaDocJpg, "WhatsApp Document Keys", rawJpg.sha256);
      expect(fs.readdirSync(spool).filter((f) => f.startsWith(".wa-enc-"))).toEqual([]);
      fs.unlinkSync(rawJpgDocPath);
      fs.unlinkSync(uploads[1]!.filePath);

      // 4. Per-kind caps: image/video/audio > 16 MiB rejected permanently; document > 100 MiB rejected permanently (0 CDN hits)
      const capCases: Array<{ id: string; type: string; name: string; mime: string; size: number }> = [
        { id: "job-727-img17", type: "image", name: "over16.jpg", mime: "image/jpeg", size: 16 * 1024 * 1024 + 1 },
        { id: "job-727-vid17", type: "video", name: "over16.mp4", mime: "video/mp4", size: 16 * 1024 * 1024 + 1 },
        { id: "job-727-aud17", type: "audio", name: "over16.ogg", mime: "audio/ogg", size: 16 * 1024 * 1024 + 1 },
        {
          id: "job-727-doc101",
          type: "document",
          name: "over100.bin",
          mime: "application/octet-stream",
          size: 100 * 1024 * 1024 + 1,
        },
      ];
      for (const tc of capCases) {
        const fp = path.join(spool, tc.name);
        makeSparseFile(fp, tc.size);
        enqueueMedia(tc.id, tc.type, tc.name, tc.mime, fp);
        await pollUntil(
          () => {
            const row = db!
              .query("SELECT status, last_error FROM message_outbox_jobs WHERE id = ?")
              .get(tc.id) as { status: string; last_error: string | null } | null;
            return row?.status === "failed" && (row.last_error ?? "").includes("attachment too large");
          },
          10000,
          50,
          `${tc.id} rejected as too large`,
        );
        fs.unlinkSync(fp);
      }
      expect(uploads.length).toBe(2); // 0 extra CDN uploads for oversized files
      expect(fs.readdirSync(spool).filter((f) => f.startsWith(".wa-enc-"))).toEqual([]);

      // 5. RAII cleanup on CDN failure (HTTP 500): .wa-enc-*.tmp must still be unlinked immediately
      failNextUpload = true;
      const smallPath = path.join(spool, "fail500.bin");
      makePatternFile(smallPath, 128 * 1024);
      enqueueMedia("job-727-fail500", "document", "fail500.bin", "application/octet-stream", smallPath);
      await pollUntil(
        () => {
          const row = db!
            .query("SELECT attempt_count, last_error FROM message_outbox_jobs WHERE id = 'job-727-fail500'")
            .get() as { attempt_count: number; last_error: string | null } | null;
          return (row?.attempt_count ?? 0) >= 1 && (row?.last_error ?? "").includes("media upload failed");
        },
        15000,
        50,
        "CDN 500 failure recorded",
      );
      expect(fs.readdirSync(spool).filter((f) => f.startsWith(".wa-enc-"))).toEqual([]);
      fs.unlinkSync(smallPath);
    } finally {
      try {
        db?.close();
      } catch {
        /* ignore */
      }
      await worker.close().catch(() => {});
      cdn.stop(true);
      await edge.close();
    }
  }, 120000);
});
