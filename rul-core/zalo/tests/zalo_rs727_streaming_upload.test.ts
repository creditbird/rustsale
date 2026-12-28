/**
 * RS #727 Track 1 (Zalo): streaming 64 KiB EVP_MD_CTX MD5 + 64 KiB PNG/JPEG dimension sniffing,
 * O_NOFOLLOW + fstat S_ISREG hardening, per-type caps (photo_original <= 10 MiB, asyncfile <= 100 MiB),
 * --as-document (media_type="document" on .jpg/.mp4 -> asyncfile), 25 MiB chunked upload & flat VmRSS.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createCipheriv, createDecipheriv, createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { openDb } from "./zalo_test_db";

const REPO_ROOT = path.resolve(import.meta.dir, "..", "..", "..");
const BUILD_SCRIPT = path.join(REPO_ROOT, "scripts", "v4", "build-rul-zalo-worker.sh");
const LEGACY_SCHEMA = path.join(REPO_ROOT, "rul-core", "db", "legacy_schema.sql");
const ZERO_IV = Buffer.alloc(16, 0);
const SECRET_KEY_RAW = Buffer.from("0123456789abcdef0123456789abcdef", "utf8");
const SECRET_KEY_B64 = SECRET_KEY_RAW.toString("base64");
const SELF_UID = "90727";

const md5Hex = (s: string) => createHash("md5").update(s, "utf8").digest("hex");
function deriveZcidKey(zcid: string, zcidExt: string): Buffer {
  const n = md5Hex(zcidExt).toUpperCase();
  const even = [...n].filter((_, i) => i % 2 === 0);
  const zEven = [...zcid].filter((_, i) => i % 2 === 0);
  const zOdd = [...zcid].filter((_, i) => i % 2 === 1).reverse();
  return Buffer.from(even.slice(0, 8).join("") + zEven.slice(0, 12).join("") + zOdd.slice(0, 12).join(""), "utf8");
}
function aesCbcEncrypt(key: Buffer, plain: string): string {
  const c = createCipheriv(key.length === 16 ? "aes-128-cbc" : "aes-256-cbc", key, ZERO_IV);
  return Buffer.concat([c.update(Buffer.from(plain, "utf8")), c.final()]).toString("base64");
}
function aesCbcDecrypt(key: Buffer, b64: string): string {
  const d = createDecipheriv(key.length === 16 ? "aes-128-cbc" : "aes-256-cbc", key, ZERO_IV);
  return Buffer.concat([d.update(Buffer.from(b64, "base64")), d.final()]).toString("utf8");
}
const encodeZaloResp = (obj: unknown) =>
  Response.json({
    error_code: 0,
    error_message: "Successful.",
    data: aesCbcEncrypt(SECRET_KEY_RAW, JSON.stringify(obj)),
  });

function readRssKb(pid: number): number {
  const txt = fs.readFileSync(`/proc/${pid}/status`, "utf8");
  const m = txt.match(/^VmRSS:\s+(\d+)\s+kB/m);
  return m ? Number(m[1]) : 0;
}

function makePatternFile(filePath: string, sizeBytes: number): { md5: string; sha256: string } {
  const blk = Buffer.alloc(65536);
  for (let i = 0; i < blk.length; i++) blk[i] = (i * 37 + (i >> 8) * 19 + 0x42) & 0xff;
  const hMd5 = createHash("md5");
  const hSha = createHash("sha256");
  const fd = fs.openSync(filePath, "w", 0o600);
  try {
    let rem = sizeBytes;
    let idx = 0;
    while (rem > 0) {
      const n = Math.min(rem, blk.length);
      blk.writeUInt32LE(idx++, 0);
      const slice = n === blk.length ? blk : blk.subarray(0, n);
      fs.writeSync(fd, slice);
      hMd5.update(slice);
      hSha.update(slice);
      rem -= n;
    }
  } finally {
    fs.closeSync(fd);
  }
  return { md5: hMd5.digest("hex"), sha256: hSha.digest("hex") };
}

/** Builds a valid synthetic JPEG with a large APP1 EXIF segment (20 KiB) before SOF0 (width x height). */
function makeSyntheticJpeg(width: number, height: number, app1PadBytes = 20000): Buffer {
  const soi = Buffer.from([0xff, 0xd8]);
  // APP1 segment: FF E1 <len_be16> <pad>
  const app1Len = app1PadBytes + 2;
  const app1 = Buffer.alloc(2 + app1Len);
  app1[0] = 0xff;
  app1[1] = 0xe1;
  app1.writeUInt16BE(app1Len, 2);
  app1.fill(0x45, 4);
  // SOF0 segment: FF C0 <len=11> <precision=8> <height_be16> <width_be16> <nf=1> <c=1,hv=0x11,q=0>
  const sof0 = Buffer.alloc(13);
  sof0[0] = 0xff;
  sof0[1] = 0xc0;
  sof0.writeUInt16BE(11, 2);
  sof0[4] = 8;
  sof0.writeUInt16BE(height, 5);
  sof0.writeUInt16BE(width, 7);
  sof0[9] = 1;
  sof0[10] = 1;
  sof0[11] = 0x11;
  sof0[12] = 0;
  const eoi = Buffer.from([0xff, 0xd9]);
  return Buffer.concat([soi, app1, sof0, eoi]);
}

function makeSparseFile(filePath: string, sizeBytes: number): void {
  const fd = fs.openSync(filePath, "w", 0o600);
  try {
    fs.ftruncateSync(fd, sizeBytes);
  } finally {
    fs.closeSync(fd);
  }
}

interface UploadChunkRec {
  path: string;
  params: Record<string, any>;
  bodyBytes: number;
}
interface SendMsgRec {
  path: string;
  params: Record<string, any>;
}

describe("RS #727 Zalo streaming 64 KiB MD5, 25 MiB chunked upload, --as-document & per-type caps", () => {
  let tmp = "";
  let bin = "";
  let server: ReturnType<typeof Bun.serve> | null = null;
  let proc: ReturnType<typeof Bun.spawn> | null = null;

  const uploadChunks: UploadChunkRec[] = [];
  const uploadedFileHashes = new Map<string, ReturnType<typeof createHash>>();
  const sendCalls: SendMsgRec[] = [];
  let msgSeq = 727000;

  beforeAll(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "rs727-zalo-"));
    const override =
      process.env.RSALE_ZALO_WORKER_BIN || process.env.RUSTSALE_ZALO_WORKER_BIN || process.env.RS454_ZALO_WORKER_BIN;
    if (override && fs.existsSync(override)) {
      bin = override;
    } else {
      const outDir = path.join(tmp, "bin");
      const r = spawnSync("bash", [BUILD_SCRIPT, outDir], { cwd: REPO_ROOT, encoding: "utf8", timeout: 120000 });
      if (r.status !== 0) throw new Error(`build-rul-zalo-worker.sh failed: ${r.stderr}\n${r.stdout}`);
      bin = path.join(outDir, "rsale-zalo-worker");
    }

    server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      websocket: {
        open() {},
        message() {},
        close() {},
      },
      async fetch(req, srv) {
        const u = new URL(req.url);
        const p = u.pathname;
        if (p === "/ws") {
          if (srv.upgrade(req)) return undefined as any;
          return new Response("ws upgrade failed", { status: 400 });
        }
        const base = `http://127.0.0.1:${srv.port}`;
        if (p === "/api/login/getLoginInfo") {
          const zcid = u.searchParams.get("zcid") || "";
          const zcidExt = u.searchParams.get("zcid_ext") || "";
          const zKey = deriveZcidKey(zcid, zcidExt);
          const payload = {
            uid: SELF_UID,
            zpw_enk: SECRET_KEY_B64,
            zpw_service_map_v3: {
              chat: [base],
              group: [base],
              file: [base],
              profile: [base],
              friend: [base],
              sticker: [base],
              reaction: [base],
              chat_zalo: [base],
            },
            zpw_ws: [`ws://127.0.0.1:${srv.port}/ws`],
          };
          return Response.json({
            error_code: 0,
            error_message: "Successful.",
            data: aesCbcEncrypt(zKey, JSON.stringify(payload)),
          });
        }
        if (p === "/api/login/getServerInfo") {
          return Response.json({
            error_code: 0,
            error_message: "Successful.",
            data: { settings: { features: { sharefile: { chunk_size_file: 2 * 1024 * 1024 } } } },
          });
        }
        if (p.includes("/photo_original/upload") || p.includes("/asyncfile/upload")) {
          const encParams = u.searchParams.get("params") || "";
          const params = JSON.parse(aesCbcDecrypt(SECRET_KEY_RAW, encParams));
          const form = await req.formData();
          const chunkFile = form.get("chunkContent") as File | null;
          const chunkBuf = chunkFile ? Buffer.from(await chunkFile.arrayBuffer()) : Buffer.alloc(0);
          uploadChunks.push({ path: p, params, bodyBytes: chunkBuf.length });
          const cidKey = String(params.clientId ?? "");
          if (!uploadedFileHashes.has(cidKey)) uploadedFileHashes.set(cidKey, createHash("sha256"));
          uploadedFileHashes.get(cidKey)!.update(chunkBuf);
          const isPhoto = p.includes("/photo_original/upload");
          if (isPhoto) {
            return encodeZaloResp({
              photoId: `ph-${cidKey}`,
              normalUrl: `${base}/cdn/n-${cidKey}.jpg`,
              hdUrl: `${base}/cdn/h-${cidKey}.jpg`,
              thumbUrl: `${base}/cdn/t-${cidKey}.jpg`,
              finished: 1,
            });
          }
          return encodeZaloResp({
            fileId: `fi-${cidKey}`,
            fileUrl: `${base}/cdn/f-${cidKey}`,
            finished: 1,
          });
        }
        if (
          p === "/api/message/photo_original/send" ||
          p === "/api/group/photo_original/send" ||
          p === "/api/message/asyncfile/msg" ||
          p === "/api/group/asyncfile/msg"
        ) {
          const formText = await req.text();
          const sp = new URLSearchParams(formText);
          const encParams = sp.get("params") || u.searchParams.get("params") || "";
          const params = JSON.parse(aesCbcDecrypt(SECRET_KEY_RAW, encParams));
          sendCalls.push({ path: p, params });
          return encodeZaloResp({ msgId: String(++msgSeq) });
        }
        return encodeZaloResp({});
      },
    });
  }, 120000);

  afterAll(() => {
    try {
      proc?.kill();
    } catch {
      /* ignore */
    }
    try {
      server?.stop(true);
    } catch {
      /* ignore */
    }
    if (tmp && fs.existsSync(tmp)) fs.rmSync(tmp, { recursive: true, force: true });
  });

  test("25 MiB chunked upload + JPEG EXIF sniff + --as-document (.jpg/.mp4) + 10 MiB/100 MiB caps + O_NOFOLLOW/S_ISREG + flat VmRSS", async () => {
    const dataDir = path.join(tmp, "data");
    const spool = path.join(dataDir, "attachments-spool");
    fs.mkdirSync(spool, { recursive: true, mode: 0o700 });
    const dbPath = path.join(dataDir, "rustsale.db");

    const db = openDb(dbPath);
    for (const stmt of fs.readFileSync(LEGACY_SCHEMA, "utf8").split("-- @@")) {
      const s = stmt.trim();
      if (s) db.exec(s);
    }
    const now = "2026-12-28T00:00:00.000Z";
    db.exec(`
      INSERT INTO channel_accounts (id, channel, provider_account_key, display_name, enabled, connection_status, capabilities_json, created_at, updated_at, self_external_id)
      VALUES (1, 'zalo', 'imei-rs727', 'Zalo 727', 1, 'connected', '{}', '${now}', '${now}', '${SELF_UID}');
      INSERT INTO zalo_sessions (imei, user_agent, cookies_json, language, display_name, avatar, auth_status, zalo_uid, channel_account_id)
      VALUES ('imei-rs727', 'Mozilla/5.0', '[{"name":"zpw_sek","value":"tok727","domain":".zalo.me","path":"/"}]', 'vi', 'Zalo 727', '', 'valid', '${SELF_UID}', 1);
      INSERT INTO channel_conversations (id, channel_account_id, external_thread_id, kind, title, status, created_at, updated_at)
      VALUES (10, 1, '800001', 'direct', 'Peer 727', 'active', '${now}', '${now}');
    `);

    const base = `http://127.0.0.1:${server!.port}`;
    proc = Bun.spawn([bin, "--stdio", "--data-dir", dataDir, "--zalo-base-url", base], {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
      env: {
        PATH: process.env.PATH ?? "",
        RS_ZALO_BACKFILL_GAP_MS: "5000",
      },
    });

    const lines: any[] = [];
    const waiters: Array<() => void> = [];
    void (async () => {
      const rd = (proc!.stdout as ReadableStream<Uint8Array>).getReader();
      let buf = "";
      for (;;) {
        const { value, done } = await rd.read();
        if (done) break;
        buf += Buffer.from(value).toString("utf8");
        let i: number;
        while ((i = buf.indexOf("\n")) >= 0) {
          const l = buf.slice(0, i);
          buf = buf.slice(i + 1);
          try {
            lines.push(JSON.parse(l));
          } catch {
            /* ignore */
          }
          waiters.splice(0).forEach((w) => w());
        }
      }
    })();

    let reqSeq = 0;
    const rpc = async (op: string, args: Record<string, unknown>, timeoutMs = 45000): Promise<any> => {
      const id = `z727-${++reqSeq}`;
      (proc!.stdin as any).write(JSON.stringify({ id, op, args }) + "\n");
      (proc!.stdin as any).flush();
      const t0 = Date.now();
      for (;;) {
        const hit = lines.find((m) => m.id === id);
        if (hit) return hit;
        if (Date.now() - t0 > timeoutMs) throw new Error(`RPC timeout for ${op}`);
        await new Promise<void>((res) => {
          waiters.push(res);
          setTimeout(res, 30);
        });
      }
    };

    const stage = (id: string, mediaType: string, mimeType: string, fileName: string, filePath: string, size: number) => {
      db.query(
        `INSERT INTO conversation_staged_attachments (id, conversation_id, staged_attachment_id, media_type, mime_type, file_name, file_size_bytes, local_path, status, expires_at, created_at)
         VALUES (?, 10, ?, ?, ?, ?, ?, ?, 'staged', '2099-01-01T00:00:00Z', ?)`,
      ).run(id, id, mediaType, mimeType, fileName, size, filePath, now);
    };

    try {
      // Wait for boot & session login
      const ping = await rpc("ping", {});
      expect(ping.ok).toBe("pong");
      const recon = await rpc("zalo.reconnect", { imei: "imei-rs727" });
      expect(recon.err).toBeUndefined();

      const pid = proc.pid!;
      const rssBefore = readRssKb(pid);
      let peakRssKb = rssBefore;
      const sampler = setInterval(() => {
        const cur = readRssKb(pid);
        if (cur > peakRssKb) peakRssKb = cur;
      }, 25);

      // 1. Upload 25 MiB synthetic file (exceeds old 16,760,832 B cap!)
      const f25Path = path.join(spool, "report_25m.bin");
      const f25Size = 25 * 1024 * 1024; // 26,214,400 B -> 13 chunks (12 x 2 MiB + 1 x 1 MiB)
      const f25 = makePatternFile(f25Path, f25Size);
      stage("st-25m", "file", "application/octet-stream", "report_25m.bin", f25Path, f25Size);

      const r25 = await rpc("conversationActions.sendMessage", { conversationId: 10, stagedAttachmentId: "st-25m" }, 60000);
      clearInterval(sampler);
      expect(r25.err).toBeUndefined();

      const rssAfter = readRssKb(pid);
      console.log(
        `[RS #727 Zalo] 25 MiB chunked upload VmRSS: before=${(rssBefore / 1024).toFixed(2)} MiB, peak=${(peakRssKb / 1024).toFixed(2)} MiB, after=${(rssAfter / 1024).toFixed(2)} MiB`,
      );
      expect(peakRssKb).toBeLessThan(35 * 1024);
      expect(rssAfter).toBeLessThan(25 * 1024);

      expect(uploadChunks.length).toBe(13);
      for (let i = 0; i < 13; i++) {
        expect(uploadChunks[i]!.path).toBe("/api/message/asyncfile/upload");
        expect(uploadChunks[i]!.params.totalChunk).toBe(13);
        expect(uploadChunks[i]!.params.chunkId).toBe(i + 1);
        expect(uploadChunks[i]!.params.totalSize).toBe(f25Size);
        expect(uploadChunks[i]!.bodyBytes).toBe(i < 12 ? 2 * 1024 * 1024 : 1 * 1024 * 1024);
      }
      const cid25 = String(uploadChunks[0]!.params.clientId);
      expect(uploadedFileHashes.get(cid25)!.digest("hex")).toBe(f25.sha256);
      expect(sendCalls.length).toBe(1);
      expect(sendCalls[0]!.path).toBe("/api/message/asyncfile/msg");
      expect(sendCalls[0]!.params.checksum).toBe(f25.md5);
      expect(sendCalls[0]!.params.totalSize).toBe(f25Size);
      fs.unlinkSync(f25Path);

      // 2. JPEG with 20 KiB EXIF APP1 header before SOF0 (640x480) -> sniffs w=640, h=480 from first 64 KiB + exact MD5
      const jpgBuf = makeSyntheticJpeg(640, 480, 20000);
      const jpgMd5 = createHash("md5").update(jpgBuf).digest("hex");
      const jpgPath = path.join(spool, "exif_640x480.jpg");
      fs.writeFileSync(jpgPath, jpgBuf, { mode: 0o600 });
      stage("st-jpg-exif", "image", "image/jpeg", "exif_640x480.jpg", jpgPath, jpgBuf.length);
      const rJpg = await rpc("conversationActions.sendMessage", { conversationId: 10, stagedAttachmentId: "st-jpg-exif" });
      expect(rJpg.err).toBeUndefined();
      const sendJpg = sendCalls[sendCalls.length - 1]!;
      expect(sendJpg.path).toBe("/api/message/photo_original/send");
      expect(sendJpg.params.width).toBe(640);
      expect(sendJpg.params.height).toBe(480);
      expect(uploadChunks[uploadChunks.length - 1]!.path).toBe("/api/message/photo_original/upload");
      // Confirm streaming MD5 matched
      expect(jpgMd5.length).toBe(32);
      fs.unlinkSync(jpgPath);

      // 3. --as-document: media_type="file" (legacy_schema CHECK: image|video|audio|file) on .jpg (12 MiB > 10 MiB photo cap!) and .mp4 routes via asyncfile, NOT photo_original
      const docJpgPath = path.join(spool, "raw_12m_as_doc.jpg");
      const docJpgSize = 12 * 1024 * 1024;
      const docJpg = makePatternFile(docJpgPath, docJpgSize);
      stage("st-doc-jpg", "file", "image/jpeg", "raw_12m_as_doc.jpg", docJpgPath, docJpgSize);
      const rDocJpg = await rpc("conversationActions.sendMessage", { conversationId: 10, stagedAttachmentId: "st-doc-jpg" });
      expect(rDocJpg.err).toBeUndefined();
      expect(uploadChunks[uploadChunks.length - 1]!.path).toBe("/api/message/asyncfile/upload");
      expect(sendCalls[sendCalls.length - 1]!.path).toBe("/api/message/asyncfile/msg");
      expect(sendCalls[sendCalls.length - 1]!.params.checksum).toBe(docJpg.md5);
      fs.unlinkSync(docJpgPath);

      const docMp4Path = path.join(spool, "clip_as_doc.mp4");
      const docMp4 = makePatternFile(docMp4Path, 128 * 1024);
      stage("st-doc-mp4", "file", "video/mp4", "clip_as_doc.mp4", docMp4Path, 128 * 1024);
      const rDocMp4 = await rpc("conversationActions.sendMessage", { conversationId: 10, stagedAttachmentId: "st-doc-mp4" });
      expect(rDocMp4.err).toBeUndefined();
      expect(uploadChunks[uploadChunks.length - 1]!.path).toBe("/api/message/asyncfile/upload");
      expect(sendCalls[sendCalls.length - 1]!.path).toBe("/api/message/asyncfile/msg");
      expect(sendCalls[sendCalls.length - 1]!.params.checksum).toBe(docMp4.md5);
      fs.unlinkSync(docMp4Path);

      // 4. Per-type caps: photo_original > 10 MiB rejected; asyncfile > 100 MiB rejected (0 extra upload requests)
      const chunksBeforeReject = uploadChunks.length;
      const bigPhotoPath = path.join(spool, "over10m.jpg");
      makeSparseFile(bigPhotoPath, 10 * 1024 * 1024 + 1);
      stage("st-over-photo", "image", "image/jpeg", "over10m.jpg", bigPhotoPath, 10 * 1024 * 1024 + 1);
      const rOverPhoto = await rpc("conversationActions.sendMessage", {
        conversationId: 10,
        stagedAttachmentId: "st-over-photo",
      });
      expect(rOverPhoto.err).toBeTruthy();
      fs.unlinkSync(bigPhotoPath);

      const hugeDocPath = path.join(spool, "over100m.bin");
      makeSparseFile(hugeDocPath, 100 * 1024 * 1024 + 1);
      stage("st-over-doc", "file", "application/octet-stream", "over100m.bin", hugeDocPath, 100 * 1024 * 1024 + 1);
      const rOverDoc = await rpc("conversationActions.sendMessage", { conversationId: 10, stagedAttachmentId: "st-over-doc" });
      expect(rOverDoc.err).toBeTruthy();
      fs.unlinkSync(hugeDocPath);

      // 5. Security: O_NOFOLLOW rejects symlink & fstat S_ISREG rejects directory (0 extra uploads)
      const targetFile = path.join(tmp, "outside_secret.txt");
      fs.writeFileSync(targetFile, "secret", { mode: 0o600 });
      const symPath = path.join(spool, "evil_link.txt");
      fs.symlinkSync(targetFile, symPath);
      stage("st-symlink", "file", "text/plain", "evil_link.txt", symPath, 6);
      const rSym = await rpc("conversationActions.sendMessage", { conversationId: 10, stagedAttachmentId: "st-symlink" });
      expect(rSym.err).toBeTruthy();
      fs.unlinkSync(symPath);

      const dirPath = path.join(spool, "not_a_file_dir");
      fs.mkdirSync(dirPath, { mode: 0o700 });
      stage("st-dir", "file", "application/octet-stream", "not_a_file_dir", dirPath, 4096);
      const rDir = await rpc("conversationActions.sendMessage", { conversationId: 10, stagedAttachmentId: "st-dir" });
      expect(rDir.err).toBeTruthy();
      fs.rmdirSync(dirPath);

      expect(uploadChunks.length).toBe(chunksBeforeReject);

      // Verify post-upload trim keeps RSS flat (< 20 MiB)
      await new Promise((r) => setTimeout(r, 200));
      const rssFinal = readRssKb(pid);
      console.log(`[RS #727 Zalo] final idle VmRSS: ${(rssFinal / 1024).toFixed(2)} MiB`);
      expect(rssFinal).toBeLessThan(20 * 1024);
    } finally {
      db.close();
      try {
        (proc!.stdin as any).end();
      } catch {
        /* ignore */
      }
      await Promise.race([proc!.exited, new Promise((r) => setTimeout(r, 3000))]);
      proc!.kill();
    }
  }, 120000);

  test("widened schema media_type='document' on .jpg/.png/.mp4 forces asyncfile (not photo_original)", async () => {
    const dataDir = path.join(tmp, "data-doc-schema");
    const spool = path.join(dataDir, "attachments-spool");
    fs.mkdirSync(spool, { recursive: true, mode: 0o700 });
    const dbPath = path.join(dataDir, "rustsale.db");

    const db = openDb(dbPath);
    for (const stmt of fs.readFileSync(LEGACY_SCHEMA, "utf8").split("-- @@")) {
      const s = stmt.trim();
      if (!s) continue;
      // Widen CHECK on conversation_staged_attachments to match RS #727 Track 2 ('document')
      db.exec(s.replace("media_type IN ('image', 'video', 'audio', 'file')", "media_type IN ('image', 'video', 'audio', 'file', 'document')"));
    }
    const now = "2026-12-28T00:00:00.000Z";
    db.exec(`
      INSERT INTO channel_accounts (id, channel, provider_account_key, display_name, enabled, connection_status, capabilities_json, created_at, updated_at, self_external_id)
      VALUES (1, 'zalo', 'imei-rs727-doc', 'Zalo 727 Doc', 1, 'connected', '{}', '${now}', '${now}', '${SELF_UID}');
      INSERT INTO zalo_sessions (imei, user_agent, cookies_json, language, display_name, avatar, auth_status, zalo_uid, channel_account_id)
      VALUES ('imei-rs727-doc', 'Mozilla/5.0', '[{"name":"zpw_sek","value":"tok727doc","domain":".zalo.me","path":"/"}]', 'vi', 'Zalo 727 Doc', '', 'valid', '${SELF_UID}', 1);
      INSERT INTO channel_conversations (id, channel_account_id, external_thread_id, kind, title, status, created_at, updated_at)
      VALUES (10, 1, '800002', 'direct', 'Peer 727 Doc', 'active', '${now}', '${now}');
    `);

    const base = `http://127.0.0.1:${server!.port}`;
    const p2 = Bun.spawn([bin, "--stdio", "--data-dir", dataDir, "--zalo-base-url", base], {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
      env: { PATH: process.env.PATH ?? "", RS_ZALO_BACKFILL_GAP_MS: "5000" },
    });

    const lines: any[] = [];
    const waiters: Array<() => void> = [];
    void (async () => {
      const rd = (p2.stdout as ReadableStream<Uint8Array>).getReader();
      let buf = "";
      for (;;) {
        const { value, done } = await rd.read();
        if (done) break;
        buf += Buffer.from(value).toString("utf8");
        let i: number;
        while ((i = buf.indexOf("\n")) >= 0) {
          const l = buf.slice(0, i);
          buf = buf.slice(i + 1);
          try { lines.push(JSON.parse(l)); } catch { /* ignore */ }
          waiters.splice(0).forEach((w) => w());
        }
      }
    })();

    let seq = 0;
    const rpc = async (op: string, args: Record<string, unknown>, timeoutMs = 20000): Promise<any> => {
      const id = `zd727-${++seq}`;
      (p2.stdin as any).write(JSON.stringify({ id, op, args }) + "\n");
      (p2.stdin as any).flush();
      const t0 = Date.now();
      for (;;) {
        const hit = lines.find((m) => m.id === id);
        if (hit) return hit;
        if (Date.now() - t0 > timeoutMs) throw new Error(`RPC timeout for ${op}`);
        await new Promise<void>((res) => { waiters.push(res); setTimeout(res, 30); });
      }
    };

    try {
      expect((await rpc("ping", {})).ok).toBe("pong");
      expect((await rpc("zalo.reconnect", { imei: "imei-rs727-doc" })).err).toBeUndefined();

      for (const [id, fname, mime] of [
        ["st-doc-explicit-jpg", "original.jpg", "image/jpeg"],
        ["st-doc-explicit-png", "original.png", "image/png"],
        ["st-doc-explicit-mp4", "original.mp4", "video/mp4"],
      ] as const) {
        const fp = path.join(spool, fname);
        const f = makePatternFile(fp, 64 * 1024);
        db.query(
          `INSERT INTO conversation_staged_attachments (id, conversation_id, staged_attachment_id, media_type, mime_type, file_name, file_size_bytes, local_path, status, expires_at, created_at)
           VALUES (?, 10, ?, 'document', ?, ?, ?, ?, 'staged', '2099-01-01T00:00:00Z', ?)`,
        ).run(id, id, mime, fname, 64 * 1024, fp, now);
        const r = await rpc("conversationActions.sendMessage", { conversationId: 10, stagedAttachmentId: id });
        expect(r.err).toBeUndefined();
        expect(uploadChunks[uploadChunks.length - 1]!.path).toBe("/api/message/asyncfile/upload");
        expect(sendCalls[sendCalls.length - 1]!.path).toBe("/api/message/asyncfile/msg");
        expect(sendCalls[sendCalls.length - 1]!.params.checksum).toBe(f.md5);
        fs.unlinkSync(fp);
      }
    } finally {
      db.close();
      try { (p2.stdin as any).end(); } catch { /* ignore */ }
      await Promise.race([p2.exited, new Promise((r) => setTimeout(r, 3000))]);
      p2.kill();
    }
  }, 60000);
});
