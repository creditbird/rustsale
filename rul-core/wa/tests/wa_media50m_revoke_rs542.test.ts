/**
 * RS #542 tests for rsale-wa-worker:
 *   1) MB_CAP = 50 MiB (0x03200000): exact 50 MiB encrypted WhatsApp video decrypts byte-exact,
 *      madvise(MADV_DONTNEED) returns MB_PLAIN..MB_END pages to the OS so idle RSS stays low,
 *      and > 50 MiB returns wa_media:too_large (mentioning 50 MiB).
 *   2) QI_REV: inbound WhatsApp revoke marks status='removed' + removed_at IS NOT NULL while
 *      preserving original text_content verbatim (never overwritten with 'This message was deleted').
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import {
  encodeWaRevokeMessage,
  encodeWaTextMessage,
  initLegacyDb,
  MockSignalSession,
  MockWaEdgeServer,
  resolveWaWorkerBin,
  spawnWaWorker,
  openSqlite,
} from "./mock_wa_edge";

const OP = "conversationNetwork.downloadWhatsappMedia";

function makeCert(dir: string): { cert: string; key: string } {
  const cert = path.join(dir, "cdn.crt");
  const key = path.join(dir, "cdn.key");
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

function waEncryptVideo(plain: Buffer, mediaKey: Buffer) {
  const d = Buffer.from(crypto.hkdfSync("sha256", mediaKey, Buffer.alloc(0), "WhatsApp Video Keys", 112));
  const iv = d.subarray(0, 16);
  const c = crypto.createCipheriv("aes-256-cbc", d.subarray(16, 48), iv);
  const enc = Buffer.concat([c.update(plain), c.final()]);
  const mac = crypto.createHmac("sha256", d.subarray(48, 80)).update(iv).update(enc).digest().subarray(0, 10);
  const blob = Buffer.concat([enc, mac]);
  return {
    blob,
    sha256: crypto.createHash("sha256").update(plain).digest(),
    encSha256: crypto.createHash("sha256").update(blob).digest(),
  };
}

function readRssKb(pid: number): number {
  const txt = fs.readFileSync(`/proc/${pid}/status`, "utf8");
  const m = txt.match(/^VmRSS:\s+(\d+)\s+kB/m);
  return m ? Number(m[1]) : 0;
}

describe("RS #542 rsale-wa-worker: 50 MiB media cap + madvise RSS release + QI_REV preserves text_content", () => {
  let tmp = "";
  let bin: string | null = null;

  beforeAll(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "rs542-wa-"));
    bin = resolveWaWorkerBin();
  });

  afterAll(() => {
    if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
  });

  test("exact 50 MiB video decrypts byte-exact, madvise(MADV_DONTNEED) drops RSS back low, and >50 MiB returns wa_media:too_large", async () => {
    if (!bin) return;
    const subDir = path.join(tmp, "media50m");
    const dataDir = path.join(subDir, "data");
    fs.mkdirSync(subDir, { recursive: true });
    const dbPath = initLegacyDb(dataDir);
    const db = openSqlite(dbPath);
    db.exec("PRAGMA busy_timeout = 5000;");
    const cert = makeCert(subDir);

    const routes = new Map<string, { status: number; body: Uint8Array }>();
    const cdn = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      tls: { cert: Bun.file(cert.cert), key: Bun.file(cert.key) },
      fetch(req) {
        const u = new URL(req.url);
        const r = routes.get(u.pathname + u.search);
        if (!r) return new Response("missing", { status: 404 });
        return new Response(r.body, { status: r.status });
      },
    });

    const worker = spawnWaWorker(bin, dataDir, {
      RUSTSALE_WA_CDN_BASE_URL: `https://localhost:${cdn.port}`,
      RUSTSALE_WA_CA_CERT: cert.cert,
      SSL_CERT_FILE: cert.cert,
      RUSTSALE_WA_AVATAR_FETCH: "0",
      RUSTSALE_WA_GROUPS_SYNC: "0",
      RUSTSALE_WA_APPSTATE_SYNC: "0",
    });

    let seq = 0;
    const call = async (op: string, args: unknown, timeout = 120000): Promise<any> => {
      const id = `m542-${++seq}`;
      worker.send({ id, op, args });
      return worker.waitFor((m: any) => m.id === id, timeout);
    };

    try {
      expect((await call("ping", {})).ok).toBe("pong");
      const now = new Date().toISOString();
      const acctId = Number(
        db
          .query(
            "INSERT INTO channel_accounts (channel, provider_account_key, display_name, enabled, connection_status, created_at, updated_at) VALUES ('whatsapp', 'wa-542-50m', 'WA 542', 1, 'connected', ?, ?)",
          )
          .run(now, now).lastInsertRowid,
      );
      const convId = Number(
        db
          .query(
            "INSERT INTO channel_conversations (channel_account_id, external_thread_id, kind, created_at, updated_at) VALUES (?, '84901234567@s.whatsapp.net', 'direct', ?, ?)",
          )
          .run(acctId, now, now).lastInsertRowid,
      );
      const msgId = Number(
        db
          .query(
            "INSERT INTO messages (conversation_id, direction, content_type, text_content, ingested_at, status) VALUES (?, 'inbound', 'video', '', ?, 'received')",
          )
          .run(convId, now).lastInsertRowid,
      );

      const rssIdle = readRssKb(worker.proc.pid!);

      // 1. Exact 50 MiB (0x03200000 = 52,428,800 B) plaintext video
      const plain50 = Buffer.alloc(50 * 1024 * 1024);
      // Fill with deterministic non-zero pattern (fast)
      crypto.randomFillSync(plain50.subarray(0, 65536));
      for (let off = 65536; off < plain50.length; off += 65536) {
        plain50.copy(plain50, off, 0, Math.min(65536, plain50.length - off));
      }
      const key = crypto.randomBytes(32);
      const enc = waEncryptVideo(plain50, key);
      const dp50 = "/v/t62.7161-24/exact50m.enc?oe=6FFFFFFF";
      routes.set(dp50, { status: 200, body: enc.blob });

      const att50 = Number(
        db
          .query(
            "INSERT INTO message_attachments (message_id, attachment_type, file_name, mime_type, size_bytes, local_path, metadata_json, created_at) VALUES (?, 'video', 'exact50m.mp4', 'video/mp4', ?, NULL, ?, ?)",
          )
          .run(
            msgId,
            plain50.length,
            JSON.stringify({
              media_type: "video",
              mime_type: "video/mp4",
              direct_path: dp50,
              media_key: key.toString("base64"),
              file_sha256: enc.sha256.toString("base64"),
              file_enc_sha256: enc.encSha256.toString("base64"),
            }),
            now,
          ).lastInsertRowid,
      );

      const r50 = await call(OP, { attachmentId: att50 }, 120000);
      expect(r50.err).toBeUndefined();
      expect(r50.ok.sizeBytes).toBe(50 * 1024 * 1024);
      expect(r50.ok.localPath.endsWith(".mp4")).toBe(true);
      expect(fs.statSync(r50.ok.localPath).mode & 0o777).toBe(0o600);
      expect(crypto.createHash("sha256").update(fs.readFileSync(r50.ok.localPath)).digest("hex")).toBe(
        enc.sha256.toString("hex"),
      );

      // Verify madvise(MADV_DONTNEED) returned the ~150 MiB MB_PLAIN+MB_ENC+wam.io pages to the OS
      const rssAfter = readRssKb(worker.proc.pid!);
      expect(rssAfter - rssIdle).toBeLessThan(20 * 1024);

      // 2. Declared size 50 MiB + 1 -> wa_media:too_large mentioning 50 MiB
      const attOver = Number(
        db
          .query(
            "INSERT INTO message_attachments (message_id, attachment_type, file_name, mime_type, size_bytes, local_path, metadata_json, created_at) VALUES (?, 'video', 'over50m.mp4', 'video/mp4', ?, NULL, ?, ?)",
          )
          .run(
            msgId,
            50 * 1024 * 1024 + 1,
            JSON.stringify({
              media_type: "video",
              mime_type: "video/mp4",
              direct_path: "/v/t62.7161-24/over50m.enc?oe=1",
              media_key: crypto.randomBytes(32).toString("base64"),
            }),
            now,
          ).lastInsertRowid,
      );
      const rOver = await call(OP, { attachmentId: attOver });
      expect(String(rOver.err)).toContain("wa_media:too_large");
      expect(String(rOver.err)).toContain("50 MiB");
    } finally {
      await worker.close().catch(() => {});
      cdn.stop(true);
      db.close();
    }
  }, 150000);

  test("QI_REV live revoke marks status='removed' & removed_at while preserving original text_content", async () => {
    if (!bin) return;
    const subDir = path.join(tmp, "revoke");
    const dataDir = path.join(subDir, "data");
    fs.mkdirSync(subDir, { recursive: true });
    const dbPath = initLegacyDb(dataDir);

    const edge = await MockWaEdgeServer.start({
      autoRespondPing: true,
      autoRespondPreKey: true,
      autoAckOutbound: true,
      profilePicture: () => ({ error: 404 }),
    });
    const worker = spawnWaWorker(
      bin,
      dataDir,
      edge.workerEnv({
        RUSTSALE_WA_AVATAR_FETCH: "0",
        RUSTSALE_WA_GROUPS_SYNC: "0",
        RUSTSALE_WA_APPSTATE_SYNC: "0",
      }),
    );

    try {
      const idAcctPriv = crypto.randomBytes(32);
      const attemptId = "att-rs542-rev";
      worker.send({ id: "start-1", op: "conversationNetwork.startWhatsappQr", args: { attempt_id: attemptId } });
      await worker.waitFor((m: any) => m.id === "start-1", 10000);

      const conn0 = await edge.waitForConnection(0, 10000);
      const iq = conn0.sendPairDevice(["REF-542-1", "REF-542-2", "REF-542-3"], "pd-542");
      await conn0.waitPairDeviceAck(iq, 8000);
      const qr = await worker.waitFor((m: any) => m.event === "whatsapp-qr-code" && m.data?.attemptId === attemptId, 10000);
      const qp = String(qr.data.qrRaw).split(",");
      const idPub = Buffer.from(qp[2]!, "base64");
      const advSecret = Buffer.from(qp[3]!, "base64");
      const ps = conn0.sendPairSuccess({
        jid: "84901234599:12@s.whatsapp.net",
        lid: "9988776699:12@lid",
        idPub,
        advSecret,
        acctPriv: idAcctPriv,
        keyIndex: 5,
        bizName: "RSale 542",
        platform: "android",
      });
      await conn0.waitPairDeviceSign(
        { verifyIdPub: idPub, verifyInnerDetails: ps.innerDetails, verifyAcctPub: ps.acctPub, isHosted: false },
        10000,
      );
      conn0.sendStreamError(515);
      const conn1 = await edge.waitForConnection(1, 10000);
      await worker.waitFor(
        (m: any) => m.event === "whatsapp-login-success" && m.data?.attemptId === attemptId,
        10000,
      );

      // Wait briefly until client prekey upload reaches edge
      const deadline = Date.now() + 10000;
      while (!edge.latestClientPreKeyBundle() && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 50));
      }
      const peerJid = "84905556677@s.whatsapp.net";
      const workerBundle = edge.latestClientPreKeyBundle()!;
      expect(workerBundle).toBeDefined();
      const peerKeys = edge.getOrCreatePeerKeys(peerJid);
      const peerSess = MockSignalSession.initAlice(peerKeys, workerBundle);

      const origText = "Noi dung goc can giu lai RS542";
      conn1.sendInboundSignal1to1({
        id: "RS542-MSG-1",
        from: peerJid,
        notify: "Khach 542",
        session: peerSess,
        protoBytes: encodeWaTextMessage(origText),
      });
      await worker.waitFor(
        (m: any) => m.event === "conversation-message-delta" && m.data?.message?.providerMessageId === "RS542-MSG-1",
        10000,
      );

      // Send live revoke targeting RS542-MSG-1
      conn1.sendInboundSignal1to1({
        id: "RS542-REV-1",
        from: peerJid,
        session: peerSess,
        protoBytes: encodeWaRevokeMessage({
          remoteJid: peerJid,
          fromMe: false,
          targetId: "RS542-MSG-1",
        }),
      });
      await worker.waitFor(
        (m: any) =>
          m.event === "conversation-message-delta" &&
          m.data?.message?.providerMessageId === "RS542-MSG-1" &&
          m.data?.message?.status === "removed",
        10000,
      );

      // Close worker cleanly before opening the DB so WAL writes finish (avoid SQLITE_BUSY on CI)
      await worker.close();
      const rdb = openSqlite(dbPath, { readonly: true });
      rdb.exec("PRAGMA busy_timeout = 5000;");
      try {
        const row = rdb
          .query("SELECT status, removed_at, text_content FROM messages WHERE provider_message_id = 'RS542-MSG-1'")
          .get() as { status: string; removed_at: string | null; text_content: string } | null;
        expect(row).not.toBeNull();
        expect(row!.status).toBe("removed");
        expect(row!.removed_at).toBeTruthy();
        expect(row!.text_content).toBe(origText);
        expect(row!.text_content).not.toBe("This message was deleted");
      } finally {
        rdb.close();
      }
    } finally {
      await worker.close().catch(() => {});
      await edge.close();
    }
  }, 30000);
});
