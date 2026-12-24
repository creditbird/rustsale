import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import "./local_workers";

const REPO_ROOT = resolve(import.meta.dir, "../../..");
const BUILD_DAEMON = join(REPO_ROOT, "scripts/v4/build-rul-daemon.sh");
const BUILD_WORKER = join(REPO_ROOT, "scripts/v4/build-rul-worker.sh");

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

// RS #622: these limits only stop a hung run, they are not performance targets.
const HANG_MS = 60_000;
setDefaultTimeout(5 * HANG_MS);

function sha256Hex(s: string): string {
  return createHash("sha256").update(s).digest("hex");
}

class StdioNdjsonClient {
  proc: ReturnType<typeof Bun.spawn>;
  private buf = "";
  private nextId = 1;
  private pending = new Map<string, (msg: any) => void>();
  events: any[] = [];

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

  private async pump() {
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
            const parsed = JSON.parse(line);
            if (parsed.event !== undefined) {
              this.events.push(parsed);
              continue;
            }
            const idKey = parsed.id !== undefined ? String(parsed.id) : "";
            const cb = this.pending.get(idKey);
            if (cb) {
              this.pending.delete(idKey);
              cb(parsed);
            }
          } catch {
            // ignore non-JSON line
          }
        }
      }
    } finally {
      reader.releaseLock();
    }
  }

  async call(op: string, args?: Record<string, unknown>, target?: string): Promise<any> {
    const id = this.nextId++;
    const req: Record<string, unknown> = { id, op };
    if (target !== undefined) req.target = target;
    if (args !== undefined) req.args = args;
    const line = JSON.stringify(req) + "\n";
    return await new Promise((resolvePromise, rejectPromise) => {
      const timer = setTimeout(() => {
        this.pending.delete(String(id));
        rejectPromise(new Error(`RPC timeout for ${target ?? ""}:${op}`));
      }, HANG_MS);
      this.pending.set(String(id), (msg) => {
        clearTimeout(timer);
        resolvePromise(msg);
      });
      (this.proc.stdin as any).write(line);
    });
  }

  async stop(): Promise<void> {
    try {
      (this.proc.stdin as any).end();
    } catch {
      // ignore
    }
    const raced = await Promise.race([
      this.proc.exited.then(() => "exited"),
      Bun.sleep(3000).then(() => "timeout"),
    ]);
    if (raced === "timeout") {
      this.proc.kill("SIGKILL");
      await this.proc.exited;
    }
  }
}

async function waitForDaemonHttpPort(stderrPath: string, timeoutMs = HANG_MS): Promise<number> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(stderrPath)) {
      const txt = readFileSync(stderrPath, "utf8");
      const m = txt.match(/127\.0\.0\.1:(\d+)/);
      if (m) return Number(m[1]);
    }
    await Bun.sleep(40);
  }
  const dump = existsSync(stderrPath) ? readFileSync(stderrPath, "utf8") : "(no stderr)";
  throw new Error(`Timed out waiting for daemon HTTP port. stderr:\n${dump}`);
}

async function seedFullStorageFixture(workerBin: string, dataDir: string) {
  mkdirSync(dataDir, { recursive: true });
  // Open via rsale-rul-worker RW so canonical schema + FTS5 + triggers + auto_vacuum are created cleanly
  const wk = new StdioNdjsonClient(workerBin, [], {}, dataDir);
  try {
    const open = await wk.call("db.open", { path: "rustsale.db", mode: "rw" });
    expect(open.ok?.h).toBeGreaterThan(0);
    await wk.call("db.close", { h: open.ok.h });
  } finally {
    await wk.stop();
  }

  const db = new Database(join(dataDir, "rustsale.db"));
  db.exec(`
    INSERT INTO channel_accounts (id, channel, provider_account_key, display_name, enabled, connection_status, created_at, updated_at)
    VALUES (1, 'zalo', 'zalo-acc-1', 'Zalo Acc', 0, 'disconnected', '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z');
    INSERT INTO channel_conversations (id, channel_account_id, external_thread_id, kind, title, created_at, updated_at)
    VALUES (10, 1, 'thr-1', 'direct', 'Khách Hàng', '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z');
    INSERT INTO messages (id, conversation_id, direction, content_type, text_content, status, ingested_at)
    VALUES (100, 10, 'inbound', 'text', 'Xin chào Nguyễn Văn, kiểm tra đơn hàng Đức Tín', 'received', '2026-12-01T00:00:00Z');

    -- Attachments:
    -- 1. Redownloadable (oldest): https remote_url (non-whatsapp)
    INSERT INTO message_attachments (id, message_id, attachment_type, file_name, mime_type, size_bytes, remote_url, local_path, created_at)
    VALUES (1, 100, 'image', 'old_redl.jpg', 'image/jpeg', 4096, 'https://cdn.example.com/old_redl.jpg', 'attachments-spool/old_redl.jpg', '2026-12-01T00:00:00Z');
    -- 2. Redownloadable (newer): tg_locator in metadata_json
    INSERT INTO message_attachments (id, message_id, attachment_type, file_name, mime_type, size_bytes, local_path, metadata_json, created_at)
    VALUES (2, 100, 'image', 'new_redl.jpg', 'image/jpeg', 6144, 'attachments-spool/new_redl.jpg', '{"tg_locator":"tg:123:456"}', '2026-12-02T00:00:00Z');
    -- 3. Non-redownloadable: local-only (no remote_url, no tg_locator, no media_key)
    INSERT INTO message_attachments (id, message_id, attachment_type, file_name, mime_type, size_bytes, local_path, created_at)
    VALUES (3, 100, 'file', 'local_only.pdf', 'application/pdf', 3000, 'attachments-spool/local_only.pdf', '2026-12-03T00:00:00Z');
    -- 4. B1-protected non-redownloadable: ephemeral whatsapp.net URL WITHOUT media_key+direct_path
    INSERT INTO message_attachments (id, message_id, attachment_type, file_name, mime_type, size_bytes, remote_url, local_path, created_at)
    VALUES (4, 100, 'image', 'wa_ephemeral.jpg', 'image/jpeg', 5000, 'https://mmg.whatsapp.net/v/t62.7118-24/ephemeral.enc', 'attachments-spool/wa_ephemeral.jpg', '2026-12-03T00:00:00Z');
    -- 5. Staged outbox attachment (NEVER evict/clear even if also referenced!)
    INSERT INTO message_attachments (id, message_id, attachment_type, file_name, mime_type, size_bytes, remote_url, local_path, created_at)
    VALUES (5, 100, 'image', 'staged_keep.png', 'image/png', 2500, 'https://cdn.example.com/staged_keep.png', 'attachments-spool/staged_keep.png', '2026-12-04T00:00:00Z');
    INSERT INTO conversation_staged_attachments (id, conversation_id, staged_attachment_id, media_type, mime_type, file_name, file_size_bytes, local_path, status, expires_at, created_at)
    VALUES ('st-1', 10, 'stg-1', 'image', 'image/png', 'staged_keep.png', 2500, 'attachments-spool/staged_keep.png', 'staged', '2027-01-01T00:00:00Z', '2026-12-04T00:00:00Z');

    INSERT INTO google_maps_scrape_jobs (id, mode, keyword, headless, status, stage, profile_dir, created_at, updated_at)
    VALUES ('job-active', 'text', 'cafe', 1, 'running', 'crawling', 'google-maps-profiles/job-active', '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z');
    INSERT INTO google_maps_scrape_jobs (id, mode, keyword, headless, status, stage, profile_dir, created_at, updated_at)
    VALUES ('job-done', 'text', 'spa', 1, 'completed', 'done', 'google-maps-profiles/job-done', '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z');
  `);
  db.close();

  // Create real files across every category
  const spoolDir = join(dataDir, "attachments-spool");
  const thumbsDir = join(dataDir, "thumbs");
  const openCacheDir = join(dataDir, "open-cache", "sub");
  const exportsDir = join(dataDir, "exports");
  const logsDir = join(dataDir, "logs");
  const activeProf = join(dataDir, "google-maps-profiles", "job-active");
  const inactiveProf = join(dataDir, "google-maps-profiles", "job-done");
  const orphanProf = join(dataDir, "google-maps-profiles", "orphan-999");
  const catalogDir = join(dataDir, "administrative-catalog");
  const waSessDir = join(dataDir, "whatsapp-sessions");
  const tgSessDir = join(dataDir, "telegram-sessions");

  for (const d of [spoolDir, thumbsDir, openCacheDir, exportsDir, logsDir, activeProf, inactiveProf, orphanProf, catalogDir, waSessDir, tgSessDir]) {
    mkdirSync(d, { recursive: true });
  }

  const nowSec = Math.floor(Date.now() / 1000);
  writeFileSync(join(spoolDir, "old_redl.jpg"), Buffer.alloc(4096, 1));
  utimesSync(join(spoolDir, "old_redl.jpg"), nowSec - 7200, nowSec - 7200);
  writeFileSync(join(spoolDir, "new_redl.jpg"), Buffer.alloc(6144, 2));
  utimesSync(join(spoolDir, "new_redl.jpg"), nowSec - 600, nowSec - 600);
  writeFileSync(join(spoolDir, "local_only.pdf"), Buffer.alloc(3000, 3));
  writeFileSync(join(spoolDir, "wa_ephemeral.jpg"), Buffer.alloc(5000, 4));
  writeFileSync(join(spoolDir, "staged_keep.png"), Buffer.alloc(2500, 5));

  writeFileSync(join(thumbsDir, "th1.webp"), Buffer.alloc(1200, 6));
  writeFileSync(join(thumbsDir, "th2.webp"), Buffer.alloc(800, 7));

  writeFileSync(join(openCacheDir, "preview.bin"), Buffer.alloc(1500, 8));
  writeFileSync(join(exportsDir, "leads.csv"), Buffer.alloc(900, 9));

  writeFileSync(join(logsDir, "audit.jsonl"), Buffer.alloc(400, 10));
  writeFileSync(join(logsDir, "audit.jsonl.2026-12-01"), Buffer.alloc(1100, 11));
  writeFileSync(join(logsDir, "daemon.jsonl.1"), Buffer.alloc(700, 12));

  writeFileSync(join(dataDir, "rustsale.db.pre-v4.bak"), Buffer.alloc(1300, 13));

  writeFileSync(join(activeProf, "Cookies"), Buffer.alloc(2200, 14));
  writeFileSync(join(inactiveProf, "Cache"), Buffer.alloc(3300, 15));
  writeFileSync(join(orphanProf, "Blob"), Buffer.alloc(1700, 16));

  writeFileSync(join(catalogDir, "catalog.db"), Buffer.alloc(2048, 17));
  writeFileSync(join(waSessDir, "creds.json"), Buffer.alloc(512, 18));
  writeFileSync(join(tgSessDir, "session.dat"), Buffer.alloc(256, 19));
  writeFileSync(join(dataDir, "storage.json"), '{"keep":true}');
  writeFileSync(join(dataDir, "app.token"), "keep-token");
}

describe("RS #564 (Epic #561 P2): SQLite FTS5 & storage.* RPCs (Desktop NDJSON + HTTP /v1/rpc)", () => {
  let tmpRoot: string;
  let binDir: string;
  let workerBin: string;
  let daemonBin: string;

  beforeAll(() => {
    tmpRoot = mkdtempSync(join(tmpdir(), "rs564-e2e-"));
    binDir = join(tmpRoot, "bins");
    mkdirSync(binDir, { recursive: true });
    workerBin = buildBin(BUILD_WORKER, join(binDir, "worker"));
    daemonBin = buildBin(BUILD_DAEMON, join(binDir, "daemon"));
  });

  afterAll(() => {
    rmSync(tmpRoot, { recursive: true, force: true });
  });

  test("1. FTS5 messages_fts & leads_fts: Vietnamese diacritics + đ/Đ, triggers INSERT/UPDATE/DELETE, idempotent backfill, injection safety, LIKE fallback & RO legacy DB", async () => {
    const dir = join(tmpRoot, "t1-fts5");
    mkdirSync(dir, { recursive: true });

    // 1a. Pre-populate a legacy DB WITHOUT FTS5 tables to verify 1-time idempotent backfill AND RO fallback
    const w0 = new StdioNdjsonClient(workerBin, [], {}, dir);
    try {
      const o = await w0.call("db.open", { path: "legacy.db", mode: "rw" });
      await w0.call("leads.create", {
        h: o.ok.h,
        name: "Nguyễn Văn Đức",
        company: "Công ty Đơn Hàng Tín",
        status: "New",
        value: 5000000,
        owner: "An",
        email: "duc.nguyen@creditbird.vn",
        phone: "+84901234567",
        about: "đối tác chiến lược",
        address: "Đà Nẵng",
      });
      await w0.call("db.close", { h: o.ok.h });
    } finally {
      await w0.stop();
    }

    // Drop FTS5 tables & version flag to simulate pre-P2 DB
    const legacyDb = new Database(join(dir, "legacy.db"));
    legacyDb.exec(`
      DROP TRIGGER IF EXISTS messages_fts_ai;
      DROP TRIGGER IF EXISTS messages_fts_ad;
      DROP TRIGGER IF EXISTS messages_fts_au;
      DROP TRIGGER IF EXISTS leads_fts_ai;
      DROP TRIGGER IF EXISTS leads_fts_ad;
      DROP TRIGGER IF EXISTS leads_fts_au;
      DROP TABLE IF EXISTS messages_fts;
      DROP TABLE IF EXISTS leads_fts;
      DELETE FROM app_metadata WHERE key = 'storage.fts5_version';
      INSERT INTO channel_accounts (id, channel, provider_account_key, display_name, enabled, connection_status, created_at, updated_at)
      VALUES (1, 'zalo', 'acc1', 'Zalo', 1, 'connected', '2026-12-01', '2026-12-01');
      INSERT INTO channel_conversations (id, channel_account_id, external_thread_id, kind, title, created_at, updated_at)
      VALUES (10, 1, 't1', 'direct', 'Chat', '2026-12-01', '2026-12-01');
      INSERT INTO messages (id, conversation_id, direction, content_type, text_content, status, ingested_at) VALUES
        (101, 10, 'inbound', 'text', 'Xin chào Nguyễn Văn, đơn hàng #DH-2026 đang giao', 'received', '2026-12-01'),
        (102, 10, 'outbound', 'text', 'Liên hệ Đức Tín qua support@rsale.vn hoặc +84901234567', 'sent', '2026-12-02');
      -- Also test Alice N3: NUL byte inside local_path must NOT be normalized, valid legacy path MUST be normalized
      INSERT INTO message_attachments (id, message_id, attachment_type, local_path, created_at) VALUES
        (1, 101, 'file', '/home/user/.local/share/rustsale-v4/attachments-spool/good.bin', '2026-12-01'),
        (2, 101, 'file', '/home/user/.local/share/rustsale-v4/attachments-spool/bad' || char(0) || '.bin', '2026-12-01');
    `);
    legacyDb.close();

    // 1b. Open RO on pre-P2 DB (no FTS5 tables) -> must NOT fail and must fall back to LIKE
    const wRo = new StdioNdjsonClient(workerBin, [], {}, dir);
    try {
      const oRo = await wRo.call("db.open", { path: "legacy.db", mode: "ro" });
      expect(oRo.ok?.h).toBeGreaterThan(0);
      const lpRo = await wRo.call("leads.page", { h: oRo.ok.h, query: { search: "nguyen van" }, limit: 10 });
      expect(lpRo.err).toBeUndefined();
      expect(lpRo.ok.total).toBe(1);
      const smRo = await wRo.call("conversations.searchMessages", { h: oRo.ok.h, query: "Đức Tín" });
      expect(smRo.err).toBeUndefined();
      expect(smRo.ok.usedFts5).toBe(false);
      expect(smRo.ok.total).toBe(1);
      await wRo.call("db.close", { h: oRo.ok.h });
    } finally {
      await wRo.stop();
    }

    // 1c. Open RW -> creates FTS5 tables + 6 triggers + runs 1-time backfill + sets storage.fts5_version='1'
    const w = new StdioNdjsonClient(workerBin, [], {}, dir);
    try {
      const o1 = await w.call("db.open", { path: "legacy.db", mode: "rw" });
      expect(o1.ok?.h).toBeGreaterThan(0);
      const h = o1.ok.h;

      const db = new Database(join(dir, "legacy.db"));
      const ver = db.query("SELECT value FROM app_metadata WHERE key = 'storage.fts5_version'").get() as any;
      expect(ver?.value).toBe("1");

      const triggers = db
        .query("SELECT name FROM sqlite_master WHERE type='trigger' AND name LIKE '%_fts_%' ORDER BY name")
        .all()
        .map((r: any) => r.name);
      expect(triggers).toEqual([
        "leads_fts_ad",
        "leads_fts_ai",
        "leads_fts_au",
        "messages_fts_ad",
        "messages_fts_ai",
        "messages_fts_au",
      ]);

      // Alice N3 check
      const pGood = db.query("SELECT local_path FROM message_attachments WHERE id = 1").get() as any;
      const pBad = db.query("SELECT local_path FROM message_attachments WHERE id = 2").get() as any;
      expect(pGood.local_path).toBe("attachments-spool/good.bin");
      expect(pBad.local_path).toContain("/rustsale-v4/attachments-spool/bad");

      // Backfilled rows are immediately searchable with Vietnamese diacritics & đ/Đ
      for (const q of ["nguyen van", "nguyễn văn", "don hang", "đơn hàng", "duc tin", "đức tín", "da nang"]) {
        const res = await w.call("leads.page", { h, query: { search: q }, limit: 10 });
        expect(res.err).toBeUndefined();
        expect(res.ok.total).toBe(1);
        expect(res.ok.items[0].name).toBe("Nguyễn Văn Đức");
      }

      // OutreachPage & OutreachIds use FTS5 scoped to {name company email phone}
      const opHit = await w.call("leadsMore.outreachPage", { h, channel: "email", search: "don hang", limit: 10 });
      expect(opHit.err).toBeUndefined();
      expect(opHit.ok.total).toBe(1);
      const opAboutOnly = await w.call("leadsMore.outreachPage", { h, channel: "email", search: "chien luoc", limit: 10 });
      expect(opAboutOnly.err).toBeUndefined();
      expect(opAboutOnly.ok.total).toBe(0);
      const oiHit = await w.call("leadsMore.outreachIds", { h, channel: "email", search: "đơn hàng", limit: 10 });
      expect(oiHit.err).toBeUndefined();
      expect(oiHit.ok).toEqual([1]);

      // Backfilled messages_fts search
      const m1 = await w.call("conversations.searchMessages", { h, query: "don hang" });
      expect(m1.ok.usedFts5).toBe(true);
      expect(m1.ok.total).toBe(1);
      expect(m1.ok.items[0].id).toBe(101);

      const m2 = await w.call("conversations.searchMessages", { h, query: "duc tin" });
      expect(m2.ok.usedFts5).toBe(true);
      expect(m2.ok.total).toBe(1);
      expect(m2.ok.items[0].id).toBe(102);

      // FTS5 operator injection safety (0 syntax error!)
      for (const evil of [
        'OR NOT NEAR ( ) : * ^ "',
        '"""***^^^((()))',
        'NOT nguyen OR "hack":*',
        '{col} : ^"test',
      ]) {
        const rL = await w.call("leads.page", { h, query: { search: evil }, limit: 10 });
        expect(rL.err).toBeUndefined();
        const rM = await w.call("conversations.searchMessages", { h, query: evil });
        expect(rM.err).toBeUndefined();
      }

      // LIKE fallback for <2 chars & @ + . / - _ #
      for (const [q, expectTotal] of [
        ["a", 2],
        ["#DH-2026", 1],
        ["support@rsale.vn", 1],
        ["+84901", 1],
      ] as const) {
        const rM = await w.call("conversations.searchMessages", { h, query: q });
        expect(rM.err).toBeUndefined();
        expect(rM.ok.usedFts5).toBe(false);
        expect(rM.ok.total).toBe(expectTotal);
      }
      expect((await w.call("leads.page", { h, query: { search: "đ" }, limit: 10 })).ok.total).toBe(1);
      expect((await w.call("leads.page", { h, query: { search: "+84901" }, limit: 10 })).ok.total).toBe(1);
      expect((await w.call("leads.page", { h, query: { search: "duc.nguyen@" }, limit: 10 })).ok.total).toBe(1);

      // Triggers: INSERT, UPDATE, DELETE on leads & messages stay 100% in sync
      const created = await w.call("leads.create", {
        h,
        name: "Phạm Thị Hoa",
        company: "Bánh Mì Sài Gòn",
        status: "New",
        value: 100,
        owner: "An",
        email: "hoa@banhmi.vn",
        phone: "0911222333",
      });
      const lead2 = created.ok;
      expect((await w.call("leads.page", { h, query: { search: "banh mi" }, limit: 10 })).ok.total).toBe(1);
      await w.call("leads.update", {
        h,
        id: lead2,
        name: "Phạm Thị Hoa",
        company: "Cà Phê Đắk Lắk",
        status: "New",
        value: 100,
        owner: "An",
        email: "hoa@banhmi.vn",
        phone: "0911222333",
      });
      expect((await w.call("leads.page", { h, query: { search: "banh mi" }, limit: 10 })).ok.total).toBe(0);
      expect((await w.call("leads.page", { h, query: { search: "dak lak" }, limit: 10 })).ok.total).toBe(1);
      await w.call("leadsMore.delete", { h, id: lead2 });
      expect((await w.call("leads.page", { h, query: { search: "dak lak" }, limit: 10 })).ok.total).toBe(0);

      db.exec("UPDATE messages SET text_content = 'Hóa đơn điện tử đã phát hành' WHERE id = 101;");
      expect((await w.call("conversations.searchMessages", { h, query: "nguyen van" })).ok.total).toBe(0);
      expect((await w.call("conversations.searchMessages", { h, query: "dien tu" })).ok.total).toBe(1);
      db.exec("DELETE FROM messages WHERE id = 101;");
      expect((await w.call("conversations.searchMessages", { h, query: "dien tu" })).ok.total).toBe(0);

      // Re-open idempotency: verify integrity-check & version still '1'
      const o2 = await w.call("db.open", { path: "legacy.db", mode: "rw" });
      expect(o2.ok?.h).toBeGreaterThan(0);
      db.exec("INSERT INTO messages_fts(messages_fts) VALUES('integrity-check');");
      db.exec("INSERT INTO leads_fts(leads_fts) VALUES('integrity-check');");
      db.close();
    } finally {
      await w.stop();
    }
  });

  test("2. Desktop NDJSON (primary + proxy): storage.summary, storage.clearCache (scopes, -300, safety invariants, WAL/vacuum), storage.setLimit (presets, -300, LRU eviction)", async () => {
    const dir = join(tmpRoot, "t2-desktop");
    await seedFullStorageFixture(workerBin, dir);

    // Also place a symlink inside thumbs/ pointing to an external secret file -> MUST NOT follow/delete target!
    const secretTarget = join(tmpRoot, "outside-secret.txt");
    writeFileSync(secretTarget, "DO_NOT_DELETE");
    symlinkSync(secretTarget, join(dir, "thumbs", "evil-link.webp"));

    // RS #622: the sizes below are compared byte for byte, so nothing may write into the data dir
    // while the test reads it. A running zalo worker creates logs/zalo-worker.log at any moment.
    const quietArgs = [
      "--desktop", "--data-dir", dir, "--port", "0", "--worker-bin", workerBin,
      "--zalo-worker-bin", join(tmpRoot, "no-zalo-worker"),
    ];

    const desktop = new StdioNdjsonClient(
      daemonBin,
      quietArgs,
      { RSALE_GC_DISABLED: "1", RSALE_MAINT_DISABLED: "1" },
    );

    try {
      // Wait for daemon.info ready
      const info = await desktop.call("daemon.info", {}, "daemon");
      expect(info.ok?.mode).toBe("primary");

      // 2a. storage.summary contract check
      const s0 = await desktop.call("storage.summary", {}, "daemon");
      expect(s0.err).toBeUndefined();
      const sum = s0.ok;
      expect(sum.mediaCacheLimitBytes).toBe(1_073_741_824);
      expect(sum.categories.thumbs).toEqual({ bytes: 2000, fileCount: 2 });
      expect(sum.categories.media.bytes).toBe(4096 + 6144 + 3000 + 5000 + 2500);
      expect(sum.categories.media.fileCount).toBe(5);
      // Only old_redl (4096) + new_redl (6144) are redownloadable; local_only, wa_ephemeral (B1!), staged_keep are protected!
      expect(sum.categories.media.redownloadableBytes).toBe(4096 + 6144);
      expect(sum.categories.media.redownloadableCount).toBe(2);
      expect(sum.categories.scraperProfiles).toEqual({ bytes: 2200 + 3300 + 1700, fileCount: 3 });
      expect(sum.breakdown.inactiveScraperProfilesBytes).toBe(3300 + 1700);
      expect(sum.breakdown.inactiveScraperProfilesCount).toBe(2);
      expect(sum.breakdown.openCacheBytes).toBe(1500);
      expect(sum.breakdown.openCacheCount).toBe(1);
      expect(sum.breakdown.exportsBytes).toBe(900);
      expect(sum.breakdown.exportsCount).toBe(1);
      expect(sum.breakdown.oldLogsBytes).toBe(1100 + 700);
      expect(sum.breakdown.oldLogsCount).toBe(2);
      expect(sum.breakdown.preBackupsBytes).toBe(1300);
      expect(sum.breakdown.preBackupsCount).toBe(1);
      expect(sum.categories.otherCache.bytes).toBe(1500 + 900 + (400 + 1100 + 700) + 1300);
      expect(sum.categories.database.bytes).toBeGreaterThanOrEqual(sum.dbStats.dbBytes + 2048 + 512 + 256);
      expect(sum.dbStats.autoVacuum).toBe(2);
      expect(sum.dbStats.fts5Enabled).toBe(true);
      expect(sum.totalBytes).toBe(
        sum.categories.database.bytes +
          sum.categories.media.bytes +
          sum.categories.thumbs.bytes +
          sum.categories.scraperProfiles.bytes +
          sum.categories.otherCache.bytes,
      );
      expect(sum.reclaimableBytes).toBe(
        sum.categories.thumbs.bytes +
          sum.breakdown.openCacheBytes +
          sum.breakdown.inactiveScraperProfilesBytes +
          sum.categories.media.redownloadableBytes +
          sum.breakdown.oldLogsBytes,
      );

      // 2b. Proxy mode over daemon.sock relays storage.summary transparently
      const proxy = new StdioNdjsonClient(
        daemonBin,
        quietArgs,
        { RSALE_GC_DISABLED: "1", RSALE_MAINT_DISABLED: "1" },
      );
      try {
        const ps = await proxy.call("storage.summary", {}, "daemon");
        expect(ps.err).toBeUndefined();
        expect(ps.ok.totalBytes).toBe(sum.totalBytes);
        expect(ps.ok.reclaimableBytes).toBe(sum.reclaimableBytes);
      } finally {
        await proxy.stop();
      }

      // 2c. storage.clearCache validation errors (-300)
      for (const badArgs of [
        { scopes: [] },
        { scopes: ["unknownScope"] },
        { scopes: [123] },
        { scopes: "thumbs" },
      ]) {
        const er = await desktop.call("storage.clearCache", badArgs as any, "daemon");
        expect(er.err?.code).toBe(-300);
      }

      // 2d. storage.clearCache default (omitted scopes -> ["thumbs","openCache","scraperProfiles","oldLogs"])
      const cDef = await desktop.call("storage.clearCache", {}, "daemon");
      expect(cDef.err).toBeUndefined();
      expect(cDef.ok.scopes).toEqual(["thumbs", "openCache", "scraperProfiles", "oldLogs"]);
      expect(cDef.ok.freedBytes).toBe(2000 + 1500 + 5000 + 1800);
      expect(cDef.ok.removedFiles).toBe(2 + 1 + 2 + 2);
      expect(cDef.ok.summary.categories.thumbs.bytes).toBe(0);
      expect(cDef.ok.summary.breakdown.openCacheBytes).toBe(0);
      expect(cDef.ok.summary.breakdown.inactiveScraperProfilesBytes).toBe(0);
      expect(cDef.ok.summary.breakdown.oldLogsBytes).toBe(0);
      // Hard safety invariants: protected files & symlink target MUST still exist!
      expect(existsSync(secretTarget)).toBe(true);
      expect(existsSync(join(dir, "rustsale.db"))).toBe(true);
      expect(existsSync(join(dir, "administrative-catalog", "catalog.db"))).toBe(true);
      expect(existsSync(join(dir, "whatsapp-sessions", "creds.json"))).toBe(true);
      expect(existsSync(join(dir, "telegram-sessions", "session.dat"))).toBe(true);
      expect(existsSync(join(dir, "storage.json"))).toBe(true);
      expect(existsSync(join(dir, "app.token"))).toBe(true);
      expect(existsSync(join(dir, "logs", "audit.jsonl"))).toBe(true);
      expect(existsSync(join(dir, "google-maps-profiles", "job-active", "Cookies"))).toBe(true);
      expect(existsSync(join(dir, "google-maps-profiles", "job-done"))).toBe(false);
      expect(existsSync(join(dir, "google-maps-profiles", "orphan-999"))).toBe(false);
      // Redownloadable media untouched by default scopes
      expect(cDef.ok.summary.categories.media.redownloadableCount).toBe(2);

      // 2e. storage.setLimit validation errors (-300)
      for (const badArgs of [
        {},
        { mediaCacheLimitBytes: -1 },
        { mediaCacheLimitBytes: 512 },
        { mediaCacheLimitBytes: 1023 },
        { mediaCacheLimitBytes: 2048.5 },
        { mediaCacheLimitBytes: "1024" },
        { mediaCacheLimitBytes: null },
      ]) {
        const er = await desktop.call("storage.setLimit", badArgs as any, "daemon");
        expect(er.err?.code).toBe(-300);
      }

      // 2f. storage.setLimit presets + immediate LRU eviction
      // Total spool bytes currently = 4096 + 6144 + 3000 + 5000 + 2500 = 20740.
      // Setting limit to 18000 must evict ONLY the oldest redownloadable file (old_redl.jpg, 4096 B -> leaves 16644 <= 18000)!
      const lEvict = await desktop.call("storage.setLimit", { mediaCacheLimitBytes: 18000 }, "daemon");
      expect(lEvict.err).toBeUndefined();
      expect(lEvict.ok.mediaCacheLimitBytes).toBe(18000);
      expect(lEvict.ok.evictedFiles).toBe(1);
      expect(lEvict.ok.freedBytes).toBe(4096);
      expect(existsSync(join(dir, "attachments-spool", "old_redl.jpg"))).toBe(false);
      expect(existsSync(join(dir, "attachments-spool", "new_redl.jpg"))).toBe(true);
      expect(existsSync(join(dir, "attachments-spool", "local_only.pdf"))).toBe(true);
      expect(existsSync(join(dir, "attachments-spool", "wa_ephemeral.jpg"))).toBe(true);
      expect(existsSync(join(dir, "attachments-spool", "staged_keep.png"))).toBe(true);

      // Verify DB local_path was nullified BEFORE unlink and limit persisted in app_metadata
      const checkDb = new Database(join(dir, "rustsale.db"), { readonly: true });
      const row1 = checkDb.query("SELECT local_path FROM message_attachments WHERE id = 1").get() as any;
      expect(row1.local_path).toBeNull();
      const limRow = checkDb.query("SELECT value FROM app_metadata WHERE key = 'storage.media_cache_limit_bytes'").get() as any;
      expect(limRow.value).toBe("18000");
      checkDb.close();

      // 2g. storage.clearCache(["redownloadableMedia"]) clears remaining new_redl.jpg (6144 B), preserves local_only, wa_ephemeral (B1!), staged_keep
      const cMed = await desktop.call("storage.clearCache", { scopes: ["redownloadableMedia"] }, "daemon");
      expect(cMed.err).toBeUndefined();
      expect(cMed.ok.scopes).toEqual(["redownloadableMedia"]);
      expect(cMed.ok.removedFiles).toBe(1);
      expect(cMed.ok.freedBytes).toBe(6144);
      expect(cMed.ok.summary.categories.media.redownloadableBytes).toBe(0);
      expect(cMed.ok.summary.categories.media.redownloadableCount).toBe(0);
      expect(existsSync(join(dir, "attachments-spool", "new_redl.jpg"))).toBe(false);
      expect(existsSync(join(dir, "attachments-spool", "local_only.pdf"))).toBe(true);
      expect(existsSync(join(dir, "attachments-spool", "wa_ephemeral.jpg"))).toBe(true);
      expect(existsSync(join(dir, "attachments-spool", "staged_keep.png"))).toBe(true);

      // 2h. Presets 500 MB, 1 GB, 2 GB, 0 (Unlimited)
      for (const preset of [524_288_000, 1_073_741_824, 2_147_483_648, 0]) {
        const res = await desktop.call("storage.setLimit", { mediaCacheLimitBytes: preset }, "daemon");
        expect(res.err).toBeUndefined();
        expect(res.ok.mediaCacheLimitBytes).toBe(preset);
        expect(res.ok.summary.mediaCacheLimitBytes).toBe(preset);
      }
    } finally {
      await desktop.stop();
      rmSync(secretTarget, { force: true });
    }
  });

  test("3. HTTP Local API POST /v1/rpc: storage.* + conversations.searchMessages + strict auth scope matrix (read vs write vs admin) & -300 errors", async () => {
    const dir = join(tmpRoot, "t3-http");
    await seedFullStorageFixture(workerBin, dir);

    const tokRead = "tok-read-only-564";
    const tokWrite = "tok-write-only-564";
    const tokAdmin = "tok-admin-full-564";
    writeFileSync(
      join(dir, "local-api-clients.json"),
      JSON.stringify([
        { name: "reader", sha256: sha256Hex(tokRead), scopes: ["read"], disabled: false },
        { name: "writer", sha256: sha256Hex(tokWrite), scopes: ["write"], disabled: false },
        { name: "admin", sha256: sha256Hex(tokAdmin), scopes: ["admin"], disabled: false },
      ]),
    );

    const stderrPath = join(tmpRoot, "t3-http.stderr.log");
    const proc = Bun.spawn(
      [daemonBin, "--data-dir", dir, "--secret-store", "env", "--port", "0", "--worker-bin", workerBin],
      {
        stdin: "ignore",
        stdout: "ignore",
        stderr: Bun.file(stderrPath),
        env: { ...process.env, RSALE_GC_DISABLED: "1", RSALE_MAINT_DISABLED: "1" },
      },
    );

    try {
      const port = await waitForDaemonHttpPort(stderrPath);
      const url = `http://127.0.0.1:${port}/v1/rpc`;

      const rpc = async (token: string, body: Record<string, unknown>) => {
        const res = await fetch(url, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${token}`,
          },
          body: JSON.stringify(body),
        });
        return { status: res.status, json: await res.json() };
      };

      // Scope matrix: read-only token
      const rSum = await rpc(tokRead, { target: "daemon", op: "storage.summary", args: {} });
      expect(rSum.status).toBe(200);
      expect(rSum.json.ok).toBe(true);
      expect(rSum.json.result.categories.thumbs.bytes).toBe(2000);
      expect(rSum.json.result.dbStats.fts5Enabled).toBe(true);

      const rClrDeny = await rpc(tokRead, { target: "daemon", op: "storage.clearCache", args: { scopes: ["thumbs"] } });
      expect(rClrDeny.status).toBe(403);
      expect(rClrDeny.json.error?.code).toBe("FORBIDDEN");
      expect(rClrDeny.json.error?.required_scope).toBe("write");

      const rLimDeny = await rpc(tokRead, { target: "daemon", op: "storage.setLimit", args: { mediaCacheLimitBytes: 524_288_000 } });
      expect(rLimDeny.status).toBe(403);
      expect(rLimDeny.json.error?.code).toBe("FORBIDDEN");

      // Scope matrix: write-only token
      const wSumDeny = await rpc(tokWrite, { target: "daemon", op: "storage.summary", args: {} });
      expect(wSumDeny.status).toBe(403);
      expect(wSumDeny.json.error?.required_scope).toBe("read");

      const wClrOk = await rpc(tokWrite, { target: "daemon", op: "storage.clearCache", args: { scopes: ["thumbs"] } });
      expect(wClrOk.status).toBe(200);
      expect(wClrOk.json.ok).toBe(true);
      expect(wClrOk.json.result.freedBytes).toBe(2000);
      expect(wClrOk.json.result.removedFiles).toBe(2);

      const wLimOk = await rpc(tokWrite, { target: "daemon", op: "storage.setLimit", args: { mediaCacheLimitBytes: 524_288_000 } });
      expect(wLimOk.status).toBe(200);
      expect(wLimOk.json.ok).toBe(true);
      expect(wLimOk.json.result.mediaCacheLimitBytes).toBe(524_288_000);

      // Invalid requests over HTTP -> 400 with rpc_code -300
      const wBadClr = await rpc(tokWrite, { target: "daemon", op: "storage.clearCache", args: { scopes: [] } });
      expect(wBadClr.status).toBe(400);
      expect(wBadClr.json.error?.rpc_code).toBe(-300);

      const wBadLim = await rpc(tokWrite, { target: "daemon", op: "storage.setLimit", args: { mediaCacheLimitBytes: 500 } });
      expect(wBadLim.status).toBe(400);
      expect(wBadLim.json.error?.rpc_code).toBe(-300);

      // Scope matrix: admin token succeeds on all 3
      const aSum = await rpc(tokAdmin, { target: "daemon", op: "storage.summary", args: {} });
      expect(aSum.status).toBe(200);
      expect(aSum.json.result.mediaCacheLimitBytes).toBe(524_288_000);

      const aClr = await rpc(tokAdmin, { target: "daemon", op: "storage.clearCache", args: { scopes: ["openCache"] } });
      expect(aClr.status).toBe(200);
      expect(aClr.json.result.freedBytes).toBe(1500);

      const aLim = await rpc(tokAdmin, { target: "daemon", op: "storage.setLimit", args: { mediaCacheLimitBytes: 0 } });
      expect(aLim.status).toBe(200);
      expect(aLim.json.result.mediaCacheLimitBytes).toBe(0);

      // conversations.searchMessages via HTTP worker target (read scope)
      const hSearch = await rpc(tokRead, { target: "worker", op: "conversations.searchMessages", args: { query: "don hang" } });
      expect(hSearch.status).toBe(200);
      expect(hSearch.json.ok).toBe(true);
      expect(hSearch.json.result.usedFts5).toBe(true);
      expect(hSearch.json.result.total).toBe(1);
    } finally {
      proc.kill("SIGTERM");
      await Promise.race([proc.exited, Bun.sleep(3000)]);
      try {
        proc.kill("SIGKILL");
      } catch {
        // ignore
      }
    }
  });

  test("4. Alice N1: startup_db_maint prunes deltas & raw_payload_json BEFORE one-time auto_vacuum=INCREMENTAL VACUUM on boot #1", async () => {
    const dir = join(tmpRoot, "t4-alice-n1");
    mkdirSync(dir, { recursive: true });
    const dbPath = join(dir, "rustsale.db");

    // Create a DB with auto_vacuum = 0 (NONE), bloated old deltas & raw_payload_json
    const db = new Database(dbPath);
    db.exec(`
      PRAGMA auto_vacuum = 0;
      PRAGMA journal_mode = WAL;
      CREATE TABLE app_metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE conversation_deltas (
        sequence INTEGER PRIMARY KEY AUTOINCREMENT,
        channel TEXT NOT NULL,
        channel_account_id INTEGER,
        conversation_id INTEGER,
        delta_type TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        created_at_ms INTEGER NOT NULL
      );
      CREATE TABLE messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        conversation_id INTEGER NOT NULL,
        direction TEXT NOT NULL DEFAULT 'inbound',
        content_type TEXT NOT NULL DEFAULT 'text',
        text_content TEXT,
        raw_payload_json TEXT,
        status TEXT NOT NULL DEFAULT 'sent',
        error_code TEXT,
        provider_timestamp TEXT,
        ingested_at TEXT NOT NULL DEFAULT '2026-01-01T00:00:00Z'
      );
    `);
    const bigPayload = JSON.stringify({ blob: "x".repeat(4000) });
    const oldMs = Date.now() - 10 * 86400 * 1000;
    const insD = db.prepare("INSERT INTO conversation_deltas (channel, delta_type, payload_json, created_at_ms) VALUES ('zalo','msg',?,?)");
    const insM = db.prepare("INSERT INTO messages (conversation_id, text_content, raw_payload_json, ingested_at) VALUES (1,'old',?,'2026-01-01T00:00:00Z')");
    db.transaction(() => {
      for (let i = 0; i < 400; i++) insD.run(bigPayload, oldMs);
      for (let i = 0; i < 100; i++) insM.run(bigPayload);
    })();
    db.close();

    // Boot daemon once (with RSALE_DELTAS_KEEP_ROWS=10, RSALE_GC_DISABLED=1)
    const desktop = new StdioNdjsonClient(
      daemonBin,
      ["--desktop", "--data-dir", dir, "--port", "0", "--worker-bin", workerBin],
      {
        RSALE_GC_DISABLED: "1",
        RSALE_DELTAS_KEEP_HOURS: "1",
        RSALE_DELTAS_KEEP_ROWS: "10",
        RSALE_DELTAS_GUARD_SEC: "60",
        RSALE_RAW_PAYLOAD_TTL_DAYS: "1",
      },
    );
    try {
      const info = await desktop.call("daemon.info", {}, "daemon");
      expect(info.ok?.mode).toBe("primary");
    } finally {
      await desktop.stop();
    }

    // Because prune ran BEFORE VACUUM on boot #1, freelist_count MUST be 0 and auto_vacuum MUST be 2!
    const after = new Database(dbPath, { readonly: true });
    expect((after.query("PRAGMA auto_vacuum;").get() as any).auto_vacuum).toBe(2);
    expect((after.query("PRAGMA freelist_count;").get() as any).freelist_count).toBe(0);
    expect((after.query("SELECT count(*) AS c FROM conversation_deltas").get() as any).c).toBe(10);
    expect((after.query("SELECT count(*) AS c FROM messages WHERE raw_payload_json IS NOT NULL").get() as any).c).toBe(0);
    after.close();
  });
});
