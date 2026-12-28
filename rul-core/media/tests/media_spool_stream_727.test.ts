// RS #727 Track 2: rsale-media-worker 64 KiB streaming spool, per-channel size caps,
// asDocument/forceMediaType='document', Messenger document->file mapping, RAII unlink, flat VmRSS.
// Fully isolated in mktemp -d; 0 skips; 0 real user data.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createCipheriv, randomBytes } from "node:crypto";
import {
  closeSync,
  existsSync,
  ftruncateSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import * as http from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const REPO_ROOT = resolve(import.meta.dir, "../../..");
const BUILD_SCRIPT = join(REPO_ROOT, "scripts/v4/build-rul-media-worker.sh");

interface RpcReply {
  id: number | string | null;
  ok?: any;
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

  async call(op: string, args: Record<string, unknown> = {}, timeoutMs = 30000): Promise<RpcReply> {
    if (this.closed) throw new Error("worker already closed");
    const id = this.nextId++;
    const key = JSON.stringify(id);
    const p = new Promise<RpcReply>((res, rej) => {
      const t = setTimeout(() => {
        this.pending.delete(key);
        rej(new Error(`RPC timeout for ${op} (id=${id})`));
      }, timeoutMs);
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

function readVmRssKiB(pid: number): number {
  const status = readFileSync(`/proc/${pid}/status`, "utf8");
  const m = status.match(/^VmRSS:\s+(\d+)\s+kB/m);
  return m ? Number(m[1]) : 0;
}

function writeSparseWithHeader(filePath: string, header: Buffer, totalBytes: number): void {
  const fd = openSync(filePath, "w", 0o600);
  try {
    writeSync(fd, header, 0, header.length, 0);
    ftruncateSync(fd, totalBytes);
  } finally {
    closeSync(fd);
  }
}

const MP4_HDR = Buffer.from([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 0, 0, 0, 0]);
const PNG_HDR = Buffer.from(
  "89504e470d0a1a0a0000000d4948445200000001000000010802000000907753de" +
    "0000000c49444154789c63f8cf0000000300015b12676f0000000049454e44ae426082",
  "hex",
);
const PDF_HDR = Buffer.from("%PDF-1.4\n1 0 obj\n<<>>\nendobj\n");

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

describe("RS #727 media_spool streaming + per-channel caps + asDocument", () => {
  const workDir = mkdtempSync(join(tmpdir(), "rsale-727-media-"));
  const binDir = join(workDir, "bin");
  const dataDir = join(workDir, "data");
  const dbPath = join(dataDir, "rustsale.db");
  const spoolIn = join(dataDir, "attachment-spool");
  const spoolOut = join(dataDir, "attachments-spool");

  let worker!: MediaWorkerHarness;
  let db!: Database;
  let graphServer!: http.Server;
  let graphPort = 0;
  let lastGraphBody = "";

  beforeAll(async () => {
    mkdirSync(binDir, { recursive: true });
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    mkdirSync(spoolIn, { recursive: true, mode: 0o700 });
    mkdirSync(spoolOut, { recursive: true, mode: 0o700 });

    const build = Bun.spawnSync(["bash", BUILD_SCRIPT, binDir], { cwd: REPO_ROOT });
    if (build.exitCode !== 0) {
      throw new Error(`build-rul-media-worker failed: ${build.stderr.toString()}`);
    }
    const mediaBin = build.stdout.toString().trim().split("\n").pop()!;

    graphServer = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        lastGraphBody = Buffer.concat(chunks).toString("latin1");
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ recipient_id: "psid-sample-1", message_id: "mid.sample.727" }));
      });
    });
    await new Promise<void>((resolveListen) => {
      graphServer.listen(0, "127.0.0.1", () => {
        const addr = graphServer.address();
        graphPort = typeof addr === "object" && addr ? addr.port : 0;
        resolveListen();
      });
    });

    db = new Database(dbPath);
    db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE channel_accounts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        channel TEXT NOT NULL,
        provider_account_key TEXT NOT NULL,
        display_name TEXT,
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
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        conversation_id INTEGER NOT NULL,
        direction TEXT NOT NULL,
        content_type TEXT NOT NULL,
        text_content TEXT NOT NULL,
        content_json TEXT NOT NULL,
        ingested_at TEXT NOT NULL,
        sent_at TEXT,
        status TEXT NOT NULL,
        error_message TEXT,
        reply_to_message_id INTEGER
      );
      CREATE TABLE message_attachments (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        message_id INTEGER NOT NULL,
        attachment_type TEXT NOT NULL,
        file_name TEXT,
        mime_type TEXT,
        size_bytes INTEGER,
        local_path TEXT,
        remote_url TEXT,
        thumbnail_url TEXT,
        created_at TEXT NOT NULL
      );
      CREATE TABLE message_send_batches (
        id TEXT PRIMARY KEY,
        conversation_id INTEGER NOT NULL,
        channel_account_id INTEGER NOT NULL,
        client_batch_id TEXT NOT NULL,
        reply_to_message_id INTEGER,
        total_parts INTEGER NOT NULL,
        status TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE message_outbox_jobs (
        id TEXT PRIMARY KEY,
        message_id INTEGER NOT NULL,
        channel_account_id INTEGER NOT NULL,
        status TEXT NOT NULL,
        attempt_count INTEGER NOT NULL DEFAULT 0,
        next_attempt_at TEXT,
        last_error TEXT,
        completed_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE facebook_page_tokens (
        channel_account_id INTEGER NOT NULL,
        page_id TEXT NOT NULL,
        access_token_encrypted TEXT NOT NULL,
        token_status TEXT NOT NULL
      );
      CREATE TABLE conversation_staged_attachments (
        id TEXT PRIMARY KEY,
        conversation_id INTEGER NOT NULL,
        staged_attachment_id TEXT NOT NULL UNIQUE,
        media_type TEXT NOT NULL CHECK (media_type IN ('image', 'video', 'audio', 'file')),
        mime_type TEXT NOT NULL,
        file_name TEXT NOT NULL,
        file_size_bytes INTEGER NOT NULL,
        local_path TEXT NOT NULL,
        thumbnail_path TEXT,
        width INTEGER,
        height INTEGER,
        duration_seconds REAL,
        status TEXT NOT NULL DEFAULT 'staged' CHECK (status IN ('staged', 'claimed', 'discarded', 'expired')),
        expires_at TEXT NOT NULL,
        created_at TEXT NOT NULL,
        claimed_at TEXT
      );
      INSERT INTO channel_accounts (id, channel, provider_account_key, display_name, enabled, connection_status) VALUES
        (1, 'whatsapp', 'wa-sample-1', 'WA Sample', 1, 'connected'),
        (2, 'telegram', 'tg-sample-1', 'TG Sample', 1, 'connected'),
        (3, 'zalo', 'zalo-sample-1', 'Zalo Sample', 1, 'connected'),
        (4, 'email', 'email-sample-1', 'Email Sample', 1, 'connected'),
        (5, 'messenger', 'fb-sample-1', 'FB Sample', 1, 'connected');
      INSERT INTO channel_conversations (id, channel_account_id, external_thread_id, kind, title, created_at, updated_at) VALUES
        (101, 1, '84900000101@s.whatsapp.net', 'direct', 'WA Conv', datetime('now'), datetime('now')),
        (102, 2, '1020001', 'direct', 'TG Conv', datetime('now'), datetime('now')),
        (103, 3, 'zalo-uid-103', 'direct', 'Zalo Conv', datetime('now'), datetime('now')),
        (104, 4, 'sample@example.test', 'email_thread', 'Email Conv', datetime('now'), datetime('now')),
        (105, 5, 'psid-sample-1', 'direct', 'FB Conv', datetime('now'), datetime('now'));
    `);
    const fbMasterKey = randomBytes(32);
    const encFbTok = encryptFbToken(fbMasterKey, 5, "page-sample-1", "EAAB_SAMPLE_FB_TOKEN_727");
    db.run(
      "INSERT INTO facebook_page_tokens (channel_account_id, page_id, access_token_encrypted, token_status) VALUES (5, 'page-sample-1', ?, 'valid')",
      [encFbTok],
    );

    worker = new MediaWorkerHarness(
      mediaBin,
      [
        "--stdio",
        "--data-dir", dataDir,
        "--secret-store", "env",
        "--graph-base-url", `http://127.0.0.1:${graphPort}/v26.0`,
      ],
      { RUSTSALE_SECRET_FACEBOOK_VAULT_KEY: fbMasterKey.toString("base64") },
    );
    const pong = await worker.call("ping");
    expect(pong.ok).toBe("pong");
  }, 120_000);

  afterAll(async () => {
    try {
      await worker?.close();
    } catch {
      // ignore
    }
    graphServer?.close();
    db?.close();
    rmSync(workDir, { recursive: true, force: true });
  });

  test("WhatsApp: >16 MiB video rejected (-304); asDocument:true 20 MiB stages as media_type='file' (prod CHECK safe); >100 MiB rejected", async () => {
    const v17 = join(spoolIn, "wa-17m.mp4");
    writeSparseWithHeader(v17, MP4_HDR, 17 * 1024 * 1024);
    const rFail = await worker.call("conversationNetwork.stageAttachmentPaths", {
      conversationId: 101,
      paths: [v17],
      fileNames: ["clip.mp4"],
    });
    expect(rFail.err?.code).toBe(-304);
    expect(existsSync(v17)).toBe(false);

    const v20 = join(spoolIn, "wa-20m.mp4");
    writeSparseWithHeader(v20, MP4_HDR, 20 * 1024 * 1024);
    const rDoc = await worker.call("conversationNetwork.stageAttachmentPaths", {
      conversationId: 101,
      paths: [v20],
      fileNames: ["clip-doc.mp4"],
      asDocument: true,
    });
    expect(rDoc.err).toBeUndefined();
    expect(rDoc.ok).toHaveLength(1);
    expect(rDoc.ok[0].mediaType).toBe("file");
    expect(rDoc.ok[0].fileSizeBytes).toBe(20 * 1024 * 1024);
    expect(existsSync(v20)).toBe(false);
    const row = db
      .query("SELECT media_type, file_size_bytes, local_path FROM conversation_staged_attachments WHERE staged_attachment_id = ?1")
      .get(rDoc.ok[0].stagedAttachmentId) as any;
    expect(row.media_type).toBe("file");
    expect(row.file_size_bytes).toBe(20 * 1024 * 1024);
    expect(statSync(row.local_path).mode & 0o777).toBe(0o600);
    rmSync(row.local_path, { force: true });

    const v101 = join(spoolIn, "wa-101m.pdf");
    writeSparseWithHeader(v101, PDF_HDR, 100 * 1024 * 1024 + 1);
    const rOver = await worker.call("conversationNetwork.stageAttachmentPaths", {
      conversationId: 101,
      paths: [v101],
      fileNames: ["huge.pdf"],
      asDocument: true,
    });
    expect(rOver.err?.code).toBe(-304);
    expect(existsSync(v101)).toBe(false);
  });

  test("Zalo: >10 MiB image rejected (-304); 15 MiB video & 15 MiB pdf accepted; >100 MiB rejected", async () => {
    const img11 = join(spoolIn, "zalo-11m.png");
    writeSparseWithHeader(img11, PNG_HDR, 11 * 1024 * 1024);
    const rImgFail = await worker.call("conversationNetwork.stageAttachmentPaths", {
      conversationId: 103,
      paths: [img11],
      fileNames: ["big.png"],
    });
    expect(rImgFail.err?.code).toBe(-304);
    expect(existsSync(img11)).toBe(false);

    const vid15 = join(spoolIn, "zalo-15m.mp4");
    writeSparseWithHeader(vid15, MP4_HDR, 15 * 1024 * 1024);
    const rVidOk = await worker.call("conversationNetwork.stageAttachmentPaths", {
      conversationId: 103,
      paths: [vid15],
      fileNames: ["vid15.mp4"],
    });
    expect(rVidOk.err).toBeUndefined();
    expect(rVidOk.ok[0].fileSizeBytes).toBe(15 * 1024 * 1024);
    const row = db
      .query("SELECT local_path FROM conversation_staged_attachments WHERE staged_attachment_id = ?1")
      .get(rVidOk.ok[0].stagedAttachmentId) as any;
    rmSync(row.local_path, { force: true });

    const pdf15 = join(spoolIn, "zalo-15m.pdf");
    writeSparseWithHeader(pdf15, PDF_HDR, 15 * 1024 * 1024);
    const rPdfOk = await worker.call("conversationNetwork.stageAttachmentPaths", {
      conversationId: 103,
      paths: [pdf15],
      fileNames: ["spec15.pdf"],
    });
    expect(rPdfOk.err).toBeUndefined();
    expect(rPdfOk.ok[0].fileSizeBytes).toBe(15 * 1024 * 1024);
    const rowPdf = db
      .query("SELECT local_path FROM conversation_staged_attachments WHERE staged_attachment_id = ?1")
      .get(rPdfOk.ok[0].stagedAttachmentId) as any;
    rmSync(rowPdf.local_path, { force: true });

    const over100 = join(spoolIn, "zalo-101m.mp4");
    writeSparseWithHeader(over100, MP4_HDR, 100 * 1024 * 1024 + 1);
    const rOver = await worker.call("conversationNetwork.stageAttachmentPaths", {
      conversationId: 103,
      paths: [over100],
      fileNames: ["over.mp4"],
    });
    expect(rOver.err?.code).toBe(-304);
  });

  test("Email: batch exceeding 24 MiB Base64 MIME (25165824 B) fails (-304) and RAII unlinks all staged files", async () => {
    const beforeFiles = new Set(readdirSync(spoolOut));
    const f1 = join(spoolIn, "em-10m-1.pdf");
    const f2 = join(spoolIn, "em-10m-2.pdf");
    // Each 10 MiB raw -> ~13.7 MiB Base64 -> 2 files = ~27.4 MiB > 24 MiB!
    writeSparseWithHeader(f1, PDF_HDR, 10 * 1024 * 1024);
    writeSparseWithHeader(f2, PDF_HDR, 10 * 1024 * 1024);
    const r = await worker.call("conversationNetwork.stageAttachmentPaths", {
      conversationId: 104,
      paths: [f1, f2],
      fileNames: ["part1.pdf", "part2.pdf"],
      caption: "Hello email batch",
    });
    expect(r.err?.code).toBe(-304);
    expect(existsSync(f1)).toBe(false);
    expect(existsSync(f2)).toBe(false);
    // RAII must clean file 1's committed destination file from attachments-spool!
    const afterFiles = readdirSync(spoolOut).filter((f) => !beforeFiles.has(f));
    expect(afterFiles).toEqual([]);
  });

  test("Messenger: >25 MiB rejected (-304); asDocument:true (even PNG MIME) stages as 'file' and maps to Messenger attachment.type='file'", async () => {
    const over25 = join(spoolIn, "fb-26m.pdf");
    writeSparseWithHeader(over25, PDF_HDR, 25 * 1024 * 1024 + 1);
    const rOver = await worker.call("conversationNetwork.stageAttachmentPaths", {
      conversationId: 105,
      paths: [over25],
      fileNames: ["big.pdf"],
    });
    expect(rOver.err?.code).toBe(-304);

    const docPng = join(spoolIn, "fb-as-doc.png");
    writeFileSync(docPng, PNG_HDR, { mode: 0o600 });
    const st = await worker.call("conversationNetwork.stageAttachmentPaths", {
      conversationId: 105,
      paths: [docPng],
      fileNames: ["diagram.png"],
      asDocument: true,
    });
    expect(st.err).toBeUndefined();
    expect(st.ok[0].mediaType).toBe("file");
    lastGraphBody = "";
    const sb = await worker.call("conversationActions.sendBatch", {
      conversationId: 105,
      clientBatchId: "fb-doc-727",
      parts: [{ clientPartId: "p-0", type: "attachment", stagedAttachmentId: st.ok[0].stagedAttachmentId }],
    });
    expect(sb.err).toBeUndefined();
    expect(lastGraphBody).toContain('"attachment":{"type":"file"');
  });

  test("Telegram: 120 MiB sparse streaming stage + sendBatch keeps VmRSS flat; >2097152000 B rejected (-304)", async () => {
    const rssBefore = readVmRssKiB(worker.proc.pid);
    const tg120 = join(spoolIn, "tg-120m.mp4");
    writeSparseWithHeader(tg120, MP4_HDR, 120 * 1024 * 1024);
    const st = await worker.call("conversationNetwork.stageAttachmentPaths", {
      conversationId: 102,
      paths: [tg120],
      fileNames: ["stream-120m.mp4"],
    });
    expect(st.err).toBeUndefined();
    expect(st.ok[0].fileSizeBytes).toBe(120 * 1024 * 1024);
    expect(existsSync(tg120)).toBe(false);

    // sendBatch on Telegram must NOT load 120 MiB into oatt.file (metadata-only arm(0))
    const sb = await worker.call("conversationActions.sendBatch", {
      conversationId: 102,
      clientBatchId: "tg-120m-727",
      parts: [{ clientPartId: "p-0", type: "attachment", stagedAttachmentId: st.ok[0].stagedAttachmentId }],
    });
    expect(sb.err).toBeUndefined();
    const rssAfter = readVmRssKiB(worker.proc.pid);
    const deltaMiB = (rssAfter - rssBefore) / 1024;
    console.log(`[RS #727 media-worker 120 MiB stream] VmRSS before=${(rssBefore / 1024).toFixed(2)} MiB after=${(rssAfter / 1024).toFixed(2)} MiB delta=${deltaMiB.toFixed(2)} MiB`);
    expect(deltaMiB).toBeLessThan(10);

    // Clean up 120 MiB spooled file immediately
    const row = db
      .query("SELECT local_path FROM conversation_staged_attachments WHERE staged_attachment_id = ?1")
      .get(st.ok[0].stagedAttachmentId) as any;
    rmSync(row.local_path, { force: true });

    // > 2,097,152,000 bytes (2000 MiB MTProto hard cap) must fail with -304
    const tgOver = join(spoolIn, "tg-over-2000m.mp4");
    writeSparseWithHeader(tgOver, MP4_HDR, 2097152000 + 1);
    const rOver = await worker.call("conversationNetwork.stageAttachmentPaths", {
      conversationId: 102,
      paths: [tgOver],
      fileNames: ["over-2000m.mp4"],
    });
    expect(rOver.err?.code).toBe(-304);
    expect(existsSync(tgOver)).toBe(false);
  });
});
