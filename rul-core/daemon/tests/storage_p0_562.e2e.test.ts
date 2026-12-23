import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import "./local_workers";

const REPO_ROOT = resolve(import.meta.dir, "../../..");
const BUILD_DAEMON = join(REPO_ROOT, "scripts/v4/build-rul-daemon.sh");
const BUILD_MEDIA = join(REPO_ROOT, "scripts/v4/build-rul-media-worker.sh");
const BUILD_SCRAPER = join(REPO_ROOT, "scripts/v4/build-rul-scraper-worker.sh");
const BUILD_WORKER = join(REPO_ROOT, "scripts/v4/build-rul-worker.sh");

const TINY_PNG = Buffer.from(
  "89504e470d0a1a0a0000000d4948445200000001000000010802000000907753de" +
    "0000000c49444154789c63f8cf0000000300015b12676f0000000049454e44ae426082",
  "hex",
);

function sha256Hex(buf: Buffer | Uint8Array | string): string {
  return createHash("sha256").update(buf).digest("hex");
}

function setAgeSec(filePath: string, ageSec: number): void {
  const t = new Date(Date.now() - ageSec * 1000);
  utimesSync(filePath, t, t);
}

function buildBin(script: string, outDir: string): string {
  const res = Bun.spawnSync(["bash", script, outDir], {
    cwd: REPO_ROOT,
    stdout: "pipe",
    stderr: "pipe",
  });
  if (res.exitCode !== 0) {
    throw new Error(`Build failed for ${script}:\n${res.stderr.toString()}`);
  }
  const lines = res.stdout.toString().trim().split("\n");
  return lines[lines.length - 1]!.trim();
}

function initStorageSchema(dbPath: string): Database {
  const db = new Database(dbPath);
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS app_metadata (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS message_attachments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      message_id INTEGER NOT NULL DEFAULT 1,
      attachment_type TEXT NOT NULL DEFAULT 'file',
      mime_type TEXT,
      file_name TEXT,
      size_bytes INTEGER,
      remote_url TEXT,
      local_path TEXT,
      thumbnail_url TEXT,
      metadata_json TEXT,
      created_at TEXT NOT NULL DEFAULT '2026-12-22T00:00:00Z'
    );
    CREATE TABLE IF NOT EXISTS conversation_staged_attachments (
      id TEXT PRIMARY KEY,
      conversation_id INTEGER NOT NULL,
      staged_attachment_id TEXT NOT NULL UNIQUE,
      media_type TEXT NOT NULL DEFAULT 'file',
      mime_type TEXT NOT NULL DEFAULT 'application/octet-stream',
      file_name TEXT NOT NULL DEFAULT 'staged.bin',
      file_size_bytes INTEGER NOT NULL DEFAULT 0,
      local_path TEXT NOT NULL,
      thumbnail_path TEXT,
      width INTEGER,
      height INTEGER,
      duration_seconds REAL,
      status TEXT NOT NULL DEFAULT 'staged',
      expires_at TEXT NOT NULL DEFAULT '2027-01-01T00:00:00Z',
      created_at TEXT NOT NULL DEFAULT '2026-12-22T00:00:00Z',
      claimed_at TEXT
    );
    CREATE TABLE IF NOT EXISTS google_maps_scrape_jobs (
      id TEXT PRIMARY KEY,
      keyword TEXT NOT NULL DEFAULT 'coffee',
      location_text TEXT NOT NULL DEFAULT 'HCM',
      status TEXT NOT NULL,
      profile_dir TEXT,
      total_units INTEGER NOT NULL DEFAULT 1,
      processed_units INTEGER NOT NULL DEFAULT 0,
      failed_units INTEGER NOT NULL DEFAULT 0,
      businesses_discovered INTEGER NOT NULL DEFAULT 0,
      leads_created INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT '2026-12-22T00:00:00Z',
      updated_at TEXT NOT NULL DEFAULT '2026-12-22T00:00:00Z'
    );
  `);
  return db;
}

async function runDaemonStartupGc(opts: {
  daemonBin: string;
  workerBin: string;
  dataDir: string;
  env?: Record<string, string>;
}): Promise<void> {
  const stderrPath = join(opts.dataDir + `.gc-${Date.now()}-${Math.random().toString(36).slice(2)}.stderr.log`);
  const proc = Bun.spawn(
    [
      opts.daemonBin,
      "--data-dir",
      opts.dataDir,
      "--secret-store",
      "env",
      "--port",
      "0",
      "--worker-bin",
      opts.workerBin,
    ],
    {
      stdin: "ignore",
      stdout: "ignore",
      stderr: Bun.file(stderrPath),
      env: {
        ...process.env,
        RSALE_LOCAL_API_TOKEN: "test-gc-token-562",
        ...(opts.env ?? {}),
      },
    },
  );
  // Wait for `rsale-daemon listening on http://127.0.0.1:<port>` on stderr (startup GC runs before listening)
  const deadline = Date.now() + 10_000;
  let ready = false;
  try {
    while (Date.now() < deadline) {
      if (existsSync(stderrPath)) {
        const txt = readFileSync(stderrPath, "utf8");
        if (txt.includes("listening on http://")) {
          ready = true;
          break;
        }
      }
      await Bun.sleep(40);
    }
  } finally {
    proc.kill("SIGTERM");
    await proc.exited;
  }
  if (!ready) {
    const errTxt = existsSync(stderrPath) ? readFileSync(stderrPath, "utf8") : "";
    throw new Error(`rsale-daemon failed to become ready.\nstderr=${errTxt}`);
  }
}

class StdioRpcWorker {
  proc: ReturnType<typeof Bun.spawn>;
  private buf = "";
  private nextId = 1;
  private pending = new Map<string, (msg: any) => void>();

  constructor(bin: string, args: string[], env: Record<string, string> = {}, cwd?: string) {
    this.proc = Bun.spawn([bin, ...args], {
      cwd,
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
          try {
            const msg = JSON.parse(line);
            const key = JSON.stringify(msg.id);
            const fn = this.pending.get(key);
            if (fn) {
              this.pending.delete(key);
              fn(msg);
            }
          } catch {}
        }
      }
    } finally {
      for (const fn of this.pending.values()) {
        fn({ id: null, err: { code: -999, message: "worker stdout closed" } });
      }
      this.pending.clear();
    }
  }

  async call(op: string, args: Record<string, unknown> = {}): Promise<any> {
    const id = this.nextId++;
    const key = JSON.stringify(id);
    return await new Promise((resolvePromise, rejectPromise) => {
      const timer = setTimeout(() => {
        this.pending.delete(key);
        rejectPromise(new Error(`Timeout waiting for ${op} (id=${id})`));
      }, 10_000);
      this.pending.set(key, (msg) => {
        clearTimeout(timer);
        resolvePromise(msg);
      });
      const payload = JSON.stringify({ id, op, args }) + "\n";
      (this.proc.stdin as { write(s: string): void }).write(payload);
    });
  }

  async close(): Promise<number> {
    try {
      (this.proc.stdin as { end(): void }).end();
    } catch {}
    const code = await Promise.race([
      this.proc.exited,
      new Promise<number>((r) =>
        setTimeout(() => {
          try {
            this.proc.kill("SIGKILL");
          } catch {}
          r(-1);
        }, 3000),
      ),
    ]);
    return code;
  }
}

describe("RS #562 (Epic #561 P0): Storage GC, SHA-256 Dedup, Relative Paths, LRU Cap & Secondary TTL", () => {
  let tmpRoot: string;
  let daemonBin: string;
  let mediaBin: string;
  let scraperBin: string;
  let workerBin: string;

  beforeAll(() => {
    tmpRoot = mkdtempSync(join(tmpdir(), "rs562-e2e-"));
    daemonBin = buildBin(BUILD_DAEMON, join(tmpRoot, "bin-daemon"));
    mediaBin = buildBin(BUILD_MEDIA, join(tmpRoot, "bin-media"));
    scraperBin = buildBin(BUILD_SCRAPER, join(tmpRoot, "bin-scraper"));
    workerBin = buildBin(BUILD_WORKER, join(tmpRoot, "bin-worker"));
  });

  afterAll(() => {
    rmSync(tmpRoot, { recursive: true, force: true });
  });

  test("1. attachments-spool orphan GC: matches relative + legacy /rustsale-v4 & /rsale paths, <10m in-flight guard, O_NOFOLLOW symlink escape, tg_thumb_* migration", async () => {
    const dataDir = join(tmpRoot, "t1-data");
    const outsideDir = join(tmpRoot, "t1-outside");
    const spool = join(dataDir, "attachments-spool");
    const thumbs = join(dataDir, "thumbs");
    mkdirSync(spool, { recursive: true, mode: 0o700 });
    mkdirSync(outsideDir, { recursive: true, mode: 0o700 });

    const db = initStorageSchema(join(dataDir, "rustsale.db"));
    db.query("INSERT INTO message_attachments (local_path, remote_url) VALUES (?, ?)").run(
      "attachments-spool/keep-rel.jpg",
      "https://example.com/1",
    );
    db.query("INSERT INTO message_attachments (local_path, remote_url) VALUES (?, ?)").run(
      "/home/olduser/.local/share/rustsale-v4/attachments-spool/keep-leg-v4.png",
      "https://example.com/2",
    );
    db.query("INSERT INTO message_attachments (local_path, remote_url) VALUES (?, ?)").run(
      "/home/olduser/.local/share/rsale/attachments-spool/keep-leg-rs.pdf",
      "https://example.com/3",
    );
    db.query(
      "INSERT INTO conversation_staged_attachments (id, conversation_id, staged_attachment_id, local_path) VALUES ('s1', 1, 'stage-01', ?)",
    ).run(join(spool, "keep-staged.dat"));
    db.close();

    // Create kept files (all old mtime = 2h ago)
    for (const name of ["keep-rel.jpg", "keep-leg-v4.png", "keep-leg-rs.pdf", "keep-staged.dat"]) {
      const p = join(spool, name);
      writeFileSync(p, `payload-${name}`);
      setAgeSec(p, 7200);
    }
    // Create old orphan (2h ago -> must be deleted) and fresh orphan (now -> kept by <10m in-flight guard)
    const oldOrphan = join(spool, "orphan-old.bin");
    const freshOrphan = join(spool, "orphan-fresh.bin");
    writeFileSync(oldOrphan, "orphan-old");
    setAgeSec(oldOrphan, 7200);
    writeFileSync(freshOrphan, "orphan-fresh");

    // Create symlink inside spool pointing outside -> external victim MUST NOT be deleted or modified!
    const victimFile = join(outsideDir, "victim-spool.txt");
    writeFileSync(victimFile, "KEEP_OUTSIDE_VICTIM");
    const symEscape = join(spool, "escape-link.bin");
    symlinkSync(victimFile, symEscape);

    // Create legacy tg_thumb_* inside attachments-spool/ -> must be migrated into thumbs/
    const legacyThumb = join(spool, "tg_thumb_777.jpg");
    writeFileSync(legacyThumb, "FAKE_JPEG_THUMB");
    setAgeSec(legacyThumb, 7200);

    await runDaemonStartupGc({ daemonBin, workerBin, dataDir });

    expect(existsSync(join(spool, "keep-rel.jpg"))).toBe(true);
    expect(existsSync(join(spool, "keep-leg-v4.png"))).toBe(true);
    expect(existsSync(join(spool, "keep-leg-rs.pdf"))).toBe(true);
    expect(existsSync(join(spool, "keep-staged.dat"))).toBe(true);
    expect(existsSync(oldOrphan)).toBe(false);
    expect(existsSync(freshOrphan)).toBe(true);
    expect(existsSync(victimFile)).toBe(true);
    expect(readFileSync(victimFile, "utf8")).toBe("KEEP_OUTSIDE_VICTIM");
    expect(existsSync(legacyThumb)).toBe(false);
    expect(existsSync(join(thumbs, "tg_thumb_777.jpg"))).toBe(true);
    expect(readFileSync(join(thumbs, "tg_thumb_777.jpg"), "utf8")).toBe("FAKE_JPEG_THUMB");

    // Verify RSALE_GC_INFLIGHT_SEC override deletes previously fresh orphan once aged past override
    setAgeSec(freshOrphan, 5);
    await runDaemonStartupGc({
      daemonBin,
      workerBin,
      dataDir,
      env: { RSALE_GC_INFLIGHT_SEC: "1" },
    });
    expect(existsSync(freshOrphan)).toBe(false);
  }, 30_000);

  test("2. Content-addressed SHA-256 dedup + relative DB local_path + legacy/relative backward compat across media-worker & rul-worker", async () => {
    const dataDir = join(tmpRoot, "t2-data");
    const outsideDir = join(tmpRoot, "t2-outside");
    const spool = join(dataDir, "attachments-spool");
    mkdirSync(spool, { recursive: true, mode: 0o700 });
    mkdirSync(outsideDir, { recursive: true, mode: 0o700 });

    const payload = Buffer.concat([TINY_PNG, Buffer.from("RS562_DEDUP_MARKER")]);
    const expectedSha = sha256Hex(payload);
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req) {
        const u = new URL(req.url);
        if (u.pathname === "/img1.png" || u.pathname === "/img2.png") {
          return new Response(payload, { headers: { "content-type": "image/png" } });
        }
        return new Response("not found", { status: 404 });
      },
    });

    try {
      // Seed full schema via rsale-rul-worker db.open (uses cwd = dataDir) so conversations.timeline works cleanly
      const rulWorker = new StdioRpcWorker(workerBin, [], {
        RUSTSALE_DATA_DIR: dataDir,
        RSALE_DATA_DIR: dataDir,
      }, dataDir);
      const openRep = await rulWorker.call("db.open", { path: "rustsale.db" });
      expect(openRep.err).toBeUndefined();
      const dbHandle = openRep.ok.h as number;

      const db = new Database(join(dataDir, "rustsale.db"));
      const nowIso = "2026-12-22T10:00:00Z";
      db.query(
        "INSERT INTO channel_accounts (id, channel, provider_account_key, display_name, enabled, connection_status, created_at, updated_at) VALUES (1, 'zalo', 'acc-1', 'Zalo 1', 1, 'connected', ?, ?)",
      ).run(nowIso, nowIso);
      db.query(
        "INSERT INTO channel_conversations (id, channel_account_id, external_thread_id, kind, title, status, created_at, updated_at) VALUES (1, 1, 'thr-1', 'direct', 'Customer 1', 'active', ?, ?)",
      ).run(nowIso, nowIso);
      db.query(
        "INSERT INTO messages (id, conversation_id, provider_message_id, direction, content_type, text_content, content_json, provider_timestamp, ingested_at, status) VALUES (1, 1, 'pm-1', 'inbound', 'image', 'Photo 1', '{}', ?, ?, 'received')",
      ).run(nowIso, nowIso);
      db.query(
        "INSERT INTO messages (id, conversation_id, provider_message_id, direction, content_type, text_content, content_json, provider_timestamp, ingested_at, status) VALUES (2, 1, 'pm-2', 'inbound', 'image', 'Photo 2', '{}', ?, ?, 'received')",
      ).run(nowIso, nowIso);
      db.query(
        "INSERT INTO message_attachments (id, message_id, attachment_type, mime_type, file_name, remote_url, created_at) VALUES (101, 1, 'image', 'image/png', 'a.png', ?, ?)",
      ).run(`http://127.0.0.1:${server.port}/img1.png`, nowIso);
      db.query(
        "INSERT INTO message_attachments (id, message_id, attachment_type, mime_type, file_name, remote_url, created_at) VALUES (102, 2, 'image', 'image/png', 'b.png', ?, ?)",
      ).run(`http://127.0.0.1:${server.port}/img2.png`, nowIso);

      // Also seed legacy absolute paths (/rustsale-v4/ & /rsale/) whose actual files live in current dataDir/attachments-spool
      writeFileSync(join(spool, "legacy-v4.png"), TINY_PNG);
      writeFileSync(join(spool, "legacy-rs.png"), TINY_PNG);
      db.query(
        "INSERT INTO message_attachments (id, message_id, attachment_type, mime_type, file_name, local_path, created_at) VALUES (103, 1, 'image', 'image/png', 'legacy-v4.png', '/old-home/.local/share/rustsale-v4/attachments-spool/legacy-v4.png', ?)",
      ).run(nowIso);
      db.query(
        "INSERT INTO message_attachments (id, message_id, attachment_type, mime_type, file_name, local_path, created_at) VALUES (104, 1, 'image', 'image/png', 'legacy-rs.png', '/old-home/.local/share/rsale/attachments-spool/legacy-rs.png', ?)",
      ).run(nowIso);
      db.close();

      const mediaWorker = new StdioRpcWorker(mediaBin, [
        "--stdio",
        "--data-dir",
        dataDir,
        "--secret-store",
        "env",
        "--media-http-base-url",
        `http://127.0.0.1:${server.port}`,
      ]);

      // Download 101 and 102 with identical payload -> SHA-256 dedup!
      const d1 = await mediaWorker.call("conversationNetwork.downloadAttachment", { attachmentId: 101 });
      const d2 = await mediaWorker.call("conversationNetwork.downloadAttachment", { attachmentId: 102 });
      expect(d1.err).toBeUndefined();
      expect(d2.err).toBeUndefined();
      const expectedAbs = join(spool, `${expectedSha}.png`);
      expect(d1.ok.localPath).toBe(expectedAbs);
      expect(d2.ok.localPath).toBe(expectedAbs);
      expect(statSync(expectedAbs).mode & 0o777).toBe(0o600);

      // Only ONE <sha256>.png file exists on disk for both downloads
      const shaFiles = readdirSync(spool).filter((f) => f === `${expectedSha}.png`);
      expect(shaFiles).toHaveLength(1);

      // SQLite stores relative paths attachments-spool/<sha256>.png
      const dbCheck = new Database(join(dataDir, "rustsale.db"), { readonly: true });
      const r101 = dbCheck.query("SELECT local_path FROM message_attachments WHERE id = 101").get() as { local_path: string };
      const r102 = dbCheck.query("SELECT local_path FROM message_attachments WHERE id = 102").get() as { local_path: string };
      dbCheck.close();
      expect(r101.local_path).toBe(`attachments-spool/${expectedSha}.png`);
      expect(r102.local_path).toBe(`attachments-spool/${expectedSha}.png`);

      // Cache-hit read on relative path (101) AND legacy absolute paths (103, 104) all return resolved absolute paths
      const d1Hit = await mediaWorker.call("conversationNetwork.downloadAttachment", { attachmentId: 101 });
      const d3Hit = await mediaWorker.call("conversationNetwork.downloadAttachment", { attachmentId: 103 });
      const d4Hit = await mediaWorker.call("conversationNetwork.downloadAttachment", { attachmentId: 104 });
      expect(d1Hit.ok.localPath).toBe(expectedAbs);
      expect(d3Hit.ok.localPath).toBe(join(spool, "legacy-v4.png"));
      expect(d4Hit.ok.localPath).toBe(join(spool, "legacy-rs.png"));

      // rsale-rul-worker conversations.timeline resolves relative attachments-spool/<sha256>.png to absolute <dataDir>/attachments-spool/...
      const tl = await rulWorker.call("conversations.timeline", { h: dbHandle, conversationId: 1, limit: 20 });
      expect(tl.err).toBeUndefined();
      const items = (tl.ok?.items ?? []) as Array<{ id: number; attachments?: Array<{ id: number; localPath: string | null }> }>;
      const att101 = items.flatMap((m) => m.attachments ?? []).find((a) => a.id === 101);
      expect(att101?.localPath).toBe(expectedAbs);

      // Symlink at target <sha256>.png must be refused (O_NOFOLLOW), victim untouched
      rmSync(expectedAbs);
      const victim = join(outsideDir, "victim-dedup.txt");
      writeFileSync(victim, "DO_NOT_OVERWRITE_DEDUP");
      symlinkSync(victim, expectedAbs);
      const dbReset = new Database(join(dataDir, "rustsale.db"));
      dbReset.query("UPDATE message_attachments SET local_path = NULL WHERE id = 101").run();
      dbReset.close();
      const dSym = await mediaWorker.call("conversationNetwork.downloadAttachment", { attachmentId: 101 });
      expect(dSym.err).toBeDefined();
      expect(readFileSync(victim, "utf8")).toBe("DO_NOT_OVERWRITE_DEDUP");
      expect(lstatSync(expectedAbs).isSymbolicLink()).toBe(true);

      await mediaWorker.close();
      await rulWorker.close();
    } finally {
      server.stop(true);
    }
  }, 30_000);

  test("3. LRU cap eviction: evicts oldest re-downloadable files, sets local_path=NULL, re-downloads cleanly; NEVER evicts staged or local-only (including SHA-256 shared)", async () => {
    const dataDir = join(tmpRoot, "t3-data");
    const spool = join(dataDir, "attachments-spool");
    mkdirSync(spool, { recursive: true, mode: 0o700 });

    const redlPayload = Buffer.alloc(8192, 0x41); // 8 KiB
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch() {
        return new Response(redlPayload, { headers: { "content-type": "application/octet-stream" } });
      },
    });

    try {
      const db = initStorageSchema(join(dataDir, "rustsale.db"));
      // 11 files x 8192 B = 90112 B; cap = "  66000 \n" (tests N3 whitespace trim!) -> must evict 3 evictable files
      // (24576 B) to drop to 65536 B <= 66000 B while preserving all 7 non-evictable files + 1 newest file.
      db.query("INSERT INTO app_metadata (key, value) VALUES ('storage.media_cache_limit_bytes', '  66000 \n')").run();

      const files: Array<{ name: string; age: number }> = [
        { name: "f-staged.bin", age: 7.0 * 3600 },            // OLDEST, staged -> NON-EVICTABLE
        { name: "f-localonly.bin", age: 6.8 * 3600 },         // local-only -> NON-EVICTABLE
        { name: "f-shared-dedup.bin", age: 6.6 * 3600 },      // shared by 1 remote + 1 local-only -> NON-EVICTABLE!
        { name: "wa-only-direct-path.bin", age: 6.4 * 3600 }, // B1: WA direct_path without media_key -> NON-EVICTABLE!
        { name: "wa-only-media-key.bin", age: 6.2 * 3600 },   // B1: WA media_key without direct_path -> NON-EVICTABLE!
        { name: "wa-mmg-url-no-key.bin", age: 6.0 * 3600 },   // B1: *.whatsapp.net remote_url without keys -> NON-EVICTABLE!
        { name: "non-http-remote.bin", age: 5.8 * 3600 },     // B1: non-http(s) remote_url (file://) -> NON-EVICTABLE!
        { name: "f-evict-1-http.bin", age: 5.0 * 3600 },      // re-downloadable HTTP -> EVICT #1
        { name: "f-evict-2-tg.bin", age: 4.5 * 3600 },        // re-downloadable TG locator -> EVICT #2
        { name: "f-evict-3-wa-full.bin", age: 4.0 * 3600 },   // re-downloadable WA (both media_key + direct_path) -> EVICT #3
        { name: "f-keep-newest.bin", age: 1.0 * 3600 },       // re-downloadable but newest -> KEPT (under cap after 3 evictions)
      ];
      for (const f of files) {
        const p = join(spool, f.name);
        writeFileSync(p, Buffer.alloc(8192, 0x55));
        setAgeSec(p, f.age);
      }

      db.query(
        "INSERT INTO conversation_staged_attachments (id, conversation_id, staged_attachment_id, local_path) VALUES ('st1', 1, 'stage-lru-1', 'attachments-spool/f-staged.bin')",
      ).run();
      db.query(
        "INSERT INTO message_attachments (id, local_path, remote_url, metadata_json) VALUES (201, 'attachments-spool/f-localonly.bin', NULL, '{}')",
      ).run();
      // Shared SHA-256 dedup: Row 202 has remote_url, Row 203 is local-only -> file MUST NOT be evicted!
      db.query(
        "INSERT INTO message_attachments (id, local_path, remote_url, metadata_json) VALUES (202, 'attachments-spool/f-shared-dedup.bin', 'https://example.com/shared', '{}')",
      ).run();
      db.query(
        "INSERT INTO message_attachments (id, local_path, remote_url, metadata_json) VALUES (203, 'attachments-spool/f-shared-dedup.bin', NULL, '{}')",
      ).run();
      db.query(
        "INSERT INTO message_attachments (id, local_path, remote_url, metadata_json) VALUES (204, 'attachments-spool/f-evict-1-http.bin', ?, '{}')",
      ).run(`http://127.0.0.1:${server.port}/redl.bin`);
      db.query(
        "INSERT INTO message_attachments (id, local_path, remote_url, metadata_json) VALUES (205, 'attachments-spool/f-evict-2-tg.bin', NULL, '{\"tg_locator\":\"deadbeef\"}')",
      ).run();
      db.query(
        "INSERT INTO message_attachments (id, local_path, remote_url, metadata_json) VALUES (206, 'attachments-spool/f-keep-newest.bin', 'https://example.com/newest', '{}')",
      ).run();
      // B1 regression rows: incomplete WA descriptors, mmg.whatsapp.net without keys, non-http(s) remote_url -> NEVER evict
      db.query(
        "INSERT INTO message_attachments (id, local_path, remote_url, metadata_json) VALUES (207, 'attachments-spool/wa-only-direct-path.bin', NULL, '{\"direct_path\":\"/v/t62.7118-24/12345\"}')",
      ).run();
      db.query(
        "INSERT INTO message_attachments (id, local_path, remote_url, metadata_json) VALUES (208, 'attachments-spool/wa-only-media-key.bin', NULL, '{\"media_key\":\"AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=\"}')",
      ).run();
      db.query(
        "INSERT INTO message_attachments (id, local_path, remote_url, metadata_json) VALUES (209, 'attachments-spool/wa-mmg-url-no-key.bin', 'https://mmg.whatsapp.net/o1/v/t62.7118-24/99999', '{}')",
      ).run();
      db.query(
        "INSERT INTO message_attachments (id, local_path, remote_url, metadata_json) VALUES (210, 'attachments-spool/non-http-remote.bin', 'file:///tmp/local-only.bin', '{}')",
      ).run();
      // Complete WA row (both media_key AND direct_path) -> IS evictable
      db.query(
        "INSERT INTO message_attachments (id, local_path, remote_url, metadata_json) VALUES (211, 'attachments-spool/f-evict-3-wa-full.bin', 'https://mmg.whatsapp.net/o1/v/t62.7118-24/ok', '{\"media_key\":\"AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=\",\"direct_path\":\"/v/t62.7118-24/ok\"}')",
      ).run();
      db.close();

      await runDaemonStartupGc({ daemonBin, workerBin, dataDir });

      // Evicted files removed on disk
      expect(existsSync(join(spool, "f-evict-1-http.bin"))).toBe(false);
      expect(existsSync(join(spool, "f-evict-2-tg.bin"))).toBe(false);
      expect(existsSync(join(spool, "f-evict-3-wa-full.bin"))).toBe(false);
      // Protected (staged, local-only, shared, B1 incomplete WA / mmg / non-http) + newest files preserved on disk
      expect(existsSync(join(spool, "f-staged.bin"))).toBe(true);
      expect(existsSync(join(spool, "f-localonly.bin"))).toBe(true);
      expect(existsSync(join(spool, "f-shared-dedup.bin"))).toBe(true);
      expect(existsSync(join(spool, "wa-only-direct-path.bin"))).toBe(true);
      expect(existsSync(join(spool, "wa-only-media-key.bin"))).toBe(true);
      expect(existsSync(join(spool, "wa-mmg-url-no-key.bin"))).toBe(true);
      expect(existsSync(join(spool, "non-http-remote.bin"))).toBe(true);
      expect(existsSync(join(spool, "f-keep-newest.bin"))).toBe(true);

      // SQLite local_path updated to NULL ONLY for evicted rows (204, 205, 211)
      const dbAfter = new Database(join(dataDir, "rustsale.db"), { readonly: true });
      const lp = (id: number) =>
        (dbAfter.query("SELECT local_path FROM message_attachments WHERE id = ?").get(id) as { local_path: string | null }).local_path;
      expect(lp(204)).toBeNull();
      expect(lp(205)).toBeNull();
      expect(lp(211)).toBeNull();
      expect(lp(201)).toBe("attachments-spool/f-localonly.bin");
      expect(lp(202)).toBe("attachments-spool/f-shared-dedup.bin");
      expect(lp(203)).toBe("attachments-spool/f-shared-dedup.bin");
      expect(lp(206)).toBe("attachments-spool/f-keep-newest.bin");
      expect(lp(207)).toBe("attachments-spool/wa-only-direct-path.bin");
      expect(lp(208)).toBe("attachments-spool/wa-only-media-key.bin");
      expect(lp(209)).toBe("attachments-spool/wa-mmg-url-no-key.bin");
      expect(lp(210)).toBe("attachments-spool/non-http-remote.bin");
      dbAfter.close();

      // Re-download evicted row 204 smoothly via real rsale-media-worker
      const mediaWorker = new StdioRpcWorker(mediaBin, [
        "--stdio",
        "--data-dir",
        dataDir,
        "--secret-store",
        "env",
        "--media-http-base-url",
        `http://127.0.0.1:${server.port}`,
      ]);
      const redl = await mediaWorker.call("conversationNetwork.downloadAttachment", { attachmentId: 204 });
      expect(redl.err).toBeUndefined();
      const expectedSha = sha256Hex(redlPayload);
      expect(redl.ok.localPath).toBe(join(spool, `${expectedSha}.dat`));
      expect(existsSync(redl.ok.localPath)).toBe(true);
      expect(statSync(redl.ok.localPath).size).toBe(8192);
      await mediaWorker.close();
    } finally {
      server.stop(true);
    }
  }, 30_000);

  test("4. google-maps-profiles Auto-GC: scraper-worker & daemon clean orphans + cancelJob immediate delete, preserve running/paused/blocked & refuse symlink escape", async () => {
    const dataDir = join(tmpRoot, "t4-data");
    const outsideDir = join(tmpRoot, "t4-outside");
    const profiles = join(dataDir, "google-maps-profiles");
    mkdirSync(profiles, { recursive: true, mode: 0o700 });
    mkdirSync(outsideDir, { recursive: true, mode: 0o700 });

    const db = initStorageSchema(join(dataDir, "rustsale.db"));
    const jobs: Array<[string, string]> = [
      ["job-running", "running"],
      ["job-paused", "paused"],
      ["job-blocked", "blocked"],
      ["job-completed", "completed"],
      ["job-failed", "failed"],
      ["job-cancelled", "cancelled"],
    ];
    for (const [id, status] of jobs) {
      const pdir = join(profiles, id);
      mkdirSync(join(pdir, "Default"), { recursive: true, mode: 0o700 });
      writeFileSync(join(pdir, "Default", "Cookies"), "dummy-cookie");
      db.query("INSERT INTO google_maps_scrape_jobs (id, status, profile_dir) VALUES (?, ?, ?)").run(id, status, pdir);
    }
    // Unrecorded orphan directory
    const orphanDir = join(profiles, "job-orphan-ghost");
    mkdirSync(join(orphanDir, "Cache"), { recursive: true, mode: 0o700 });
    writeFileSync(join(orphanDir, "Cache", "blob.dat"), "stale-cache");

    // Symlink inside google-maps-profiles pointing to external directory -> MUST NOT follow/delete external contents!
    const victimDir = join(outsideDir, "victim-gmaps-dir");
    mkdirSync(victimDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(victimDir, "secret.txt"), "DO_NOT_DELETE_OUTSIDE_DIR");
    symlinkSync(victimDir, join(profiles, "evil-symlink-profile"));
    db.close();

    // 4a. Startup GC in rsale-scraper-worker
    const scraper = new StdioRpcWorker(scraperBin, ["--data-dir", dataDir]);
    const info = await scraper.call("worker.info");
    expect(info.err).toBeUndefined();

    expect(existsSync(join(profiles, "job-running"))).toBe(true);
    expect(existsSync(join(profiles, "job-paused"))).toBe(true);
    expect(existsSync(join(profiles, "job-blocked"))).toBe(true);
    expect(existsSync(join(profiles, "job-completed"))).toBe(false);
    expect(existsSync(join(profiles, "job-failed"))).toBe(false);
    expect(existsSync(join(profiles, "job-cancelled"))).toBe(false);
    expect(existsSync(orphanDir)).toBe(false);
    expect(existsSync(join(victimDir, "secret.txt"))).toBe(true);
    expect(readFileSync(join(victimDir, "secret.txt"), "utf8")).toBe("DO_NOT_DELETE_OUTSIDE_DIR");

    // 4b. Immediate profile deletion on googleMaps.cancelJob (fresh DB so scraper-worker initializes full jobs schema)
    await scraper.close();
    const cancelDataDir = join(tmpRoot, "t4-cancel-data");
    mkdirSync(cancelDataDir, { recursive: true, mode: 0o700 });
    const scraper2 = new StdioRpcWorker(scraperBin, ["--stdio", "--data-dir", cancelDataDir]);
    const created = await scraper2.call("googleMaps.createJob", {
      mode: "keyword",
      keyword: "spa",
      location: "Ho Chi Minh",
      headless: true,
    });
    expect(created.err).toBeUndefined();
    const cancelJobId = created.ok.id as string;
    const cancelProfileDir = created.ok.profile_dir as string;
    mkdirSync(join(cancelProfileDir, "Default"), { recursive: true, mode: 0o700 });
    writeFileSync(join(cancelProfileDir, "Default", "Prefs"), "{}");
    expect(existsSync(cancelProfileDir)).toBe(true);

    const cancelled = await scraper2.call("googleMaps.cancelJob", { job_id: cancelJobId });
    expect(cancelled.err).toBeUndefined();
    expect(existsSync(cancelProfileDir)).toBe(false);
    await scraper2.close();

    // 4c. rsale-daemon startup GC also cleans orphan google-maps-profiles/ while preserving paused/blocked
    const orphan2 = join(profiles, "job-orphan-daemon");
    mkdirSync(join(orphan2, "Sub"), { recursive: true, mode: 0o700 });
    writeFileSync(join(orphan2, "Sub", "f.bin"), "orphan-for-daemon");
    await runDaemonStartupGc({ daemonBin, workerBin, dataDir });

    expect(existsSync(orphan2)).toBe(false);
    expect(existsSync(join(profiles, "job-paused"))).toBe(true);
    expect(existsSync(join(profiles, "job-blocked"))).toBe(true);
    expect(existsSync(join(victimDir, "secret.txt"))).toBe(true);
  }, 30_000);

  test("5. thumbs/ 500-file LRU cap & secondary cache TTL (open-cache 24h, exports 7d, *.pre-*.bak 7d keeping <7d, logs/*.jsonl.* >7d preserving active logs)", async () => {
    const dataDir = join(tmpRoot, "t5-data");
    const outsideDir = join(tmpRoot, "t5-outside");
    const thumbs = join(dataDir, "thumbs");
    const openCache = join(dataDir, "open-cache");
    const exportsDir = join(dataDir, "exports");
    const logsDir = join(dataDir, "logs");
    mkdirSync(thumbs, { recursive: true, mode: 0o700 });
    mkdirSync(join(openCache, "bucket-old"), { recursive: true, mode: 0o700 });
    mkdirSync(join(openCache, "bucket-new"), { recursive: true, mode: 0o700 });
    mkdirSync(exportsDir, { recursive: true, mode: 0o700 });
    mkdirSync(logsDir, { recursive: true, mode: 0o700 });
    mkdirSync(outsideDir, { recursive: true, mode: 0o700 });

    const db = initStorageSchema(join(dataDir, "rustsale.db"));
    db.close();

    // 5a. thumbs/: 515 regular files (i=1 oldest .. i=515 newest) + 1 symlink to outside
    const thumbVictim = join(outsideDir, "thumb-victim.jpg");
    writeFileSync(thumbVictim, "KEEP_THUMB_VICTIM");
    symlinkSync(thumbVictim, join(thumbs, "symlink-thumb.jpg"));
    for (let i = 1; i <= 515; i++) {
      const p = join(thumbs, `th_${String(i).padStart(4, "0")}.jpg`);
      writeFileSync(p, "x");
      // Older index = larger age (i=1 is 10000s old, i=515 is 500s old)
      setAgeSec(p, (600 - i) * 10);
    }

    // 5b. open-cache/ (24h TTL)
    const ocOld = join(openCache, "bucket-old", "old.pdf");
    const ocNew = join(openCache, "bucket-new", "fresh.pdf");
    writeFileSync(ocOld, "old-pdf");
    setAgeSec(ocOld, 25 * 3600);
    writeFileSync(ocNew, "fresh-pdf");
    setAgeSec(ocNew, 3600);

    // 5c. exports/ (7d TTL)
    const expOld = join(exportsDir, "old.csv");
    const expNew = join(exportsDir, "fresh.csv");
    writeFileSync(expOld, "a,b\n1,2\n");
    setAgeSec(expOld, 8 * 86400);
    writeFileSync(expNew, "a,b\n3,4\n");
    setAgeSec(expNew, 2 * 86400);

    // 5d. *.pre-*.bak at <dataDir>/ root (7d TTL, keep <7d)
    const bakOld = join(dataDir, "rustsale.db.pre-20261201.bak");
    const bakNew = join(dataDir, "rustsale.db.pre-20261221.bak");
    const dbMain = join(dataDir, "rustsale.db");
    writeFileSync(bakOld, "old-bak");
    setAgeSec(bakOld, 8 * 86400);
    writeFileSync(bakNew, "new-bak");
    setAgeSec(bakNew, 2 * 86400);

    // 5e. logs/*.jsonl.* rotated >7d deleted; rotated <7d and active audit.jsonl/daemon.jsonl preserved even if old!
    const logRotOld = join(logsDir, "audit.jsonl.1");
    const logRotNew = join(logsDir, "audit.jsonl.2");
    const logActive1 = join(logsDir, "audit.jsonl");
    const logActive2 = join(logsDir, "daemon.jsonl");
    writeFileSync(logRotOld, '{"old":1}\n');
    setAgeSec(logRotOld, 8 * 86400);
    writeFileSync(logRotNew, '{"new":1}\n');
    setAgeSec(logRotNew, 2 * 86400);
    writeFileSync(logActive1, '{"active":1}\n');
    setAgeSec(logActive1, 30 * 86400);
    writeFileSync(logActive2, '{"active":2}\n');
    setAgeSec(logActive2, 30 * 86400);

    await runDaemonStartupGc({ daemonBin, workerBin, dataDir });

    // Verify thumbs/ <= 500 regular files, oldest 15 evicted, newest 500 kept, external symlink target untouched
    const remRegularThumbs = readdirSync(thumbs).filter((f) => {
      const st = lstatSync(join(thumbs, f));
      return st.isFile() && !st.isSymbolicLink();
    });
    expect(remRegularThumbs.length).toBe(500);
    expect(existsSync(join(thumbs, "th_0001.jpg"))).toBe(false);
    expect(existsSync(join(thumbs, "th_0015.jpg"))).toBe(false);
    expect(existsSync(join(thumbs, "th_0016.jpg"))).toBe(true);
    expect(existsSync(join(thumbs, "th_0515.jpg"))).toBe(true);
    expect(existsSync(thumbVictim)).toBe(true);
    expect(readFileSync(thumbVictim, "utf8")).toBe("KEEP_THUMB_VICTIM");

    // Verify open-cache TTL (24h)
    expect(existsSync(ocOld)).toBe(false);
    expect(existsSync(ocNew)).toBe(true);

    // Verify exports TTL (7d)
    expect(existsSync(expOld)).toBe(false);
    expect(existsSync(expNew)).toBe(true);

    // Verify *.pre-*.bak TTL (7d, keeps <7d and main DB untouched)
    expect(existsSync(bakOld)).toBe(false);
    expect(existsSync(bakNew)).toBe(true);
    expect(existsSync(dbMain)).toBe(true);

    // Verify logs/*.jsonl.* TTL (7d, active logs preserved)
    expect(existsSync(logRotOld)).toBe(false);
    expect(existsSync(logRotNew)).toBe(true);
    expect(existsSync(logActive1)).toBe(true);
    expect(existsSync(logActive2)).toBe(true);
  }, 30_000);
});
