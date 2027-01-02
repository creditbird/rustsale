import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import "./local_workers";

const REPO_ROOT = resolve(import.meta.dir, "../../..");
const BUILD_DAEMON = join(REPO_ROOT, "scripts/v4/build-rul-daemon.sh");
const BUILD_WORKER = join(REPO_ROOT, "scripts/v4/build-rul-worker.sh");
const BUILD_CAMPAIGN = join(REPO_ROOT, "scripts/v4/build-rul-campaign-scheduler.sh");
const BUILD_CLI = join(REPO_ROOT, "scripts/v4/build-rul-cli.sh");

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

function createP1Schema(dbPath: string, opts: { autoVacuum?: number; wal?: boolean } = {}): Database {
  const db = new Database(dbPath);
  if (opts.autoVacuum !== undefined) {
    db.exec(`PRAGMA auto_vacuum = ${opts.autoVacuum};`);
  }
  if (opts.wal !== false) {
    db.exec("PRAGMA journal_mode = WAL;");
  }
  db.exec(`
    PRAGMA busy_timeout = 5000;
    PRAGMA foreign_keys = ON;
    CREATE TABLE IF NOT EXISTS app_metadata (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS leads (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL DEFAULT '',
      company TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'New',
      value REAL NOT NULL DEFAULT 0,
      last_activity TEXT NOT NULL DEFAULT '',
      owner TEXT NOT NULL DEFAULT '',
      email TEXT NOT NULL DEFAULT '',
      phone TEXT NOT NULL DEFAULT '',
      about TEXT NOT NULL DEFAULT '',
      address TEXT NOT NULL DEFAULT '',
      has_zalo INTEGER NOT NULL DEFAULT 0,
      zalo_reached INTEGER NOT NULL DEFAULT 0,
      zalo_uid TEXT,
      zalo_status TEXT,
      relationship_status TEXT,
      last_lookup_attempt TEXT,
      currency TEXT NOT NULL DEFAULT 'VND',
      leadgen_id TEXT,
      custom_fields_json TEXT
    );
    CREATE TABLE IF NOT EXISTS channel_accounts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      channel TEXT NOT NULL,
      provider_account_key TEXT NOT NULL,
      display_name TEXT,
      avatar_url TEXT,
      enabled INTEGER NOT NULL DEFAULT 1,
      connection_status TEXT NOT NULL DEFAULT 'disconnected',
      last_connected_at TEXT,
      last_error TEXT,
      capabilities_json TEXT,
      self_external_id TEXT,
      created_at TEXT NOT NULL DEFAULT '2026-12-01T00:00:00Z',
      updated_at TEXT NOT NULL DEFAULT '2026-12-01T00:00:00Z',
      UNIQUE(channel, provider_account_key)
    );
    CREATE TABLE IF NOT EXISTS channel_conversations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      channel_account_id INTEGER NOT NULL,
      provider_conversation_id TEXT NOT NULL,
      kind TEXT NOT NULL DEFAULT 'direct',
      title TEXT,
      status TEXT NOT NULL DEFAULT 'active',
      last_message_at TEXT,
      created_at TEXT NOT NULL DEFAULT '2026-12-01T00:00:00Z',
      updated_at TEXT NOT NULL DEFAULT '2026-12-01T00:00:00Z'
    );
    CREATE TABLE IF NOT EXISTS conversation_deltas (
      sequence INTEGER PRIMARY KEY AUTOINCREMENT,
      channel TEXT NOT NULL,
      channel_account_id INTEGER,
      conversation_id INTEGER,
      delta_type TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      created_at_ms INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      conversation_id INTEGER NOT NULL,
      channel_account_id INTEGER,
      provider_message_id TEXT,
      provider_client_message_id TEXT,
      local_request_id TEXT,
      direction TEXT NOT NULL DEFAULT 'inbound',
      sender_identity_id INTEGER,
      reply_to_message_id INTEGER,
      content_type TEXT NOT NULL DEFAULT 'text',
      text_content TEXT,
      raw_payload_json TEXT,
      status TEXT NOT NULL DEFAULT 'sent',
      error_code TEXT,
      error_message TEXT,
      provider_timestamp TEXT,
      ingested_at TEXT NOT NULL DEFAULT '2026-12-01T00:00:00Z',
      sent_at TEXT,
      delivered_at TEXT,
      read_at TEXT,
      removed_at TEXT
    );
    CREATE TABLE IF NOT EXISTS message_attachments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      message_id INTEGER NOT NULL,
      provider_attachment_id TEXT,
      attachment_type TEXT NOT NULL DEFAULT 'file',
      file_name TEXT,
      mime_type TEXT,
      size_bytes INTEGER,
      remote_url TEXT,
      local_path TEXT,
      thumbnail_url TEXT,
      metadata_json TEXT,
      created_at TEXT NOT NULL DEFAULT '2026-12-01T00:00:00Z'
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
      created_at TEXT NOT NULL DEFAULT '2026-12-01T00:00:00Z',
      claimed_at TEXT
    );
  `);
  return db;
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
            const idKey = parsed.id !== undefined ? String(parsed.id) : "";
            const cb = this.pending.get(idKey);
            if (cb) {
              this.pending.delete(idKey);
              cb(parsed);
            }
          } catch {
            // ignore non-JSON diagnostic lines
          }
        }
      }
    } finally {
      reader.releaseLock();
    }
  }

  async call(op: string, args: Record<string, unknown> = {}): Promise<any> {
    const id = this.nextId++;
    const line = JSON.stringify({ id, op, args }) + "\n";
    return await new Promise((resolvePromise, rejectPromise) => {
      const timer = setTimeout(() => {
        this.pending.delete(String(id));
        rejectPromise(new Error(`RPC timeout for ${op}`));
      }, 10_000);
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
    this.proc.kill("SIGTERM");
    await this.proc.exited;
  }
}

interface RunningDaemon {
  proc: ReturnType<typeof Bun.spawn>;
  port: number;
  stderrPath: string;
  stopGraceful: () => Promise<number>;
}

async function startDaemon(opts: {
  daemonBin: string;
  workerBin: string;
  dataDir: string;
  env?: Record<string, string>;
}): Promise<RunningDaemon> {
  const stderrPath = join(
    opts.dataDir + `.p1-${Date.now()}-${Math.random().toString(36).slice(2)}.stderr.log`,
  );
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
        RSALE_LOCAL_API_TOKEN: "test-p1-token-563",
        RSALE_GC_DISABLED: "1",
        ...(opts.env ?? {}),
      },
    },
  );
  const deadline = Date.now() + 12_000;
  let port = -1;
  while (Date.now() < deadline) {
    if (existsSync(stderrPath)) {
      const txt = readFileSync(stderrPath, "utf8");
      const m = txt.match(/listening on http:\/\/127\.0\.0\.1:(\d+)/);
      if (m) {
        port = Number(m[1]);
        break;
      }
    }
    await Bun.sleep(30);
  }
  if (port <= 0) {
    proc.kill("SIGKILL");
    await proc.exited;
    const errTxt = existsSync(stderrPath) ? readFileSync(stderrPath, "utf8") : "";
    throw new Error(`rsale-daemon did not start.\nstderr=${errTxt}`);
  }
  return {
    proc,
    port,
    stderrPath,
    stopGraceful: async () => {
      proc.kill("SIGTERM");
      const code = await proc.exited;
      return code;
    },
  };
}

describe("RS #563 (Epic #561 P1): SQLite PRAGMA sync, deltas/raw_payload prune, auto_vacuum=INCREMENTAL, periodic/shutdown maint & local_path migration", () => {
  let tmpRoot: string;
  let binDir: string;
  let daemonBin: string;
  let workerBin: string;
  let campaignBin: string;
  let cliBin: string;

  beforeAll(() => {
    tmpRoot = mkdtempSync(join(tmpdir(), "rs563-e2e-"));
    binDir = join(tmpRoot, "bin");
    mkdirSync(binDir, { recursive: true });
    daemonBin = buildBin(BUILD_DAEMON, binDir);
    workerBin = buildBin(BUILD_WORKER, binDir);
    campaignBin = buildBin(BUILD_CAMPAIGN, binDir);
    cliBin = buildBin(BUILD_CLI, binDir);
  });

  afterAll(() => {
    if (tmpRoot && existsSync(tmpRoot)) {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  test("1. All 8 standard SQLite PRAGMAs applied consistently across rsale-rul-worker (rw & ro), daemon, campaign-scheduler, and all vendored/worker Rul sources", async () => {
    const dir = join(tmpRoot, "t1-pragmas");
    mkdirSync(dir, { recursive: true });
    const dbPath = join(dir, "rsale.db");

    // 1a. Live runtime check on rsale-rul-worker RW handle via db.info
    const w = new StdioRpcWorker(workerBin, [], {}, dir);
    try {
      const openRw = await w.call("db.open", { path: "rsale.db", mode: "rw" });
      expect(openRw.ok?.h).toBeGreaterThan(0);
      const h = openRw.ok.h;

      const infoRw = await w.call("db.info", { h });
      expect(infoRw.err).toBeUndefined();
      expect(infoRw.ok.busyTimeout).toBe(5000);
      expect(String(infoRw.ok.journalMode).toLowerCase()).toBe("wal");
      expect(infoRw.ok.synchronous).toBe(1); // NORMAL
      expect(infoRw.ok.cacheSize).toBe(-16000);
      expect(infoRw.ok.tempStore).toBe(2); // MEMORY
      expect(infoRw.ok.foreignKeys).toBe(1);
      // Brand-new DB created by rsale-rul-worker also starts with auto_vacuum = INCREMENTAL (2)
      expect(infoRw.ok.autoVacuum).toBe(2);

      // 1b. Live runtime check on rsale-rul-worker RO handle (must not fail on WAL/RO)
      const openRo = await w.call("db.open", { path: "rsale.db", mode: "ro" });
      expect(openRo.ok?.h).toBeGreaterThan(0);
      const hRo = openRo.ok.h;
      const infoRo = await w.call("db.info", { h: hRo });
      expect(infoRo.err).toBeUndefined();
      expect(infoRo.ok.busyTimeout).toBe(5000);
      expect(infoRo.ok.cacheSize).toBe(-16000);
      expect(infoRo.ok.tempStore).toBe(2);
      expect(infoRo.ok.foreignKeys).toBe(1);

      await w.call("db.close", { h: hRo });
      await w.call("db.close", { h });
    } finally {
      await w.stop();
    }

    // 1c. Verify campaign-scheduler opens a DELETE-mode DB and switches it to WAL with 0 errors
    const cDir = join(tmpRoot, "t1-camp");
    mkdirSync(cDir, { recursive: true });
    const cDbPath = join(cDir, "rustsale.db");
    const cdb = new Database(cDbPath);
    cdb.exec(`
      PRAGMA journal_mode = DELETE;
      CREATE TABLE campaigns (id INTEGER PRIMARY KEY, name TEXT, status TEXT);
      CREATE TABLE campaign_steps (id INTEGER PRIMARY KEY, campaign_id INTEGER, step_order INTEGER, channel TEXT, condition_type TEXT, template_content TEXT, delay_minutes INTEGER, retired_at TEXT);
      CREATE TABLE campaign_executions (id INTEGER PRIMARY KEY, campaign_id INTEGER, step_id INTEGER, lead_id INTEGER, target_phone TEXT, target_account_id TEXT, status TEXT, error_message TEXT, scheduled_at TEXT, executed_at TEXT, created_at TEXT);
    `);
    cdb.close();
    const cres = Bun.spawnSync([campaignBin, "--data-dir", cDir, "--claim", "--limit", "10"], {
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(cres.exitCode).toBe(0);
    const cMigratedPath = join(cDir, "rsale.db");
    expect(existsSync(cMigratedPath)).toBe(true);
    expect(existsSync(cDbPath)).toBe(false);
    const cdb2 = new Database(cMigratedPath, { readonly: true });
    expect((cdb2.query("PRAGMA journal_mode;").get() as any).journal_mode).toBe("wal");
    cdb2.close();

    // 1d. Source-of-truth contract audit across ALL Rul SQLite openers
    const workerRul = readFileSync(join(REPO_ROOT, "rul-core/src/rsale_worker.rul"), "utf8");
    expect(workerRul).toContain(
      "PRAGMA busy_timeout=5000;PRAGMA journal_mode=WAL;PRAGMA synchronous=NORMAL;PRAGMA cache_size=-16000;PRAGMA temp_store=MEMORY;PRAGMA mmap_size=134217728;PRAGMA wal_autocheckpoint=1000;PRAGMA foreign_keys=ON;",
    );

    const sqliteStmt = readFileSync(join(REPO_ROOT, "rul-core/vendor/stdlib/sqlite_stmt.rul"), "utf8");
    const expectedHex = Buffer.from(
      "PRAGMA busy_timeout=5000;PRAGMA journal_mode=WAL;PRAGMA synchronous=NORMAL;PRAGMA cache_size=-16000;PRAGMA temp_store=MEMORY;PRAGMA mmap_size=134217728;PRAGMA wal_autocheckpoint=1000;PRAGMA foreign_keys=ON;",
    )
      .toString("hex")
      .toUpperCase();
    expect(sqliteStmt).toContain(expectedHex);

    const tgwDb = readFileSync(join(REPO_ROOT, "rul-core/tg/wl/tgw_db.wl"), "utf8");
    expect(tgwDb).not.toContain("cache_size = -512");
    expect(tgwDb).toContain("sqlitx::wal_enable()");

    const dstoreWl = readFileSync(join(REPO_ROOT, "rul-core/daemon/wl/daemon_storage.wl"), "utf8");
    expect(dstoreWl).toContain(
      "PRAGMA busy_timeout=5000;PRAGMA journal_mode=WAL;PRAGMA synchronous=NORMAL;PRAGMA cache_size=-16000;PRAGMA temp_store=MEMORY;PRAGMA mmap_size=134217728;PRAGMA wal_autocheckpoint=1000;PRAGMA foreign_keys=ON;",
    );

    const dchRul = readFileSync(join(REPO_ROOT, "rul-core/daemon/daemon_children.rul"), "utf8");
    expect(dchRul).toContain("sqlite3_busy_timeout");
    expect(dchRul).toContain("PRAGMA cache_size=-16000");

    const fbRul = readFileSync(join(REPO_ROOT, "rul-core/facebook/fb_automations.rul"), "utf8");
    for (const p of [
      "PRAGMA journal_mode=WAL",
      "PRAGMA synchronous=NORMAL",
      "PRAGMA cache_size=-16000",
      "PRAGMA temp_store=MEMORY",
      "PRAGMA mmap_size=134217728",
      "PRAGMA wal_autocheckpoint=1000",
      "PRAGMA foreign_keys=ON",
    ]) {
      expect(fbRul).toContain(p);
    }

    const campRul = readFileSync(join(REPO_ROOT, "rul-core/campaigns/campaign_sched.rul"), "utf8");
    for (const p of [
      "PRAGMA journal_mode=WAL",
      "PRAGMA synchronous=NORMAL",
      "PRAGMA cache_size=-16000",
      "PRAGMA temp_store=MEMORY",
      "PRAGMA mmap_size=134217728",
      "PRAGMA wal_autocheckpoint=1000",
      "PRAGMA foreign_keys=ON",
    ]) {
      expect(campRul).toContain(p);
    }

    const bakRul = readFileSync(join(REPO_ROOT, "rul-core/util/backup_restore.rul"), "utf8");
    expect(bakRul).toContain('K_JRN = "PRAGMA journal_mode=DELETE;"');
    expect(bakRul).toContain("PRAGMA mmap_size=134217728");

    const sgcWl = readFileSync(join(REPO_ROOT, "rul-core/scraper/wl/scraper_gc.wl"), "utf8");
    expect(sgcWl).toContain("PRAGMA mmap_size=134217728");
  });

  test("2. Prune conversation_deltas: keeps <=72h, keeps newest 3,000 rows, and strictly protects 5-minute burst window (>3,000 rows)", async () => {
    const nowMs = Date.now();
    const tenDaysAgo = nowMs - 10 * 24 * 3600 * 1000;
    const twoHoursAgo = nowMs - 2 * 3600 * 1000;
    const oneMinAgo = nowMs - 60 * 1000;

    // 2a. 2,500 rows @ 10d + 1,500 rows @ 2h = 4,000 rows -> deletes oldest 1,000, keeps 3,000 (1,500 old + 1,500 recent)
    {
      const dir = join(tmpRoot, "t2a-deltas-floor");
      mkdirSync(dir, { recursive: true });
      const db = createP1Schema(join(dir, "rsale.db"));
      const ins = db.prepare(
        "INSERT INTO conversation_deltas (channel, conversation_id, delta_type, payload_json, created_at_ms) VALUES ('whatsapp', 1, 'message', '{}', ?)",
      );
      db.exec("BEGIN");
      for (let i = 0; i < 2500; i++) ins.run(tenDaysAgo + i);
      for (let i = 0; i < 1500; i++) ins.run(twoHoursAgo + i);
      db.exec("COMMIT");
      db.close();

      const d = await startDaemon({ daemonBin, workerBin, dataDir: dir });
      expect(await d.stopGraceful()).toBe(0);

      const chk = new Database(join(dir, "rsale.db"), { readonly: true });
      const cnt = (chk.query("SELECT COUNT(*) AS c FROM conversation_deltas").get() as any).c;
      const minSeq = (chk.query("SELECT MIN(sequence) AS m FROM conversation_deltas").get() as any).m;
      chk.close();
      expect(cnt).toBe(3000);
      expect(minSeq).toBe(1001);
    }

    // 2b. <= 3,000 total rows all > 72h -> deletes 0
    {
      const dir = join(tmpRoot, "t2b-deltas-under-3000");
      mkdirSync(dir, { recursive: true });
      const db = createP1Schema(join(dir, "rsale.db"));
      const ins = db.prepare(
        "INSERT INTO conversation_deltas (channel, conversation_id, delta_type, payload_json, created_at_ms) VALUES ('zalo', 1, 'message', '{}', ?)",
      );
      db.exec("BEGIN");
      for (let i = 0; i < 2000; i++) ins.run(tenDaysAgo + i);
      db.exec("COMMIT");
      db.close();

      const d = await startDaemon({ daemonBin, workerBin, dataDir: dir });
      expect(await d.stopGraceful()).toBe(0);

      const chk = new Database(join(dir, "rsale.db"), { readonly: true });
      const cnt = (chk.query("SELECT COUNT(*) AS c FROM conversation_deltas").get() as any).c;
      chk.close();
      expect(cnt).toBe(2000);
    }

    // 2c. 5-minute burst guard: 3,500 rows all within 60s MUST ALL survive even with KEEP_HOURS=0 & KEEP_ROWS=100
    {
      const dir = join(tmpRoot, "t2c-deltas-5m-burst");
      mkdirSync(dir, { recursive: true });
      const db = createP1Schema(join(dir, "rsale.db"));
      const ins = db.prepare(
        "INSERT INTO conversation_deltas (channel, conversation_id, delta_type, payload_json, created_at_ms) VALUES ('telegram', 1, 'message', '{}', ?)",
      );
      db.exec("BEGIN");
      for (let i = 0; i < 3500; i++) ins.run(oneMinAgo + i);
      db.exec("COMMIT");
      db.close();

      const d = await startDaemon({
        daemonBin,
        workerBin,
        dataDir: dir,
        env: {
          RSALE_DELTAS_KEEP_HOURS: "0",
          RSALE_DELTAS_KEEP_ROWS: "100",
          RSALE_DELTAS_GUARD_SEC: "300",
        },
      });
      expect(await d.stopGraceful()).toBe(0);

      const chk = new Database(join(dir, "rsale.db"), { readonly: true });
      const cnt = (chk.query("SELECT COUNT(*) AS c FROM conversation_deltas").get() as any).c;
      chk.close();
      expect(cnt).toBe(3500);
    }

    // 2d. 500 rows @ 10d + 3,500 rows @ 2h -> deletes ONLY the 500 >72h rows, keeps ALL 3,500 <=72h rows
    {
      const dir = join(tmpRoot, "t2d-deltas-72h-keep");
      mkdirSync(dir, { recursive: true });
      const db = createP1Schema(join(dir, "rsale.db"));
      const ins = db.prepare(
        "INSERT INTO conversation_deltas (channel, conversation_id, delta_type, payload_json, created_at_ms) VALUES ('whatsapp', 1, 'message', '{}', ?)",
      );
      db.exec("BEGIN");
      for (let i = 0; i < 500; i++) ins.run(tenDaysAgo + i);
      for (let i = 0; i < 3500; i++) ins.run(twoHoursAgo + i);
      db.exec("COMMIT");
      db.close();

      const d = await startDaemon({ daemonBin, workerBin, dataDir: dir });
      expect(await d.stopGraceful()).toBe(0);

      const chk = new Database(join(dir, "rsale.db"), { readonly: true });
      const cnt = (chk.query("SELECT COUNT(*) AS c FROM conversation_deltas").get() as any).c;
      const minSeq = (chk.query("SELECT MIN(sequence) AS m FROM conversation_deltas").get() as any).m;
      chk.close();
      expect(cnt).toBe(3500);
      expect(minSeq).toBe(501);
    }
  });

  test("3. Expire messages.raw_payload_json > 14 days while preserving <=14d, unsupported, error_code, and failed rows", async () => {
    const dir = join(tmpRoot, "t3-raw-payload");
    mkdirSync(dir, { recursive: true });
    const db = createP1Schema(join(dir, "rsale.db"));

    const oldIso = new Date(Date.now() - 20 * 24 * 3600 * 1000).toISOString();
    const veryOldIso = new Date(Date.now() - 35 * 24 * 3600 * 1000).toISOString();
    const recentIso = new Date(Date.now() - 3 * 24 * 3600 * 1000).toISOString();
    const payload = JSON.stringify({ raw: "x".repeat(4096) });

    const ins = db.prepare(
      "INSERT INTO messages (id, conversation_id, content_type, text_content, raw_payload_json, status, error_code, provider_timestamp, ingested_at) VALUES (?, 1, ?, 'hello', ?, ?, ?, ?, ?)",
    );
    ins.run(1, "text", payload, "sent", null, oldIso, oldIso); // MUST EXPIRE
    ins.run(2, "image", payload, "delivered", null, veryOldIso, ""); // empty ingested_at -> fallback provider_timestamp -> MUST EXPIRE
    ins.run(3, "text", payload, "sent", null, recentIso, recentIso); // <= 14d -> MUST KEEP
    ins.run(4, "unsupported", payload, "sent", null, oldIso, oldIso); // unsupported -> MUST KEEP
    ins.run(5, "text", payload, "sent", "ERR_DECODE", oldIso, oldIso); // error_code -> MUST KEEP
    ins.run(6, "text", payload, "failed", null, oldIso, oldIso); // status='failed' -> MUST KEEP
    db.close();

    const d = await startDaemon({ daemonBin, workerBin, dataDir: dir });
    expect(await d.stopGraceful()).toBe(0);

    const chk = new Database(join(dir, "rsale.db"), { readonly: true });
    const rows = chk
      .query("SELECT id, raw_payload_json FROM messages ORDER BY id ASC")
      .all() as Array<{ id: number; raw_payload_json: string | null }>;
    chk.close();

    expect(rows.length).toBe(6);
    expect(rows[0]!.raw_payload_json).toBeNull();
    expect(rows[1]!.raw_payload_json).toBeNull();
    expect(rows[2]!.raw_payload_json).toBe(payload);
    expect(rows[3]!.raw_payload_json).toBe(payload);
    expect(rows[4]!.raw_payload_json).toBe(payload);
    expect(rows[5]!.raw_payload_json).toBe(payload);
  });

  test("4. One-time auto_vacuum=INCREMENTAL migration (0->2, idempotent 2nd boot) + periodic maintenance + graceful SIGTERM WAL truncate", async () => {
    const dir = join(tmpRoot, "t4-av-periodic-sigterm");
    mkdirSync(dir, { recursive: true });
    const dbPath = join(dir, "rsale.db");

    // Seed DB with auto_vacuum = 0 (NONE) and bloated deleted pages
    const db = createP1Schema(dbPath, { autoVacuum: 0, wal: true });
    const ins = db.prepare(
      "INSERT INTO messages (conversation_id, content_type, text_content, raw_payload_json, ingested_at) VALUES (1, 'text', 'bloat', ?, ?)",
    );
    const oldIso = new Date(Date.now() - 30 * 24 * 3600 * 1000).toISOString();
    const big = "A".repeat(16384);
    db.exec("BEGIN");
    for (let i = 0; i < 60; i++) ins.run(big, oldIso);
    db.exec("COMMIT");
    db.exec("DELETE FROM messages WHERE id > 5;");
    expect((db.query("PRAGMA auto_vacuum;").get() as any).auto_vacuum).toBe(0);
    db.close();

    // Boot 1 with short periodic maintenance interval (1s)
    const d1 = await startDaemon({
      daemonBin,
      workerBin,
      dataDir: dir,
      env: { RSALE_MAINT_INTERVAL_SEC: "1" },
    });

    // Verify 1-time auto_vacuum migration ran BEFORE serving
    {
      const chk = new Database(dbPath);
      chk.exec("PRAGMA busy_timeout = 5000;");
      expect((chk.query("PRAGMA auto_vacuum;").get() as any).auto_vacuum).toBe(2);
      const flag = chk
        .query("SELECT value FROM app_metadata WHERE key = 'storage.auto_vacuum_migrated'")
        .get() as any;
      expect(flag?.value).toBe("1");

      // Insert fresh expired raw_payload_json while daemon is running -> periodic maintenance should clear it
      chk
        .prepare(
          "INSERT INTO messages (id, conversation_id, content_type, text_content, raw_payload_json, ingested_at) VALUES (999, 1, 'text', 'periodic', ?, ?)",
        )
        .run("{\"big\":\"" + "Z".repeat(8192) + "\"}", oldIso);
      chk.close();
    }

    // Wait for periodic maintenance tick (RSALE_MAINT_INTERVAL_SEC=1)
    let periodicCleared = false;
    const pDeadline = Date.now() + 6_000;
    while (Date.now() < pDeadline) {
      const chk = new Database(dbPath, { readonly: true });
      const row = chk.query("SELECT raw_payload_json FROM messages WHERE id = 999").get() as any;
      chk.close();
      if (row && row.raw_payload_json === null) {
        periodicCleared = true;
        break;
      }
      await Bun.sleep(150);
    }
    expect(periodicCleared).toBe(true);

    // Dirty the WAL with uncheckpointed writes, then send SIGTERM and verify WAL truncates to 0 bytes!
    {
      const wdb = new Database(dbPath);
      wdb.exec("PRAGMA busy_timeout = 5000; PRAGMA wal_autocheckpoint = 0;");
      const wi = wdb.prepare(
        "INSERT INTO app_metadata (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      );
      wdb.exec("BEGIN");
      for (let i = 0; i < 40; i++) wi.run(`wal_test_${i}`, "W".repeat(4096));
      wdb.exec("COMMIT");
      wdb.close();
    }
    const walPath = dbPath + "-wal";
    expect(existsSync(walPath) && statSync(walPath).size > 0).toBe(true);

    const exitCode = await d1.stopGraceful();
    expect(exitCode).toBe(0);

    const walSizeAfter = existsSync(walPath) ? statSync(walPath).size : 0;
    expect(walSizeAfter).toBe(0);

    // Boot 2: idempotent migration (flag='1', auto_vacuum stays 2, integrity ok)
    const d2 = await startDaemon({ daemonBin, workerBin, dataDir: dir });
    expect(await d2.stopGraceful()).toBe(0);

    const finalDb = new Database(dbPath, { readonly: true });
    expect((finalDb.query("PRAGMA auto_vacuum;").get() as any).auto_vacuum).toBe(2);
    expect((finalDb.query("PRAGMA integrity_check;").get() as any).integrity_check).toBe("ok");
    finalDb.close();
  });

  test("5. Idempotent local_path normalization across BOTH rsale-daemon startup and rsale-rul-worker db.open (2x safe)", async () => {
    const seedLegacyPaths = (dbPath: string) => {
      const db = createP1Schema(dbPath);
      const insMa = db.prepare(
        "INSERT INTO message_attachments (id, message_id, attachment_type, local_path) VALUES (?, 1, 'image', ?)",
      );
      insMa.run(1, "/home/arch/.local/share/rustsale-v4/attachments-spool/legacy_v4.jpg");
      insMa.run(2, "/home/arch/.local/share/rsale/attachments-spool/legacy_rs.png");
      insMa.run(3, "attachments-spool/already_rel.webp");
      insMa.run(4, "/home/arch/.local/share/rsale/attachments-spool/nested/sub.jpg");
      insMa.run(5, "/home/arch/.local/share/rsale/attachments-spool/../escape.txt");
      insMa.run(6, "/tmp/custom/other.pdf");

      const insCsa = db.prepare(
        "INSERT INTO conversation_staged_attachments (id, conversation_id, staged_attachment_id, local_path) VALUES (?, 1, ?, ?)",
      );
      insCsa.run("s1", "st1", "/home/arch/.local/share/rustsale-v4/attachments-spool/staged_v4.bin");
      insCsa.run("s2", "st2", "/home/arch/.local/share/rsale/attachments-spool/staged_rs.bin");
      insCsa.run("s3", "st3", "attachments-spool/staged_rel.bin");
      insCsa.run("s4", "st4", "/home/arch/.local/share/rsale/attachments-spool/sub/no.bin");
      insCsa.run("s5", "st5", "/home/arch/.local/share/rsale/attachments-spool/../no.bin");
      db.close();
    };

    const verifyNormalized = (dbPath: string) => {
      const db = new Database(dbPath, { readonly: true });
      const ma = db
        .query("SELECT id, local_path FROM message_attachments ORDER BY id ASC")
        .all() as Array<{ id: number; local_path: string }>;
      const csa = db
        .query("SELECT id, local_path FROM conversation_staged_attachments ORDER BY id ASC")
        .all() as Array<{ id: string; local_path: string }>;
      db.close();
      expect(ma.map((r) => r.local_path)).toEqual([
        "attachments-spool/legacy_v4.jpg",
        "attachments-spool/legacy_rs.png",
        "attachments-spool/already_rel.webp",
        "/home/arch/.local/share/rsale/attachments-spool/nested/sub.jpg",
        "/home/arch/.local/share/rsale/attachments-spool/../escape.txt",
        "/tmp/custom/other.pdf",
      ]);
      expect(csa.map((r) => r.local_path)).toEqual([
        "attachments-spool/staged_v4.bin",
        "attachments-spool/staged_rs.bin",
        "attachments-spool/staged_rel.bin",
        "/home/arch/.local/share/rsale/attachments-spool/sub/no.bin",
        "/home/arch/.local/share/rsale/attachments-spool/../no.bin",
      ]);
    };

    // 5a. Via rsale-daemon startup (2x idempotent)
    const dirA = join(tmpRoot, "t5a-daemon-norm");
    mkdirSync(dirA, { recursive: true });
    seedLegacyPaths(join(dirA, "rsale.db"));
    const d1 = await startDaemon({ daemonBin, workerBin, dataDir: dirA });
    expect(await d1.stopGraceful()).toBe(0);
    verifyNormalized(join(dirA, "rsale.db"));
    const d2 = await startDaemon({ daemonBin, workerBin, dataDir: dirA });
    expect(await d2.stopGraceful()).toBe(0);
    verifyNormalized(join(dirA, "rsale.db"));

    // 5b. Via rsale-rul-worker db.open(rw) (2x idempotent) on full RSale schema
    const dirB = join(tmpRoot, "t5b-worker-norm");
    mkdirSync(dirB, { recursive: true });
    const w = new StdioRpcWorker(workerBin, [], {}, dirB);
    try {
      // Initialize full RSale schema via rsale-rul-worker first
      const r0 = await w.call("db.open", { path: "rsale.db", mode: "rw" });
      expect(r0.ok?.h).toBeGreaterThan(0);
      await w.call("db.close", { h: r0.ok.h });

      // Seed legacy local_path rows into the full schema
      const dbB = new Database(join(dirB, "rsale.db"));
      dbB.exec(`
        PRAGMA foreign_keys = OFF;
        INSERT INTO message_attachments (id, message_id, attachment_type, local_path, created_at) VALUES
          (1, 1, 'image', '/home/arch/.local/share/rustsale-v4/attachments-spool/legacy_v4.jpg', '2026-12-01T00:00:00Z'),
          (2, 1, 'image', '/home/arch/.local/share/rsale/attachments-spool/legacy_rs.png', '2026-12-01T00:00:00Z'),
          (3, 1, 'image', 'attachments-spool/already_rel.webp', '2026-12-01T00:00:00Z'),
          (4, 1, 'image', '/home/arch/.local/share/rsale/attachments-spool/nested/sub.jpg', '2026-12-01T00:00:00Z'),
          (5, 1, 'image', '/home/arch/.local/share/rsale/attachments-spool/../escape.txt', '2026-12-01T00:00:00Z'),
          (6, 1, 'image', '/tmp/custom/other.pdf', '2026-12-01T00:00:00Z');
        INSERT INTO conversation_staged_attachments (id, conversation_id, staged_attachment_id, media_type, mime_type, file_name, file_size_bytes, local_path, status, expires_at, created_at) VALUES
          ('s1', 1, 'st1', 'file', 'application/octet-stream', 'a', 1, '/home/arch/.local/share/rustsale-v4/attachments-spool/staged_v4.bin', 'staged', '2027-01-01T00:00:00Z', '2026-12-01T00:00:00Z'),
          ('s2', 1, 'st2', 'file', 'application/octet-stream', 'b', 1, '/home/arch/.local/share/rsale/attachments-spool/staged_rs.bin', 'staged', '2027-01-01T00:00:00Z', '2026-12-01T00:00:00Z'),
          ('s3', 1, 'st3', 'file', 'application/octet-stream', 'c', 1, 'attachments-spool/staged_rel.bin', 'staged', '2027-01-01T00:00:00Z', '2026-12-01T00:00:00Z'),
          ('s4', 1, 'st4', 'file', 'application/octet-stream', 'd', 1, '/home/arch/.local/share/rsale/attachments-spool/sub/no.bin', 'staged', '2027-01-01T00:00:00Z', '2026-12-01T00:00:00Z'),
          ('s5', 1, 'st5', 'file', 'application/octet-stream', 'e', 1, '/home/arch/.local/share/rsale/attachments-spool/../no.bin', 'staged', '2027-01-01T00:00:00Z', '2026-12-01T00:00:00Z');
      `);
      dbB.close();

      const r1 = await w.call("db.open", { path: "rsale.db", mode: "rw" });
      expect(r1.ok?.h).toBeGreaterThan(0);
      await w.call("db.close", { h: r1.ok.h });
      verifyNormalized(join(dirB, "rsale.db"));

      const r2 = await w.call("db.open", { path: "rsale.db", mode: "rw" });
      expect(r2.ok?.h).toBeGreaterThan(0);
      await w.call("db.close", { h: r2.ok.h });
      verifyNormalized(join(dirB, "rsale.db"));
    } finally {
      await w.stop();
    }
  });

  test("6. Multi-process concurrency stress test: daemon (periodic maint) + rsale-rul-worker + campaign-scheduler + parallel writers -> 0 SQLITE_BUSY & integrity_check=ok", async () => {
    const dir = join(tmpRoot, "t6-concurrency");
    mkdirSync(dir, { recursive: true });
    const dbPath = join(dir, "rsale.db");

    // Initialize full RSale schema via rsale-rul-worker
    const initW = new StdioRpcWorker(workerBin, [], {}, dir);
    try {
      const o = await initW.call("db.open", { path: "rsale.db", mode: "rw" });
      expect(o.ok?.h).toBeGreaterThan(0);
      await initW.call("db.close", { h: o.ok.h });
    } finally {
      await initW.stop();
    }

    // Start rsale-daemon with 1s periodic maintenance while concurrent workers hammer DB
    const daemon = await startDaemon({
      daemonBin,
      workerBin,
      dataDir: dir,
      env: { RSALE_MAINT_INTERVAL_SEC: "1" },
    });

    const w2 = new StdioRpcWorker(workerBin, [], {}, dir);
    const busyErrors: string[] = [];
    try {
      const openRes = await w2.call("db.open", { path: "rsale.db", mode: "rw" });
      expect(openRes.ok?.h).toBeGreaterThan(0);
      const h = openRes.ok.h;

      // Spawn 3 parallel Bun child processes doing rapid WAL writes & reads with busy_timeout=5000
      const childScript = `
        import { Database } from "bun:sqlite";
        const db = new Database(process.env.STRESS_DB_PATH!);
        db.exec("PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL;");
        const id = process.env.STRESS_WID!;
        const ins = db.prepare("INSERT INTO leads (name, company, status, value, last_activity, owner, email, phone, about, address) VALUES (?, 'Co', 'New', 100, '2026-12-22T00:00:00Z', 'bot', '', '', '', '')");
        for (let i = 0; i < 40; i++) {
          ins.run("stress_" + id + "_" + i);
          db.query("SELECT COUNT(*) FROM leads").get();
        }
        db.close();
      `;
      const procs = [1, 2, 3].map((wid) =>
        Bun.spawn(["bun", "-e", childScript], {
          stdout: "pipe",
          stderr: "pipe",
          env: { ...process.env, STRESS_DB_PATH: dbPath, STRESS_WID: String(wid) },
        }),
      );

      // Concurrently run rsale-rul-worker writes, daemon HTTP /v1/rpc calls, and rsale-campaign-scheduler claims
      const workerLoop = (async () => {
        for (let i = 0; i < 25; i++) {
          const r = await w2.call("categories.create", {
            h,
            name: `stress_cat_${i}`,
          });
          if (r.err) busyErrors.push(`worker:${JSON.stringify(r.err)}`);
        }
      })();

      const daemonRpcLoop = (async () => {
        for (let i = 0; i < 15; i++) {
          const resp = await fetch(`http://127.0.0.1:${daemon.port}/v1/rpc`, {
            method: "POST",
            headers: {
              Authorization: "Bearer test-p1-token-563",
              "Content-Type": "application/json",
            },
            body: JSON.stringify({ target: "worker", op: "leads.page", args: { limit: 5 } }),
          });
          if (!resp.ok) {
            busyErrors.push(`daemon_http_${resp.status}:${await resp.text()}`);
          }
        }
      })();

      const campLoop = (async () => {
        for (let i = 0; i < 8; i++) {
          const cr = Bun.spawnSync([campaignBin, "--data-dir", dir, "--claim", "--limit", "5"], {
            stdout: "pipe",
            stderr: "pipe",
          });
          if (cr.exitCode !== 0) {
            busyErrors.push(`campaign:${cr.stderr.toString()}`);
          }
          await Bun.sleep(40);
        }
      })();

      await Promise.all([
        workerLoop,
        daemonRpcLoop,
        campLoop,
        ...procs.map(async (p, idx) => {
          const code = await p.exited;
          if (code !== 0) {
            const err = await new Response(p.stderr as ReadableStream).text();
            busyErrors.push(`child${idx}:${err}`);
          }
        }),
      ]);

      await w2.call("db.close", { h });
    } finally {
      await w2.stop();
      expect(await daemon.stopGraceful()).toBe(0);
    }

    expect(busyErrors).toEqual([]);

    const verifyDb = new Database(dbPath, { readonly: true });
    expect((verifyDb.query("PRAGMA integrity_check;").get() as any).integrity_check).toBe("ok");
    const leadCount = (verifyDb.query("SELECT COUNT(*) AS c FROM leads").get() as any).c;
    verifyDb.close();
    expect(leadCount).toBe(120);
  });

  test("7. Backup/Restore .rsbak regression after auto_vacuum=INCREMENTAL migration & local_path normalization", async () => {
    const srcDir = join(tmpRoot, "t7-src");
    const dstDir = join(tmpRoot, "t7-dst");
    mkdirSync(srcDir, { recursive: true });
    mkdirSync(dstDir, { recursive: true });

    // Initialize full schema in both src and dst via rsale-rul-worker
    for (const d of [srcDir, dstDir]) {
      const w = new StdioRpcWorker(workerBin, [], {}, d);
      try {
        const o = await w.call("db.open", { path: "rsale.db", mode: "rw" });
        expect(o.ok?.h).toBeGreaterThan(0);
        await w.call("db.close", { h: o.ok.h });
      } finally {
        await w.stop();
      }
    }

    // Force src DB back to auto_vacuum=0 + insert lead, account, conv, message, legacy local_path attachment
    const srcDbPath = join(srcDir, "rsale.db");
    {
      const db = new Database(srcDbPath);
      db.exec("PRAGMA auto_vacuum = 0; VACUUM;");
      db.exec(`
        INSERT INTO leads (name, company, status, value, last_activity, owner, email, phone, about, address)
        VALUES ('Nguyen Van A', 'CreditBird', 'Qualified', 5000000, '2026-12-22T00:00:00Z', 'toro', 'a@cb.vn', '0901234567', '', '');
        INSERT INTO channel_accounts (id, channel, provider_account_key, display_name, enabled, connection_status, created_at, updated_at)
        VALUES (10, 'whatsapp', 'wa_test_563', 'WA Test', 1, 'connected', '2026-12-22T00:00:00Z', '2026-12-22T00:00:00Z');
        INSERT INTO channel_conversations (id, channel_account_id, external_thread_id, kind, title, status, last_message_at, created_at, updated_at)
        VALUES (20, 10, 'conv_563', 'direct', 'Khach A', 'active', '2026-12-22T01:00:00Z', '2026-12-22T00:00:00Z', '2026-12-22T00:00:00Z');
        INSERT INTO messages (id, conversation_id, provider_message_id, direction, content_type, text_content, status, provider_timestamp, ingested_at)
        VALUES (30, 20, 'msg_563', 'inbound', 'image', 'photo', 'received', '2026-12-22T01:00:00Z', '2026-12-22T01:00:00Z');
        INSERT INTO message_attachments (message_id, attachment_type, file_name, mime_type, size_bytes, local_path, created_at)
        VALUES (30, 'image', 'pic.jpg', 'image/jpeg', 1234, '/home/arch/.local/share/rustsale-v4/attachments-spool/pic563.jpg', '2026-12-22T01:00:00Z');
      `);
      expect((db.query("PRAGMA auto_vacuum;").get() as any).auto_vacuum).toBe(0);
      db.close();
    }

    // Run rsale-daemon startup on srcDir -> migrates auto_vacuum 0->2 AND normalizes local_path
    const d = await startDaemon({ daemonBin, workerBin, dataDir: srcDir });
    expect(await d.stopGraceful()).toBe(0);

    // Backup via rsale-cli
    const bakPath = join(tmpRoot, "p1-563.rsbak");
    const bakRes = Bun.spawnSync(
      [cliBin, "backup", "--db", srcDbPath, "--output", bakPath, "--json"],
      { stdout: "pipe", stderr: "pipe" },
    );
    expect(bakRes.exitCode).toBe(0);
    expect(existsSync(bakPath)).toBe(true);
    expect(statSync(bakPath).mode & 0o777).toBe(0o600);

    // Restore into dstDir via rsale-cli
    const dstDbPath = join(dstDir, "rsale.db");
    const rest1 = Bun.spawnSync(
      [cliBin, "restore", "--input", bakPath, "--db", dstDbPath, "--json"],
      { stdout: "pipe", stderr: "pipe" },
    );
    expect(rest1.exitCode).toBe(0);
    const rest1Json = JSON.parse(rest1.stdout.toString());
    expect(rest1Json.importedLeads).toBe(1);
    expect(rest1Json.importedMessages).toBe(1);
    expect(rest1Json.importedAttachments).toBe(1);

    // 2nd restore must be idempotent (0 new imports)
    const rest2 = Bun.spawnSync(
      [cliBin, "restore", "--input", bakPath, "--db", dstDbPath, "--json"],
      { stdout: "pipe", stderr: "pipe" },
    );
    expect(rest2.exitCode).toBe(0);
    const rest2Json = JSON.parse(rest2.stdout.toString());
    expect(rest2Json.importedLeads).toBe(0);
    expect(rest2Json.importedMessages).toBe(0);

    const dstDb = new Database(dstDbPath, { readonly: true });
    expect((dstDb.query("PRAGMA integrity_check;").get() as any).integrity_check).toBe("ok");
    const att = dstDb
      .query("SELECT local_path FROM message_attachments WHERE file_name = 'pic.jpg'")
      .get() as any;
    dstDb.close();
    expect(att?.local_path).toBe("attachments-spool/pic563.jpg");
  });
});
