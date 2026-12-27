import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createCipheriv, randomBytes } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  lutimesSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  truncateSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import * as net from "node:net";
import * as tlsmod from "node:tls";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { inflateSync } from "node:zlib";

const REPO_ROOT = resolve(import.meta.dir, "../../..");
const BUILD_SCRIPT = join(REPO_ROOT, "scripts/v4/build-rul-media-worker.sh");

interface RpcReply {
  id: number | string | null;
  ok?: unknown;
  err?: { code: number; message: string };
}

class MediaWorkerHarness {
  proc: ReturnType<typeof Bun.spawn>;
  private buf = "";
  private pending = new Map<string, (r: RpcReply) => void>();
  private nextId = 1;
  private closed = false;

  constructor(bin: string, args: string[], env: Record<string, string>) {
    this.proc = Bun.spawn([bin, ...args], {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, ...env },
    });
    void this.pump();
  }

  private async pump(): Promise<void> {
    const reader = (this.proc.stdout as ReadableStream<Uint8Array>).getReader();
    const dec = new TextDecoder();
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        this.buf += dec.decode(value, { stream: true });
        let nl: number;
        while ((nl = this.buf.indexOf("\n")) >= 0) {
          const line = this.buf.slice(0, nl).trim();
          this.buf = this.buf.slice(nl + 1);
          if (!line) continue;
          const msg = JSON.parse(line) as RpcReply;
          const key = JSON.stringify(msg.id);
          const fn = this.pending.get(key);
          if (fn) {
            this.pending.delete(key);
            fn(msg);
          }
        }
      }
    } finally {
      this.closed = true;
      for (const fn of this.pending.values()) {
        fn({ id: null, err: { code: -999, message: "worker stdout closed" } });
      }
      this.pending.clear();
    }
  }

  async call(op: string, args: Record<string, unknown> = {}): Promise<RpcReply> {
    if (this.closed) throw new Error("worker already closed");
    const id = this.nextId++;
    const key = JSON.stringify(id);
    const p = new Promise<RpcReply>((res, rej) => {
      const t = setTimeout(() => {
        this.pending.delete(key);
        rej(new Error(`RPC timeout for ${op} (id=${id})`));
      }, 10000);
      this.pending.set(key, (r) => {
        clearTimeout(t);
        res(r);
      });
    });
    const sink = this.proc.stdin as { write(data: string | Uint8Array): void; flush?(): void };
    sink.write(JSON.stringify({ id, op, args }) + "\n");
    if (typeof sink.flush === "function") sink.flush();
    return p;
  }

  async close(): Promise<number> {
    const sink = this.proc.stdin as { end(): void };
    try {
      sink.end();
    } catch {
      // ignore
    }
    return await this.proc.exited;
  }
}

function initTestDb(dbPath: string): Database {
  const db = new Database(dbPath);
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE channel_accounts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      channel TEXT NOT NULL,
      provider_account_key TEXT NOT NULL,
      display_name TEXT,
      self_external_id TEXT,
      enabled INTEGER NOT NULL DEFAULT 1,
      connection_status TEXT NOT NULL DEFAULT 'connected'
    );
    CREATE TABLE channel_conversations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      channel_account_id INTEGER NOT NULL,
      external_thread_id TEXT NOT NULL,
      kind TEXT NOT NULL DEFAULT 'direct',
      title TEXT,
      status TEXT NOT NULL DEFAULT 'active',
      last_message_at TEXT,
      created_at TEXT NOT NULL DEFAULT '2026-12-16T00:00:00Z',
      updated_at TEXT NOT NULL DEFAULT '2026-12-16T00:00:00Z'
    );
    CREATE TABLE messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      conversation_id INTEGER NOT NULL,
      direction TEXT NOT NULL,
      content_type TEXT NOT NULL,
      text_content TEXT,
      content_json TEXT NOT NULL DEFAULT '{}',
      ingested_at TEXT NOT NULL,
      sent_at TEXT,
      status TEXT NOT NULL DEFAULT 'queued',
      reply_to_message_id INTEGER,
      error_message TEXT
    );
    CREATE TABLE message_outbox_jobs (
      id TEXT PRIMARY KEY,
      message_id INTEGER NOT NULL,
      channel_account_id INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      attempt_count INTEGER NOT NULL DEFAULT 0,
      next_attempt_at TEXT NOT NULL,
      completed_at TEXT,
      last_error TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE message_attachments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      message_id INTEGER NOT NULL,
      attachment_type TEXT NOT NULL,
      mime_type TEXT,
      file_name TEXT,
      size_bytes INTEGER,
      local_path TEXT,
      remote_url TEXT,
      thumbnail_url TEXT,
      created_at TEXT
    );
    CREATE TABLE message_reactions (
      message_id INTEGER NOT NULL,
      actor_external_id TEXT NOT NULL,
      reaction TEXT NOT NULL,
      count INTEGER NOT NULL DEFAULT 1,
      reacted_at TEXT,
      removed_at TEXT,
      PRIMARY KEY(message_id, actor_external_id, reaction)
    );
    CREATE TABLE conversation_staged_attachments (
      id TEXT PRIMARY KEY,
      conversation_id INTEGER NOT NULL,
      staged_attachment_id TEXT NOT NULL UNIQUE,
      media_type TEXT NOT NULL,
      mime_type TEXT NOT NULL,
      file_name TEXT NOT NULL,
      file_size_bytes INTEGER NOT NULL,
      local_path TEXT NOT NULL,
      thumbnail_path TEXT,
      width INTEGER,
      height INTEGER,
      duration_seconds REAL,
      status TEXT NOT NULL DEFAULT 'staged',
      expires_at TEXT NOT NULL,
      created_at TEXT NOT NULL,
      claimed_at TEXT
    );
    CREATE TABLE facebook_page_tokens (
      channel_account_id INTEGER PRIMARY KEY,
      page_id TEXT NOT NULL,
      access_token_encrypted TEXT NOT NULL,
      token_status TEXT NOT NULL DEFAULT 'valid'
    );
    CREATE TABLE smtp_servers (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      host TEXT NOT NULL,
      port INTEGER NOT NULL,
      username TEXT NOT NULL,
      password TEXT NOT NULL,
      from_email TEXT NOT NULL,
      from_name TEXT,
      security TEXT NOT NULL DEFAULT 'none',
      is_default INTEGER NOT NULL DEFAULT 1
    );
    CREATE TABLE leads (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      company TEXT,
      status TEXT,
      value REAL,
      last_activity TEXT,
      owner TEXT,
      email TEXT,
      phone TEXT,
      zalo_uid TEXT,
      currency TEXT
    );
    CREATE TABLE channel_identities (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      lead_id INTEGER
    );
    CREATE TABLE categories (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL UNIQUE,
      created_at TEXT
    );
    CREATE TABLE lead_categories (
      lead_id INTEGER NOT NULL,
      category_id INTEGER NOT NULL,
      PRIMARY KEY (lead_id, category_id)
    );
  `);
  return db;
}

function encryptFbToken(masterKey: Buffer, accountId: number, pageId: string, token: string): string {
  const nonce = randomBytes(12);
  const aad = Buffer.alloc(8 + Buffer.byteLength(pageId));
  aad.writeBigUInt64LE(BigInt(accountId), 0);
  aad.write(pageId, 8, "utf8");
  const cipher = createCipheriv("aes-256-gcm", masterKey, nonce);
  cipher.setAAD(aad);
  const ct = Buffer.concat([cipher.update(token, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([nonce, ct, tag]).toString("base64");
}

interface MpPart {
  headers: string;
  name: string;
  filename: string | null;
  contentType: string | null;
  data: Buffer;
}

/** Minimal strict multipart/form-data parser over raw bytes (binary safe). */
function parseMultipart(body: Buffer, boundary: string): MpPart[] | null {
  const delim = Buffer.from(`--${boundary}`);
  const parts: MpPart[] = [];
  let pos = body.indexOf(delim);
  if (pos !== 0) return null;
  while (true) {
    pos += delim.length;
    if (body.subarray(pos, pos + 2).toString("latin1") === "--") {
      return body.subarray(pos + 2).toString("latin1") === "\r\n" ? parts : null;
    }
    if (body.subarray(pos, pos + 2).toString("latin1") !== "\r\n") return null;
    pos += 2;
    const hdrEnd = body.indexOf(Buffer.from("\r\n\r\n"), pos);
    if (hdrEnd < 0) return null;
    const headers = body.subarray(pos, hdrEnd).toString("latin1");
    const dataStart = hdrEnd + 4;
    const next = body.indexOf(Buffer.from(`\r\n--${boundary}`), dataStart);
    if (next < 0) return null;
    const nameM = /name="([^"]*)"/.exec(headers);
    const fnM = /filename="([^"]*)"/.exec(headers);
    const ctM = /\r\nContent-Type: ([^\r\n]*)/i.exec(headers);
    parts.push({
      headers,
      name: nameM ? nameM[1] : "",
      filename: fnM ? fnM[1] : null,
      contentType: ctM ? ctM[1] : null,
      data: Buffer.from(body.subarray(dataStart, next)),
    });
    pos = next + 2;
  }
}

function startMockSmtpServer(): Promise<{
  port: number;
  received: { mailFrom: string; rcptTo: string; data: string }[];
  close: () => void;
}> {
  const received: { mailFrom: string; rcptTo: string; data: string }[] = [];
  return new Promise((resolveStart) => {
    const server = net.createServer((sock) => {
      let inData = false;
      let buf = "";
      let mailFrom = "";
      let rcptTo = "";
      let dataBuf = "";
      sock.write("220 mock-smtp.local ESMTP ready\r\n");
      sock.on("data", (chunk) => {
        buf += chunk.toString("utf8");
        while (true) {
          if (inData) {
            const endIdx = buf.indexOf("\r\n.\r\n");
            if (endIdx < 0) break;
            dataBuf += buf.slice(0, endIdx);
            buf = buf.slice(endIdx + 5);
            inData = false;
            received.push({ mailFrom, rcptTo, data: dataBuf });
            sock.write("250 2.0.0 OK queued\r\n");
            continue;
          }
          const crlf = buf.indexOf("\r\n");
          if (crlf < 0) break;
          const line = buf.slice(0, crlf);
          buf = buf.slice(crlf + 2);
          const up = line.toUpperCase();
          if (up.startsWith("EHLO") || up.startsWith("HELO")) {
            sock.write("250-mock-smtp.local\r\n250 SIZE 10485760\r\n");
          } else if (up.startsWith("MAIL FROM:")) {
            mailFrom = line.slice(10).trim();
            sock.write("250 OK\r\n");
          } else if (up.startsWith("RCPT TO:")) {
            rcptTo = line.slice(8).trim();
            sock.write("250 OK\r\n");
          } else if (up === "DATA") {
            inData = true;
            dataBuf = "";
            sock.write("354 Start mail input\r\n");
          } else if (up === "QUIT") {
            sock.write("221 Bye\r\n");
            sock.end();
          } else {
            sock.write("250 OK\r\n");
          }
        }
      });
    });
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address() as net.AddressInfo;
      resolveStart({
        port: addr.port,
        received,
        close: () => server.close(),
      });
    });
  });
}

describe("rsale-media-worker pure-Rul E2E", () => {
  let workDir = "";
  let binPath = "";
  let dataDir = "";
  let db!: Database;
  let worker!: MediaWorkerHarness;
  let fbRequests: {
    path: string;
    auth: string | null;
    body: unknown;
    contentType: string;
    raw: Buffer;
    parts: MpPart[] | null;
  }[] = [];
  let fbServer!: ReturnType<typeof Bun.serve>;
  let mediaServer!: ReturnType<typeof Bun.serve>;
  let smtpServer!: { port: number; received: { mailFrom: string; rcptTo: string; data: string }[]; close: () => void };
  const masterKey = randomBytes(32);

  beforeAll(async () => {
    workDir = mkdtempSync(join(tmpdir(), "rsv4-media-e2e-"));
    const prebuilt = process.env.RSALE_MEDIA_WORKER_BIN || process.env.RUSTSALE_MEDIA_WORKER_BIN;
    if (prebuilt && existsSync(prebuilt)) {
      binPath = prebuilt;
    } else {
      const buildOut = join(workDir, "bin");
      const proc = Bun.spawnSync(["bash", BUILD_SCRIPT, buildOut], {
        env: {
          ...process.env,
          RUL_BIN: process.env.RUL_BIN || Bun.which("rul") || "/home/arch/.cargo/bin/rul",
          RUL_STDLIB_DIR: process.env.RUL_STDLIB_DIR || "/home/arch/Project/rul/stdlib",
        },
      });
      if (proc.exitCode !== 0) {
        throw new Error(`build-rul-media-worker.sh failed:\n${proc.stderr.toString()}`);
      }
      binPath = join(buildOut, "rsale-media-worker");
    }

    dataDir = join(workDir, "data");
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    // Pre-populate orphan files to test startup sweep
    mkdirSync(join(dataDir, "attachment-spool"), { recursive: true, mode: 0o700 });
    mkdirSync(join(dataDir, "qr-spool"), { recursive: true, mode: 0o700 });
    writeFileSync(join(dataDir, "attachment-spool", "orphan-in.bin"), "stale");
    // RS #451: only spool entries older than 300s are swept at boot; backdate the orphan by 10 minutes
    {
      const old600 = Date.now() / 1000 - 600;
      utimesSync(join(dataDir, "attachment-spool", "orphan-in.bin"), old600, old600);
    }
    writeFileSync(join(dataDir, "qr-spool", "wa-stale.png"), "stale-qr");
    writeFileSync(join(dataDir, "qr-spool", "zalo-qr-keep.png"), "keep-zalo-qr");

    // Start mock FB Graph API server
    fbRequests = [];
    fbServer = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        const contentType = req.headers.get("content-type") ?? "";
        const raw = Buffer.from(await req.arrayBuffer());
        let body: unknown = null;
        let parts: MpPart[] | null = null;
        const bm = /^multipart\/form-data; boundary=(\S+)$/.exec(contentType);
        if (bm) {
          parts = parseMultipart(raw, bm[1]);
        } else {
          body = JSON.parse(raw.toString("utf8"));
        }
        fbRequests.push({
          path: url.pathname,
          auth: req.headers.get("authorization"),
          body,
          contentType,
          raw,
          parts,
        });
        return Response.json({ message_id: "m_mock_fb_12345" });
      },
    });

    // Start mock media HTTP server
    mediaServer = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === "/sample.png") {
          const fakePng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
          return new Response(fakePng, { headers: { "content-type": "image/png" } });
        }
        return new Response("not found", { status: 404 });
      },
    });

    // Start mock SMTP server
    smtpServer = await startMockSmtpServer();

    // Seed SQLite WAL DB
    db = initTestDb(join(dataDir, "rustsale.db"));
    // Account 1: WhatsApp connected
    db.run(
      "INSERT INTO channel_accounts (id, channel, provider_account_key, display_name, self_external_id, enabled, connection_status) VALUES (1, 'whatsapp', 'wa-1', 'WA Main', 'me-wa-1', 1, 'connected')",
    );
    // Account 2: Messenger connected + encrypted token
    db.run(
      "INSERT INTO channel_accounts (id, channel, provider_account_key, display_name, enabled, connection_status) VALUES (2, 'messenger', 'fb-page-99', 'FB Page', 1, 'connected')",
    );
    const encTok = encryptFbToken(masterKey, 2, "page-99", "EAAB_MOCK_PAGE_TOKEN_XYZ");
    db.run(
      "INSERT INTO facebook_page_tokens (channel_account_id, page_id, access_token_encrypted, token_status) VALUES (2, 'page-99', ?, 'valid')",
      [encTok],
    );
    // Account 3: Email connected + SMTP config
    db.run(
      "INSERT INTO channel_accounts (id, channel, provider_account_key, display_name, enabled, connection_status) VALUES (3, 'email', 'sales@example.com', 'Sales Mail', 1, 'connected')",
    );
    db.run(
      "INSERT INTO smtp_servers (host, port, username, password, from_email, from_name, security, is_default) VALUES ('127.0.0.1', ?, '', '', 'sales@example.com', 'Sales', 'none', 1)",
      [smtpServer.port],
    );
    // Account 4: Disconnected WA
    db.run(
      "INSERT INTO channel_accounts (id, channel, provider_account_key, display_name, enabled, connection_status) VALUES (4, 'whatsapp', 'wa-off', 'WA Off', 1, 'disconnected')",
    );

    // Conversations
    db.run("INSERT INTO channel_conversations (id, channel_account_id, external_thread_id, kind, title) VALUES (10, 1, '84901234567@s.whatsapp.net', 'direct', 'WA Lead')");
    db.run("INSERT INTO channel_conversations (id, channel_account_id, external_thread_id, kind, title) VALUES (20, 2, 'psid-customer-777', 'direct', 'FB Lead')");
    db.run("INSERT INTO channel_conversations (id, channel_account_id, external_thread_id, kind, title) VALUES (30, 3, 'buyer@customer.test', 'email_thread', 'Email Lead')");
    db.run("INSERT INTO channel_conversations (id, channel_account_id, external_thread_id, kind, title) VALUES (40, 4, '84900000000@s.whatsapp.net', 'direct', 'WA Offline')");

    // Message + reactions + attachments for tests
    db.run("INSERT INTO messages (id, conversation_id, direction, content_type, text_content, ingested_at, status) VALUES (100, 10, 'inbound', 'text', 'Hello from customer', '2026-12-16T00:00:00Z', 'delivered')");
    db.run("INSERT INTO message_reactions (message_id, actor_external_id, reaction, count) VALUES (100, 'me-wa-1', '👍', 1), (100, 'cust-1', '👍', 1), (100, 'cust-1', '❤️', 1)");
    db.run(
      "INSERT INTO message_attachments (id, message_id, attachment_type, mime_type, file_name, size_bytes, local_path, remote_url) VALUES (500, 100, 'image', 'image/png', 'remote.png', 12, NULL, ?)",
      [`http://127.0.0.1:${mediaServer.port}/sample.png`],
    );
    db.run(
      "INSERT INTO message_attachments (id, message_id, attachment_type, mime_type, file_name, size_bytes, local_path, remote_url) VALUES (501, 100, 'file', 'application/octet-stream', 'ssrf.bin', 10, NULL, 'http://169.254.169.254/latest/meta-data')",
    );
    db.run(
      "INSERT INTO message_attachments (id, message_id, attachment_type, mime_type, file_name, size_bytes, local_path, remote_url) VALUES (502, 100, 'file', 'application/octet-stream', 'ssrf-v6-meta.bin', 10, NULL, 'https://[::ffff:169.254.169.254]/latest/meta-data')",
    );
    db.run(
      "INSERT INTO message_attachments (id, message_id, attachment_type, mime_type, file_name, size_bytes, local_path, remote_url) VALUES (503, 100, 'file', 'application/octet-stream', 'ssrf-v6-lo.bin', 10, NULL, 'https://[::ffff:127.0.0.1]/secret')",
    );
    db.run(
      "INSERT INTO message_attachments (id, message_id, attachment_type, mime_type, file_name, size_bytes, local_path, remote_url) VALUES (504, 100, 'file', 'application/octet-stream', 'ssrf-v6-10.bin', 10, NULL, 'https://[::ffff:10.0.0.2]/internal')",
    );
    db.run(
      "INSERT INTO message_attachments (id, message_id, attachment_type, mime_type, file_name, size_bytes, local_path, remote_url) VALUES (505, 100, 'file', 'application/octet-stream', 'ssrf-v6-192.bin', 10, NULL, 'https://[::ffff:192.168.1.10]/admin')",
    );
    db.run(
      "INSERT INTO message_attachments (id, message_id, attachment_type, mime_type, file_name, size_bytes, local_path, remote_url) VALUES (506, 100, 'file', 'application/octet-stream', 'ssrf-v6-loop.bin', 10, NULL, 'https://[::1]/loopback')",
    );

    worker = new MediaWorkerHarness(
      binPath,
      [
        "--stdio",
        "--data-dir",
        dataDir,
        "--secret-store",
        "env",
        "--graph-base-url",
        `http://127.0.0.1:${fbServer.port}/v26.0`,
        "--media-http-base-url",
        `http://127.0.0.1:${mediaServer.port}`,
      ],
      {
        RUSTSALE_SECRET_FACEBOOK_VAULT_KEY: masterKey.toString("base64"),
      },
    );
  });

  afterAll(async () => {
    if (worker) await worker.close();
    if (fbServer) fbServer.stop(true);
    if (mediaServer) mediaServer.stop(true);
    if (smtpServer) smtpServer.close();
    if (db) db.close();
    if (workDir) rmSync(workDir, { recursive: true, force: true });
  });

  test("startup sweep cleans attachment-spool and wa-* QR but keeps zalo-qr-*", async () => {
    const r = await worker.call("ping");
    expect(r.ok).toBe("pong");
    expect(existsSync(join(dataDir, "attachment-spool", "orphan-in.bin"))).toBe(false);
    expect(existsSync(join(dataDir, "qr-spool", "wa-stale.png"))).toBe(false);
    expect(existsSync(join(dataDir, "qr-spool", "zalo-qr-keep.png"))).toBe(true);
  });

  test("media_spool: whatsappQrPngPath generates valid zlib PNG with 0600 mode and cleans previous QR", async () => {
    const r1 = await worker.call("conversationNetwork.whatsappQrPngPath", {
      qrRaw: "2@mock-whatsapp-pairing-token-0123456789abcdef",
    });
    expect(r1.err).toBeUndefined();
    const qrPath1 = (r1.ok as { qrPath: string }).qrPath;
    expect(qrPath1.startsWith(join(dataDir, "qr-spool", "wa-"))).toBe(true);
    expect(qrPath1.endsWith(".png")).toBe(true);
    expect(existsSync(qrPath1)).toBe(true);
    expect(statSync(qrPath1).mode & 0o777).toBe(0o600);

    const png = readFileSync(qrPath1);
    // Verify PNG signature
    expect(png.subarray(0, 8)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    // Verify IHDR chunk
    expect(png.subarray(12, 16).toString("ascii")).toBe("IHDR");
    const width = png.readUInt32BE(16);
    const height = png.readUInt32BE(20);
    expect(width).toBe(height);
    expect(width).toBeGreaterThanOrEqual(29 * 4);
    // Find IDAT chunk and verify zlib decompression succeeds & matches scanline length
    const idatPos = png.indexOf(Buffer.from("IDAT", "ascii"));
    expect(idatPos).toBeGreaterThan(24);
    const idatLen = png.readUInt32BE(idatPos - 4);
    const rawPixels = inflateSync(png.subarray(idatPos + 4, idatPos + 4 + idatLen));
    expect(rawPixels.length).toBe(height * (1 + width));

    // Generating a second QR cleans up the first
    const r2 = await worker.call("conversationNetwork.whatsappQrPngPath", {
      qrRaw: "2@second-whatsapp-pairing-token-9876543210",
    });
    const qrPath2 = (r2.ok as { qrPath: string }).qrPath;
    expect(existsSync(qrPath2)).toBe(true);
    expect(existsSync(qrPath1)).toBe(false);

    // Reject empty and > 2331 byte QR
    const rEmpty = await worker.call("conversationNetwork.whatsappQrPngPath", { qrRaw: "" });
    expect(rEmpty.err?.code).toBe(-100);
    const rHuge = await worker.call("conversationNetwork.whatsappQrPngPath", { qrRaw: "A".repeat(2332) });
    expect(rHuge.err?.code).toBe(-100);
  });

  test("media_spool: stageAttachmentPaths, stagedAttachmentInfo, discardStagedAttachment + O_NOFOLLOW & RAII unlink", async () => {
    const spoolIn = join(dataDir, "attachment-spool");
    const pngPath = join(spoolIn, "in-photo.png");
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]);
    writeFileSync(pngPath, pngBytes, { mode: 0o600 });

    const stBeforeMs = Date.now();
    const st = await worker.call("conversationNetwork.stageAttachmentPaths", {
      conversationId: 10,
      paths: [pngPath],
      fileNames: ["photo.png"],
    });
    const stAfterMs = Date.now();
    expect(st.err).toBeUndefined();
    const items = st.ok as Array<{
      stagedAttachmentId: string;
      mediaType: string;
      mimeType: string;
      fileName: string;
      fileSizeBytes: number;
      expiresAt: string;
    }>;
    expect(items.length).toBe(1);
    expect(items[0].mediaType).toBe("image");
    expect(items[0].mimeType).toBe("image/png");
    expect(items[0].fileName).toBe("photo.png");
    expect(items[0].fileSizeBytes).toBe(pngBytes.length);
    // Real UTC ISO-8601 timestamp (never hardcoded) and expires_at == created_at + 86400s
    expect(items[0].expiresAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
    expect(items[0].expiresAt).not.toBe("2026-12-17T00:00:00Z");
    const stagedRow = db
      .query("SELECT created_at, expires_at FROM conversation_staged_attachments WHERE staged_attachment_id = ?")
      .get(items[0].stagedAttachmentId) as { created_at: string; expires_at: string } | null;
    expect(stagedRow).not.toBeNull();
    expect(stagedRow!.created_at).not.toBe("2026-12-16T00:00:00Z");
    expect(stagedRow!.expires_at).toBe(items[0].expiresAt);
    const createdMs = Date.parse(stagedRow!.created_at);
    const expiresMs = Date.parse(stagedRow!.expires_at);
    expect(createdMs).toBeGreaterThanOrEqual(Math.floor(stBeforeMs / 1000) * 1000 - 2000);
    expect(createdMs).toBeLessThanOrEqual(Math.ceil(stAfterMs / 1000) * 1000 + 2000);
    expect(expiresMs - createdMs).toBe(86400 * 1000);
    // RAII unlink removed source file from attachment-spool
    expect(existsSync(pngPath)).toBe(false);

    // stagedAttachmentInfo returns contained localPath inside attachments-spool with mode 0600
    const info = await worker.call("conversationNetwork.stagedAttachmentInfo", {
      stagedAttachmentId: items[0].stagedAttachmentId,
    });
    expect(info.err).toBeUndefined();
    const infoOk = info.ok as { localPath: string; mimeType: string; sizeBytes: number };
    expect(infoOk.localPath.startsWith(join(dataDir, "attachments-spool"))).toBe(true);
    expect(statSync(infoOk.localPath).mode & 0o777).toBe(0o600);
    expect(infoOk.sizeBytes).toBe(pngBytes.length);

    // Symlink inside attachment-spool MUST be rejected by O_NOFOLLOW / lstat
    const outsideFile = join(workDir, "outside-secret.txt");
    writeFileSync(outsideFile, "do-not-read");
    const symPath = join(spoolIn, "evil-symlink.png");
    symlinkSync(outsideFile, symPath);
    const badSym = await worker.call("conversationNetwork.stageAttachmentPaths", {
      conversationId: 10,
      paths: [symPath],
    });
    expect(badSym.err).toBeDefined();
    expect(existsSync(outsideFile)).toBe(true);

    // Path outside attachment-spool MUST be rejected
    const badOut = await worker.call("conversationNetwork.stageAttachmentPaths", {
      conversationId: 10,
      paths: [outsideFile],
    });
    expect(badOut.err).toBeDefined();

    // discardStagedAttachment removes file & marks DB discarded
    const disc = await worker.call("conversationNetwork.discardStagedAttachment", {
      stagedAttachmentId: items[0].stagedAttachmentId,
    });
    expect(disc.err).toBeUndefined();
    expect(existsSync(infoOk.localPath)).toBe(false);
    const infoAfter = await worker.call("conversationNetwork.stagedAttachmentInfo", {
      stagedAttachmentId: items[0].stagedAttachmentId,
    });
    expect(infoAfter.err?.code).toBe(-312);
  });

  test("media_spool: downloadAttachment downloads HTTP to 0600 spool, blocks SSRF, never returns data: base64", async () => {
    const dl = await worker.call("conversationNetwork.downloadAttachment", { attachmentId: 500 });
    expect(dl.err).toBeUndefined();
    const dlOk = dl.ok as { id: number; localPath: string; mimeType: string; sizeBytes: number };
    expect(dlOk.id).toBe(500);
    expect(dlOk.mimeType).toBe("image/png");
    expect(dlOk.localPath.startsWith(join(dataDir, "attachments-spool"))).toBe(true);
    expect(JSON.stringify(dl.ok)).not.toContain("data:");
    expect(statSync(dlOk.localPath).mode & 0o777).toBe(0o600);

    // SSRF to metadata IP & IPv4-mapped IPv6 / IPv6 loopback MUST be blocked with -311
    for (const ssrfId of [501, 502, 503, 504, 505, 506]) {
      const ssrf = await worker.call("conversationNetwork.downloadAttachment", { attachmentId: ssrfId });
      expect(ssrf.err).toBeDefined();
      expect(ssrf.err!.code).toBe(-311);
    }
  });

  test("media_spool: stageFromAttachment (RS #525) downloads remote media, hardlinks into the spool, stages it, keeps the original", async () => {
    const base = `http://127.0.0.1:${mediaServer.port}`;
    const ins = (id: number, type: string, mime: string, name: string, size: number, local: string | null, url: string | null) =>
      db.run(
        "INSERT INTO message_attachments (id, message_id, attachment_type, mime_type, file_name, size_bytes, local_path, remote_url) VALUES (?, 100, ?, ?, ?, ?, ?, ?)",
        [id, type, mime, name, size, local, url],
      );
    ins(520, "image", "image/png", "forward-me.png", 12, null, `${base}/sample.png`);
    // 8 MiB + 1 byte already cached on disk (inside the 25 MiB download cap, over the 8 MiB forward limit)
    mkdirSync(join(dataDir, "attachments-spool"), { recursive: true, mode: 0o700 });
    const bigPath = join(dataDir, "attachments-spool", "forward-big.bin");
    writeFileSync(bigPath, "x", { mode: 0o600 });
    truncateSync(bigPath, 8 * 1024 * 1024 + 1);
    ins(521, "file", "application/octet-stream", "big.bin", 8 * 1024 * 1024 + 1, bigPath, null);
    ins(522, "image", "image/png", "gone.png", 12, null, `${base}/does-not-exist.png`);
    ins(523, "image", "image/png", "nolink.png", 12, null, null);

    const st = await worker.call("conversationNetwork.stageFromAttachment", { conversationId: 10, attachmentId: 520 });
    expect(st.err).toBeUndefined();
    const items = st.ok as Array<{
      stagedAttachmentId: string;
      mediaType: string;
      mimeType: string;
      fileName: string;
      fileSizeBytes: number;
    }>;
    expect(items.length).toBe(1);
    expect(items[0].mediaType).toBe("image");
    expect(items[0].mimeType).toBe("image/png");
    expect(items[0].fileName).toBe("forward-me.png");
    expect(items[0].fileSizeBytes).toBe(12);
    const row = db
      .query("SELECT local_path, conversation_id, status FROM conversation_staged_attachments WHERE staged_attachment_id = ?")
      .get(items[0].stagedAttachmentId) as { local_path: string; conversation_id: number; status: string } | null;
    expect(row?.conversation_id).toBe(10);
    expect(row?.status).toBe("staged");
    expect(existsSync(row!.local_path)).toBe(true);
    // The original download stays in attachments-spool and DB stores a relative attachments-spool/<sha256>.<ext> path (#562)
    const orig = db.query("SELECT local_path FROM message_attachments WHERE id = 520").get() as { local_path: string };
    expect(orig.local_path.startsWith("attachments-spool/")).toBe(true);
    expect(/^attachments-spool\/[0-9a-f]{64}\.png$/.test(orig.local_path)).toBe(true);
    const origAbs = join(dataDir, orig.local_path);
    expect(statSync(origAbs).size).toBe(12);
    // The temporary hardlink is consumed by staging: nothing named fwd-* is left in the staging spool
    expect(Bun.spawnSync(["bash", "-c", `ls "${join(dataDir, "attachment-spool")}" | grep -c '^fwd-' || true`]).stdout.toString().trim()).toBe("0");

    // Same attachment to another conversation: cached file is reused and still survives
    const again = await worker.call("conversationNetwork.stageFromAttachment", { conversationId: 20, attachmentId: 520 });
    expect(again.err).toBeUndefined();
    expect((again.ok as unknown[]).length).toBe(1);
    expect(statSync(origAbs).size).toBe(12);
    expect(readFileSync(origAbs)[0]).toBe(0x89);

    // Over 8 MiB: -304, nothing staged
    const stagedBefore = (db.query("SELECT COUNT(*) AS n FROM conversation_staged_attachments").get() as { n: number }).n;
    const big = await worker.call("conversationNetwork.stageFromAttachment", { conversationId: 10, attachmentId: 521 });
    expect(big.err?.code).toBe(-304);
    expect(big.err?.message).toContain("file_too_large");
    // Expired / missing link and attachment without any source: -329 with its own message
    const gone = await worker.call("conversationNetwork.stageFromAttachment", { conversationId: 10, attachmentId: 522 });
    expect(gone.err?.code).toBe(-329);
    expect(gone.err?.message).toContain("forward_media_unavailable");
    const nolink = await worker.call("conversationNetwork.stageFromAttachment", { conversationId: 10, attachmentId: 523 });
    expect(nolink.err).toBeDefined();
    // SSRF target is refused with the same forward error
    const ssrf = await worker.call("conversationNetwork.stageFromAttachment", { conversationId: 10, attachmentId: 501 });
    expect(ssrf.err?.code).toBe(-329);
    // Bad params
    const missing = await worker.call("conversationNetwork.stageFromAttachment", { conversationId: 10, attachmentId: 99999 });
    expect(missing.err?.code).toBe(-312);
    const bad = await worker.call("conversationNetwork.stageFromAttachment", { conversationId: 0, attachmentId: 520 });
    expect(bad.err?.code).toBe(-100);
    const bad2 = await worker.call("conversationNetwork.stageFromAttachment", { conversationId: 10 });
    expect(bad2.err?.code).toBe(-100);
    const stagedAfter = (db.query("SELECT COUNT(*) AS n FROM conversation_staged_attachments").get() as { n: number }).n;
    expect(stagedAfter).toBe(stagedBefore);
  });

  test("outbox_ops: sendMessage WhatsApp queues cleanly on SQLite WAL & rejects disconnected account (-301)", async () => {
    const off = await worker.call("conversationActions.sendMessage", {
      conversationId: 40,
      text: "should fail",
    });
    expect(off.err?.code).toBe(-301);

    const wa = await worker.call("conversationActions.sendMessage", {
      conversationId: 10,
      text: "Xin chao WhatsApp WAL",
    });
    expect(wa.err).toBeUndefined();
    const msg = wa.ok as { id: number; channel: string; status: string; textContent: string };
    expect(msg.channel).toBe("whatsapp");
    expect(msg.status).toBe("queued");
    expect(msg.textContent).toBe("Xin chao WhatsApp WAL");

    const job = db
      .query("SELECT status, channel_account_id FROM message_outbox_jobs WHERE message_id = ?")
      .get(msg.id) as { status: string; channel_account_id: number } | null;
    expect(job).toEqual({ status: "pending", channel_account_id: 1 });
  });

  test("outbox_ops: sendMessage + sendBatch Messenger decrypts fb_vault token, sends Graph API, validates HUMAN_AGENT & claims staged attachment", async () => {
    const fb = await worker.call("conversationActions.sendMessage", {
      conversationId: 20,
      text: "Hello Messenger Graph",
    });
    expect(fb.err).toBeUndefined();
    expect((fb.ok as { status: string }).status).toBe("sent");
    expect(fbRequests.length).toBeGreaterThanOrEqual(1);
    const lastFb = fbRequests[fbRequests.length - 1];
    expect(lastFb.path).toBe("/v26.0/me/messages");
    expect(lastFb.auth).toBe("Bearer EAAB_MOCK_PAGE_TOKEN_XYZ");
    expect((lastFb.body as { recipient: { id: string } }).recipient.id).toBe("psid-customer-777");

    // sendBatch rejects invalid messageTag
    const badTag = await worker.call("conversationActions.sendBatch", {
      conversationId: 20,
      messageTag: "SPAM_TAG",
      parts: [{ type: "text", text: "nope" }],
    });
    expect(badTag.err?.code).toBe(-311);

    // Stage an attachment, sendBatch with HUMAN_AGENT claims it, second sendBatch fails with -303
    const spoolIn = join(dataDir, "attachment-spool");
    const docPath = join(spoolIn, "quote.pdf");
    writeFileSync(docPath, Buffer.from("%PDF-1.4\nhello\n"), { mode: 0o600 });
    const staged = await worker.call("conversationNetwork.stageAttachmentPaths", {
      conversationId: 20,
      paths: [docPath],
      fileNames: ["quote.pdf"],
    });
    const stagedId = (staged.ok as Array<{ stagedAttachmentId: string }>)[0].stagedAttachmentId;

    const batchOk = await worker.call("conversationActions.sendBatch", {
      conversationId: 20,
      clientBatchId: "cb-human-1",
      messageTag: "HUMAN_AGENT",
      parts: [
        { type: "text", text: "Human reply" },
        { type: "attachment", stagedAttachmentId: stagedId },
      ],
    });
    expect(batchOk.err).toBeUndefined();
    const bData = batchOk.ok as { clientBatchId: string; messages: Array<{ status: string }> };
    expect(bData.clientBatchId).toBe("cb-human-1");
    expect(bData.messages.length).toBe(2);
    expect(bData.messages[0].status).toBe("sent");

    // Re-claiming same staged attachment fails with -303
    const reclaim = await worker.call("conversationActions.sendBatch", {
      conversationId: 20,
      parts: [{ type: "attachment", stagedAttachmentId: stagedId }],
    });
    expect(reclaim.err?.code).toBe(-303);
  });

  test("outbox_ops: sendMessage Email sends via pure-Rul smtp.rul to mock SMTP server", async () => {
    const before = smtpServer.received.length;
    const em = await worker.call("conversationActions.sendMessage", {
      conversationId: 30,
      text: "Email body from pure Rul media worker",
    });
    expect(em.err).toBeUndefined();
    expect((em.ok as { status: string }).status).toBe("sent");
    expect(smtpServer.received.length).toBe(before + 1);
    const mail = smtpServer.received[smtpServer.received.length - 1];
    expect(mail.rcptTo).toContain("buyer@customer.test");
    expect(mail.data).toContain("Email body from pure Rul media worker");
    // RS #465: the default subject customers see must be the product name RSale, never the legacy RustSale.
    expect(mail.data).toMatch(/^Subject: RSale Message\r?$/m);
    expect(mail.data).not.toContain("RustSale");
  });

  // ---- #446 Track 1B: real multipart/form-data (Messenger) & multipart/mixed (Email) ----
  function stageRow(
    conversationId: number,
    o: { fileName: string; mime: string; mediaType: string; bytes: Buffer | null; sparse?: number; asSymlinkTo?: string },
  ): { id: string; path: string } {
    const dir = join(dataDir, "attachments-spool");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const id = `stg-${randomBytes(6).toString("hex")}`;
    const path = join(dir, `${id}.bin`);
    if (o.asSymlinkTo) {
      symlinkSync(o.asSymlinkTo, path);
    } else if (o.sparse) {
      writeFileSync(path, Buffer.alloc(0), { mode: 0o600 });
      truncateSync(path, o.sparse);
    } else if (o.bytes) {
      writeFileSync(path, o.bytes, { mode: 0o600 });
    }
    db.run(
      "INSERT INTO conversation_staged_attachments (id, conversation_id, staged_attachment_id, media_type, mime_type, file_name, file_size_bytes, local_path, status, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'staged', '2099-01-01T00:00:00Z', '2026-12-18T00:00:00Z')",
      [id, conversationId, id, o.mediaType, o.mime, o.fileName, o.bytes ? o.bytes.length : (o.sparse ?? 0), path],
    );
    return { id, path };
  }

  const PDF = Buffer.concat([Buffer.from("%PDF-1.7\n%\xe2\xe3\xcf\xd3\n", "latin1"), randomBytes(5000), Buffer.from("\r\n--RSaleBoundary\r\n%%EOF\n")]);
  const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), randomBytes(3000)]);
  const ZIP = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.alloc(300, 0), randomBytes(70000)]);
  const DOCX = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x06, 0x00]), randomBytes(40000), Buffer.from("word/document.xml")]);

  async function sendAtt(conv: number, parts: unknown[], extra: Record<string, unknown> = {}) {
    return await worker.call("conversationActions.sendBatch", { conversationId: conv, parts, ...extra });
  }

  test("Messenger multipart: PDF + caption -> text message then real multipart/form-data with byte-exact filedata, row persisted", async () => {
    const st = stageRow(20, { fileName: "bao-gia.pdf", mime: "application/pdf", mediaType: "file", bytes: PDF });
    const before = fbRequests.length;
    const r = await sendAtt(
      20,
      [
        { type: "text", text: "Báo giá đính kèm" },
        { type: "attachment", stagedAttachmentId: st.id },
      ],
      { messageTag: "HUMAN_AGENT" },
    );
    expect(r.err).toBeUndefined();
    const msgs = (r.ok as { messages: Array<{ status: string }> }).messages;
    expect(msgs.length).toBe(2);
    expect(msgs.every((m) => m.status === "sent")).toBe(true);
    const reqs = fbRequests.slice(before);
    expect(reqs.length).toBe(2);
    expect(reqs[0].contentType).toBe("application/json");
    expect((reqs[0].body as { message: { text: string } }).message.text).toBe("Báo giá đính kèm");
    const mp = reqs[1];
    expect(mp.path).toBe("/v26.0/me/messages");
    expect(mp.auth).toBe("Bearer EAAB_MOCK_PAGE_TOKEN_XYZ");
    expect(mp.contentType).toMatch(/^multipart\/form-data; boundary=----RSaleBoundary[0-9a-f]{16}$/);
    expect(mp.parts).not.toBeNull();
    const byName = new Map(mp.parts!.map((x) => [x.name, x]));
    expect(mp.parts!.map((x) => x.name)).toEqual(["recipient", "messaging_type", "tag", "message", "filedata"]);
    expect(JSON.parse(byName.get("recipient")!.data.toString())).toEqual({ id: "psid-customer-777" });
    expect(byName.get("messaging_type")!.data.toString()).toBe("MESSAGE_TAG");
    expect(byName.get("tag")!.data.toString()).toBe("HUMAN_AGENT");
    expect(JSON.parse(byName.get("message")!.data.toString())).toEqual({
      attachment: { type: "file", payload: { is_reusable: false } },
    });
    const fd = byName.get("filedata")!;
    expect(fd.filename).toBe("bao-gia.pdf");
    expect(fd.contentType).toBe("application/pdf");
    expect(Buffer.compare(fd.data, PDF)).toBe(0);
    // persisted attachment row + message content_type
    const row = db.query("SELECT a.attachment_type AS t, a.file_name AS f, a.mime_type AS m, a.size_bytes AS s, a.local_path AS p, a.created_at AS c, m.content_type AS ct FROM message_attachments a JOIN messages m ON m.id = a.message_id WHERE a.local_path = ?").get(st.path) as
      | { t: string; f: string; m: string; s: number; p: string; c: string; ct: string }
      | null;
    expect(row).not.toBeNull();
    expect(row!.f).toBe("bao-gia.pdf");
    expect(row!.m).toBe("application/pdf");
    expect(row!.s).toBe(PDF.length);
    expect(row!.c).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
    expect(row!.ct).toBe(row!.t);
    // the staged row was claimed
    const stRow = db.query("SELECT status FROM conversation_staged_attachments WHERE staged_attachment_id = ?").get(st.id) as { status: string };
    expect(stRow.status).not.toBe("staged");
  });

  test("Messenger multipart: attachment-only PNG/ZIP/DOCX/mp4/ogg -> correct type, RESPONSE, no tag, exact bytes", async () => {
    const cases: Array<[string, string, string, Buffer, string]> = [
      ["anh.png", "image/png", "image", PNG, "image"],
      ["goi.zip", "application/zip", "file", ZIP, "file"],
      ["hop-dong.docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document", "file", DOCX, "file"],
      ["clip.mp4", "video/mp4", "video", randomBytes(2048), "video"],
      ["voice.ogg", "audio/ogg", "audio", randomBytes(2048), "audio"],
    ];
    for (const [fileName, mime, mediaType, bytes, gtype] of cases) {
      const st = stageRow(20, { fileName, mime, mediaType, bytes });
      const before = fbRequests.length;
      const r = await sendAtt(20, [{ type: "attachment", stagedAttachmentId: st.id }]);
      expect(r.err).toBeUndefined();
      const reqs = fbRequests.slice(before);
      expect(reqs.length).toBe(1);
      const names = reqs[0].parts!.map((x) => x.name);
      expect(names).toEqual(["recipient", "messaging_type", "message", "filedata"]);
      const byName = new Map(reqs[0].parts!.map((x) => [x.name, x]));
      expect(byName.get("messaging_type")!.data.toString()).toBe("RESPONSE");
      expect(JSON.parse(byName.get("message")!.data.toString()).attachment.type).toBe(gtype);
      expect(byName.get("filedata")!.filename).toBe(fileName);
      expect(byName.get("filedata")!.contentType).toBe(mime);
      expect(Buffer.compare(byName.get("filedata")!.data, bytes)).toBe(0);
      const n = db.query("SELECT COUNT(*) AS n FROM message_attachments WHERE local_path = ?").get(st.path) as { n: number };
      expect(n.n).toBe(1);
    }
  });

  test("Messenger multipart: CRLF / quote / path-traversal in file name and mime cannot inject headers or parts", async () => {
    const evilName = 'a\r\nX-Evil: 1\r\n"b/../..\\c\0.pdf';
    const st = stageRow(20, { fileName: evilName, mime: "application/pdf\r\nX-Evil: 2", mediaType: "file", bytes: PDF });
    const before = fbRequests.length;
    const r = await sendAtt(20, [{ type: "attachment", stagedAttachmentId: st.id }]);
    expect(r.err).toBeUndefined();
    const mp = fbRequests.slice(before)[0];
    expect(mp.parts).not.toBeNull();
    expect(mp.parts!.length).toBe(4); // no injected extra part
    const fd = mp.parts!.find((x) => x.name === "filedata")!;
    expect(fd.headers.split("\r\n").length).toBe(2); // Content-Disposition + Content-Type only
    expect(fd.headers).not.toMatch(/\r\nX-Evil/i);
    expect(fd.filename).not.toBeNull();
    expect(fd.filename!).not.toMatch(/[\r\n"\\/\0]/);
    expect(fd.filename!.endsWith(".pdf")).toBe(true);
    expect(fd.contentType).toBe("application/octet-stream");
    expect(Buffer.compare(fd.data, PDF)).toBe(0);
    const raw = mp.raw.toString("latin1");
    expect(raw.split("\r\n").filter((l) => l.startsWith("X-Evil")).length).toBe(0);
  });

  test("Messenger multipart: caption carried on the attachment part is sent as its own text message first", async () => {
    const st = stageRow(20, { fileName: "anh.png", mime: "image/png", mediaType: "image", bytes: PNG });
    const before = fbRequests.length;
    const r = await sendAtt(20, [{ type: "attachment", stagedAttachmentId: st.id, text: "Chú thích ảnh" }]);
    expect(r.err).toBeUndefined();
    const reqs = fbRequests.slice(before);
    expect(reqs.length).toBe(2);
    expect((reqs[0].body as { message: { text: string } }).message.text).toBe("Chú thích ảnh");
    const fd = reqs[1].parts!.find((x) => x.name === "filedata")!;
    expect(Buffer.compare(fd.data, PNG)).toBe(0);
    const n = db.query("SELECT COUNT(*) AS n FROM message_attachments WHERE local_path = ?").get(st.path) as { n: number };
    expect(n.n).toBe(1);
  });

  test("WhatsApp sendBatch: PDF + PNG queued with message_attachments + content_type + job; staged rows claimed (wa-worker contract)", async () => {
    const cases: Array<[string, string, string, Buffer, string]> = [
      ["bao-gia.pdf", "application/pdf", "file", PDF, "file"],
      ["anh.png", "image/png", "image", PNG, "image"],
    ];
    for (const withText of [false, true]) {
      const staged = cases.map(([fileName, mime, mediaType, bytes]) => stageRow(10, { fileName, mime, mediaType, bytes }));
      const parts: unknown[] = staged.map((st) => ({ type: "attachment", stagedAttachmentId: st.id }));
      if (withText) (parts[0] as Record<string, unknown>).text = "Báo giá WhatsApp";
      const r = await sendAtt(10, parts);
      expect(r.err).toBeUndefined();
      const msgs = (r.ok as { messages: Array<{ id: number; status: string; channel: string }> }).messages;
      expect(msgs.length).toBe(2); // caption rides on the attachment message (WhatsApp)
      expect(msgs.every((m) => m.status === "queued" && m.channel === "whatsapp")).toBe(true);
      for (let i = 0; i < cases.length; i++) {
        const [fileName, mime, mediaType, bytes] = cases[i];
        const row = db
          .query(
            "SELECT a.message_id AS mid, a.attachment_type AS t, a.file_name AS f, a.mime_type AS m, a.size_bytes AS s, a.created_at AS c, m.content_type AS ct, m.status AS st FROM message_attachments a JOIN messages m ON m.id = a.message_id WHERE a.local_path = ?",
          )
          .get(staged[i].path) as
          | { mid: number; t: string; f: string; m: string; s: number; c: string; ct: string; st: string }
          | null;
        expect(row).not.toBeNull();
        expect(row!.t).toBe(mediaType);
        expect(row!.ct).toBe(mediaType);
        expect(row!.f).toBe(fileName);
        expect(row!.m).toBe(mime);
        expect(row!.s).toBe(bytes.length);
        expect(row!.c).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
        expect(row!.st).toBe("queued");
        if (withText && i === 0) {
          const tx = db.query("SELECT text_content AS t FROM messages WHERE id = ?").get(row!.mid) as { t: string | null };
          expect(tx.t).toBe("Báo giá WhatsApp");
        }
        expect(staged[i].path.startsWith(join(dataDir, "attachments-spool") + "/")).toBe(true);
        const job = db.query("SELECT status, channel_account_id FROM message_outbox_jobs WHERE message_id = ?").get(row!.mid) as
          | { status: string; channel_account_id: number }
          | null;
        expect(job).toEqual({ status: "pending", channel_account_id: 1 });
        const stRow = db.query("SELECT status, claimed_at FROM conversation_staged_attachments WHERE staged_attachment_id = ?").get(staged[i].id) as {
          status: string;
          claimed_at: string | null;
        };
        expect(stRow.status).toBe("claimed");
        expect(stRow.claimed_at).not.toBeNull();
      }
    }
  });

  describe("Messenger multipart over real TLS (16 KiB chunked write path)", () => {
    let tlsDir = "";
    let tlsServer: ReturnType<typeof Bun.serve> | null = null;
    let tlsWorker: MediaWorkerHarness | null = null;
    let dropServer: tlsmod.Server | null = null;
    let dropWorker: MediaWorkerHarness | null = null;
    const tlsReqs: { contentType: string; raw: Buffer; parts: MpPart[] | null }[] = [];

    beforeAll(async () => {
      tlsDir = mkdtempSync(join(tmpdir(), "rsv4-media-tls-"));
      const key = join(tlsDir, "key.pem");
      const crt = join(tlsDir, "cert.pem");
      const gen = Bun.spawnSync([
        "openssl", "req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes",
        "-keyout", key, "-out", crt, "-days", "2", "-subj", "/CN=localhost", "-addext", "subjectAltName=DNS:localhost",
      ]);
      if (gen.exitCode !== 0) throw new Error(`openssl failed: ${gen.stderr.toString()}`);
      tlsServer = Bun.serve({
        hostname: "::",
        port: 0,
        tls: { cert: Bun.file(crt), key: Bun.file(key) },
        async fetch(req) {
          const contentType = req.headers.get("content-type") ?? "";
          const raw = Buffer.from(await req.arrayBuffer());
          const bm = /^multipart\/form-data; boundary=(\S+)$/.exec(contentType);
          tlsReqs.push({ contentType, raw, parts: bm ? parseMultipart(raw, bm[1]) : null });
          return Response.json({ message_id: "m_tls_1" });
        },
      });
      tlsWorker = new MediaWorkerHarness(
        binPath,
        ["--stdio", "--data-dir", dataDir, "--secret-store", "env", "--graph-base-url", `https://localhost:${tlsServer.port}/v26.0`],
        { RUSTSALE_SECRET_FACEBOOK_VAULT_KEY: masterKey.toString("base64"), SSL_CERT_FILE: crt },
      );
      dropServer = tlsmod.createServer({ key: readFileSync(key), cert: readFileSync(crt) }, (sock) => {
        let seen = 0;
        sock.on("error", () => {});
        sock.on("data", (d) => {
          seen += d.length;
          if (seen > 40000) sock.destroy(); // hard drop in the middle of the upload
        });
      });
      await new Promise<void>((res) => dropServer!.listen(0, "::", res));
      const dport = (dropServer.address() as net.AddressInfo).port;
      dropWorker = new MediaWorkerHarness(
        binPath,
        ["--stdio", "--data-dir", dataDir, "--secret-store", "env", "--graph-base-url", `https://localhost:${dport}/v26.0`],
        { RUSTSALE_SECRET_FACEBOOK_VAULT_KEY: masterKey.toString("base64"), SSL_CERT_FILE: crt },
      );
    });

    afterAll(async () => {
      if (tlsWorker) await tlsWorker.close();
      if (dropWorker) await dropWorker.close();
      if (dropServer) dropServer.close();
      if (tlsServer) tlsServer.stop(true);
      if (tlsDir) rmSync(tlsDir, { recursive: true, force: true });
    });

    test("1 B, 16 KiB -/+1, 100 KiB and 3 MiB bodies arrive byte-exact through TLS", async () => {
      const sizes = [1, 16383, 16384, 16385, 100_000, 3 * 1024 * 1024];
      for (const n of sizes) {
        const bytes = randomBytes(n);
        const st = stageRow(20, { fileName: `tls-${n}.bin`, mime: "application/octet-stream", mediaType: "file", bytes });
        const before = tlsReqs.length;
        const r = await tlsWorker!.call("conversationActions.sendBatch", {
          conversationId: 20,
          parts: [{ type: "attachment", stagedAttachmentId: st.id }],
        });
        expect(r.err).toBeUndefined();
        expect(tlsReqs.length).toBe(before + 1);
        const got = tlsReqs[tlsReqs.length - 1];
        expect(got.contentType).toMatch(/^multipart\/form-data; boundary=----RSaleBoundary[0-9a-f]{16}$/);
        expect(got.parts).not.toBeNull();
        const fd = got.parts!.find((x) => x.name === "filedata")!;
        expect(fd.filename).toBe(`tls-${n}.bin`);
        expect(fd.data.length).toBe(n);
        expect(Buffer.compare(fd.data, bytes)).toBe(0);
      }
    });

    test("server hard-drops the connection mid-upload: worker survives (no SIGPIPE), reports failed, no hang, no message_attachments row", async () => {
      const bytes = randomBytes(2 * 1024 * 1024);
      const st = stageRow(20, { fileName: "drop.bin", mime: "application/octet-stream", mediaType: "file", bytes });
      const t0 = Date.now();
      const r = await dropWorker!.call("conversationActions.sendBatch", {
        conversationId: 20,
        parts: [{ type: "attachment", stagedAttachmentId: st.id }],
      });
      expect(Date.now() - t0).toBeLessThan(30000);
      const first = (r.ok as { messages?: Array<{ status: string }> } | undefined)?.messages?.[0]?.status;
      expect(r.err !== undefined || first === "failed").toBe(true);
      // worker is still alive and answers
      expect(dropWorker!.proc.exitCode).toBeNull();
      expect(dropWorker!.proc.signalCode).toBeNull();
      const ping = await dropWorker!.call("ping", {});
      expect(ping.err).toBeUndefined();
      // failed upload persists no message_attachments row for this file (oatt::finish skipped);
      // the staged row stays 'claimed' (claim happens before the send, same as master behaviour)
      const att = db.query("SELECT COUNT(*) AS n FROM message_attachments WHERE file_name = 'drop.bin'").get() as { n: number };
      expect(att.n).toBe(0);
    });
  });

  test("Messenger multipart: invalid path / missing file / over 25 MiB -> -321 / -322 / -323 and staged row not consumed", async () => {
    // path outside attachments-spool
    const outside = join(workDir, "outside.pdf");
    writeFileSync(outside, PDF, { mode: 0o600 });
    const a = stageRow(20, { fileName: "x.pdf", mime: "application/pdf", mediaType: "file", bytes: PDF });
    db.run("UPDATE conversation_staged_attachments SET local_path = ? WHERE staged_attachment_id = ?", [outside, a.id]);
    const before = fbRequests.length;
    const ra = await sendAtt(20, [{ type: "attachment", stagedAttachmentId: a.id }]);
    expect(ra.err?.code).toBe(-321);
    // missing file
    const b = stageRow(20, { fileName: "y.pdf", mime: "application/pdf", mediaType: "file", bytes: PDF });
    rmSync(b.path);
    const rb = await sendAtt(20, [{ type: "attachment", stagedAttachmentId: b.id }]);
    expect(rb.err?.code).toBe(-322);
    // symlink inside the spool (O_NOFOLLOW)
    const c = stageRow(20, { fileName: "z.pdf", mime: "application/pdf", mediaType: "file", bytes: null, asSymlinkTo: outside });
    const rc = await sendAtt(20, [{ type: "attachment", stagedAttachmentId: c.id }]);
    expect([-321, -322]).toContain(rc.err?.code as number);
    // 25 MiB + 1
    const d = stageRow(20, { fileName: "big.bin", mime: "application/octet-stream", mediaType: "file", bytes: null, sparse: 25 * 1024 * 1024 + 1 });
    const rd = await sendAtt(20, [{ type: "attachment", stagedAttachmentId: d.id }]);
    expect(rd.err?.code).toBe(-323);
    expect(fbRequests.length).toBe(before); // nothing was sent
    for (const x of [a, b, c, d]) {
      const row = db.query("SELECT status FROM conversation_staged_attachments WHERE staged_attachment_id = ?").get(x.id) as { status: string };
      expect(row.status).toBe("staged");
    }
  });

  function decodeMail(data: string): { head: string; boundary: string; parts: { headers: string; body: string }[] } {
    const sep = data.indexOf("\r\n\r\n");
    const head = data.slice(0, sep);
    const m = /Content-Type: multipart\/mixed; boundary="([^"]+)"/i.exec(head);
    expect(m).not.toBeNull();
    const boundary = m![1];
    const bodyAll = data.slice(sep + 4);
    const segs = bodyAll.split(`--${boundary}`);
    expect(segs[0].trim()).toBe(""); // no preamble content
    expect(segs[segs.length - 1].trim()).toBe("--"); // closing delimiter
    const parts = segs.slice(1, -1).map((seg) => {
      const body = seg.replace(/^\r\n/, "").replace(/\r\n$/, "");
      const i = body.indexOf("\r\n\r\n");
      return { headers: body.slice(0, i), body: body.slice(i + 4) };
    });
    return { head, boundary, parts };
  }

  test("Email multipart/mixed: UTF-8 text part + base64 PDF/PNG/ZIP decode byte-for-byte, rows persisted", async () => {
    const cases: Array<[string, string, string, Buffer]> = [
      ["bao-gia.pdf", "application/pdf", "file", PDF],
      ["anh.png", "image/png", "image", PNG],
      ["goi.zip", "application/zip", "file", ZIP],
    ];
    for (const [fileName, mime, mediaType, bytes] of cases) {
      const st = stageRow(30, { fileName, mime, mediaType, bytes });
      const before = smtpServer.received.length;
      const r = await sendAtt(30, [
        { type: "attachment", stagedAttachmentId: st.id, text: "Kính gửi anh/chị — báo giá đính kèm ✔" },
      ]);
      expect(r.err).toBeUndefined();
      expect(smtpServer.received.length).toBe(before + 1);
      const mail = smtpServer.received[smtpServer.received.length - 1];
      expect(mail.rcptTo).toContain("buyer@customer.test");
      const mime1 = decodeMail(mail.data);
      expect(mime1.parts.length).toBe(2);
      expect(mime1.parts[0].headers).toContain("Content-Type: text/plain; charset=UTF-8");
      expect(mime1.parts[0].headers).toContain("Content-Transfer-Encoding: 8bit");
      expect(mime1.parts[0].body).toContain("Kính gửi anh/chị — báo giá đính kèm ✔");
      const ph = mime1.parts[1].headers;
      expect(ph).toContain(`Content-Type: ${mime}; name="${fileName}"`);
      expect(ph).toContain(`Content-Disposition: attachment; filename="${fileName}"`);
      expect(ph).toContain("Content-Transfer-Encoding: base64");
      const lines = mime1.parts[1].body.split("\r\n").filter((l) => l.length > 0);
      expect(lines.every((l) => l.length <= 76)).toBe(true);
      expect(lines.slice(0, -1).every((l) => l.length === 76)).toBe(true);
      expect(Buffer.compare(Buffer.from(lines.join(""), "base64"), bytes)).toBe(0);
      const row = db.query("SELECT file_name AS f, mime_type AS m, size_bytes AS s, attachment_type AS t, created_at AS c FROM message_attachments WHERE local_path = ?").get(st.path) as
        | { f: string; m: string; s: number; t: string; c: string }
        | null;
      expect(row).not.toBeNull();
      expect(row!.f).toBe(fileName);
      expect(row!.m).toBe(mime);
      expect(row!.s).toBe(bytes.length);
      expect(row!.c).toMatch(/^\d{4}-\d\d-\d\dT/);
    }
  });

  test("Email multipart/mixed: CRLF injection in file name / mime cannot add headers or parts; > 16 MiB -> -323", async () => {
    const st = stageRow(30, {
      fileName: 'x\r\nBcc: evil@attacker.test\r\n"y/../z.pdf',
      mime: "application/pdf\r\nBcc: evil@attacker.test",
      mediaType: "file",
      bytes: PDF,
    });
    const before = smtpServer.received.length;
    const r = await sendAtt(30, [{ type: "attachment", stagedAttachmentId: st.id, text: "inj\r\nBcc: evil@attacker.test" }]);
    expect(r.err).toBeUndefined();
    const mail = smtpServer.received[smtpServer.received.length - 1];
    expect(smtpServer.received.length).toBe(before + 1);
    const hdrBlock = mail.data.slice(0, mail.data.indexOf("\r\n\r\n"));
    expect(hdrBlock).not.toMatch(/^Bcc:/im);
    const d = decodeMail(mail.data);
    expect(d.parts.length).toBe(2);
    expect(d.parts[1].headers.split("\r\n").length).toBe(3);
    expect(d.parts[1].headers).not.toMatch(/\r\nBcc:/i);
    const fnm = /filename="([^"]*)"/.exec(d.parts[1].headers)!;
    expect(fnm[1]).not.toMatch(/[\r\n"\\/]/);
    expect(fnm[1].endsWith(".pdf")).toBe(true);
    // over 16 MiB raw for email
    const big = stageRow(30, { fileName: "big.bin", mime: "application/octet-stream", mediaType: "file", bytes: null, sparse: 16 * 1024 * 1024 + 1 });
    const rb = await sendAtt(30, [{ type: "attachment", stagedAttachmentId: big.id }]);
    expect(rb.err?.code).toBe(-323);
    expect(smtpServer.received.length).toBe(before + 1);
  });

  test("outbox_ops: startDirect, forwardMessage, messageReactions, importGroupMembers", async () => {
    // startDirect creates new WhatsApp conversation + queues initial message
    const sd = await worker.call("conversationNetwork.startDirect", {
      channelAccountId: 1,
      phoneOrExternalId: "84988887777",
      displayName: "New WA Lead",
      initialMessage: "Chao anh chi",
    });
    expect(sd.err).toBeUndefined();
    const sdOk = sd.ok as { id: number; conversationId: number; channel: string; status: string; textContent: string };
    expect(sdOk.id).toBeGreaterThan(0);
    expect(sdOk.conversationId).toBeGreaterThan(0);
    expect(sdOk.channel).toBe("whatsapp");
    expect(sdOk.status).toBe("queued");
    expect(sdOk.textContent).toBe("Chao anh chi");

    // forwardMessage copies message 100 to new conversation
    const fwd = await worker.call("conversationNetwork.forwardMessage", {
      sourceMessageId: 100,
      targetConversationIds: [sdOk.conversationId],
      clientOperationId: "fwd-op-1",
    });
    expect(fwd.err).toBeUndefined();
    const fwdOk = fwd.ok as { status: string; targets: Array<{ targetConversationId: number; status: string }> };
    expect(fwdOk.status).toBe("queued");
    expect(fwdOk.targets[0].targetConversationId).toBe(sdOk.conversationId);
    expect(fwdOk.targets[0].status).toBe("queued");

    // messageReactions aggregates message 100 reactions
    const rx = await worker.call("conversationActions.messageReactions", {
      messageIds: [100],
    });
    expect(rx.err).toBeUndefined();
    const rxMap = rx.ok as Record<string, Array<{ reactionIcon: string; count: number; includesMe: boolean }>>;
    expect(rxMap["100"].length).toBe(2);
    const thumbs = rxMap["100"].find((r) => r.reactionIcon === "👍");
    expect(thumbs).toEqual({ reactionIcon: "👍", count: 2, includesMe: true, actors: [] });

    // importGroupMembers imports members into leads + assigns new category
    const imp = await worker.call("conversationNetwork.importGroupMembers", {
      conversation_id: 10,
      members: [
        { external_id: "uid-m1", display_name: "Member One", phone: "0901112223" },
        { external_id: "uid-m2", display_name: "Member Two", phone: "0904445556" },
      ],
      new_category_name: "VIP Group",
      skip_existing: false,
    });
    expect(imp.err).toBeUndefined();
    const impOk = imp.ok as { imported_count: number; assigned_category_ids: number[] };
    expect(impOk.imported_count).toBe(2);
    expect(impOk.assigned_category_ids.length).toBe(1);
    const leadCount = db.query("SELECT COUNT(*) as c FROM leads WHERE zalo_uid IN ('uid-m1','uid-m2')").get() as { c: number };
    expect(leadCount.c).toBe(2);
  });

  test("regression: real UTC timestamps in outbox_ops (never hardcoded), uppercase SMTP security (NONE/STARTTLS/SSL_TLS/SSL/TLS), worker.info & --flag= CLI", async () => {
    // 1. Real UTC timestamp in outbox_ops sendMessage & DB tables
    const beforeMs = Date.now();
    const wa = await worker.call("conversationActions.sendMessage", {
      conversationId: 10,
      text: "Timestamp regression check",
    });
    const afterMs = Date.now();
    expect(wa.err).toBeUndefined();
    const msg = wa.ok as { id: number; occurredAt: string };
    expect(msg.occurredAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
    expect(msg.occurredAt).not.toBe("2026-12-16T00:00:00Z");
    const occMs = Date.parse(msg.occurredAt);
    expect(occMs).toBeGreaterThanOrEqual(Math.floor(beforeMs / 1000) * 1000 - 2000);
    expect(occMs).toBeLessThanOrEqual(Math.ceil(afterMs / 1000) * 1000 + 2000);
    const dbMsg = db.query("SELECT ingested_at FROM messages WHERE id = ?").get(msg.id) as { ingested_at: string };
    expect(dbMsg.ingested_at).toBe(msg.occurredAt);
    const dbJob = db.query("SELECT created_at, next_attempt_at FROM message_outbox_jobs WHERE message_id = ?").get(msg.id) as {
      created_at: string;
      next_attempt_at: string;
    };
    expect(dbJob.created_at).toBe(msg.occurredAt);
    expect(dbJob.next_attempt_at).toBe(msg.occurredAt);

    // 2. Uppercase SMTP security = "NONE" succeeds on plaintext mock SMTP
    db.run("UPDATE smtp_servers SET security = 'NONE', port = ?", [smtpServer.port]);
    const beforeNone = smtpServer.received.length;
    const emNone = await worker.call("conversationActions.sendMessage", {
      conversationId: 30,
      text: "Uppercase NONE security test",
    });
    expect(emNone.err).toBeUndefined();
    expect((emNone.ok as { status: string }).status).toBe("sent");
    expect(smtpServer.received.length).toBe(beforeNone + 1);

    // 3. Uppercase SMTP security = "STARTTLS" sends EHLO then STARTTLS on wire
    const starttlsEvents: string[] = [];
    const starttlsProbe = await new Promise<{ port: number; close: () => void }>((res) => {
      const srv = net.createServer((sock) => {
        let buf = "";
        sock.write("220 starttls-probe.local ESMTP ready\r\n");
        sock.on("data", (chunk) => {
          buf += chunk.toString("utf8");
          let idx: number;
          while ((idx = buf.indexOf("\r\n")) >= 0) {
            const line = buf.slice(0, idx);
            buf = buf.slice(idx + 2);
            const up = line.toUpperCase();
            if (up.startsWith("EHLO")) {
              starttlsEvents.push("EHLO");
              sock.write("250-starttls-probe.local\r\n250 STARTTLS\r\n");
            } else if (up === "STARTTLS") {
              starttlsEvents.push("STARTTLS");
              sock.write("454 TLS not available in mock\r\n");
              sock.end();
            }
          }
        });
      });
      srv.listen(0, "127.0.0.1", () => {
        res({ port: (srv.address() as net.AddressInfo).port, close: () => srv.close() });
      });
    });
    try {
      db.run("UPDATE smtp_servers SET security = 'STARTTLS', port = ?", [starttlsProbe.port]);
      await worker.call("conversationActions.sendMessage", {
        conversationId: 30,
        text: "STARTTLS wire check",
      });
      expect(starttlsEvents).toEqual(["EHLO", "STARTTLS"]);
    } finally {
      starttlsProbe.close();
    }

    // 4. Uppercase SMTP security = "SSL_TLS" and "SSL/TLS" initiate immediate TLS ClientHello (0x16 0x03) without waiting for 220
    for (const secMode of ["SSL_TLS", "SSL/TLS"]) {
      let sawTlsClientHello = false;
      const tlsProbe = await new Promise<{ port: number; close: () => void }>((res) => {
        const srv = net.createServer((sock) => {
          sock.once("data", (chunk) => {
            if (chunk.length >= 2 && chunk[0] === 0x16 && chunk[1] === 0x03) {
              sawTlsClientHello = true;
            }
            sock.destroy();
          });
        });
        srv.listen(0, "127.0.0.1", () => {
          res({ port: (srv.address() as net.AddressInfo).port, close: () => srv.close() });
        });
      });
      try {
        db.run("UPDATE smtp_servers SET security = ?, port = ?", [secMode, tlsProbe.port]);
        await worker.call("conversationActions.sendMessage", {
          conversationId: 30,
          text: `Implicit TLS wire check ${secMode}`,
        });
        expect(sawTlsClientHello).toBe(true);
      } finally {
        tlsProbe.close();
      }
    }
    // Restore original SMTP row
    db.run("UPDATE smtp_servers SET security = 'none', port = ?", [smtpServer.port]);

    // 5. worker.info alias matches media.info
    const wInfo = await worker.call("worker.info");
    const mInfo = await worker.call("media.info");
    expect(wInfo.err).toBeUndefined();
    expect(wInfo.ok).toEqual(mInfo.ok);
    expect((wInfo.ok as { name: string; pureRul: boolean }).name).toBe("rsale-media-worker");
    expect((wInfo.ok as { pureRul: boolean }).pureRul).toBe(true);

    // 6. CLI --flag=<val> form works for --data-dir=, --secret-store=, --secrets-dir=
    const eqWorker = new MediaWorkerHarness(
      binPath,
      [
        "--stdio",
        `--data-dir=${dataDir}`,
        "--secret-store=env",
        `--secrets-dir=${dataDir}`,
      ],
      {
        RUSTSALE_SECRET_FACEBOOK_VAULT_KEY: masterKey.toString("base64"),
      },
    );
    try {
      const eqInfo = await eqWorker.call("worker.info");
      expect(eqInfo.err).toBeUndefined();
      expect((eqInfo.ok as { name: string }).name).toBe("rsale-media-worker");
      const eqRx = await eqWorker.call("conversationActions.messageReactions", { messageIds: [100] });
      expect(eqRx.err).toBeUndefined();
      const eqMap = eqRx.ok as Record<string, Array<{ reactionIcon: string }>>;
      expect(eqMap["100"].length).toBe(2);
    } finally {
      await eqWorker.close();
    }
  });
});

// RS #446 Track 1B: conversationNetwork.stageClipboardImage (pure Rul: fork+execvp, 0 shell).
describe("rsale-media-worker stageClipboardImage (#446)", () => {
  let workDir = "";
  let dataDir = "";
  let mockDir = "";
  let db!: Database;
  let worker!: MediaWorkerHarness;

  const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), randomBytes(64)]);
  const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), randomBytes(64)]);
  const WEBP = Buffer.concat([Buffer.from("RIFF"), Buffer.from([0x40, 0, 0, 0]), Buffer.from("WEBP"), randomBytes(64)]);
  const GIF = Buffer.concat([Buffer.from("GIF89a"), randomBytes(64)]);
  const MiB = 1024 * 1024;

  function setClip(tool: "wl-paste" | "xclip", mime: string | null, payload: Buffer | null, mode = "normal"): void {
    for (const f of ["mime", "payload", "mode"]) rmSync(join(mockDir, `${tool}.${f}`), { force: true });
    if (mime !== null) writeFileSync(join(mockDir, `${tool}.mime`), mime);
    if (payload !== null) writeFileSync(join(mockDir, `${tool}.payload`), payload);
    writeFileSync(join(mockDir, `${tool}.mode`), mode);
  }
  function resetClip(): void {
    setClip("wl-paste", null, null);
    setClip("xclip", null, null);
    rmSync(join(mockDir, "calls.log"), { force: true });
  }
  function mockScript(tool: string): string {
    return `#!/bin/sh
D="${mockDir}"
echo "${tool} $*" >> "$D/calls.log"
mode=$(cat "$D/${tool}.mode" 2>/dev/null || echo normal)
[ "$mode" = hang ] && exec sleep 30
want=""
while [ $# -gt 0 ]; do
  if [ "$1" = "-t" ] || [ "$1" = "--type" ]; then want="$2"; shift; fi
  shift
done
[ -f "$D/${tool}.payload" ] || exit 1
[ "$(cat "$D/${tool}.mime" 2>/dev/null)" = "$want" ] || exit 1
exec cat "$D/${tool}.payload"
`;
  }
  const pids = () => (worker.proc as { pid: number }).pid;
  const fdCount = () => Bun.spawnSync(["ls", `/proc/${pids()}/fd`]).stdout.toString().trim().split("\n").length;
  const children = () =>
    Bun.spawnSync(["ps", "-o", "pid=,stat=", "--ppid", String(pids())]).stdout.toString().trim();

  beforeAll(async () => {
    workDir = mkdtempSync(join(tmpdir(), "rsv4-clip-e2e-"));
    const prebuilt = process.env.RSALE_MEDIA_WORKER_BIN || process.env.RUSTSALE_MEDIA_WORKER_BIN;
    let mediaBin = "";
    if (prebuilt && existsSync(prebuilt)) {
      mediaBin = prebuilt;
    } else {
      const buildOut = join(workDir, "bin");
      const proc = Bun.spawnSync(["bash", BUILD_SCRIPT, buildOut], {
        env: {
          ...process.env,
          RUL_BIN: process.env.RUL_BIN || Bun.which("rul") || "/home/arch/.cargo/bin/rul",
          RUL_STDLIB_DIR: process.env.RUL_STDLIB_DIR || "/home/arch/Project/rul/stdlib",
        },
      });
      if (proc.exitCode !== 0) throw new Error(`build failed:\n${proc.stderr.toString()}`);
      mediaBin = join(buildOut, "rsale-media-worker");
    }
    dataDir = join(workDir, "data");
    mockDir = join(workDir, "mockbin");
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    mkdirSync(mockDir, { recursive: true });
    for (const t of ["wl-paste", "xclip"]) {
      writeFileSync(join(mockDir, t), mockScript(t));
      chmodSync(join(mockDir, t), 0o755);
    }
    resetClip();
    db = initTestDb(join(dataDir, "rustsale.db"));
    db.run("INSERT INTO channel_accounts (id, channel, provider_account_key, display_name, enabled, connection_status) VALUES (1, 'whatsapp', 'wa-1', 'WA', 1, 'connected')");
    db.run("INSERT INTO channel_conversations (id, channel_account_id, external_thread_id, kind, title) VALUES (10, 1, '84901234567@s.whatsapp.net', 'direct', 'WA Lead')");
    worker = new MediaWorkerHarness(
      mediaBin,
      ["--stdio", "--data-dir", dataDir, "--secret-store", "env"],
      {
        PATH: `${mockDir}:${process.env.PATH ?? ""}`,
        WAYLAND_DISPLAY: "wayland-test",
        DISPLAY: ":99",
        RUSTSALE_SECRET_FACEBOOK_VAULT_KEY: randomBytes(32).toString("base64"),
      },
    );
    // warm-up: the first DB-touching op opens the SQLite handles (db/wal/shm); FD baselines are taken after it.
    const warm = await worker.call("conversationNetwork.stageClipboardImage", { conversationId: 10 });
    expect(warm.ok).toBeNull();
  });

  afterAll(async () => {
    if (worker) await worker.close();
    if (db) db.close();
    if (workDir) rmSync(workDir, { recursive: true, force: true });
  });

  type Staged = { stagedAttachmentId: string; mediaType: string; mimeType: string; fileName: string; fileSizeBytes: number; expiresAt: string };

  for (const [label, buf, mime, ext] of [
    ["PNG", PNG, "image/png", "png"],
    ["JPEG", JPEG, "image/jpeg", "jpg"],
    ["WebP", WEBP, "image/webp", "webp"],
    ["GIF", GIF, "image/gif", "gif"],
  ] as const) {
    test(`wl-paste ${label}: staged row, 0600, magic ok`, async () => {
      resetClip();
      setClip("wl-paste", mime, buf);
      const fds = fdCount();
      const r = await worker.call("conversationNetwork.stageClipboardImage", { conversationId: 10 });
      expect(r.err).toBeUndefined();
      const s = r.ok as Staged;
      expect(s.mediaType).toBe("image");
      expect(s.mimeType).toBe(mime);
      expect(s.fileSizeBytes).toBe(buf.length);
      expect(s.fileName).toMatch(new RegExp(`^clipboard-[0-9a-f]{8}\\.${ext}$`));
      expect(s.expiresAt.length).toBeGreaterThan(10);
      const row = db.query("SELECT * FROM conversation_staged_attachments WHERE staged_attachment_id = ?").get(s.stagedAttachmentId) as Record<string, unknown>;
      expect(row.status).toBe("staged");
      expect(row.media_type).toBe("image");
      expect(row.conversation_id).toBe(10);
      expect(row.file_size_bytes).toBe(buf.length);
      const lp = row.local_path as string;
      expect(lp.startsWith(join(dataDir, "attachments-spool") + "/")).toBe(true);
      expect(statSync(lp).mode & 0o777).toBe(0o600);
      expect(readFileSync(lp).equals(buf)).toBe(true);
      expect(fdCount()).toBe(fds);
      expect(children()).toBe("");
      // wl-paste used, xclip never reached
      const calls = readFileSync(join(mockDir, "calls.log"), "utf8");
      expect(calls).toContain("wl-paste");
      expect(calls).not.toContain("xclip");
    });
  }

  test("falls back to xclip when wl-paste has no image", async () => {
    resetClip();
    setClip("xclip", "image/png", PNG);
    const r = await worker.call("conversationNetwork.stageClipboardImage", { conversation_id: 10 });
    expect(r.err).toBeUndefined();
    expect((r.ok as Staged).mimeType).toBe("image/png");
    const calls = readFileSync(join(mockDir, "calls.log"), "utf8");
    expect(calls).toContain("wl-paste");
    expect(calls).toContain("xclip -selection clipboard");
  });

  test("empty clipboard / text only -> ok:null, no staged row, no tmp left", async () => {
    resetClip();
    const before = (db.query("SELECT COUNT(*) AS n FROM conversation_staged_attachments").get() as { n: number }).n;
    const r = await worker.call("conversationNetwork.stageClipboardImage", { conversationId: 10 });
    expect(r.err).toBeUndefined();
    expect(r.ok).toBeNull();
    expect((db.query("SELECT COUNT(*) AS n FROM conversation_staged_attachments").get() as { n: number }).n).toBe(before);
    expect(Bun.spawnSync(["ls", join(dataDir, "attachment-spool")]).stdout.toString().trim()).toBe("");
  });

  test("invalid / unknown conversation -> -311 / -312", async () => {
    resetClip();
    setClip("wl-paste", "image/png", PNG);
    for (const bad of [0, -5, "x", 1.5, null]) {
      const r = await worker.call("conversationNetwork.stageClipboardImage", { conversationId: bad as number });
      expect(r.err?.code).toBe(-311);
    }
    const none = await worker.call("conversationNetwork.stageClipboardImage", {});
    expect(none.err?.code).toBe(-311);
    const nf = await worker.call("conversationNetwork.stageClipboardImage", { conversationId: 99999 });
    expect(nf.err?.code).toBe(-312);
  });

  test("> 8 MiB -> -304 and tmp removed", async () => {
    resetClip();
    setClip("wl-paste", "image/png", Buffer.concat([PNG, Buffer.alloc(8 * MiB + 16, 7)]));
    const fds = fdCount();
    const r = await worker.call("conversationNetwork.stageClipboardImage", { conversationId: 10 });
    expect(r.err?.code).toBe(-304);
    expect(Bun.spawnSync(["ls", join(dataDir, "attachment-spool")]).stdout.toString().trim()).toBe("");
    expect(fdCount()).toBe(fds);
    expect(children()).toBe("");
  });

  test("exactly 8 MiB image is accepted", async () => {
    resetClip();
    const big = Buffer.concat([PNG, Buffer.alloc(8 * MiB - PNG.length, 1)]);
    setClip("wl-paste", "image/png", big);
    const r = await worker.call("conversationNetwork.stageClipboardImage", { conversationId: 10 });
    expect(r.err).toBeUndefined();
    expect((r.ok as Staged).fileSizeBytes).toBe(8 * MiB);
  });

  test("SVG / HTML / text / binary garbage -> -305", async () => {
    for (const bad of [
      Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'),
      Buffer.from("<html><body>hi</body></html>"),
      Buffer.from("just text"),
      randomBytes(200).map((b, i) => (i < 4 ? 0 : b)),
      Buffer.from("RIFF\0\0\0\0WAVE"),
    ]) {
      resetClip();
      setClip("wl-paste", "image/png", Buffer.from(bad));
      const r = await worker.call("conversationNetwork.stageClipboardImage", { conversationId: 10 });
      expect(r.err?.code).toBe(-305);
    }
    expect(Bun.spawnSync(["ls", join(dataDir, "attachment-spool")]).stdout.toString().trim()).toBe("");
  });

  test("hung helper: worker answers within the budget, helper killed, 0 zombies, 0 FD leaks", async () => {
    resetClip();
    setClip("wl-paste", "image/png", PNG, "hang");
    setClip("xclip", "image/png", PNG, "hang");
    const fds = fdCount();
    const t0 = Date.now();
    const r = await worker.call("conversationNetwork.stageClipboardImage", { conversationId: 10 });
    const dt = Date.now() - t0;
    expect(r.err).toBeUndefined();
    expect(r.ok).toBeNull();
    expect(dt).toBeLessThan(6000);
    expect(children()).toBe("");
    expect(fdCount()).toBe(fds);
    const ping = await worker.call("ping");
    expect(ping.ok).toBe("pong");
    expect(Bun.spawnSync(["pgrep", "-f", `sleep 30`]).stdout.toString().trim()).toBe("");
  });
});

describe("rsale-media-worker startup sweep keeps fresh spool files (#451)", () => {
  let workDir = "";
  let dataDir = "";
  let db!: Database;
  let worker!: MediaWorkerHarness;
  let outsideFile = "";
  const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), randomBytes(64)]);
  const spool = () => join(dataDir, "attachment-spool");
  const put = (name: string, ageSec: number, body: Buffer | string = "x"): string => {
    const p = join(spool(), name);
    writeFileSync(p, body, { mode: 0o600 });
    const t = Date.now() / 1000 - ageSec;
    utimesSync(p, t, t);
    return p;
  };

  beforeAll(async () => {
    workDir = mkdtempSync(join(tmpdir(), "rsv4-sweep451-e2e-"));
    const prebuilt = process.env.RSALE_MEDIA_WORKER_BIN || process.env.RUSTSALE_MEDIA_WORKER_BIN;
    let sweepBin = "";
    if (prebuilt && existsSync(prebuilt)) {
      sweepBin = prebuilt;
    } else {
      const buildOut = join(workDir, "bin");
      const proc = Bun.spawnSync(["bash", BUILD_SCRIPT, buildOut], {
        env: {
          ...process.env,
          RUL_BIN: process.env.RUL_BIN || Bun.which("rul") || "/home/arch/.cargo/bin/rul",
          RUL_STDLIB_DIR: process.env.RUL_STDLIB_DIR || "/home/arch/Project/rul/stdlib",
        },
      });
      if (proc.exitCode !== 0) throw new Error(`build failed:\n${proc.stderr.toString()}`);
      sweepBin = join(buildOut, "rsale-media-worker");
    }
    dataDir = join(workDir, "data");
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    mkdirSync(spool(), { recursive: true, mode: 0o700 });
    mkdirSync(join(dataDir, "qr-spool"), { recursive: true, mode: 0o700 });
    db = initTestDb(join(dataDir, "rustsale.db"));
    db.run("INSERT INTO channel_accounts (id, channel, provider_account_key, display_name, enabled, connection_status) VALUES (1, 'whatsapp', 'wa-1', 'WA', 1, 'connected')");
    db.run("INSERT INTO channel_conversations (id, channel_account_id, external_thread_id, kind, title) VALUES (10, 1, '84901234567@s.whatsapp.net', 'direct', 'WA Lead')");

    // The app writes the PNG BEFORE the (lazy-started) worker is spawned.
    put("fresh.png", 0, PNG);
    put("edge-240.bin", 240);
    put("future-60.bin", -60);
    put("old-360.bin", 360);
    put("old-600.bin", 600);
    outsideFile = join(workDir, "outside-target.txt");
    writeFileSync(outsideFile, "do-not-touch");
    const symPath = join(spool(), "old-link.png");
    symlinkSync(outsideFile, symPath);
    const t = Date.now() / 1000 - 600;
    lutimesSync(symPath, t, t);

    worker = new MediaWorkerHarness(
      sweepBin,
      ["--stdio", "--data-dir", dataDir, "--secret-store", "env"],
      { RUSTSALE_SECRET_FACEBOOK_VAULT_KEY: randomBytes(32).toString("base64") },
    );
  });

  afterAll(async () => {
    if (worker) await worker.close();
    if (db) db.close();
    if (workDir) rmSync(workDir, { recursive: true, force: true });
  });

  test("first request stageAttachmentPaths on a just-written PNG succeeds (no -100), 0600, source unlinked", async () => {
    const pngPath = join(spool(), "fresh.png");
    const r = await worker.call("conversationNetwork.stageAttachmentPaths", {
      conversationId: 10,
      paths: [pngPath],
      fileNames: ["fresh.png"],
    });
    expect(r.err).toBeUndefined();
    const items = r.ok as Array<{ stagedAttachmentId: string; mimeType: string; fileSizeBytes: number }>;
    expect(items.length).toBe(1);
    expect(items[0].mimeType).toBe("image/png");
    expect(items[0].fileSizeBytes).toBe(PNG.length);
    const row = db
      .query("SELECT status, local_path FROM conversation_staged_attachments WHERE staged_attachment_id = ?")
      .get(items[0].stagedAttachmentId) as { status: string; local_path: string } | null;
    expect(row?.status).toBe("staged");
    expect(statSync(row!.local_path).mode & 0o777).toBe(0o600);
    expect(readFileSync(row!.local_path).equals(PNG)).toBe(true);
    expect(existsSync(pngPath)).toBe(false);
  });

  test("startup sweep: <=300s and future-mtime entries kept; >300s files and old symlink removed; symlink target untouched", () => {
    expect(existsSync(join(spool(), "edge-240.bin"))).toBe(true);
    expect(existsSync(join(spool(), "future-60.bin"))).toBe(true);
    expect(existsSync(join(spool(), "old-360.bin"))).toBe(false);
    expect(existsSync(join(spool(), "old-600.bin"))).toBe(false);
    let linkGone = false;
    try {
      lstatSync(join(spool(), "old-link.png"));
    } catch {
      linkGone = true;
    }
    expect(linkGone).toBe(true);
    expect(readFileSync(outsideFile, "utf8")).toBe("do-not-touch");
  });
});
