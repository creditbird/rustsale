/**
 * RS #499 M4: `telegram.migrateDb` of rsale-tg-worker (tgw_mig.wl) - widens the `channel IN (...)` CHECK of channel_accounts,
 * channel_identities, conversation_deltas, contact_suppression_list so that rustsale.db accepts 'telegram'.
 * Owner conditions 2026-12-20: backup first (VACUUM INTO, 0600), one transaction, integrity/quick check, run once, only add
 * 'telegram', tested on a READ-ONLY COPY of the real DB (never the real one, and only when RSALE_REAL_DB is set), zlib dependency in packages.
 *
 *   RUSTSALE_TG_WORKER_BIN=/path/rsale-tg-worker bun test rul-core/tg/tests/tg_worker_migrate.test.ts
 * The real-DB-copy test is opt-in: it runs only when RSALE_REAL_DB=/path is set; it copies it with
 * `sqlite3 -readonly ... ".backup"` into a temp dir and never opens the original for writing.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

const REPO = path.resolve(import.meta.dir, "../../..");
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "tgw-mig-"));
let BIN = process.env.RUSTSALE_TG_WORKER_BIN || "";
const TABLES = ["channel_accounts", "channel_identities", "conversation_deltas", "contact_suppression_list"];

beforeAll(() => {
  if (BIN) return;
  const out = path.join(TMP, "bin");
  const r = spawnSync(path.join(REPO, "scripts/v4/build-rul-tg-worker.sh"), [out], { encoding: "utf8", timeout: 240000 });
  if (r.status !== 0) throw new Error("build-rul-tg-worker.sh failed:\n" + r.stdout + r.stderr);
  BIN = path.join(out, "rsale-tg-worker");
}, 250000);
afterAll(() => { fs.rmSync(TMP, { recursive: true, force: true }); });

const mode = (p: string) => fs.statSync(p).mode & 0o777;
const newDir = () => fs.mkdtempSync(path.join(TMP, "d-"));
const bakFiles = (d: string) => fs.readdirSync(d).filter((f) => /^rustsale\.db\.pre-telegram-\d+\.bak$/.test(f));
const schemaSql = (db: Database) => Object.fromEntries((db.query("SELECT name, sql FROM sqlite_schema WHERE type='table'").all() as any[]).map((r) => [r.name, r.sql as string]));
const counts = (db: Database) => Object.fromEntries(TABLES.filter((t) => db.query("SELECT 1 FROM sqlite_schema WHERE name=?").get(t)).map((t) => [t, (db.query(`SELECT COUNT(*) c FROM ${t}`).get() as any).c]));
const sha = (p: string) => Bun.hash(fs.readFileSync(p)).toString();

/** DB built from the repo's legacy_schema.sql (statements separated by "-- @@"), with a few rows. */
function legacyDb(dir: string) {
  const db = new Database(path.join(dir, "rustsale.db"));
  db.exec("PRAGMA journal_mode=WAL");
  for (const st of fs.readFileSync(path.join(REPO, "rul-core/db/legacy_schema.sql"), "utf8").split("-- @@")) if (st.trim()) db.exec(st);
  const now = "2026-12-20T00:00:00Z";
  db.exec(`INSERT INTO channel_accounts (channel, provider_account_key, display_name, enabled, connection_status, created_at, updated_at) VALUES ('zalo','za1','Zalo 1',1,'connected','${now}','${now}'),('whatsapp','wa1','WA 1',1,'connected','${now}','${now}')`);
  db.exec(`INSERT INTO contact_suppression_list (channel, phone_or_email, reason, source, created_at) VALUES ('email','a@b.c','x','y','${now}')`);
  return db;
}

type Msg = Record<string, any>;
async function worker(dir: string, fn: (call: (op: string, args?: Msg) => Promise<Msg>) => Promise<void>) {
  const proc = Bun.spawn([BIN, "--data-dir", dir], { stdin: "pipe", stdout: "pipe", stderr: "pipe", env: { PATH: process.env.PATH ?? "", RUSTSALE_TG_API_ID: "4242", RUSTSALE_TG_API_HASH: "0123456789abcdef0123456789abcdef" } });
  const rd = (proc.stdout as ReadableStream<Uint8Array>).getReader();
  let buf = ""; let n = 0;
  const call = async (op: string, args: Msg = {}) => {
    const id = ++n; (proc.stdin as any).write(JSON.stringify({ id, op, args }) + "\n"); (proc.stdin as any).flush();
    for (;;) {
      let i: number;
      while ((i = buf.indexOf("\n")) >= 0) { const l = buf.slice(0, i); buf = buf.slice(i + 1); const m = JSON.parse(l); if (m.id === id) return m; }
      const r = await Promise.race([rd.read(), new Promise<never>((_, rej) => setTimeout(() => rej(new Error("worker timeout")), 30000))]);
      if (r.done) throw new Error("worker exited");
      buf += Buffer.from(r.value).toString("utf8");
    }
  };
  try { await fn(call); } finally { try { (proc.stdin as any).end(); } catch {} await Promise.race([proc.exited, new Promise((r) => setTimeout(r, 5000))]); proc.kill(); }
}

describe("telegram.migrateDb", () => {
  test("legacy schema: backup 0600, CHECK widened only by 'telegram', rows intact, second run no-op", async () => {
    const dir = newDir(); const db = legacyDb(dir);
    const before = schemaSql(db); const c0 = counts(db); const sv0 = (db.query("PRAGMA schema_version").get() as any).schema_version;
    expect(() => db.exec("INSERT INTO channel_accounts (channel, provider_account_key, created_at, updated_at) VALUES ('telegram','t0','x','x')")).toThrow(/CHECK/);
    await worker(dir, async (call) => {
      const r = await call("telegram.migrateDb");
      expect(r.err, JSON.stringify(r)).toBeUndefined();
      expect(r.ok).toEqual({ status: "migrated" });
      const baks = bakFiles(dir); expect(baks.length).toBe(1);
      expect(mode(path.join(dir, baks[0]))).toBe(0o600);
      // the backup is a consistent copy of the old DB
      const bk = new Database(path.join(dir, baks[0]), { readonly: true });
      expect(schemaSql(bk)).toEqual(before); expect(counts(bk)).toEqual(c0); bk.close();
      const bsha = sha(path.join(dir, baks[0]));
      const r2 = await call("telegram.migrateDb");
      expect(r2.ok).toEqual({ status: "already" });
      expect(bakFiles(dir).length).toBe(1); expect(sha(path.join(dir, baks[0]))).toBe(bsha);
    });
    const after = schemaSql(db);
    for (const t of TABLES) {
      expect(after[t]).toContain("'telegram'");
      // only the CHECK list grew: removing the new token gives back the exact old text
      expect(after[t].replace(", 'telegram'", "")).toBe(before[t]);
      expect(after[t].length).toBe(before[t].length + ", 'telegram'".length);
    }
    for (const t of Object.keys(before)) if (!TABLES.includes(t)) expect(after[t]).toBe(before[t]);
    expect(counts(db)).toEqual(c0);
    expect((db.query("PRAGMA schema_version").get() as any).schema_version).toBeGreaterThan(sv0);
    expect((db.query("PRAGMA integrity_check").get() as any).integrity_check).toBe("ok");
    expect((db.query("PRAGMA quick_check").get() as any).quick_check).toBe("ok");
    expect((db.query("SELECT value FROM app_metadata WHERE key='telegram_channel_check_v1'").get() as any).value).toBe("1");
    db.exec("INSERT INTO channel_accounts (channel, provider_account_key, created_at, updated_at) VALUES ('telegram','t1','x','x')");
    db.exec("INSERT INTO contact_suppression_list (channel, phone_or_email, reason, source, created_at) VALUES ('telegram','u','r','s','x')");
    expect(() => db.exec("INSERT INTO channel_accounts (channel, provider_account_key, created_at, updated_at) VALUES ('bogus','b','x','x')")).toThrow(/CHECK/);
    expect(() => db.exec("INSERT INTO channel_accounts (channel, provider_account_key, created_at, updated_at) VALUES ('zalo','za1','x','x')")).toThrow(/UNIQUE/);
    db.close();
  });

  test("no DB file: nothing is created; missing tables: error in Vietnamese, nothing created or backed up", async () => {
    const dir = newDir();
    await worker(dir, async (call) => {
      expect((await call("telegram.migrateDb")).ok).toEqual({ status: "no-db" });
      expect(fs.existsSync(path.join(dir, "rustsale.db"))).toBe(false);
      const e = new Database(path.join(dir, "rustsale.db")); e.exec("CREATE TABLE x (a INTEGER)"); e.close();
      const r = await call("telegram.migrateDb");
      expect(r.err).toBeDefined(); expect(JSON.stringify(r.err)).toMatch(/lược đồ/);
      expect(bakFiles(dir).length).toBe(0);
      const db = new Database(path.join(dir, "rustsale.db"), { readonly: true });
      expect(Object.keys(schemaSql(db))).toEqual(["x"]); db.close();
    });
  });

  test("backup failure stops the migration and leaves the DB untouched", async () => {
    const dir = newDir(); const db = legacyDb(dir);
    const before = schemaSql(db); const c0 = counts(db);
    await worker(dir, async (call) => {
      expect((await call("ping")).ok).toBe("pong");
      fs.chmodSync(dir, 0o500);               // no new files in the data dir -> VACUUM INTO cannot create the backup
      try {
        const r = await call("telegram.migrateDb");
        expect(r.err).toBeDefined(); expect(JSON.stringify(r.err)).toMatch(/sao lưu/);
      } finally { fs.chmodSync(dir, 0o700); }
      expect(bakFiles(dir).length).toBe(0);
    });
    expect(schemaSql(db)).toEqual(before); expect(counts(db)).toEqual(c0);
    db.close();
  });

  test("B1: a DB that is already damaged is refused untouched; a connection the app keeps open stays valid (same inode, later writes survive)", async () => {
    const dir = newDir(); const db = legacyDb(dir);
    db.exec("CREATE TABLE zz(a,b); CREATE INDEX zzi ON zz(a); INSERT INTO zz VALUES (1,10),(2,20),(3,30)");
    db.close();
    // bun:sqlite runs defensive (sqlite_schema is read-only): python's sqlite3 module does the writable_schema edit that corrupts the index
    const py = spawnSync("python3", ["-I", "-c", "import sqlite3,sys; c=sqlite3.connect(sys.argv[1]); c.execute('PRAGMA writable_schema=ON'); c.execute(\"UPDATE sqlite_schema SET sql='CREATE INDEX zzi ON zz(b)' WHERE name='zzi'\"); c.commit(); c.close()", path.join(dir, "rustsale.db")], { encoding: "utf8" });
    expect(py.status, py.stderr).toBe(0);
    const app = new Database(path.join(dir, "rustsale.db"));      // the RSale app: keeps its connection open the whole time
    app.exec("PRAGMA journal_mode=WAL"); app.exec("INSERT INTO zz VALUES (4,40)");
    expect((app.query("PRAGMA integrity_check").get() as any).integrity_check).not.toBe("ok");
    const ino = fs.statSync(path.join(dir, "rustsale.db")).ino; const before = schemaSql(app);
    await worker(dir, async (call) => {
      const r = await call("telegram.migrateDb");
      expect(r.err).toBeDefined(); expect(JSON.stringify(r.err)).toMatch(/toàn vẹn/);
    });
    expect(bakFiles(dir).length).toBe(0);
    expect(fs.statSync(path.join(dir, "rustsale.db")).ino).toBe(ino);
    app.exec("INSERT INTO zz VALUES (5,50)");                         // after the failed migration
    const fresh = new Database(path.join(dir, "rustsale.db"), { readonly: true });
    expect((fresh.query("SELECT COUNT(*) c FROM zz").get() as any).c).toBe(5);   // a new connection sees every write
    expect(schemaSql(fresh)).toEqual(before);
    fresh.close(); app.close();
  });

  test("N1: BEGIN IMMEDIATE busy (another writer holds the lock): error, DB unchanged, no .bak left behind; a retry then succeeds", async () => {
    const dir = newDir(); const db = legacyDb(dir);
    const before = schemaSql(db);
    const holder = new Database(path.join(dir, "rustsale.db"));
    holder.exec("BEGIN IMMEDIATE");
    await worker(dir, async (call) => {
      const r = await call("telegram.migrateDb");
      expect(r.err).toBeDefined();
      expect(bakFiles(dir).length).toBe(0);
      holder.exec("ROLLBACK"); holder.close();
      expect((await call("telegram.migrateDb")).ok).toEqual({ status: "migrated" });
      expect(bakFiles(dir).length).toBe(1);
    });
    expect(schemaSql(db)).not.toEqual(before);
    db.close();
  }, 30000);

  test("N5: telegram.migrateDb accepts empty args object with whitespace and rejects non-empty args", async () => {
    const dir = newDir(); const db = legacyDb(dir);
    const proc = Bun.spawn([BIN, "--data-dir", dir], { stdin: "pipe", stdout: "pipe", stderr: "pipe", env: { PATH: process.env.PATH ?? "", RUSTSALE_TG_API_ID: "4242", RUSTSALE_TG_API_HASH: "0123456789abcdef0123456789abcdef" } });
    const rd = (proc.stdout as ReadableStream<Uint8Array>).getReader();
    let buf = "";
    const sendRaw = async (line: string, id: number) => {
      (proc.stdin as any).write(line + "\n"); (proc.stdin as any).flush();
      for (;;) {
        let i: number;
        while ((i = buf.indexOf("\n")) >= 0) { const l = buf.slice(0, i); buf = buf.slice(i + 1); const m = JSON.parse(l); if (m.id === id) return m; }
        const r = await Promise.race([rd.read(), new Promise<never>((_, rej) => setTimeout(() => rej(new Error("worker timeout")), 15000))]);
        if (r.done) throw new Error("worker exited");
        buf += Buffer.from(r.value).toString("utf8");
      }
    };
    try {
      const rWs = await sendRaw('{"id":1,"op":"telegram.migrateDb","args":{  \t }}', 1);
      expect(rWs.err, JSON.stringify(rWs)).toBeUndefined();
      expect(rWs.ok).toEqual({ status: "migrated" });
      const rWs2 = await sendRaw('{"id":2,"op":"telegram.migrateDb","args":{ }}', 2);
      expect(rWs2.ok).toEqual({ status: "already" });
      const rBad = await sendRaw('{"id":3,"op":"telegram.migrateDb","args":{"extra":1}}', 3);
      expect(rBad.err?.code).toBe(-100);
    } finally {
      try { (proc.stdin as any).end(); } catch {}
      await Promise.race([proc.exited, new Promise((r) => setTimeout(r, 3000))]);
      proc.kill();
      db.close();
    }
  }, 30000);

  // Opt-in only: the real database is never read unless RSALE_REAL_DB names it.
  const realDb = process.env.RSALE_REAL_DB;
  if (realDb && fs.existsSync(realDb)) {
    test("read-only copy of the real DB: integrity ok, row counts equal, telegram row insertable", async () => {
      const dir = newDir();
      const cp = spawnSync("sqlite3", ["-readonly", realDb, `.backup '${path.join(dir, "rustsale.db")}'`], { encoding: "utf8", timeout: 120000 });
      expect(cp.status, cp.stderr).toBe(0);
      const db = new Database(path.join(dir, "rustsale.db"));
      const before = schemaSql(db); const c0 = counts(db);
      expect((db.query("PRAGMA integrity_check").get() as any).integrity_check).toBe("ok");
      let status = "";
      await worker(dir, async (call) => {
        const r = await call("telegram.migrateDb");
        expect(r.err, JSON.stringify(r)).toBeUndefined(); status = r.ok.status;
        expect((await call("telegram.migrateDb")).ok).toEqual({ status: "already" });
      });
      const after = schemaSql(db);
      if (status === "migrated") {
        expect(bakFiles(dir).length).toBe(1); expect(mode(path.join(dir, bakFiles(dir)[0]))).toBe(0o600);
        for (const t of TABLES) if (before[t]) { expect(after[t].replace(", 'telegram'", "")).toBe(before[t]); expect(after[t]).toContain("'telegram'"); }
      }
      expect(counts(db)).toEqual(c0);
      expect((db.query("PRAGMA integrity_check").get() as any).integrity_check).toBe("ok");
      expect((db.query("PRAGMA quick_check").get() as any).quick_check).toBe("ok");
      const beforeTg = (db.query("SELECT COUNT(*) c FROM channel_accounts WHERE channel='telegram'").get() as any).c;
      db.exec("INSERT INTO channel_accounts (channel, provider_account_key, created_at, updated_at) VALUES ('telegram','mig-test','x','x')");
      expect((db.query("SELECT COUNT(*) c FROM channel_accounts WHERE channel='telegram'").get() as any).c).toBe(beforeTg + 1);
      db.close();
    }, 120000);
  }
});
