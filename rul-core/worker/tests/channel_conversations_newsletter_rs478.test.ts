/**
 * RS #478 — migration `channel_conversations.kind` += 'newsletter' (rsale_worker.rul, op_db_open).
 *
 * Real binary E2E (`scripts/v4/build-rul-worker.sh`, or `RUSTSALE_WORKER_BIN`) on temp SQLite DBs under tmpdir — never a
 * real user database. Locks the approved migration contract:
 *   - rebuild in ONE transaction with foreign_keys OFF -> ON, then foreign_key_check + integrity_check;
 *   - ids, every column value, AUTOINCREMENT sequence and every index (also ones not in the repo schema) are kept;
 *   - all 7 child tables still point at `channel_conversations` and still cascade;
 *   - idempotent: the 2nd db.open runs no DDL (PRAGMA schema_version unchanged);
 *   - a failing rebuild rolls back and leaves the old table, rows and FK graph untouched;
 *   - mode "ro" never migrates.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const REPO_ROOT = resolve(import.meta.dir, "..", "..", "..");
const BUILD_SCRIPT = join(REPO_ROOT, "scripts", "v4", "build-rul-worker.sh");
const LEGACY_SCHEMA = join(REPO_ROOT, "rul-core", "db", "legacy_schema.sql");

type Json = Record<string, any>;

class Worker {
  private proc: ReturnType<typeof Bun.spawn>;
  private reader: ReadableStreamDefaultReader<Uint8Array>;
  private buf = "";
  private nextId = 1;
  constructor(exe: string, cwd: string) {
    this.proc = Bun.spawn([exe], { cwd, stdin: "pipe", stdout: "pipe", stderr: "ignore" });
    this.reader = (this.proc.stdout as ReadableStream<Uint8Array>).getReader();
  }
  private async line(): Promise<string> {
    const dec = new TextDecoder();
    for (;;) {
      const i = this.buf.indexOf("\n");
      if (i >= 0) {
        const l = this.buf.slice(0, i);
        this.buf = this.buf.slice(i + 1);
        return l;
      }
      const { value, done } = await this.reader.read();
      if (done) throw new Error("worker closed stdout");
      this.buf += dec.decode(value);
    }
  }
  async rawCall(op: string, args: Json = {}): Promise<Json> {
    const id = this.nextId++;
    (this.proc.stdin as any).write(`${JSON.stringify({ id, op, args })}\n`);
    (this.proc.stdin as any).flush?.();
    const r = JSON.parse(await this.line());
    expect(r.id).toBe(id);
    return r;
  }
  async call(op: string, args: Json = {}): Promise<any> {
    const r = await this.rawCall(op, args);
    if (r.err !== undefined) throw new Error(`${op}: ${JSON.stringify(r.err)}`);
    return r.ok;
  }
  close() {
    try { (this.proc.stdin as any).end(); } catch { /* ignore */ }
    this.proc.kill();
  }
}

let buildDir = "";
let exe = "";
let tmpRoot = "";

beforeAll(async () => {
  tmpRoot = mkdtempSync(join(tmpdir(), "rs478-"));
  if (process.env.RUSTSALE_WORKER_BIN && existsSync(process.env.RUSTSALE_WORKER_BIN)) {
    exe = process.env.RUSTSALE_WORKER_BIN;
    return;
  }
  buildDir = mkdtempSync(join(tmpdir(), "rs478-build-"));
  exe = (await Bun.$`${BUILD_SCRIPT} ${buildDir}`.text()).trim().split("\n").pop()!;
}, 300_000);

afterAll(() => {
  if (tmpRoot) rmSync(tmpRoot, { recursive: true, force: true });
  if (buildDir) rmSync(buildDir, { recursive: true, force: true });
});

const NOW = "2026-12-20T10:00:00.000Z";
const OLD_CHECK = "CHECK (kind IN ('direct', 'group', 'email_thread'))";

/** The repo schema as it was before #478 (3 kinds), applied on a plain connection. */
function createOldDb(path: string): Database {
  const db = new Database(path, { create: true });
  const schema = readFileSync(LEGACY_SCHEMA, "utf8");
  expect(schema).toContain("'newsletter'");
  for (const part of schema.split(/^-- @@.*$/m)) {
    if (part.trim()) db.exec(part.replace("CHECK (kind IN ('direct', 'group', 'email_thread', 'newsletter'))", OLD_CHECK));
  }
  return db;
}

function convSql(db: Database): string {
  return (db.query("SELECT sql FROM sqlite_master WHERE type='table' AND name='channel_conversations'").get() as any).sql;
}

/** Every FK that points at channel_conversations, as "child.from". */
function fkIntoConversations(db: Database): string[] {
  const out: string[] = [];
  for (const t of db.query("SELECT name FROM sqlite_master WHERE type='table'").all() as any[]) {
    for (const f of db.query(`PRAGMA foreign_key_list(${JSON.stringify(t.name)})`).all() as any[]) {
      if (f.table === "channel_conversations") out.push(`${t.name}.${f.from}`);
    }
  }
  return out.sort();
}

/** Populates accounts, conversations with id gaps + a deleted tail (sequence > max id) and every child table. */
function seed(db: Database) {
  db.exec("PRAGMA foreign_keys=ON");
  const acct = (key: string, ch = "whatsapp") =>
    Number(db.run("INSERT INTO channel_accounts (channel, provider_account_key, display_name, created_at, updated_at) VALUES (?, ?, ?, ?, ?)", [ch, key, key, NOW, NOW]).lastInsertRowid);
  const a1 = acct("wa-1");
  const a2 = acct("zl-1", "zalo");
  const conv = (id: number, acc: number, ext: string, kind: string, title: string, pinned = 0) =>
    db.run(
      "INSERT INTO channel_conversations (id, channel_account_id, external_thread_id, kind, title, status, last_message_at, last_synced_at, is_pinned, pinned_at, is_muted, muted_until, is_manual_unread, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      [id, acc, ext, kind, title, NOW, NOW, pinned, pinned ? NOW : null, id % 2, id % 2 ? NOW : null, id % 3 === 0 ? 1 : 0, NOW, NOW],
    );
  conv(3, a1, "8401@s.whatsapp.net", "direct", "Khach A", 1);
  conv(7, a1, "1203@g.us", "group", "Nhom B");
  conv(41, a2, "zl-thread", "direct", "Khach Z");
  conv(900, a2, "mail-1", "email_thread", "Mail");
  // AUTOINCREMENT sequence must survive: create and delete a high id.
  conv(14000, a1, "tmp@g.us", "group", "Tam");
  db.run("DELETE FROM channel_conversations WHERE id = 14000");
  db.exec("CREATE UNIQUE INDEX idx_cc_acc_thread_kind ON channel_conversations(channel_account_id, external_thread_id, kind)"); // live DBs carry it; the repo schema does not
  db.exec("CREATE INDEX idx_rs478_custom ON channel_conversations(status, is_pinned) WHERE is_pinned = 1");

  const ident = Number(db.run("INSERT INTO channel_identities (channel, channel_account_id, identity_namespace, external_id, display_name, created_at, updated_at) VALUES ('whatsapp', ?, 'phone', '8401', 'A', ?, ?)", [a1, NOW, NOW]).lastInsertRowid);
  db.run("INSERT INTO conversation_participants (conversation_id, identity_id) VALUES (3, ?)", [ident]);
  db.run("INSERT INTO messages (conversation_id, direction, provider_message_id, content_type, text_content, ingested_at) VALUES (3, 'inbound', 'm1', 'text', 'hi', ?)", [NOW]);
  db.run("INSERT INTO messages (conversation_id, direction, provider_message_id, content_type, text_content, ingested_at) VALUES (7, 'inbound', 'm2', 'text', 'yo', ?)", [NOW]);
}

function snapshot(db: Database) {
  return {
    rows: db.query("SELECT * FROM channel_conversations ORDER BY id").all(),
    seq: (db.query("SELECT seq FROM sqlite_sequence WHERE name='channel_conversations'").get() as any)?.seq,
    indexes: (db.query("SELECT name, sql FROM sqlite_master WHERE type='index' AND tbl_name='channel_conversations' ORDER BY name").all() as any[]),
    fks: fkIntoConversations(db),
    counts: {
      messages: (db.query("SELECT count(*) c FROM messages").get() as any).c,
      participants: (db.query("SELECT count(*) c FROM conversation_participants").get() as any).c,
    },
    fkCheck: (db.query("SELECT count(*) c FROM pragma_foreign_key_check").get() as any).c,
    integrity: (db.query("PRAGMA integrity_check").all() as any[]).map((r) => r.integrity_check),
  };
}

describe("RS #478: channel_conversations newsletter kind migration", () => {
  test("old DB: kind 'newsletter' allowed, ids/values/sequence/indexes/7 FKs kept, FK+integrity clean, 2nd open is a no-op", async () => {
    const dir = mkdtempSync(join(tmpRoot, "mig-"));
    const dbPath = join(dir, "old.db");
    const pre = createOldDb(dbPath);
    seed(pre);
    expect(convSql(pre)).toContain(OLD_CHECK);
    expect(() => pre.run("INSERT INTO channel_conversations (channel_account_id, external_thread_id, kind, created_at, updated_at) VALUES (1, 'x@newsletter', 'newsletter', 'a', 'b')")).toThrow(/CHECK/);
    const before = snapshot(pre);
    expect(before.fks.length).toBe(7);
    expect(before.seq).toBe(14000);
    expect(before.indexes.map((i) => i.name)).toEqual(["idx_cc_acc_thread_kind", "idx_conversations_last_message", "idx_rs478_custom", "sqlite_autoindex_channel_conversations_1"].sort());
    pre.close();

    const w = new Worker(exe, dir);
    try {
      const h1 = (await w.call("db.open", { path: "old.db", mode: "rw" })).h;
      await w.call("db.close", { h: h1 });

      const db1 = new Database(dbPath);
      db1.exec("PRAGMA foreign_keys=ON");
      expect(convSql(db1)).toContain("'newsletter'");
      const after = snapshot(db1);
      expect(after).toEqual(before); // identical rows (all columns), sequence, indexes, FK graph, counts, 0 violations, integrity ok
      expect(after.fkCheck).toBe(0);
      expect(after.integrity).toEqual(["ok"]);

      // the new kind works, ids continue after the old sequence (no id reuse), the uniqueness is still enforced
      const ins = db1.run("INSERT INTO channel_conversations (channel_account_id, external_thread_id, kind, title, created_at, updated_at) VALUES (1, '1203630@newsletter', 'newsletter', 'Kenh', ?, ?)", [NOW, NOW]);
      expect(Number(ins.lastInsertRowid)).toBe(14001);
      expect(() => db1.run("INSERT INTO channel_conversations (channel_account_id, external_thread_id, kind, created_at, updated_at) VALUES (1, '1203630@newsletter', 'newsletter', ?, ?)", [NOW, NOW])).toThrow(/UNIQUE/);
      expect(() => db1.run("INSERT INTO channel_conversations (channel_account_id, external_thread_id, kind, created_at, updated_at) VALUES (1, 'z', 'bogus', ?, ?)", [NOW, NOW])).toThrow(/CHECK/);
      // children still cascade from the rebuilt parent
      db1.run("DELETE FROM channel_conversations WHERE id = 3");
      expect((db1.query("SELECT count(*) c FROM messages WHERE conversation_id = 3").get() as any).c).toBe(0);
      expect((db1.query("SELECT count(*) c FROM conversation_participants WHERE conversation_id = 3").get() as any).c).toBe(0);
      expect((db1.query("SELECT count(*) c FROM messages WHERE conversation_id = 7").get() as any).c).toBe(1);
      db1.run("DELETE FROM channel_conversations WHERE kind = 'newsletter'");
      const schemaVersion = (db1.query("PRAGMA schema_version").get() as any).schema_version;
      const masterBefore = db1.query("SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY type, name").all();
      db1.close();

      // 2nd open: idempotent, runs no DDL at all
      const h2 = (await w.call("db.open", { path: "old.db", mode: "rw" })).h;
      await w.call("db.close", { h: h2 });
      const db2 = new Database(dbPath, { readonly: true });
      expect((db2.query("PRAGMA schema_version").get() as any).schema_version).toBe(schemaVersion);
      expect(db2.query("SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY type, name").all()).toEqual(masterBefore);
      expect(db2.query("SELECT count(*) c FROM pragma_foreign_key_check").get()).toEqual({ c: 0 });
      db2.close();
    } finally {
      w.close();
    }
  });

  test("fresh DB created by db.open already has the newsletter kind (and a 2nd open changes nothing)", async () => {
    const dir = mkdtempSync(join(tmpRoot, "fresh-"));
    const w = new Worker(exe, dir);
    try {
      const h1 = (await w.call("db.open", { path: "fresh.db", mode: "rw" })).h;
      await w.call("db.close", { h: h1 });
      const db = new Database(join(dir, "fresh.db"), { readonly: true });
      expect(convSql(db)).toContain("'newsletter'");
      expect(fkIntoConversations(db).length).toBe(7);
      const v = (db.query("PRAGMA schema_version").get() as any).schema_version;
      db.close();
      const h2 = (await w.call("db.open", { path: "fresh.db", mode: "rw" })).h;
      await w.call("db.close", { h: h2 });
      const db2 = new Database(join(dir, "fresh.db"), { readonly: true });
      expect((db2.query("PRAGMA schema_version").get() as any).schema_version).toBe(v);
      db2.close();
    } finally {
      w.close();
    }
  });

  test("pre-existing FK violations are not new damage: migration still succeeds and leaves the same orphans", async () => {
    const dir = mkdtempSync(join(tmpRoot, "orphan-"));
    const dbPath = join(dir, "orphan.db");
    const pre = createOldDb(dbPath);
    seed(pre);
    pre.exec("PRAGMA foreign_keys=OFF");
    pre.run("INSERT INTO messages (conversation_id, direction, provider_message_id, content_type, text_content, ingested_at) VALUES (99999, 'inbound', 'orphan', 'text', 'o', ?)", [NOW]);
    expect((pre.query("SELECT count(*) c FROM pragma_foreign_key_check").get() as any).c).toBe(1);
    pre.close();
    const w = new Worker(exe, dir);
    try {
      await w.call("db.close", { h: (await w.call("db.open", { path: "orphan.db", mode: "rw" })).h });
    } finally {
      w.close();
    }
    const db = new Database(dbPath, { readonly: true });
    expect(convSql(db)).toContain("'newsletter'");
    expect((db.query("SELECT count(*) c FROM pragma_foreign_key_check").get() as any).c).toBe(1);
    expect((db.query("SELECT count(*) c FROM channel_conversations").get() as any).c).toBe(4);
    db.close();
  });

  test("a failing rebuild rolls back completely: old CHECK, rows, sequence, indexes and FK graph untouched, db.open reports the error", async () => {
    const dir = mkdtempSync(join(tmpRoot, "fail-"));
    const dbPath = join(dir, "fail.db");
    const pre = createOldDb(dbPath);
    seed(pre);
    // A view over the table makes DROP + RENAME fail ("error in view ...") -> exercises the rollback path.
    pre.exec("CREATE VIEW v_rs478_probe AS SELECT id, kind FROM channel_conversations");
    const before = snapshot(pre);
    const sqlBefore = convSql(pre);
    pre.close();
    const w = new Worker(exe, dir);
    try {
      const r = await w.rawCall("db.open", { path: "fail.db", mode: "rw" });
      expect(r.err).toBeDefined();
      expect(JSON.stringify(r.err)).toContain("Database query error");
    } finally {
      w.close();
    }
    const db = new Database(dbPath, { readonly: true });
    expect(convSql(db)).toBe(sqlBefore);
    expect(convSql(db)).not.toContain("'newsletter'");
    expect(snapshot(db)).toEqual(before);
    expect(db.query("SELECT name FROM sqlite_master WHERE name = 'channel_conversations_rs478'").all()).toEqual([]);
    db.close();
  });

  test("mode ro never migrates", async () => {
    const dir = mkdtempSync(join(tmpRoot, "ro-"));
    const dbPath = join(dir, "ro.db");
    const pre = createOldDb(dbPath);
    seed(pre);
    pre.close();
    const w = new Worker(exe, dir);
    try {
      await w.call("db.close", { h: (await w.call("db.open", { path: "ro.db", mode: "ro" })).h });
    } finally {
      w.close();
    }
    const db = new Database(dbPath, { readonly: true });
    expect(convSql(db)).toContain(OLD_CHECK);
    db.close();
  });
});
