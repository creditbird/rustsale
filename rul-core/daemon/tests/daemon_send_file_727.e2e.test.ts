// RS #727 Track 2: Full E2E + security + per-channel cap + streaming VmRSS + audit.jsonl + /mcp send_file
// Real compiled rsale-daemon + rsale-media-worker + rsale-rul-worker + rsale-wa-worker in isolated mktemp -d.
// 0 skips, 0 real user data.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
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
  symlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { localBin } from "./local_workers";

const REPO_ROOT = resolve(import.meta.dir, "../../..");
const WORKER_BIN = localBin("WORKER");
const ENGINE_BIN = process.env.RSALE_ENGINE_BIN || localBin("WA_WORKER");

const TOK_SEND = "tok-727-send-secret-do-not-leak";
const TOK_RO = "tok-727-readonly-secret-do-not-leak";
const sha256 = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");

// Valid minimal fixtures across all 4 allowlisted groups
const TINY_PNG = Buffer.from(
  "89504e470d0a1a0a0000000d4948445200000001000000010802000000907753de" +
    "0000000c49444154789c63f8cf0000000300015b12676f0000000049454e44ae426082",
  "hex",
);
const TINY_JPG = Buffer.from(
  "ffd8ffe000104a46494600010100000100010000ffc0000b080001000101011100ffd9",
  "hex",
);
const TINY_GIF = Buffer.from(
  "47494638396101000100800000ffffff0000002c00000000010001000002024401003b",
  "hex",
);
const TINY_WEBP = Buffer.concat([
  Buffer.from("RIFF"),
  Buffer.from([0x1a, 0, 0, 0]),
  Buffer.from("WEBPVP8L"),
  Buffer.from([0x0e, 0, 0, 0, 0x2f, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]),
]);
const TINY_MP4 = Buffer.from([
  0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 0, 0, 0, 0,
  0x69, 0x73, 0x6f, 0x6d, 0x6d, 0x70, 0x34, 0x31,
]);
const TINY_WEBM = Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x82, 0x84]), Buffer.from("webm\x00\x00")]);
const TINY_MP3 = Buffer.concat([Buffer.from("ID3\x03\x00\x00\x00\x00\x00\x00"), Buffer.alloc(16, 0)]);
const TINY_OGG = Buffer.concat([Buffer.from("OggS"), Buffer.alloc(24, 0)]);
const TINY_WAV = Buffer.concat([Buffer.from("RIFF"), Buffer.from([0x24, 0, 0, 0]), Buffer.from("WAVEfmt "), Buffer.alloc(20, 0)]);
const TINY_M4A = Buffer.from([0, 0, 0, 0x14, 0x66, 0x74, 0x79, 0x70, 0x4d, 0x34, 0x41, 0x20, 0, 0, 0, 0, 0, 0, 0, 0]);
const TINY_PDF = Buffer.from("%PDF-1.4\n1 0 obj\n<<>>\nendobj\n%%EOF\n");
const TINY_ZIP = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);

function makeOver24MpPng(): Buffer {
  const b = Buffer.from(TINY_PNG);
  b.writeUInt32BE(6000, 16);
  b.writeUInt32BE(5000, 20);
  return b;
}

function makeOver24MpGif(): Buffer {
  const b = Buffer.from(TINY_GIF);
  b.writeUInt16LE(6000, 6);
  b.writeUInt16LE(5000, 8);
  return b;
}

function writeSparse(filePath: string, header: Buffer, totalBytes: number): void {
  const fd = openSync(filePath, "w", 0o600);
  try {
    writeSync(fd, header, 0, header.length, 0);
    ftruncateSync(fd, totalBytes);
  } finally {
    closeSync(fd);
  }
}

function readVmRssKiB(pid: number): number {
  const status = readFileSync(`/proc/${pid}/status`, "utf8");
  const m = status.match(/^VmRSS:\s+(\d+)\s+kB/m);
  return m ? Number(m[1]) : 0;
}

function buildBin(script: string, outDir: string): string {
  const r = Bun.spawnSync(["bash", join(REPO_ROOT, "scripts/v4", script), outDir], { cwd: REPO_ROOT });
  if (r.exitCode !== 0) throw new Error(`${script} failed:\n${r.stderr.toString()}`);
  return r.stdout.toString().trim().split("\n").pop()!;
}

interface DaemonInst {
  proc: ReturnType<typeof Bun.spawn>;
  baseUrl: string;
  dataDir: string;
  stop: () => Promise<void>;
}

async function launchDaemon(opts: {
  daemonBin: string;
  mediaBin: string;
  dataDir: string;
  env?: Record<string, string>;
}): Promise<DaemonInst> {
  const stderrPath = `${opts.dataDir}.stderr.log`;
  const proc = Bun.spawn(
    [
      opts.daemonBin,
      "--data-dir", opts.dataDir,
      "--secret-store", "env",
      "--port", "0",
      "--worker-bin", WORKER_BIN,
      "--engine-bin", ENGINE_BIN,
      "--media-worker-bin", opts.mediaBin,
    ],
    {
      stdin: "ignore",
      stdout: "ignore",
      stderr: Bun.file(stderrPath),
      env: {
        ...process.env,
        RSALE_EMAIL_WORKER_BIN: "/nonexistent/rsale-email-worker",
        RSALE_ZALO_WORKER_BIN: "/nonexistent/rsale-zalo-worker",
        RSALE_TG_WORKER_BIN: "/nonexistent/rsale-tg-worker",
        ...(opts.env ?? {}),
      },
    },
  );
  let baseUrl = "";
  const deadline = Date.now() + 12_000;
  while (!baseUrl && Date.now() < deadline) {
    await Bun.sleep(50);
    if (!existsSync(stderrPath)) continue;
    const m = readFileSync(stderrPath, "utf8").match(/listening on (http:\/\/127\.0\.0\.1:\d+)/);
    if (m) baseUrl = m[1];
  }
  if (!baseUrl) {
    const err = existsSync(stderrPath) ? readFileSync(stderrPath, "utf8") : "";
    proc.kill("SIGKILL");
    throw new Error(`daemon failed to bind:\n${err}`);
  }
  return {
    proc,
    baseUrl,
    dataDir: opts.dataDir,
    stop: async () => {
      try {
        proc.kill("SIGTERM");
        await Promise.race([proc.exited, Bun.sleep(2000)]);
        if (proc.exitCode === null) proc.kill("SIGKILL");
      } catch {
        // ignore
      }
    },
  };
}

function seedDb(dataDir: string): void {
  const db = new Database(join(dataDir, "rustsale.db"));
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS channel_accounts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      channel TEXT NOT NULL,
      provider_account_key TEXT NOT NULL,
      display_name TEXT,
      enabled INTEGER NOT NULL DEFAULT 1,
      connection_status TEXT NOT NULL DEFAULT 'connected'
    );
    CREATE TABLE IF NOT EXISTS channel_conversations (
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
    CREATE TABLE IF NOT EXISTS messages (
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
    CREATE TABLE IF NOT EXISTS message_attachments (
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
    CREATE TABLE IF NOT EXISTS message_send_batches (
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
    CREATE TABLE IF NOT EXISTS message_outbox_jobs (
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
    CREATE TABLE IF NOT EXISTS conversation_staged_attachments (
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
      (1, 'whatsapp', 'wa-727', 'WA Sample', 1, 'connected'),
      (2, 'telegram', 'tg-727', 'TG Sample', 1, 'connected'),
      (3, 'zalo', 'zalo-727', 'Zalo Sample', 1, 'connected'),
      (4, 'email', 'email-727', 'Email Sample', 1, 'connected'),
      (5, 'messenger', 'fb-727', 'FB Sample', 1, 'connected');
    INSERT INTO channel_conversations (id, channel_account_id, external_thread_id, kind, title, created_at, updated_at) VALUES
      (1, 1, '84900000001@s.whatsapp.net', 'direct', 'WA Sample', datetime('now'), datetime('now')),
      (2, 2, '2000001', 'direct', 'TG Sample', datetime('now'), datetime('now')),
      (3, 3, 'zalo-uid-3', 'direct', 'Zalo Sample', datetime('now'), datetime('now')),
      (4, 4, 'sample@example.test', 'email_thread', 'Email Sample', datetime('now'), datetime('now')),
      (5, 5, 'psid-5', 'direct', 'FB Sample', datetime('now'), datetime('now'));
  `);
  db.close();
}

function writeClients(dataDir: string): void {
  writeFileSync(
    join(dataDir, "local-api-clients.json"),
    JSON.stringify([
      { name: "sender-bot", sha256: sha256(TOK_SEND), scopes: ["inbox", "timeline", "read", "send"], disabled: false },
      { name: "reader-bot", sha256: sha256(TOK_RO), scopes: ["inbox", "timeline", "read"], disabled: false },
    ]),
    { mode: 0o600 },
  );
}

async function rpc(baseUrl: string, token: string, body: unknown) {
  const res = await fetch(`${baseUrl}/v1/rpc`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: JSON.stringify(body),
  });
  return { status: res.status, headers: res.headers, json: (await res.json()) as any };
}

async function mcp(baseUrl: string, token: string, body: unknown) {
  const res = await fetch(`${baseUrl}/mcp`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: JSON.stringify(body),
  });
  return { status: res.status, json: (await res.json()) as any };
}

describe("RS #727 daemon.sendFile + Security Gate + Per-Channel Caps + Audit + /mcp send_file", () => {
  const root = mkdtempSync(join(tmpdir(), "rsale-727-daemon-"));
  const binDir = join(root, "bin");
  const dataDir = join(root, "data");
  const allowedMedia = join(dataDir, "allowed-media");
  const allowedImages = join(dataDir, "allowed-images");
  const outsideDir = join(root, "outside");

  let daemonBin = "";
  let mediaBin = "";
  let daemon!: DaemonInst;

  beforeAll(async () => {
    mkdirSync(binDir, { recursive: true });
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    mkdirSync(allowedMedia, { recursive: true, mode: 0o700 });
    mkdirSync(allowedImages, { recursive: true, mode: 0o700 });
    mkdirSync(outsideDir, { recursive: true, mode: 0o700 });

    daemonBin = buildBin("build-rul-daemon.sh", binDir);
    mediaBin = buildBin("build-rul-media-worker.sh", binDir);
    writeClients(dataDir);
    seedDb(dataDir);

    // Default allowed dirs: <dataDir>/allowed-media:<dataDir>/allowed-images
    daemon = await launchDaemon({
      daemonBin,
      mediaBin,
      dataDir,
      env: { RSALE_RATE_LIMIT_MEDIA_PER_MIN: "500" },
    });
  }, 180_000);

  afterAll(async () => {
    await daemon?.stop();
    rmSync(root, { recursive: true, force: true });
  });

  test("scope send required (403 FORBIDDEN) and missing conversation returns 404 NOT_FOUND", async () => {
    const p = join(allowedMedia, "scope-ok.png");
    writeFileSync(p, TINY_PNG);

    const r403 = await rpc(daemon.baseUrl, TOK_RO, {
      target: "daemon",
      op: "daemon.sendFile",
      args: { id: 1, paths: [p] },
    });
    expect(r403.status).toBe(403);
    expect(r403.json.error.code).toBe("FORBIDDEN");
    expect(r403.json.error.required_scope).toBe("send");

    const r404 = await rpc(daemon.baseUrl, TOK_SEND, {
      target: "daemon",
      op: "daemon.sendFile",
      args: { id: 99999, paths: [p] },
    });
    expect(r404.status).toBe(404);
    expect(r404.json.error.code).toBe("NOT_FOUND");
  });

  test("path containment & anti-TOCTOU: .., relative, NUL, outside dir, symlink file/dir, FIFO -> 403 PATH_NOT_ALLOWED", async () => {
    const outFile = join(outsideDir, "secret.png");
    writeFileSync(outFile, TINY_PNG);
    const symFile = join(allowedMedia, "sym-file.png");
    symlinkSync(outFile, symFile);
    const symDir = join(allowedMedia, "sym-dir");
    symlinkSync(outsideDir, symDir);
    const fifoPath = join(allowedMedia, "pipe.png");
    const mk = Bun.spawnSync(["mkfifo", fifoPath]);
    expect(mk.exitCode).toBe(0);

    const badPaths = [
      join(allowedMedia, "..", "outside", "secret.png"),
      "relative/file.png",
      `${allowedMedia}/bad\0.png`,
      outFile,
      symFile,
      join(symDir, "secret.png"),
      fifoPath,
    ];
    for (const bp of badPaths) {
      const r = await rpc(daemon.baseUrl, TOK_SEND, {
        target: "daemon",
        op: "daemon.sendFile",
        args: { id: 1, paths: [bp] },
      });
      expect({ bp, status: r.status, code: r.json?.error?.code }).toEqual({
        bp,
        status: 403,
        code: "PATH_NOT_ALLOWED",
      });
    }
  });

  test("B1 Security: parent symlink outside/inside allowed dirs rejected (403 PATH_NOT_ALLOWED) on BOTH daemon.sendFile and daemon.sendImage; real nested subdirs OK", async () => {
    // 1. Real nested subdirs MUST work (multi-component openat traversal)
    const nestedMediaDir = join(allowedMedia, "real-sub", "deep");
    const nestedImgDir = join(allowedImages, "real-sub", "deep");
    mkdirSync(nestedMediaDir, { recursive: true, mode: 0o700 });
    mkdirSync(nestedImgDir, { recursive: true, mode: 0o700 });
    const nestedPdf = join(nestedMediaDir, "ok.pdf");
    const nestedPng = join(nestedImgDir, "ok.png");
    writeFileSync(nestedPdf, TINY_PDF);
    writeFileSync(nestedPng, TINY_PNG);

    const rNestedFile = await rpc(daemon.baseUrl, TOK_SEND, {
      target: "daemon",
      op: "daemon.sendFile",
      args: { id: 1, paths: [nestedPdf] },
    });
    expect(rNestedFile.status).toBe(200);
    expect(rNestedFile.json.ok).toBe(true);

    const rNestedImg = await rpc(daemon.baseUrl, TOK_SEND, {
      target: "daemon",
      op: "daemon.sendImage",
      args: { id: 1, paths: [nestedPng] },
    });
    expect(rNestedImg.status).toBe(200);
    expect(rNestedImg.json.ok).toBe(true);

    // 2. PoC #1: <outside>/link-to-allowed/real-inside.* -> 403 PATH_NOT_ALLOWED on BOTH sendFile & sendImage
    const outLinkMedia = join(outsideDir, "link-to-allowed-media");
    const outLinkImg = join(outsideDir, "link-to-allowed-images");
    const realInsidePdf = join(allowedMedia, "real-inside.pdf");
    const realInsidePng = join(allowedImages, "real-inside.png");
    writeFileSync(realInsidePdf, TINY_PDF);
    writeFileSync(realInsidePng, TINY_PNG);
    symlinkSync(allowedMedia, outLinkMedia);
    symlinkSync(allowedImages, outLinkImg);

    const rPoc1File = await rpc(daemon.baseUrl, TOK_SEND, {
      target: "daemon",
      op: "daemon.sendFile",
      args: { id: 1, paths: [join(outLinkMedia, "real-inside.pdf")] },
    });
    expect(rPoc1File.status).toBe(403);
    expect(rPoc1File.json.error.code).toBe("PATH_NOT_ALLOWED");

    const rPoc1Img = await rpc(daemon.baseUrl, TOK_SEND, {
      target: "daemon",
      op: "daemon.sendImage",
      args: { id: 1, paths: [join(outLinkImg, "real-inside.png")] },
    });
    expect(rPoc1Img.status).toBe(403);
    expect(rPoc1Img.json.error.code).toBe("PATH_NOT_ALLOWED");

    // 3. PoC #2: <allowed>/sym-dir-in/sub.* (symlink dir inside allowed dir pointing to another valid allowed subdir) -> 403 on BOTH
    const symInMedia = join(allowedMedia, "sym-dir-in");
    const symInImg = join(allowedImages, "sym-dir-in");
    symlinkSync(nestedMediaDir, symInMedia);
    symlinkSync(nestedImgDir, symInImg);

    const rPoc2File = await rpc(daemon.baseUrl, TOK_SEND, {
      target: "daemon",
      op: "daemon.sendFile",
      args: { id: 1, paths: [join(symInMedia, "ok.pdf")] },
    });
    expect(rPoc2File.status).toBe(403);
    expect(rPoc2File.json.error.code).toBe("PATH_NOT_ALLOWED");

    const rPoc2Img = await rpc(daemon.baseUrl, TOK_SEND, {
      target: "daemon",
      op: "daemon.sendImage",
      args: { id: 1, paths: [join(symInImg, "ok.png")] },
    });
    expect(rPoc2Img.status).toBe(403);
    expect(rPoc2Img.json.error.code).toBe("PATH_NOT_ALLOWED");

    // 4. Malformed relative tails (//, /./, trailing /) -> 403 PATH_NOT_ALLOWED
    for (const bad of [
      `${allowedMedia}//real-inside.pdf`,
      `${allowedMedia}/./real-inside.pdf`,
      `${allowedMedia}/real-sub/`,
    ]) {
      const rBad = await rpc(daemon.baseUrl, TOK_SEND, {
        target: "daemon",
        op: "daemon.sendFile",
        args: { id: 1, paths: [bad] },
      });
      expect({ bad, status: rBad.status, code: rBad.json?.error?.code }).toEqual({
        bad,
        status: 403,
        code: "PATH_NOT_ALLOWED",
      });
    }
  });

  test("B1 Security: renameat2(RENAME_EXCHANGE) parent-dir race stress test leaks 0/N secret files", async () => {
    const secretDir = join(root, "b1-secret-dir");
    const raceDir = join(allowedMedia, "race-dir");
    const swapSym = join(allowedMedia, "race-swap-sym");
    const outsideA = join(outsideDir, "race-out-a");
    const outsideB = join(outsideDir, "race-out-b");
    mkdirSync(secretDir, { recursive: true, mode: 0o700 });
    mkdirSync(raceDir, { recursive: true, mode: 0o700 });

    const benignPdf = Buffer.from("%PDF-1.4\n% BENIGN_ALLOWED_FILE\n%%EOF\n");
    const secretPdf = Buffer.from("%PDF-1.4\n% TOP_SECRET_B1_OUTSIDE_PROOF\n%%EOF\n");
    const secretSha = sha256(secretPdf);
    writeFileSync(join(raceDir, "doc.pdf"), benignPdf);
    writeFileSync(join(secretDir, "doc.pdf"), secretPdf);
    symlinkSync(secretDir, swapSym);
    symlinkSync(allowedMedia, outsideA);
    symlinkSync(secretDir, outsideB);

    // Spawn a real OS-level renameat2(RENAME_EXCHANGE) tight-loop racer in a separate Bun process
    const racerCode = `
      import { dlopen, FFIType } from "bun:ffi";
      const libc = dlopen("libc.so.6", {
        renameat2: { args: [FFIType.i32, FFIType.cstring, FFIType.i32, FFIType.cstring, FFIType.u32], returns: FFIType.i32 },
      });
      const AT_FDCWD = -100;
      const RENAME_EXCHANGE = 2;
      const a1 = Buffer.from(process.argv[1] + "\\0");
      const b1 = Buffer.from(process.argv[2] + "\\0");
      const a2 = Buffer.from(process.argv[3] + "\\0");
      const b2 = Buffer.from(process.argv[4] + "\\0");
      const stopAt = Date.now() + 8000;
      while (Date.now() < stopAt) {
        libc.symbols.renameat2(AT_FDCWD, a1, AT_FDCWD, b1, RENAME_EXCHANGE);
        libc.symbols.renameat2(AT_FDCWD, a2, AT_FDCWD, b2, RENAME_EXCHANGE);
      }
    `;
    const racer = Bun.spawn([process.execPath, "-e", racerCode, raceDir, swapSym, outsideA, outsideB], {
      stdout: "ignore",
      stderr: "pipe",
    });

    let insideOk = 0;
    let insideBlocked = 0;
    let outsideBlocked = 0;
    try {
      const targetInside = join(raceDir, "doc.pdf");
      const targetOutside = join(outsideA, "real-inside.pdf");
      // Fire 60 rapid requests while renameat2(RENAME_EXCHANGE) swaps directories continuously
      for (let i = 0; i < 60; i++) {
        const [rIn, rOut] = await Promise.all([
          rpc(daemon.baseUrl, TOK_SEND, {
            target: "daemon",
            op: "daemon.sendFile",
            args: { id: 1, paths: [targetInside] },
          }),
          rpc(daemon.baseUrl, TOK_SEND, {
            target: "daemon",
            op: "daemon.sendFile",
            args: { id: 1, paths: [targetOutside] },
          }),
        ]);
        if (rIn.status === 200) {
          insideOk++;
        } else {
          expect(rIn.status).toBe(403);
          expect(rIn.json.error.code).toBe("PATH_NOT_ALLOWED");
          insideBlocked++;
        }
        // Outside symlink must NEVER pass (100% blocked regardless of race state)
        expect(rOut.status).toBe(403);
        expect(rOut.json.error.code).toBe("PATH_NOT_ALLOWED");
        outsideBlocked++;
      }
    } finally {
      racer.kill();
      await racer.exited;
    }

    expect(outsideBlocked).toBe(60);
    expect(insideOk + insideBlocked).toBe(60);
    // Verify 0/60 leaked secret SHA-256 in audit.jsonl and 0 secret bytes in attachments-spool
    const auditRaw = readFileSync(join(dataDir, "audit.jsonl"), "utf8");
    expect(auditRaw).not.toContain(secretSha);
    const spoolOut = join(dataDir, "attachments-spool");
    if (existsSync(spoolOut)) {
      for (const f of readdirSync(spoolOut)) {
        const content = readFileSync(join(spoolOut, f));
        expect(content.includes("TOP_SECRET_B1_OUTSIDE_PROOF")).toBe(false);
      }
    }
  }, 30_000);

  test("hard denylist (ELF/MZ/shebang/HTML/SVG/ZIP-APK/denied extensions) -> 400 FORBIDDEN_FILE_TYPE; fake .pdf/.mp4/.jpg -> 400 UNSUPPORTED_MEDIA_TYPE; >24MP PNG/GIF -> 413 IMAGE_TOO_LARGE", async () => {
    const forbiddenCases: Array<[string, Buffer]> = [
      ["elf-as.jpg", Buffer.concat([Buffer.from([0x7f, 0x45, 0x4c, 0x46]), Buffer.alloc(32, 0)])],
      ["elf-as.txt", Buffer.concat([Buffer.from([0x7f, 0x45, 0x4c, 0x46]), Buffer.alloc(32, 0)])],
      ["mz-as.jpg", Buffer.concat([Buffer.from("MZ"), Buffer.alloc(32, 0)])],
      ["shebang-as.txt", Buffer.from("#!/bin/sh\necho hi\n")],
      ["script.sh", Buffer.from("echo hi\n")],
      ["run.exe", TINY_PNG],
      ["app.apk", TINY_ZIP],
      ["lib.jar", TINY_ZIP],
      ["page.html", Buffer.from("<html><body>xss</body></html>")],
      ["icon.svg", Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'></svg>")],
      ["xss-as.txt", Buffer.from("  <!DOCTYPE html><html><script>alert(1)</script></html>")],
      ["xmlsvg-as.txt", Buffer.from('<?xml version="1.0"?><svg></svg>')],
      [
        "disguised-apk.zip",
        Buffer.concat([TINY_ZIP, Buffer.from("AndroidManifest.xml"), Buffer.alloc(16, 0)]),
      ],
      [
        "disguised-dex.zip",
        Buffer.concat([TINY_ZIP, Buffer.from("classes.dex"), Buffer.alloc(16, 0)]),
      ],
    ];

    for (const [name, buf] of forbiddenCases) {
      const fp = join(allowedMedia, name);
      writeFileSync(fp, buf);
      const r = await rpc(daemon.baseUrl, TOK_SEND, {
        target: "daemon",
        op: "daemon.sendFile",
        args: { id: 1, paths: [fp] },
      });
      expect({ name, status: r.status, code: r.json?.error?.code }).toEqual({
        name,
        status: 400,
        code: "FORBIDDEN_FILE_TYPE",
      });
    }

    // Fake extensions with plain text -> UNSUPPORTED_MEDIA_TYPE (CSV/TXT allowlist ONLY applies to .csv/.txt)
    for (const fakeName of ["fake.pdf", "fake.mp4", "fake.jpg"]) {
      const fp = join(allowedMedia, fakeName);
      writeFileSync(fp, "just plain text, not real magic bytes");
      const r = await rpc(daemon.baseUrl, TOK_SEND, {
        target: "daemon",
        op: "daemon.sendFile",
        args: { id: 1, paths: [fp] },
      });
      expect({ fakeName, status: r.status, code: r.json?.error?.code }).toEqual({
        fakeName,
        status: 400,
        code: "UNSUPPORTED_MEDIA_TYPE",
      });
    }

    // > 24 MP PNG & GIF -> 413 IMAGE_TOO_LARGE
    for (const [name, buf] of [
      ["bomb-24mp.png", makeOver24MpPng()],
      ["bomb-24mp.gif", makeOver24MpGif()],
    ] as const) {
      const fp = join(allowedMedia, name);
      writeFileSync(fp, buf);
      const r = await rpc(daemon.baseUrl, TOK_SEND, {
        target: "daemon",
        op: "daemon.sendFile",
        args: { id: 1, paths: [fp] },
      });
      expect({ name, status: r.status, code: r.json?.error?.code }).toEqual({
        name,
        status: 413,
        code: "IMAGE_TOO_LARGE",
      });
    }
  });

  test("valid files across all 4 groups (image/video/audio/document) + UTF-8 filename sanitize + RAII temp cleanup + 0600 + audit.jsonl", async () => {
    const validFiles: Array<[string, Buffer, string]> = [
      ["anh-mẫu.jpg", TINY_JPG, "image"],
      ["anh.png", TINY_PNG, "image"],
      ["anh.webp", TINY_WEBP, "image"],
      ["anim.gif", TINY_GIF, "image"],
      ["clip.mp4", TINY_MP4, "video"],
      ["clip.webm", TINY_WEBM, "video"],
      ["voice.mp3", TINY_MP3, "audio"],
      ["voice.ogg", TINY_OGG, "audio"],
      ["voice.wav", TINY_WAV, "audio"],
      ["voice.m4a", TINY_M4A, "audio"],
      ["báo-cáo-2026.pdf", TINY_PDF, "document"],
      ["archive.zip", TINY_ZIP, "document"],
      ["table.csv", Buffer.from("col1,col2\n1,2\n"), "document"],
      ["notes.txt", Buffer.from("Xin chào RSale sample text\n"), "document"],
    ];

    for (const [name, buf, expectedGroup] of validFiles) {
      const fp = join(allowedMedia, name);
      writeFileSync(fp, buf);
      const r = await rpc(daemon.baseUrl, TOK_SEND, {
        target: "daemon",
        op: "daemon.sendFile",
        args: { id: 1, paths: [fp], caption: "Sample caption" },
      });
      expect({ name, status: r.status, ok: r.json?.ok }).toEqual({ name, status: 200, ok: true });
      // Daemon temp dir attachment-spool/ MUST have 0 leftover files (RAII unlink)!
      const spoolIn = join(dataDir, "attachment-spool");
      if (existsSync(spoolIn)) {
        expect(readdirSync(spoolIn)).toEqual([]);
      }
      // Verify audit.jsonl recorded exact sha256, size_bytes, media_type, channel, conv_id, client, status="ok", 0 token
      const auditRaw = readFileSync(join(dataDir, "audit.jsonl"), "utf8");
      expect(statSync(join(dataDir, "audit.jsonl")).mode & 0o777).toBe(0o600);
      expect(auditRaw).not.toContain(TOK_SEND);
      expect(auditRaw).not.toContain(TOK_RO);
      const lines = auditRaw.trim().split("\n").map((l) => JSON.parse(l));
      const last = lines[lines.length - 1];
      expect(last).toMatchObject({
        op: "daemon.sendFile",
        conv_id: 1,
        channel: "whatsapp",
        media_type: expectedGroup,
        size_bytes: buf.length,
        sha256: sha256(buf),
        client: "sender-bot",
        status: "ok",
      });
    }
    // Verify UTF-8 filename preserved cleanly in SQLite message_attachments
    const dbCheck = new Database(join(dataDir, "rustsale.db"), { readonly: true });
    const utf8Row = dbCheck
      .query("SELECT file_name FROM message_attachments WHERE file_name = ?1 LIMIT 1")
      .get("báo-cáo-2026.pdf") as any;
    dbCheck.close();
    expect(utf8Row?.file_name).toBe("báo-cáo-2026.pdf");
  });

  test("per-channel oversize caps: WA (>16MiB hint, as_document 20MiB OK, >100MiB 413), Zalo (>10MiB img 413, >100MiB 413), Email (>24MiB Base64 413), Messenger (>25MiB 413), Telegram (120MiB flat RSS OK, >2000MiB 413)", async () => {
    // WhatsApp: 18 MiB video without as_document -> 413 with hint
    const wa18 = join(allowedMedia, "wa-18m.mp4");
    writeSparse(wa18, TINY_MP4, 18 * 1024 * 1024);
    const rWa18 = await rpc(daemon.baseUrl, TOK_SEND, {
      target: "daemon",
      op: "daemon.sendFile",
      args: { id: 1, paths: [wa18] },
    });
    expect(rWa18.status).toBe(413);
    expect(rWa18.json.error.code).toBe("FILE_TOO_LARGE_FOR_CHANNEL");
    expect(rWa18.json.error.channel).toBe("whatsapp");
    expect(rWa18.json.error.max_bytes).toBe(16777216);
    expect(rWa18.json.error.actual_bytes).toBe(18 * 1024 * 1024);
    expect(rWa18.json.error.message).toContain("as_document");

    // N3: WhatsApp > 16 MiB image without as_document -> 413 with same --as-document / as_document:true hint
    const waImg18 = join(allowedMedia, "wa-18m.png");
    writeSparse(waImg18, TINY_PNG, 18 * 1024 * 1024);
    const rWaImg18 = await rpc(daemon.baseUrl, TOK_SEND, {
      target: "daemon",
      op: "daemon.sendFile",
      args: { id: 1, paths: [waImg18] },
    });
    expect(rWaImg18.status).toBe(413);
    expect(rWaImg18.json.error.code).toBe("FILE_TOO_LARGE_FOR_CHANNEL");
    expect(rWaImg18.json.error.channel).toBe("whatsapp");
    expect(rWaImg18.json.error.max_bytes).toBe(16777216);
    expect(rWaImg18.json.error.message).toContain("as_document");
    rmSync(waImg18, { force: true });

    // WhatsApp: 20 MiB video WITH as_document: true -> 200 OK
    const wa20 = join(allowedMedia, "wa-20m.mp4");
    writeSparse(wa20, TINY_MP4, 20 * 1024 * 1024);
    const rWa20 = await rpc(daemon.baseUrl, TOK_SEND, {
      target: "daemon",
      op: "daemon.sendFile",
      args: { id: 1, paths: [wa20], as_document: true },
    });
    expect(rWa20.status).toBe(200);
    expect(rWa20.json.ok).toBe(true);
    expect(readdirSync(join(dataDir, "attachment-spool"))).toEqual([]);
    rmSync(wa18, { force: true });
    rmSync(wa20, { force: true });

    // WhatsApp: > 100 MiB document -> 413
    const wa101 = join(allowedMedia, "wa-101m.pdf");
    writeSparse(wa101, TINY_PDF, 100 * 1024 * 1024 + 1);
    const rWa101 = await rpc(daemon.baseUrl, TOK_SEND, {
      target: "daemon",
      op: "daemon.sendFile",
      args: { id: 1, paths: [wa101], as_document: true },
    });
    expect(rWa101.status).toBe(413);
    expect(rWa101.json.error.code).toBe("FILE_TOO_LARGE_FOR_CHANNEL");
    expect(rWa101.json.error.max_bytes).toBe(104857600);
    rmSync(wa101, { force: true });

    // Zalo: > 10 MiB image -> 413; > 100 MiB video -> 413
    const zl11 = join(allowedMedia, "zl-11m.png");
    writeSparse(zl11, TINY_PNG, 11 * 1024 * 1024);
    const rZl11 = await rpc(daemon.baseUrl, TOK_SEND, {
      target: "daemon",
      op: "daemon.sendFile",
      args: { id: 3, paths: [zl11] },
    });
    expect(rZl11.status).toBe(413);
    expect(rZl11.json.error.code).toBe("FILE_TOO_LARGE_FOR_CHANNEL");
    expect(rZl11.json.error.channel).toBe("zalo");
    expect(rZl11.json.error.max_bytes).toBe(10485760);
    rmSync(zl11, { force: true });

    const zl101 = join(allowedMedia, "zl-101m.mp4");
    writeSparse(zl101, TINY_MP4, 100 * 1024 * 1024 + 1);
    const rZl101 = await rpc(daemon.baseUrl, TOK_SEND, {
      target: "daemon",
      op: "daemon.sendFile",
      args: { id: 3, paths: [zl101] },
    });
    expect(rZl101.status).toBe(413);
    expect(rZl101.json.error.max_bytes).toBe(104857600);
    rmSync(zl101, { force: true });

    // Email: 2 x 10 MiB raw PDF -> ~27.4 MiB Base64 MIME > 24 MiB (25165824) -> 413 + RAII cleanup
    const em1 = join(allowedMedia, "em-10m-a.pdf");
    const em2 = join(allowedMedia, "em-10m-b.pdf");
    writeSparse(em1, TINY_PDF, 10 * 1024 * 1024);
    writeSparse(em2, TINY_PDF, 10 * 1024 * 1024);
    const rEm = await rpc(daemon.baseUrl, TOK_SEND, {
      target: "daemon",
      op: "daemon.sendFile",
      args: { id: 4, paths: [em1, em2], caption: "Email batch cap test" },
    });
    expect(rEm.status).toBe(413);
    expect(rEm.json.error.code).toBe("FILE_TOO_LARGE_FOR_CHANNEL");
    expect(rEm.json.error.channel).toBe("email");
    expect(rEm.json.error.max_bytes).toBe(25165824);
    expect(rEm.json.error.actual_bytes).toBeGreaterThan(25165824);
    expect(readdirSync(join(dataDir, "attachment-spool"))).toEqual([]);
    rmSync(em1, { force: true });
    rmSync(em2, { force: true });

    // Messenger: > 25 MiB -> 413
    const fb26 = join(allowedMedia, "fb-26m.pdf");
    writeSparse(fb26, TINY_PDF, 25 * 1024 * 1024 + 1);
    const rFb = await rpc(daemon.baseUrl, TOK_SEND, {
      target: "daemon",
      op: "daemon.sendFile",
      args: { id: 5, paths: [fb26] },
    });
    expect(rFb.status).toBe(413);
    expect(rFb.json.error.code).toBe("FILE_TOO_LARGE_FOR_CHANNEL");
    expect(rFb.json.error.channel).toBe("messenger");
    expect(rFb.json.error.max_bytes).toBe(26214400);
    rmSync(fb26, { force: true });

    // Telegram: 120 MiB sparse streaming -> 200 OK with flat VmRSS on rsale-daemon + 0 leftover temps!
    const tg120 = join(allowedMedia, "tg-120m.mp4");
    writeSparse(tg120, TINY_MP4, 120 * 1024 * 1024);
    const rssBefore = readVmRssKiB(daemon.proc.pid);
    const rTg120 = await rpc(daemon.baseUrl, TOK_SEND, {
      target: "daemon",
      op: "daemon.sendFile",
      args: { id: 2, paths: [tg120], caption: "120 MiB TG stream" },
    });
    const rssAfter = readVmRssKiB(daemon.proc.pid);
    const deltaMiB = (rssAfter - rssBefore) / 1024;
    console.log(`[RS #727 rsale-daemon 120 MiB stream] VmRSS before=${(rssBefore / 1024).toFixed(2)} MiB after=${(rssAfter / 1024).toFixed(2)} MiB delta=${deltaMiB.toFixed(2)} MiB`);
    expect(rTg120.status).toBe(200);
    expect(rTg120.json.ok).toBe(true);
    expect(deltaMiB).toBeLessThan(10);
    expect(readdirSync(join(dataDir, "attachment-spool"))).toEqual([]);
    rmSync(tg120, { force: true });

    // Telegram: > 2,097,152,000 bytes (2000 MiB MTProto 4000x512 KiB) -> 413
    const tgOver = join(allowedMedia, "tg-over-2000m.mp4");
    writeSparse(tgOver, TINY_MP4, 2097152000 + 1);
    const rTgOver = await rpc(daemon.baseUrl, TOK_SEND, {
      target: "daemon",
      op: "daemon.sendFile",
      args: { id: 2, paths: [tgOver] },
    });
    expect(rTgOver.status).toBe(413);
    expect(rTgOver.json.error.code).toBe("FILE_TOO_LARGE_FOR_CHANNEL");
    expect(rTgOver.json.error.channel).toBe("telegram");
    expect(rTgOver.json.error.max_bytes).toBe(2097152000);
    expect(rTgOver.json.error.message).toContain("2000 MiB / 2097152000 bytes (MTProto 4000x512 KiB)");
    rmSync(tgOver, { force: true });
  }, 60_000);

  test("/mcp send_file tool works E2E + daemon.sendImage regression stays 100% intact", async () => {
    const pdfPath = join(allowedMedia, "mcp-sample.pdf");
    writeFileSync(pdfPath, TINY_PDF);
    const mRes = await mcp(daemon.baseUrl, TOK_SEND, {
      jsonrpc: "2.0",
      id: 727,
      method: "tools/call",
      params: { name: "send_file", arguments: { id: 1, paths: [pdfPath], caption: "via MCP", as_document: true } },
    });
    expect(mRes.status).toBe(200);
    expect(mRes.json.result.isError).toBe(false);

    // additionalProperties: false & N2 strict type validation on embedded /mcp send_file
    for (const badArgs of [
      { id: 1, paths: [pdfPath], bogus: 123 },
      { id: 1, paths: [pdfPath], as_document: null },
      { id: 1, paths: [pdfPath], as_document: "true" },
      { id: 1, paths: [pdfPath], caption: null },
      { id: 1, paths: [pdfPath], caption: 12345 },
      { id: 1, paths: [pdfPath], caption: "a".repeat(4001) },
      { id: 1, paths: [pdfPath], channel_account_id: null },
    ]) {
      const mBad = await mcp(daemon.baseUrl, TOK_SEND, {
        jsonrpc: "2.0",
        id: 728,
        method: "tools/call",
        params: { name: "send_file", arguments: badArgs },
      });
      expect({ badArgs: Object.keys(badArgs), isError: mBad.json?.result?.isError }).toEqual({
        badArgs: Object.keys(badArgs),
        isError: true,
      });
    }

    // Regression: legacy daemon.sendImage still works on allowed-images
    const imgPath = join(allowedImages, "legacy-img.png");
    writeFileSync(imgPath, TINY_PNG);
    const rImg = await rpc(daemon.baseUrl, TOK_SEND, {
      target: "daemon",
      op: "daemon.sendImage",
      args: { id: 1, paths: [imgPath], caption: "legacy ok" },
    });
    expect(rImg.status).toBe(200);
    expect(rImg.json.ok).toBe(true);
  });

  test("RSALE_ALLOWED_MEDIA_DIRS > RUSTSALE_ALLOWED_IMAGE_DIRS & RSALE_RATE_LIMIT_MEDIA_PER_MIN -> 429 + Retry-After", async () => {
    const d2 = join(root, "data-env");
    const customMedia = join(root, "custom-media-dir");
    const legacyImgDir = join(root, "legacy-img-dir");
    mkdirSync(d2, { recursive: true, mode: 0o700 });
    mkdirSync(customMedia, { recursive: true, mode: 0o700 });
    mkdirSync(legacyImgDir, { recursive: true, mode: 0o700 });
    writeClients(d2);
    seedDb(d2);

    const inst = await launchDaemon({
      daemonBin,
      mediaBin,
      dataDir: d2,
      env: {
        RSALE_ALLOWED_MEDIA_DIRS: customMedia,
        RUSTSALE_ALLOWED_IMAGE_DIRS: legacyImgDir,
        RSALE_RATE_LIMIT_MEDIA_PER_MIN: "2",
      },
    });
    try {
      const fCustom = join(customMedia, "ok.pdf");
      const fLegacy = join(legacyImgDir, "blocked-for-media.pdf");
      writeFileSync(fCustom, TINY_PDF);
      writeFileSync(fLegacy, TINY_PDF);

      // File in legacy RUSTSALE_ALLOWED_IMAGE_DIRS is blocked when RSALE_ALLOWED_MEDIA_DIRS is explicitly set!
      const rBlocked = await rpc(inst.baseUrl, TOK_SEND, {
        target: "daemon",
        op: "daemon.sendFile",
        args: { id: 1, paths: [fLegacy] },
      });
      expect(rBlocked.status).toBe(403);
      expect(rBlocked.json.error.code).toBe("PATH_NOT_ALLOWED");

      // Rate limit bucket = 2/min (rBlocked already consumed 1? Wait: rate limit runs before path check -> 1 consumed; 2nd ok; 3rd -> 429!)
      const rOk1 = await rpc(inst.baseUrl, TOK_SEND, {
        target: "daemon",
        op: "daemon.sendFile",
        args: { id: 1, paths: [fCustom] },
      });
      expect(rOk1.status).toBe(200);

      const r429 = await rpc(inst.baseUrl, TOK_SEND, {
        target: "daemon",
        op: "daemon.sendFile",
        args: { id: 1, paths: [fCustom] },
      });
      expect(r429.status).toBe(429);
      expect(r429.json.error.code).toBe("RATE_LIMITED");
      expect(Number(r429.headers.get("retry-after"))).toBeGreaterThanOrEqual(1);
    } finally {
      await inst.stop();
    }
  });
});
