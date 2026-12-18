import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createHash, randomBytes } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  truncateSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";

const REPO_ROOT = resolve(import.meta.dir, "../../..");
const BUILD_SCRIPT = join(REPO_ROOT, "scripts/v4/build-rul-media-worker.sh");
const THUMB_NAME_RE = /^[0-9a-f]{64}_[0-9]{2,3}\.(jpg|png)$/u;

interface RpcReply {
  id: number | string | null;
  ok?: unknown;
  err?: { code: number; message: string };
}

interface ThumbOk {
  thumbPath: string;
  mimeType: string;
  width: number;
  height: number;
  bytes: number;
  cached: boolean;
}

class MediaWorkerHarness {
  proc: ReturnType<typeof Bun.spawn>;
  private buf = "";
  private pending = new Map<string, (r: RpcReply) => void>();
  private nextId = 1;
  private closed = false;

  constructor(bin: string, args: string[], env: Record<string, string> = {}) {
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

  async call(op: string, args: Record<string, unknown> = {}, timeoutMs = 15000): Promise<RpcReply> {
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

  pid(): number {
    return (this.proc as { pid: number }).pid;
  }
}

function initDb(dbPath: string): Database {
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
      created_at TEXT NOT NULL DEFAULT '2026-12-18T00:00:00Z',
      updated_at TEXT NOT NULL DEFAULT '2026-12-18T00:00:00Z'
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
      status TEXT NOT NULL DEFAULT 'delivered',
      reply_to_message_id INTEGER,
      error_message TEXT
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
  `);
  return db;
}

function generateFixtures(dir: string): Record<string, string> {
  const py = `
import os, sys
from PIL import Image, ImageDraw
Image.MAX_IMAGE_PIXELS = None
d = sys.argv[1]

# 1. 2048x2048 JPEG
p_sq = os.path.join(d, "square_2048.jpg")
im = Image.new("RGB", (2048, 2048), (35, 95, 190))
ImageDraw.Draw(im).rectangle([200, 200, 1848, 1848], fill=(210, 140, 40))
im.save(p_sq, "JPEG", quality=88)

# 2. 2560x1920 raw pixels with EXIF Orientation=6 (90 CW -> 1920x2560 portrait -> 240x320 thumb)
p_exif_p = os.path.join(d, "portrait_exif6.jpg")
im2 = Image.new("RGB", (2560, 1920), (190, 50, 70))
ImageDraw.Draw(im2).rectangle([0, 0, 600, 1920], fill=(20, 200, 90))
ex = im2.getexif(); ex[274] = 6
im2.save(p_exif_p, "JPEG", quality=85, exif=ex.tobytes())

# 3. 1920x2560 raw pixels with EXIF Orientation=6 (90 CW -> 2560x1920 landscape -> 320x240 thumb)
p_exif_l = os.path.join(d, "landscape_exif6.jpg")
im3 = Image.new("RGB", (1920, 2560), (70, 50, 190))
ex3 = im3.getexif(); ex3[274] = 6
im3.save(p_exif_l, "JPEG", quality=85, exif=ex3.tobytes())

# 4. Transparent RGBA PNG (800x600)
p_png = os.path.join(d, "alpha_800x600.png")
im4 = Image.new("RGBA", (800, 600), (0, 0, 0, 0))
ImageDraw.Draw(im4).rectangle([120, 100, 680, 500], fill=(255, 20, 30, 255))
im4.save(p_png, "PNG")

# 5. RGB WebP (900x500) & RGBA WebP (900x500)
p_webp = os.path.join(d, "rgb_900x500.webp")
Image.new("RGB", (900, 500), (40, 180, 120)).save(p_webp, "WEBP")
p_webp_a = os.path.join(d, "rgba_900x500.webp")
im4.resize((900, 500)).save(p_webp_a, "WEBP")

# 6. Animated GIF (600x400, 2 frames)
p_gif = os.path.join(d, "anim_600x400.gif")
f1 = Image.new("RGB", (600, 400), (20, 160, 60))
f2 = Image.new("RGB", (600, 400), (60, 40, 200))
f1.save(p_gif, "GIF", save_all=True, append_images=[f2], duration=100, loop=0)

# 7. Small image 120x80 (must NOT upscale)
p_small = os.path.join(d, "small_120x80.jpg")
Image.new("RGB", (120, 80), (90, 110, 130)).save(p_small, "JPEG", quality=90)

# 8. Alternate image 640x480 for cache invalidation test
p_alt = os.path.join(d, "alt_640x480.jpg")
Image.new("RGB", (640, 480), (240, 200, 30)).save(p_alt, "JPEG", quality=90)

# 9. Decompression bomb: 20000x20000 1-bit PNG (tiny on disk, 400M pixels)
p_bomb = os.path.join(d, "bomb_20000x20000.png")
Image.new("1", (20000, 20000), 0).save(p_bomb, "PNG")
`;
  const r = Bun.spawnSync(["python3", "-c", py, dir]);
  if (r.exitCode !== 0) {
    throw new Error(`fixture generation failed:\n${r.stderr.toString()}`);
  }
  return {
    square2048: join(dir, "square_2048.jpg"),
    portraitExif6: join(dir, "portrait_exif6.jpg"),
    landscapeExif6: join(dir, "landscape_exif6.jpg"),
    alphaPng: join(dir, "alpha_800x600.png"),
    rgbWebp: join(dir, "rgb_900x500.webp"),
    rgbaWebp: join(dir, "rgba_900x500.webp"),
    animGif: join(dir, "anim_600x400.gif"),
    small120: join(dir, "small_120x80.jpg"),
    alt640: join(dir, "alt_640x480.jpg"),
    bombPng: join(dir, "bomb_20000x20000.png"),
  };
}

function inspectImage(path: string): { format: string; mode: string; width: number; height: number; corner: number | number[]; center: number | number[] } {
  const py = `
import json, sys
from PIL import Image
im = Image.open(sys.argv[1])
w, h = im.size
corner = im.getpixel((2, 2))
center = im.getpixel((w // 2, h // 2))
print(json.dumps({
  "format": im.format,
  "mode": im.mode,
  "width": w,
  "height": h,
  "corner": list(corner) if isinstance(corner, tuple) else corner,
  "center": list(center) if isinstance(center, tuple) else center,
}))
`;
  const r = Bun.spawnSync(["python3", "-c", py, path]);
  if (r.exitCode !== 0) throw new Error(`PIL inspect failed on ${path}: ${r.stderr.toString()}`);
  return JSON.parse(r.stdout.toString().trim());
}

function smapsKb(pid: number): { rss: number; pss: number; dirty: number; thp: number } {
  const txt = readFileSync(`/proc/${pid}/smaps_rollup`, "utf8");
  const pick = (k: string): number => {
    const m = new RegExp(`^${k}:\\s+(\\d+)\\s+kB`, "m").exec(txt);
    return m ? Number(m[1]) : 0;
  };
  return {
    rss: pick("Rss"),
    pss: pick("Pss"),
    dirty: pick("Private_Dirty"),
    thp: pick("AnonHugePages"),
  };
}

function fdCount(pid: number): number {
  return readdirSync(`/proc/${pid}/fd`).length;
}

describe("rustsale-media-worker attachmentThumbnail (#454 Track 2)", () => {
  let workDir = "";
  let binPath = "";
  let fixturesDir = "";
  let fx!: Record<string, string>;
  let dataDir = "";
  let db!: Database;
  let worker!: MediaWorkerHarness;
  let mediaServer!: ReturnType<typeof Bun.serve>;
  let httpHits = new Map<string, number>();

  beforeAll(async () => {
    workDir = mkdtempSync(join(tmpdir(), "rsv4-thumb454-e2e-"));
    const buildOut = join(workDir, "bin");
    const proc = Bun.spawnSync(["bash", BUILD_SCRIPT, buildOut], {
      env: {
        ...process.env,
        RUL_BIN: process.env.RUL_BIN || "/home/arch/.cargo/bin/rul",
        RUL_STDLIB_DIR: process.env.RUL_STDLIB_DIR || "/home/arch/Project/rul/stdlib",
      },
    });
    if (proc.exitCode !== 0) {
      throw new Error(`build-rul-media-worker.sh failed:\n${proc.stderr.toString()}`);
    }
    binPath = join(buildOut, "rustsale-media-worker");

    fixturesDir = join(workDir, "fixtures");
    mkdirSync(fixturesDir, { recursive: true });
    fx = generateFixtures(fixturesDir);

    const sqBytes = readFileSync(fx.square2048);
    const exifBytes = readFileSync(fx.portraitExif6);
    const pngBytes = readFileSync(fx.alphaPng);
    const webpBytes = readFileSync(fx.rgbWebp);
    const bombBytes = readFileSync(fx.bombPng);
    const hugeBytes = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(20 * 1024 * 1024 + 64, 0x11)]);

    mediaServer = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req) {
        const u = new URL(req.url);
        httpHits.set(u.pathname, (httpHits.get(u.pathname) ?? 0) + 1);
        if (u.pathname === "/zalo/photo.jpg" || u.pathname.startsWith("/leak/")) {
          return new Response(sqBytes, { headers: { "content-type": "image/jpeg" } });
        }
        if (u.pathname === "/whatsapp/portrait.jpg") {
          return new Response(exifBytes, { headers: { "content-type": "image/jpeg" } });
        }
        if (u.pathname === "/facebook/sticker.png") {
          return new Response(pngBytes, { headers: { "content-type": "image/png" } });
        }
        if (u.pathname === "/email/banner.webp") {
          return new Response(webpBytes, { headers: { "content-type": "image/webp" } });
        }
        if (u.pathname === "/bad/huge.jpg") {
          return new Response(hugeBytes, { headers: { "content-type": "image/jpeg" } });
        }
        if (u.pathname === "/bad/corrupt.jpg") {
          return new Response(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46, 0, 0, 0]), {
            headers: { "content-type": "image/jpeg" },
          });
        }
        if (u.pathname === "/bad/svg.svg") {
          return new Response('<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100"/>', {
            headers: { "content-type": "image/svg+xml" },
          });
        }
        if (u.pathname === "/bad/bomb.png") {
          return new Response(bombBytes, { headers: { "content-type": "image/png" } });
        }
        if (u.pathname === "/bad/empty") {
          return new Response(new Uint8Array(0), { headers: { "content-type": "image/jpeg" } });
        }
        return new Response("not found", { status: 404 });
      },
    });

    dataDir = join(workDir, "data");
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    for (const sub of ["attachments-spool", "attachment-spool", "open-cache", "exports"]) {
      mkdirSync(join(dataDir, sub), { recursive: true, mode: 0o700 });
    }
    db = initDb(join(dataDir, "rustsale.db"));

    // Seed 4 channels (Zalo, WhatsApp, Facebook Messenger, Email) with real-DB-shape rows (thumbnail_url == remote_url)
    const base = `http://127.0.0.1:${mediaServer.port}`;
    db.run("INSERT INTO channel_accounts (id, channel, provider_account_key, display_name) VALUES (1, 'zalo', 'zl-1', 'Zalo OA')");
    db.run("INSERT INTO channel_accounts (id, channel, provider_account_key, display_name) VALUES (2, 'whatsapp', 'wa-1', 'WA Main')");
    db.run("INSERT INTO channel_accounts (id, channel, provider_account_key, display_name) VALUES (3, 'messenger', 'fb-1', 'FB Page')");
    db.run("INSERT INTO channel_accounts (id, channel, provider_account_key, display_name) VALUES (4, 'email', 'em-1', 'Sales Mail')");

    db.run("INSERT INTO channel_conversations (id, channel_account_id, external_thread_id, title) VALUES (10, 1, 'zl-t1', 'Zalo Group')");
    db.run("INSERT INTO channel_conversations (id, channel_account_id, external_thread_id, title) VALUES (20, 2, 'wa-t1', 'WA Chat')");
    db.run("INSERT INTO channel_conversations (id, channel_account_id, external_thread_id, title) VALUES (30, 3, 'fb-t1', 'FB Chat')");
    db.run("INSERT INTO channel_conversations (id, channel_account_id, external_thread_id, title) VALUES (40, 4, 'em-t1', 'Email Thread')");

    db.run("INSERT INTO messages (id, conversation_id, direction, content_type, ingested_at) VALUES (101, 10, 'inbound', 'image', '2026-12-18T10:00:00Z')");
    db.run("INSERT INTO messages (id, conversation_id, direction, content_type, ingested_at) VALUES (102, 20, 'inbound', 'image', '2026-12-18T10:01:00Z')");
    db.run("INSERT INTO messages (id, conversation_id, direction, content_type, ingested_at) VALUES (103, 30, 'inbound', 'image', '2026-12-18T10:02:00Z')");
    db.run("INSERT INTO messages (id, conversation_id, direction, content_type, ingested_at) VALUES (104, 40, 'inbound', 'image', '2026-12-18T10:03:00Z')");

    const uZalo = `${base}/zalo/photo.jpg`;
    const uWa = `${base}/whatsapp/portrait.jpg`;
    const uFb = `${base}/facebook/sticker.png`;
    const uEmail = `${base}/email/banner.webp`;

    // Real-DB-shape: thumbnail_url == remote_url, local_path = NULL
    db.run(
      "INSERT INTO message_attachments (id, message_id, attachment_type, mime_type, file_name, size_bytes, local_path, remote_url, thumbnail_url) VALUES (601, 101, 'image', 'image/jpeg', 'zalo.jpg', 100000, NULL, ?, ?)",
      [uZalo, uZalo],
    );
    db.run(
      "INSERT INTO message_attachments (id, message_id, attachment_type, mime_type, file_name, size_bytes, local_path, remote_url, thumbnail_url) VALUES (602, 102, 'image', 'image/jpeg', 'wa.jpg', 100000, NULL, ?, ?)",
      [uWa, uWa],
    );
    db.run(
      "INSERT INTO message_attachments (id, message_id, attachment_type, mime_type, file_name, size_bytes, local_path, remote_url, thumbnail_url) VALUES (603, 103, 'image', 'image/png', 'fb.png', 10000, NULL, ?, ?)",
      [uFb, uFb],
    );
    db.run(
      "INSERT INTO message_attachments (id, message_id, attachment_type, mime_type, file_name, size_bytes, local_path, remote_url, thumbnail_url) VALUES (604, 104, 'image', 'image/webp', 'em.webp', 10000, NULL, ?, ?)",
      [uEmail, uEmail],
    );
    // Row with stale local_path inside attachments-spool that falls back to remote_url
    db.run(
      "INSERT INTO message_attachments (id, message_id, attachment_type, mime_type, file_name, size_bytes, local_path, remote_url, thumbnail_url) VALUES (605, 101, 'image', 'image/jpeg', 'stale.jpg', 1000, ?, ?, ?)",
      [join(dataDir, "attachments-spool", "does-not-exist-anymore.jpg"), uZalo, uZalo],
    );
    // Row with live local_path
    const dbLocalFile = join(dataDir, "attachments-spool", "db-local-small.jpg");
    writeFileSync(dbLocalFile, readFileSync(fx.small120), { mode: 0o600 });
    db.run(
      "INSERT INTO message_attachments (id, message_id, attachment_type, mime_type, file_name, size_bytes, local_path, remote_url, thumbnail_url) VALUES (606, 101, 'image', 'image/jpeg', 'small.jpg', 1000, ?, NULL, NULL)",
      [dbLocalFile],
    );
    // Row with SSRF URL in DB
    db.run(
      "INSERT INTO message_attachments (id, message_id, attachment_type, mime_type, file_name, size_bytes, local_path, remote_url, thumbnail_url) VALUES (607, 101, 'image', 'image/jpeg', 'ssrf.jpg', 100, NULL, 'http://169.254.169.254/latest/meta-data', NULL)",
    );

    worker = new MediaWorkerHarness(
      binPath,
      ["--stdio", "--data-dir", dataDir, "--secret-store", "env", "--media-http-base-url", base],
      { RUSTSALE_SECRET_FACEBOOK_VAULT_KEY: randomBytes(32).toString("base64") },
    );
  });

  afterAll(async () => {
    if (worker) await worker.close();
    if (mediaServer) mediaServer.stop(true);
    if (db) db.close();
    if (workDir) rmSync(workDir, { recursive: true, force: true });
  });

  test("cross-distro ABI check: ldd has 0 not found, 0 GTK4/WebKit/X11, 0 libjpeg.so.8/62, links libgdk_pixbuf-2.0.so.0", () => {
    const ldd = Bun.spawnSync(["ldd", binPath]);
    expect(ldd.exitCode).toBe(0);
    const out = ldd.stdout.toString();
    expect(out).not.toMatch(/not found/i);
    expect(out).not.toMatch(/libgtk-4|libwebkit|libX11/i);
    expect(out).not.toMatch(/libjpeg\.so\.(8|62)/);
    expect(out).toContain("libgdk_pixbuf-2.0.so.0");
    expect(out).toContain("libgobject-2.0.so.0");
    expect(out).toContain("libglib-2.0.so.0");
  });

  test("Gate 1 (Cold-start & post-idle-reap on real binary): 0700/0600 modes, cache hit + utimensat touch, sweep_spools keeps thumbs/ and fresh <300s paste", async () => {
    const coldData = join(workDir, "cold-data");
    mkdirSync(join(coldData, "attachments-spool"), { recursive: true, mode: 0o700 });
    mkdirSync(join(coldData, "attachment-spool"), { recursive: true, mode: 0o700 });
    const coldDb = initDb(join(coldData, "rustsale.db"));
    coldDb.run("INSERT INTO channel_accounts (id, channel, provider_account_key, display_name) VALUES (1, 'whatsapp', 'wa-1', 'WA')");
    coldDb.run("INSERT INTO channel_conversations (id, channel_account_id, external_thread_id, title) VALUES (10, 1, 'wa-t', 'WA Lead')");

    const srcPhoto = join(coldData, "attachments-spool", "cold-2048.jpg");
    writeFileSync(srcPhoto, readFileSync(fx.square2048), { mode: 0o600 });

    // Pre-write fresh Ctrl+V paste (<300s) and stale orphan (>300s) BEFORE cold boot
    const freshPaste = join(coldData, "attachment-spool", "fresh-paste.png");
    writeFileSync(freshPaste, readFileSync(fx.alphaPng), { mode: 0o600 });
    const staleOrphan = join(coldData, "attachment-spool", "stale-orphan.bin");
    writeFileSync(staleOrphan, "old");
    const old600 = Date.now() / 1000 - 600;
    utimesSync(staleOrphan, old600, old600);

    // Cold-boot binary #1
    const w1 = new MediaWorkerHarness(binPath, ["--stdio", "--data-dir", coldData, "--secret-store", "env"]);
    let thumb1!: ThumbOk;
    try {
      const r1 = await w1.call("conversationNetwork.attachmentThumbnail", { localPath: srcPhoto });
      expect(r1.err).toBeUndefined();
      thumb1 = r1.ok as ThumbOk;
      expect(thumb1.cached).toBe(false);
      expect(thumb1.mimeType).toBe("image/jpeg");
      expect(thumb1.width).toBe(320);
      expect(thumb1.height).toBe(320);
      expect(thumb1.bytes).toBeGreaterThan(200);
      expect(thumb1.bytes).toBeLessThan(50000);
      expect(basename(thumb1.thumbPath)).toMatch(THUMB_NAME_RE);
      expect(statSync(join(coldData, "thumbs")).mode & 0o777).toBe(0o700);
      expect(statSync(thumb1.thumbPath).mode & 0o777).toBe(0o600);
      expect(statSync(thumb1.thumbPath).size).toBe(thumb1.bytes);

      // #451 invariant: fresh attachment-spool file kept, stale >300s file swept
      expect(existsSync(freshPaste)).toBe(true);
      expect(existsSync(staleOrphan)).toBe(false);

      // Second call hits cache and refreshes mtime via utimensat
      const past = Date.now() / 1000 - 7200;
      utimesSync(thumb1.thumbPath, past, past);
      const beforeTouchMs = statSync(thumb1.thumbPath).mtimeMs;
      const r2 = await w1.call("conversationNetwork.attachmentThumbnail", { localPath: srcPhoto });
      expect(r2.err).toBeUndefined();
      const thumb2 = r2.ok as ThumbOk;
      expect(thumb2.cached).toBe(true);
      expect(thumb2.thumbPath).toBe(thumb1.thumbPath);
      expect(thumb2.width).toBe(320);
      expect(thumb2.height).toBe(320);
      expect(thumb2.bytes).toBe(thumb1.bytes);
      const afterTouchMs = statSync(thumb1.thumbPath).mtimeMs;
      expect(afterTouchMs).toBeGreaterThan(beforeTouchMs + 3600 * 1000);
    } finally {
      await w1.close();
    }

    // Simulate idle-reap -> UI writes new paste BEFORE spawning fresh binary #2
    const postReapPaste = join(coldData, "attachment-spool", "post-reap-paste.png");
    writeFileSync(postReapPaste, readFileSync(fx.alphaPng), { mode: 0o600 });

    const w2 = new MediaWorkerHarness(binPath, ["--stdio", "--data-dir", coldData, "--secret-store", "env"]);
    try {
      // First op on fresh post-idle-reap binary gets disk cache hit
      const r3 = await w2.call("conversationNetwork.attachmentThumbnail", { localPath: srcPhoto });
      expect(r3.err).toBeUndefined();
      const thumb3 = r3.ok as ThumbOk;
      expect(thumb3.cached).toBe(true);
      expect(thumb3.thumbPath).toBe(thumb1.thumbPath);
      expect(existsSync(thumb1.thumbPath)).toBe(true);

      // Post-reap paste was NOT swept by boot sweep_spools and stages cleanly
      expect(existsSync(postReapPaste)).toBe(true);
      const st = await w2.call("conversationNetwork.stageAttachmentPaths", {
        conversationId: 10,
        paths: [postReapPaste],
        fileNames: ["post-reap-paste.png"],
      });
      expect(st.err).toBeUndefined();
      expect((st.ok as unknown[]).length).toBe(1);
    } finally {
      await w2.close();
      coldDb.close();
    }
  });

  test("Gate 3 (Formats, EXIF Orientation=6, transparency, no-upscale, maxEdge clamp & local change invalidation)", async () => {
    const spool = join(dataDir, "attachments-spool");
    const copy = (name: string, src: string) => {
      const p = join(spool, name);
      writeFileSync(p, readFileSync(src), { mode: 0o600 });
      return p;
    };

    // 1. 2048x2048 JPEG -> 320x320 JPEG
    const pSq = copy("f-sq.jpg", fx.square2048);
    const rSq = await worker.call("conversationNetwork.attachmentThumbnail", { localPath: pSq });
    expect(rSq.err).toBeUndefined();
    const okSq = rSq.ok as ThumbOk;
    expect(okSq.mimeType).toBe("image/jpeg");
    expect(okSq.width).toBe(320);
    expect(okSq.height).toBe(320);
    expect(inspectImage(okSq.thumbPath)).toMatchObject({ format: "JPEG", mode: "RGB", width: 320, height: 320 });

    // 2. 2560x1920 with EXIF Orientation=6 -> portrait 240x320 JPEG
    const pExP = copy("f-exif-p.jpg", fx.portraitExif6);
    const rExP = await worker.call("conversationNetwork.attachmentThumbnail", { localPath: pExP });
    expect(rExP.err).toBeUndefined();
    const okExP = rExP.ok as ThumbOk;
    expect(okExP.mimeType).toBe("image/jpeg");
    expect(okExP.width).toBe(240);
    expect(okExP.height).toBe(320);
    expect(inspectImage(okExP.thumbPath)).toMatchObject({ format: "JPEG", width: 240, height: 320 });

    // 3. 1920x2560 with EXIF Orientation=6 -> landscape 320x240 JPEG
    const pExL = copy("f-exif-l.jpg", fx.landscapeExif6);
    const rExL = await worker.call("conversationNetwork.attachmentThumbnail", { localPath: pExL });
    expect(rExL.err).toBeUndefined();
    expect(rExL.ok as ThumbOk).toMatchObject({ mimeType: "image/jpeg", width: 320, height: 240 });

    // 4. Transparent RGBA PNG -> 320x240 PNG with alpha preserved (no black/grayscale bug!)
    const pPng = copy("f-alpha.png", fx.alphaPng);
    const rPng = await worker.call("conversationNetwork.attachmentThumbnail", { localPath: pPng });
    expect(rPng.err).toBeUndefined();
    const okPng = rPng.ok as ThumbOk;
    expect(okPng.mimeType).toBe("image/png");
    expect(okPng.width).toBe(320);
    expect(okPng.height).toBe(240);
    expect(basename(okPng.thumbPath)).toMatch(/^[0-9a-f]{64}_320\.png$/u);
    const pngInfo = inspectImage(okPng.thumbPath);
    expect(pngInfo.format).toBe("PNG");
    expect(pngInfo.mode).toBe("RGBA");
    expect((pngInfo.corner as number[])[3]).toBe(0); // transparent corner preserved
    expect((pngInfo.center as number[])[0]).toBeGreaterThan(240); // red center preserved
    expect((pngInfo.center as number[])[3]).toBe(255);

    // 5. RGB WebP -> 320x178 JPEG; RGBA WebP -> 320x178 PNG
    const pWebp = copy("f-rgb.webp", fx.rgbWebp);
    const rWebp = await worker.call("conversationNetwork.attachmentThumbnail", { localPath: pWebp });
    expect(rWebp.err).toBeUndefined();
    expect(rWebp.ok as ThumbOk).toMatchObject({ mimeType: "image/jpeg", width: 320, height: 178 });

    const pWebpA = copy("f-rgba.webp", fx.rgbaWebp);
    const rWebpA = await worker.call("conversationNetwork.attachmentThumbnail", { localPath: pWebpA });
    expect(rWebpA.err).toBeUndefined();
    expect(rWebpA.ok as ThumbOk).toMatchObject({ mimeType: "image/png", width: 320, height: 178 });

    // 6. Animated GIF (600x400) -> 320x213
    const pGif = copy("f-anim.gif", fx.animGif);
    const rGif = await worker.call("conversationNetwork.attachmentThumbnail", { localPath: pGif });
    expect(rGif.err).toBeUndefined();
    const okGif = rGif.ok as ThumbOk;
    expect(okGif.width).toBe(320);
    expect(okGif.height).toBe(213);
    expect(basename(okGif.thumbPath)).toMatch(THUMB_NAME_RE);

    // 7. Small image 120x80 -> NEVER upscaled
    const pSmall = copy("f-small.jpg", fx.small120);
    const rSmall = await worker.call("conversationNetwork.attachmentThumbnail", { localPath: pSmall, maxEdge: 320 });
    expect(rSmall.err).toBeUndefined();
    expect(rSmall.ok as ThumbOk).toMatchObject({ width: 120, height: 80, cached: false });

    // 8. maxEdge clamping [64, 512]
    const rLo = await worker.call("conversationNetwork.attachmentThumbnail", { localPath: pSq, maxEdge: 16 });
    expect(rLo.err).toBeUndefined();
    expect(rLo.ok as ThumbOk).toMatchObject({ width: 64, height: 64 });
    expect(basename((rLo.ok as ThumbOk).thumbPath)).toMatch(/^[0-9a-f]{64}_64\.jpg$/u);

    for (const clampLo of [0, -10]) {
      const rCLo = await worker.call("conversationNetwork.attachmentThumbnail", { localPath: pSq, maxEdge: clampLo });
      expect(rCLo.err).toBeUndefined();
      expect(rCLo.ok as ThumbOk).toMatchObject({ width: 64, height: 64, cached: true });
    }

    const rHi = await worker.call("conversationNetwork.attachmentThumbnail", { localPath: pSq, maxEdge: 999 });
    expect(rHi.err).toBeUndefined();
    expect(rHi.ok as ThumbOk).toMatchObject({ width: 512, height: 512 });
    expect(basename((rHi.ok as ThumbOk).thumbPath)).toMatch(/^[0-9a-f]{64}_512\.jpg$/u);

    const rMid = await worker.call("conversationNetwork.attachmentThumbnail", { local_path: pSq, max_edge: 200 });
    expect(rMid.err).toBeUndefined();
    expect(rMid.ok as ThumbOk).toMatchObject({ width: 200, height: 200 });

    // Invalid maxEdge types -> -100
    for (const bad of ["320", 123.5, true, {}]) {
      const rb = await worker.call("conversationNetwork.attachmentThumbnail", { localPath: pSq, maxEdge: bad as number });
      expect(rb.err?.code).toBe(-100);
    }

    // 9. All 4 allowed local directories work (attachments-spool, attachment-spool, open-cache, exports)
    for (const sub of ["attachment-spool", "open-cache", "exports"]) {
      const p = join(dataDir, sub, `ok-${sub}.jpg`);
      writeFileSync(p, readFileSync(fx.small120), { mode: 0o600 });
      const r = await worker.call("conversationNetwork.attachmentThumbnail", { localPath: p });
      expect(r.err).toBeUndefined();
      expect((r.ok as ThumbOk).width).toBe(120);
      expect((r.ok as ThumbOk).height).toBe(80);
    }

    // 10. Modifying local file invalidates cache key (size/mtime in canonical key)
    const pMut = join(dataDir, "exports", "mutable.jpg");
    writeFileSync(pMut, readFileSync(fx.small120), { mode: 0o600 });
    const rMut1 = await worker.call("conversationNetwork.attachmentThumbnail", { localPath: pMut });
    expect(rMut1.err).toBeUndefined();
    const okMut1 = rMut1.ok as ThumbOk;
    expect(okMut1).toMatchObject({ width: 120, height: 80, cached: false });

    writeFileSync(pMut, readFileSync(fx.alt640), { mode: 0o600 });
    const futureT = Date.now() / 1000 + 10;
    utimesSync(pMut, futureT, futureT);
    const rMut2 = await worker.call("conversationNetwork.attachmentThumbnail", { localPath: pMut });
    expect(rMut2.err).toBeUndefined();
    const okMut2 = rMut2.ok as ThumbOk;
    expect(okMut2).toMatchObject({ width: 320, height: 240, cached: false });
    expect(okMut2.thumbPath).not.toBe(okMut1.thumbPath);
  });

  test("Gate 3 (4-channel SQLite message_attachments lookup with thumbnail_url == remote_url: Zalo, WhatsApp, Facebook, Email)", async () => {
    httpHits.clear();
    const cases: Array<[string, number, string, string, number, number]> = [
      ["zalo", 601, "/zalo/photo.jpg", "image/jpeg", 320, 320],
      ["whatsapp", 602, "/whatsapp/portrait.jpg", "image/jpeg", 240, 320],
      ["facebook", 603, "/facebook/sticker.png", "image/png", 320, 240],
      ["email", 604, "/email/banner.webp", "image/jpeg", 320, 178],
    ];
    for (const [channel, attId, path, mime, w, h] of cases) {
      const r1 = await worker.call("conversationNetwork.attachmentThumbnail", { attachmentId: attId });
      expect(r1.err).toBeUndefined();
      const ok1 = r1.ok as ThumbOk;
      expect(ok1.cached).toBe(false);
      expect(ok1.mimeType).toBe(mime);
      expect(ok1.width).toBe(w);
      expect(ok1.height).toBe(h);
      expect(statSync(ok1.thumbPath).mode & 0o777).toBe(0o600);
      expect(basename(ok1.thumbPath)).toMatch(THUMB_NAME_RE);
      expect(httpHits.get(path)).toBe(1);

      // Second lookup (also testing snake_case attachment_id) hits disk cache without re-fetching HTTP
      const r2 = await worker.call("conversationNetwork.attachmentThumbnail", { attachment_id: attId });
      expect(r2.err).toBeUndefined();
      const ok2 = r2.ok as ThumbOk;
      expect(ok2.cached).toBe(true);
      expect(ok2.thumbPath).toBe(ok1.thumbPath);
      expect(httpHits.get(path)).toBe(1);
    }

    // Stale local_path falls back to remote_url (hits same cached thumb as #601!)
    const rStale = await worker.call("conversationNetwork.attachmentThumbnail", { attachmentId: 605 });
    expect(rStale.err).toBeUndefined();
    expect((rStale.ok as ThumbOk).cached).toBe(true);

    // Explicit missing localPath inside allowed dir + valid url falls back to url;
    // whereas invalid traversal localPath + valid url MUST fail closed with -311!
    const base = `http://127.0.0.1:${mediaServer.port}`;
    const rFallback = await worker.call("conversationNetwork.attachmentThumbnail", {
      localPath: join(dataDir, "attachments-spool", "evicted-missing.jpg"),
      url: `${base}/zalo/photo.jpg`,
    });
    expect(rFallback.err).toBeUndefined();
    expect((rFallback.ok as ThumbOk).cached).toBe(true);

    const rNoFallback = await worker.call("conversationNetwork.attachmentThumbnail", {
      localPath: join(dataDir, "attachments-spool", "..", "rustsale.db"),
      url: `${base}/zalo/photo.jpg`,
    });
    expect(rNoFallback.err?.code).toBe(-311);

    // RUSTSALE_MEDIA_HTTP_BASE_URL env var (not CLI flag) works identically
    const envWorker = new MediaWorkerHarness(
      binPath,
      ["--stdio", "--data-dir", dataDir, "--secret-store", "env"],
      { RUSTSALE_MEDIA_HTTP_BASE_URL: base },
    );
    try {
      const rEnv = await envWorker.call("conversationNetwork.attachmentThumbnail", { url: `${base}/email/banner.webp` });
      expect(rEnv.err).toBeUndefined();
      expect((rEnv.ok as ThumbOk).cached).toBe(true);
    } finally {
      await envWorker.close();
    }

    // Live local_path row (#606) uses local file directly
    const rLoc = await worker.call("conversationNetwork.attachmentThumbnail", { attachmentId: 606 });
    expect(rLoc.err).toBeUndefined();
    expect(rLoc.ok as ThumbOk).toMatchObject({ width: 120, height: 80, cached: false });

    // Unknown attachmentId -> -312; missing all sources -> -100; SSRF URL in DB -> -311
    expect((await worker.call("conversationNetwork.attachmentThumbnail", { attachmentId: 999999 })).err?.code).toBe(-312);
    expect((await worker.call("conversationNetwork.attachmentThumbnail", {})).err?.code).toBe(-100);
    expect((await worker.call("conversationNetwork.attachmentThumbnail", { attachmentId: 607 })).err?.code).toBe(-311);

    // No temp files left behind
    const tmps = readdirSync(join(dataDir, "thumbs")).filter((n) => n.startsWith("."));
    expect(tmps).toEqual([]);
  });

  test("Security & boundary: traversal, symlink escape (localPath & thumbs/), SSRF, >20 MiB, corrupt/0B/SVG/bomb", async () => {
    const outsideImg = join(workDir, "outside-secret.jpg");
    writeFileSync(outsideImg, readFileSync(fx.small120), { mode: 0o600 });

    // 1. Path traversal & outside allowed roots -> -311 (even if nonexistent!)
    for (const badPath of [
      join(dataDir, "attachments-spool", "..", "..", "outside-secret.jpg"),
      join(dataDir, "open-cache", "..", "rustsale.db"),
      outsideImg,
      "/etc/passwd",
      "relative/path.jpg",
      join(dataDir, "rustsale.db"),
      join(dataDir, "secret-subdir", "nonexistent.jpg"),
    ]) {
      const r = await worker.call("conversationNetwork.attachmentThumbnail", { localPath: badPath });
      expect(r.err?.code).toBe(-311);
    }

    // 2. Symlink inside allowed dir & intermediate directory symlink pointing outside -> -311
    const symIn = join(dataDir, "attachments-spool", "sym-escape.jpg");
    symlinkSync(outsideImg, symIn);
    expect((await worker.call("conversationNetwork.attachmentThumbnail", { localPath: symIn })).err?.code).toBe(-311);
    const symExp = join(dataDir, "exports", "sym-exp.jpg");
    symlinkSync(outsideImg, symExp);
    expect((await worker.call("conversationNetwork.attachmentThumbnail", { localPath: symExp })).err?.code).toBe(-311);
    const outsideDir = join(workDir, "outside-dir");
    mkdirSync(outsideDir, { recursive: true });
    writeFileSync(join(outsideDir, "nested.jpg"), readFileSync(fx.small120), { mode: 0o600 });
    symlinkSync(outsideDir, join(dataDir, "exports", "sym-subdir"));
    expect(
      (await worker.call("conversationNetwork.attachmentThumbnail", { localPath: join(dataDir, "exports", "sym-subdir", "nested.jpg") })).err
        ?.code,
    ).toBe(-311);

    // 3. Symlink planted at target thumb path inside <dataDir>/thumbs/ -> -311, target untouched
    const victimFile = join(workDir, "victim-keep.txt");
    writeFileSync(victimFile, "untouched-secret");
    const base = `http://127.0.0.1:${mediaServer.port}`;
    const trapUrl = `${base}/zalo/photo.jpg?trap=1`;
    const trapHash = createHash("sha256").update(`u:${trapUrl}`).digest("hex");
    const trapThumbPath = join(dataDir, "thumbs", `${trapHash}_320.jpg`);
    symlinkSync(victimFile, trapThumbPath);
    const rTrap = await worker.call("conversationNetwork.attachmentThumbnail", { url: trapUrl });
    expect(rTrap.err?.code).toBe(-311);
    expect(readFileSync(victimFile, "utf8")).toBe("untouched-secret");
    rmSync(trapThumbPath);

    // 4. Symlink planted as <dataDir>/thumbs itself -> -311
    const symData = join(workDir, "sym-thumbs-data");
    mkdirSync(join(symData, "exports"), { recursive: true, mode: 0o700 });
    initDb(join(symData, "rustsale.db")).close();
    const evilDir = join(workDir, "evil-thumbs-target");
    mkdirSync(evilDir, { recursive: true });
    symlinkSync(evilDir, join(symData, "thumbs"));
    const symLocal = join(symData, "exports", "ok.jpg");
    writeFileSync(symLocal, readFileSync(fx.small120), { mode: 0o600 });
    const symWorker = new MediaWorkerHarness(binPath, ["--stdio", "--data-dir", symData, "--secret-store", "env"]);
    try {
      const rSymDir = await symWorker.call("conversationNetwork.attachmentThumbnail", { localPath: symLocal });
      expect(rSymDir.err?.code).toBe(-311);
      expect(readdirSync(evilDir)).toEqual([]);
    } finally {
      await symWorker.close();
    }

    // 5. SSRF & unsafe schemes -> -311
    for (const badUrl of [
      "http://169.254.169.254/latest/meta-data",
      "https://169.254.169.254/latest/meta-data",
      "https://127.0.0.1/secret.jpg",
      "https://[::1]/secret.jpg",
      "https://[::ffff:169.254.169.254]/latest/meta-data",
      "https://[::ffff:127.0.0.1]/secret.jpg",
      "file:///etc/passwd",
      "data:image/png;base64,iVBORw0KGgo=",
      "javascript:alert(1)",
      "http://example.com/a.jpg",
      `http://127.0.0.1:${mediaServer.port}9/evil.jpg`,
      "https://good.example@127.0.0.1/a.jpg",
      `${base}/zalo/photo.jpg\r\nX-Inject: 1`,
    ]) {
      const r = await worker.call("conversationNetwork.attachmentThumbnail", { url: badUrl });
      expect(r.err?.code).toBe(-311);
    }

    // 6. > 20 MiB local file & > 20 MiB remote URL -> -304
    const bigLocal = join(dataDir, "exports", "big-20m.jpg");
    writeFileSync(bigLocal, Buffer.from([0xff, 0xd8, 0xff, 0xe0]), { mode: 0o600 });
    truncateSync(bigLocal, 20 * 1024 * 1024 + 1);
    expect((await worker.call("conversationNetwork.attachmentThumbnail", { localPath: bigLocal })).err?.code).toBe(-304);
    expect((await worker.call("conversationNetwork.attachmentThumbnail", { url: `${base}/bad/huge.jpg` })).err?.code).toBe(-304);

    // 7. 0-byte, corrupt, non-image, SVG, decompression bomb -> -305
    const zeroFile = join(dataDir, "exports", "zero.jpg");
    writeFileSync(zeroFile, Buffer.alloc(0), { mode: 0o600 });
    const corruptFile = join(dataDir, "exports", "corrupt.jpg");
    writeFileSync(corruptFile, Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46, 0, 0, 0]), { mode: 0o600 });
    const txtFile = join(dataDir, "exports", "text.jpg");
    writeFileSync(txtFile, "<html>not an image</html>", { mode: 0o600 });
    const svgFile = join(dataDir, "exports", "vector.svg");
    writeFileSync(svgFile, '<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100"/>', { mode: 0o600 });
    const bombFile = join(dataDir, "exports", "bomb.png");
    writeFileSync(bombFile, readFileSync(fx.bombPng), { mode: 0o600 });

    for (const p of [zeroFile, corruptFile, txtFile, svgFile, bombFile]) {
      const r = await worker.call("conversationNetwork.attachmentThumbnail", { localPath: p });
      expect(r.err?.code).toBe(-305);
    }
    for (const u of [`${base}/bad/corrupt.jpg`, `${base}/bad/svg.svg`, `${base}/bad/bomb.png`]) {
      const r = await worker.call("conversationNetwork.attachmentThumbnail", { url: u });
      expect(r.err?.code).toBe(-305);
    }
    expect((await worker.call("conversationNetwork.attachmentThumbnail", { url: `${base}/bad/empty` })).err?.code).toBe(-314);

    // Verify no leftover .tmp files in thumbs/
    const tmps = readdirSync(join(dataDir, "thumbs")).filter((n) => n.startsWith("."));
    expect(tmps).toEqual([]);
  });

  test("LRU eviction: enforces <= 500 files AND <= 32 MiB byte ceiling, preserving utimensat-touched entries", async () => {
    // Part A: 500-file ceiling + utimensat recency protection
    const lruDir = join(workDir, "lru-files-data");
    mkdirSync(join(lruDir, "exports"), { recursive: true, mode: 0o700 });
    mkdirSync(join(lruDir, "thumbs"), { recursive: true, mode: 0o700 });
    initDb(join(lruDir, "rustsale.db")).close();

    const pKeep = join(lruDir, "exports", "keep-touched.jpg");
    const pNew = join(lruDir, "exports", "trigger-new.jpg");
    writeFileSync(pKeep, readFileSync(fx.small120), { mode: 0o600 });
    writeFileSync(pNew, readFileSync(fx.alt640), { mode: 0o600 });

    const wA = new MediaWorkerHarness(binPath, ["--stdio", "--data-dir", lruDir, "--secret-store", "env"]);
    try {
      // Create pKeep thumbnail, backdate it to oldest (t0 - 1000)
      const rKeep = await wA.call("conversationNetwork.attachmentThumbnail", { localPath: pKeep });
      expect(rKeep.err).toBeUndefined();
      const keepPath = (rKeep.ok as ThumbOk).thumbPath;
      const t0 = Math.floor(Date.now() / 1000) - 5000;
      utimesSync(keepPath, t0 - 1000, t0 - 1000);

      // Pre-seed 504 dummy thumbs with mtimes t0+0 .. t0+503
      const dummies: string[] = [];
      for (let i = 0; i < 504; i++) {
        const hex = createHash("sha256").update(`dummy-${i}`).digest("hex");
        const p = join(lruDir, "thumbs", `${hex}_320.jpg`);
        writeFileSync(p, "xx", { mode: 0o600 });
        utimesSync(p, t0 + i, t0 + i);
        dummies.push(p);
      }

      // Touch pKeep via cache hit -> utimensat jumps its mtime to NOW!
      const rHit = await wA.call("conversationNetwork.attachmentThumbnail", { localPath: pKeep });
      expect(rHit.err).toBeUndefined();
      expect((rHit.ok as ThumbOk).cached).toBe(true);

      // Generate pNew -> total becomes 506 -> must evict 6 oldest dummies (0..5), keeping pKeep + pNew!
      const rNew = await wA.call("conversationNetwork.attachmentThumbnail", { localPath: pNew });
      expect(rNew.err).toBeUndefined();
      const newPath = (rNew.ok as ThumbOk).thumbPath;

      const remaining = readdirSync(join(lruDir, "thumbs")).filter((n) => !n.startsWith("."));
      expect(remaining.length).toBeLessThanOrEqual(500);
      expect(remaining.length).toBe(500);
      expect(existsSync(keepPath)).toBe(true);
      expect(existsSync(newPath)).toBe(true);
      for (let i = 0; i < 6; i++) {
        expect(existsSync(dummies[i])).toBe(false);
      }
      expect(existsSync(dummies[503])).toBe(true);
    } finally {
      await wA.close();
    }

    // Part B: 32 MiB byte ceiling
    const lruBytesDir = join(workDir, "lru-bytes-data");
    mkdirSync(join(lruBytesDir, "exports"), { recursive: true, mode: 0o700 });
    mkdirSync(join(lruBytesDir, "thumbs"), { recursive: true, mode: 0o700 });
    initDb(join(lruBytesDir, "rustsale.db")).close();

    const pTrigger = join(lruBytesDir, "exports", "trigger.jpg");
    writeFileSync(pTrigger, readFileSync(fx.small120), { mode: 0o600 });

    const t0 = Math.floor(Date.now() / 1000) - 2000;
    const bigs: string[] = [];
    for (let i = 0; i < 36; i++) {
      const hex = createHash("sha256").update(`big-${i}`).digest("hex");
      const p = join(lruBytesDir, "thumbs", `${hex}_320.jpg`);
      writeFileSync(p, Buffer.alloc(0), { mode: 0o600 });
      truncateSync(p, 1024 * 1024); // 1 MiB each -> 36 MiB total
      utimesSync(p, t0 + i, t0 + i);
      bigs.push(p);
    }

    const wB = new MediaWorkerHarness(binPath, ["--stdio", "--data-dir", lruBytesDir, "--secret-store", "env"]);
    try {
      const rTrig = await wB.call("conversationNetwork.attachmentThumbnail", { localPath: pTrigger });
      expect(rTrig.err).toBeUndefined();
      const trigPath = (rTrig.ok as ThumbOk).thumbPath;

      const entries = readdirSync(join(lruBytesDir, "thumbs")).filter((n) => !n.startsWith("."));
      const totalBytes = entries.reduce((acc, n) => acc + statSync(join(lruBytesDir, "thumbs", n)).size, 0);
      expect(totalBytes).toBeLessThanOrEqual(32 * 1024 * 1024);
      expect(existsSync(trigPath)).toBe(true);
      // Oldest 5 files (0..4) evicted; newest (35) survived
      for (let i = 0; i < 5; i++) {
        expect(existsSync(bigs[i])).toBe(false);
      }
      expect(existsSync(bigs[35])).toBe(true);
    } finally {
      await wB.close();
    }
  });

  test("Memory & FD leak stability + THP/scratch trim (#454): 100 consecutive 2048x2048 thumbnails stay lean with 0 THP", async () => {
    const base = `http://127.0.0.1:${mediaServer.port}`;
    // Warm up 5 thumbnails so one-time loader/allocator pages settle
    for (let i = 0; i < 5; i++) {
      const r = await worker.call("conversationNetwork.attachmentThumbnail", { url: `${base}/leak/warm-${i}.jpg` });
      expect(r.err).toBeUndefined();
    }
    const pid = worker.pid();
    const mBefore = smapsKb(pid);
    const fdsBefore = fdCount(pid);

    for (let i = 0; i < 100; i++) {
      const r = await worker.call("conversationNetwork.attachmentThumbnail", { url: `${base}/leak/run-${i}.jpg` });
      expect(r.err).toBeUndefined();
      const ok = r.ok as ThumbOk;
      expect(ok.cached).toBe(false);
      expect(ok.width).toBe(320);
      expect(ok.height).toBe(320);
    }

    const mAfter = smapsKb(pid);
    const fdsAfter = fdCount(pid);
    const deltaKb = mAfter.rss - mBefore.rss;
    console.log(
      `[media_thumb RAM 100x2048px] before(rss=${mBefore.rss} pss=${mBefore.pss} dirty=${mBefore.dirty} thp=${mBefore.thp}KB) after(rss=${mAfter.rss} pss=${mAfter.pss} dirty=${mAfter.dirty} thp=${mAfter.thp}KB) deltaRss=${deltaKb}KB fds=${fdsBefore}->${fdsAfter}`,
    );
    // THP disabled -> 0 KiB AnonHugePages; trim_scratch released the prior 20 MiB download buffers
    expect(mAfter.thp).toBe(0);
    expect(mAfter.rss).toBeLessThan(28 * 1024);
    expect(mAfter.pss).toBeLessThan(12 * 1024);
    expect(mAfter.dirty).toBeLessThan(8 * 1024);
    // 100 x 2048x2048 RGBA would leak >1,600,000 KB if unref/free leaked; steady-state delta must stay flat
    expect(deltaKb).toBeLessThan(2 * 1024);
    expect(Math.abs(fdsAfter - fdsBefore)).toBeLessThanOrEqual(2);
    const tmps = readdirSync(join(dataDir, "thumbs")).filter((n) => n.startsWith("."));
    expect(tmps).toEqual([]);
  }, 60000);
});
