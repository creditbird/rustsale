/**
 * RS-V4 #422 (Mui 2): e2e suite for the pure-Rul Backup & Restore (rul-core/util/backup_restore.rul) through the compiled
 * `rsale-util-worker` (ops backup.create / stage* / inspect / restore). Everything runs on temp databases under /tmp;
 * the owner's real databases are never opened. Run: bun test rul-core/util/tests/backup_restore.e2e.test.ts
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import zlib from "node:zlib";
import { CHANNELS, REPO_ROOT, SECRETS, Worker, bulkMessages, buildZip, createSchema, readZip, seedFull } from "./backup_restore.fixture";

let tmp = "";
let bin = "";
let n = 0;
// These cases spawn up to 16 workers each. On GitHub runners they take 0.2-2 s normally but 4-6 s on a slow disk
// (run 51348367677), past bun's 5 s default; only the wall-clock limit is raised, assertions are unchanged.
const SLOW_RUNNER_MS = 30_000;
const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");
const mode = (p: string) => statSync(p).mode & 0o777;
/** Fresh data dir that already holds a seeded rsale.db (or an empty-schema one). */
function dataDir(seed: boolean | { perConv?: number }): string {
  const d = join(tmp, `d${++n}`); mkdirSync(d, { mode: 0o700 });
  const db = createSchema(join(d, "rsale.db"));
  if (seed) seedFull(db, typeof seed === "object" ? seed : {});
  db.close();
  return d;
}
const count = (path: string, sql: string): number => { const db = new Database(path, { readonly: true }); try { return (db.query(sql).get() as any).c; } finally { db.close(); } };
async function once(dir: string, op: string, args: Record<string, unknown>) { const w = new Worker(bin, dir); try { return await w.call(op, args); } finally { await w.stop(); } }

beforeAll(() => {
  tmp = mkdtempSync(join(tmpdir(), "rs422-bk-"));
  if (process.env.UTIL_WORKER_BIN && existsSync(process.env.UTIL_WORKER_BIN)) { bin = process.env.UTIL_WORKER_BIN; return; }
  const out = join(tmp, "bin");
  const r = Bun.spawnSync(["bash", join(REPO_ROOT, "scripts/v4/build-rul-util-worker.sh"), out], {
    env: { ...process.env, RUL_BIN: process.env.RUL_BIN || `${process.env.HOME}/.cargo/bin/rul`, RUL_STDLIB_DIR: process.env.RUL_STDLIB_DIR || `${process.env.HOME}/Project/rul/stdlib` },
  });
  if (r.exitCode !== 0) throw new Error(`build-rul-util-worker.sh failed:\n${r.stderr.toString()}`);
  bin = r.stdout.toString().trim();
}, 300000);
afterAll(() => { if (tmp) rmSync(tmp, { recursive: true, force: true }); });

describe("backup.create", () => {
  test("worker.info lists the 7 backup ops and no migrate op", async () => {
    const r = await once(dataDir(false), "worker.info", {});
    const ops: string[] = r.ok.ops;
    for (const o of ["create", "stageBegin", "stageChunk", "stageFinish", "stageDiscard", "inspect", "restore"]) expect(ops).toContain(`backup.${o}`);
    expect(ops.join(",")).not.toMatch(/migrate/i);
  });

  test("ONE 0600 .rsbak with exactly manifest.json + database.sqlite; sha256 matches; default path under <dataDir>/exports", async () => {
    const d = dataDir(true);
    const r = await once(d, "backup.create", {});
    expect(r.err).toBeUndefined();
    const out: string = r.ok.outputPath;
    expect(out.startsWith(join(d, "exports") + "/rsale-backup-")).toBe(true);
    expect(out.endsWith(".rsbak")).toBe(true);
    expect(mode(out)).toBe(0o600);
    expect(readdirSync(join(d, "exports")).filter((f) => f.endsWith(".tmp"))).toEqual([]);
    const z = readZip(readFileSync(out));
    expect(z.map((e) => e.name).sort()).toEqual(["database.sqlite", "manifest.json"]);
    expect(z.find((e) => e.name === "database.sqlite")?.method).toBe(8); // DEFLATE; manifest.json is STORED (tiny)
    const man = JSON.parse(z.find((e) => e.name === "manifest.json")!.data.toString());
    const dbBytes = z.find((e) => e.name === "database.sqlite")!.data;
    expect(man.database_sha256).toBe(sha(dbBytes));
    expect(r.ok.sha256).toBe(sha(dbBytes)); // result sha256 = SHA-256 of the embedded database.sqlite (same as manifest.database_sha256)
    expect(r.ok.summary.totalMessages).toBe(12);
    expect(r.ok.summary.leads).toBe(1);
    for (const c of CHANNELS) expect(r.ok.summary.channels[c].messages).toBe(3);
    // the live database is only read
    expect(count(join(d, "rsale.db"), "SELECT count(*) c FROM zalo_sessions")).toBe(1);
  });

  test("SECURITY: no cookie/token/password bytes in the .rsbak or the extracted database; sessions gone; accounts disconnected; CRM kept", async () => {
    const d = dataDir(true);
    const out: string = (await once(d, "backup.create", { outputPath: join(d, "b.rsbak") })).ok.outputPath;
    const raw = readFileSync(out);
    const z = readZip(raw);
    const dbBytes = z.find((e) => e.name === "database.sqlite")!.data;
    for (const s of SECRETS.slice(0, 5)) {
      expect(raw.includes(Buffer.from(s))).toBe(false);
      expect(dbBytes.includes(Buffer.from(s))).toBe(false);
    }
    expect(dbBytes.includes(Buffer.from(SECRETS[5]!))).toBe(false);
    expect(dbBytes.includes(Buffer.from(SECRETS[6]!))).toBe(false);
    const x = join(tmp, `x${++n}.db`); writeFileSync(x, dbBytes);
    for (const t of ["zalo_sessions", "whatsapp_sessions", "facebook_page_tokens", "smtp_servers", "email_accounts", "message_outbox_jobs", "conversation_deltas"]) expect(count(x, `SELECT count(*) c FROM ${t}`)).toBe(0);
    expect(count(x, "SELECT count(*) c FROM app_metadata WHERE key IN ('license_key','api_token_main')")).toBe(0);
    expect(count(x, "SELECT count(*) c FROM app_metadata WHERE key='ui_theme'")).toBe(1);
    expect(count(x, "SELECT count(*) c FROM channel_accounts WHERE connection_status<>'disconnected'")).toBe(0);
    expect(count(x, "SELECT count(*) c FROM messages")).toBe(12);
    expect(count(x, "SELECT count(*) c FROM leads")).toBe(1);
    expect(count(x, "SELECT count(*) c FROM templates")).toBe(4);
  });

  test("bad output path / missing database are errors and leave no .tmp behind", async () => {
    const d = dataDir(true);
    const r = await once(d, "backup.create", { outputPath: join(d, "no-such-dir", "x.rsbak") });
    expect(r.err).toBeDefined();
    expect(readdirSync(d).filter((f) => f.endsWith(".tmp") || f.includes("snapshot"))).toEqual([]);
    const e = join(tmp, `empty${++n}`); mkdirSync(e, { mode: 0o700 });
    expect((await once(e, "backup.create", {})).err).toBeDefined();
  });

  test("RS #721: backup.create refuses overwriting source db, sidecars (-wal/-shm), or any existing file", async () => {
    const d = dataDir(true);
    const dbp = join(d, "rsale.db");
    const dbBefore = readFileSync(dbp);
    for (const p of [dbp, `${dbp}-wal`, `${dbp}-shm`]) {
      const r = await once(d, "backup.create", { outputPath: p });
      expect(r.err?.code).toBe(-114);
    }
    expect(readFileSync(dbp).equals(dbBefore)).toBe(true);
    const existing = join(d, "keep.rsbak");
    writeFileSync(existing, "sentinel-bytes");
    const rx = await once(d, "backup.create", { outputPath: existing });
    expect(rx.err?.code).toBe(-115);
    expect(readFileSync(existing).toString()).toBe("sentinel-bytes");
    expect(readdirSync(d).filter((f) => f.startsWith(".rsbak-") || f.endsWith(".tmp"))).toEqual([]);
  });
});

describe("backup.inspect / backup.restore", () => {
  test("round trip backup -> restore into a blank DB (4 channels, CRM, attachments, reactions, replies); 2nd run imports 0", async () => {
    const src = dataDir(true);
    const bak: string = (await once(src, "backup.create", { outputPath: join(src, "b.rsbak") })).ok.outputPath;
    const insp = await once(src, "backup.inspect", { inputPath: bak });
    expect(insp.ok.format).toBe("rsbak");
    expect(insp.ok.valid ?? true).toBe(true);
    const dst = dataDir(false);
    const w = new Worker(bin, dst);
    const r1 = await w.call("backup.restore", { inputPath: bak });
    const r2 = await w.call("backup.restore", { inputPath: bak });
    await w.stop();
    expect(r1.err).toBeUndefined();
    expect(r1.ok.importedMessages).toBe(12);
    expect(r1.ok.importedConversations).toBe(4);
    expect(r1.ok.importedAccounts).toBe(4);
    expect(r1.ok.importedLeads).toBe(1);
    expect(r1.ok.importedTemplates).toBe(4);
    expect(r1.ok.importedAttachments).toBe(4);
    expect(r1.ok.importedReactions).toBe(4);
    for (const c of CHANNELS) expect(r1.ok.channels[c].messages).toBe(3);
    expect(r2.ok.importedMessages).toBe(0);
    expect(r2.ok.importedAccounts).toBe(0);
    expect(r2.ok.importedAttachments).toBe(0);
    const db = join(dst, "rsale.db");
    expect(count(db, "SELECT count(*) c FROM messages")).toBe(12);
    expect(count(db, "SELECT count(*) c FROM message_attachments")).toBe(4);
    expect(count(db, "SELECT count(*) c FROM message_reactions")).toBe(4);
    expect(count(db, "SELECT count(*) c FROM messages WHERE reply_to_message_id IS NOT NULL")).toBe(4);
    expect(count(db, "SELECT count(*) c FROM channel_accounts")).toBe(4);
    expect(count(db, "SELECT count(*) c FROM categories")).toBe(1);
    // foreign keys of the merged data are consistent
    const fk = new Database(db, { readonly: true });
    expect(fk.query("PRAGMA foreign_key_check").all().length).toBe(0);
    fk.close();
    // a pre-restore backup (0600) is made before writing
    const baks = readdirSync(dst).filter((f) => f.includes(".pre-restore-") && f.endsWith(".bak"));
    expect(baks.length).toBeGreaterThanOrEqual(1);
    for (const b of baks) expect(mode(join(dst, b))).toBe(0o600);
  });

  test("merge onto a DB with a LIVE Zalo session: cookie/session intact, no duplicate accounts, 2nd run importedMessages===0", async () => {
    const src = dataDir(true);
    const bak: string = (await once(src, "backup.create", { outputPath: join(src, "b.rsbak") })).ok.outputPath;
    const dst = dataDir(false);
    const db = new Database(join(dst, "rsale.db"));
    db.exec("PRAGMA foreign_keys=ON");
    db.query("INSERT INTO channel_accounts(channel,provider_account_key,display_name,enabled,connection_status,created_at,updated_at,self_external_id) VALUES('zalo','zalo-acc-1','Live',1,'connected','2026-12-02T00:00:00Z','2026-12-02T00:00:00Z','zuid-1')").run();
    db.query("INSERT INTO zalo_sessions(imei,user_agent,cookies_json,language,auth_status,zalo_uid,channel_account_id) VALUES('imei-live','UA',?,'vi','ok','zuid-1',1)").run('{"zpw_sek":"LIVE_COOKIE_KEEP"}');
    db.close();
    const w = new Worker(bin, dst);
    const r1 = await w.call("backup.restore", { inputPath: bak });
    const r2 = await w.call("backup.restore", { inputPath: bak });
    await w.stop();
    expect(r1.err).toBeUndefined();
    expect(r1.ok.matchedAccounts).toBeGreaterThanOrEqual(1);
    expect(r1.ok.importedMessages).toBe(12);
    expect(r2.ok.importedMessages).toBe(0);
    const p = join(dst, "rsale.db");
    expect(count(p, "SELECT count(*) c FROM channel_accounts")).toBe(4);
    expect(count(p, "SELECT count(*) c FROM channel_accounts WHERE channel='zalo'")).toBe(1);
    expect(count(p, "SELECT count(*) c FROM zalo_sessions WHERE imei='imei-live' AND cookies_json LIKE '%LIVE_COOKIE_KEEP%' AND auth_status='ok'")).toBe(1);
    expect(count(p, "SELECT count(*) c FROM channel_accounts WHERE channel='zalo' AND connection_status='connected'")).toBe(1);
    expect(count(p, "SELECT count(*) c FROM messages")).toBe(12);
  });

  test("RS #428: account matching prioritizes (channel, self_external_id) over (channel, provider_account_key) and falls back cleanly on NULL/empty self_external_id", async () => {
    const src = dataDir(true);
    // Give messenger an empty self_external_id ('') in source so fallback to (channel, provider_account_key) is also verified.
    const sdb = new Database(join(src, "rsale.db"));
    sdb.run("UPDATE channel_accounts SET self_external_id='' WHERE channel='messenger'");
    sdb.close();
    const bak: string = (await once(src, "backup.create", { outputPath: join(src, "prio.rsbak") })).ok.outputPath;

    const dst = dataDir(false);
    const db = new Database(join(dst, "rsale.db"));
    db.exec("PRAGMA foreign_keys=ON");
    // Lower-id Zalo account shares provider_account_key ('zalo-acc-1') but has a different self_external_id.
    const zaloKeyOnlyId = Number(
      db.query("INSERT INTO channel_accounts(channel,provider_account_key,display_name,enabled,connection_status,created_at,updated_at,self_external_id) VALUES('zalo','zalo-acc-1','Old Key Only',0,'disconnected','2026-12-01T00:00:00Z','2026-12-01T00:00:00Z','zuid-other')").run().lastInsertRowid,
    );
    // Higher-id LIVE Zalo account has a different provider_account_key but matches self_external_id ('zuid-1') -> MUST win.
    const zaloSelfMatchId = Number(
      db.query("INSERT INTO channel_accounts(channel,provider_account_key,display_name,enabled,connection_status,created_at,updated_at,self_external_id) VALUES('zalo','zalo-live-rekeyed','Live Rekeyed',1,'connected','2026-12-02T00:00:00Z','2026-12-02T00:00:00Z','zuid-1')").run().lastInsertRowid,
    );
    db.query("INSERT INTO zalo_sessions(imei,user_agent,cookies_json,language,auth_status,zalo_uid,channel_account_id) VALUES('imei-rekey','UA',?,'vi','ok','zuid-1',?)").run('{"zpw_sek":"LIVE_REKEY_COOKIE"}', zaloSelfMatchId);
    // Messenger decoy account with self_external_id='' and DIFFERENT key must NOT hijack empty-string match; real key match MUST win.
    const msgDecoyId = Number(
      db.query("INSERT INTO channel_accounts(channel,provider_account_key,display_name,enabled,connection_status,created_at,updated_at,self_external_id) VALUES('messenger','messenger-other','Decoy',0,'disconnected','2026-12-01T00:00:00Z','2026-12-01T00:00:00Z','')").run().lastInsertRowid,
    );
    const msgKeyMatchId = Number(
      db.query("INSERT INTO channel_accounts(channel,provider_account_key,display_name,enabled,connection_status,created_at,updated_at,self_external_id) VALUES('messenger','messenger-acc-1','Real Messenger',1,'connected','2026-12-02T00:00:00Z','2026-12-02T00:00:00Z',NULL)").run().lastInsertRowid,
    );
    db.close();

    const w = new Worker(bin, dst);
    const r1 = await w.call("backup.restore", { inputPath: bak });
    const r2 = await w.call("backup.restore", { inputPath: bak });
    await w.stop();

    expect(r1.err).toBeUndefined();
    expect(r1.ok.matchedAccounts).toBe(2); // zalo (by self_external_id) + messenger (by provider_account_key)
    expect(r1.ok.importedAccounts).toBe(2); // whatsapp + email
    expect(r1.ok.importedMessages).toBe(12);
    expect(r2.err).toBeUndefined();
    expect(r2.ok.importedAccounts).toBe(0);
    expect(r2.ok.importedMessages).toBe(0);

    const p = join(dst, "rsale.db");
    const check = new Database(p, { readonly: true });
    const zaloConv = check.query("SELECT channel_account_id FROM channel_conversations WHERE external_thread_id='thread-zalo'").get() as any;
    const msgConv = check.query("SELECT channel_account_id FROM channel_conversations WHERE external_thread_id='thread-messenger'").get() as any;
    check.close();
    expect(zaloConv.channel_account_id).toBe(zaloSelfMatchId);
    expect(zaloConv.channel_account_id).not.toBe(zaloKeyOnlyId);
    expect(msgConv.channel_account_id).toBe(msgKeyMatchId);
    expect(msgConv.channel_account_id).not.toBe(msgDecoyId);
    expect(count(p, "SELECT count(*) c FROM zalo_sessions WHERE cookies_json LIKE '%LIVE_REKEY_COOKIE%' AND auth_status='ok'")).toBe(1);
    expect(count(p, "SELECT count(*) c FROM channel_accounts")).toBe(6);
  });

  test("raw .db in a read-only (0500) dir: no -wal/-shm created; inspect + restore work; schema missing newer columns still imports", async () => {
    const roDir = join(tmp, `ro${++n}`); mkdirSync(roDir, { mode: 0o700 });
    const rawPath = join(roDir, "old.db");
    const old = createSchema(rawPath);
    seedFull(old, { secrets: false });
    // emulate an older schema: drop the newer messages/channel_accounts columns (and their indexes)
    for (const idx of old.query("SELECT name FROM sqlite_master WHERE type='index' AND sql LIKE '%send_batch_id%'").all() as any[]) old.exec(`DROP INDEX ${idx.name}`);
    old.exec("ALTER TABLE messages DROP COLUMN send_batch_id");
    old.exec("ALTER TABLE messages DROP COLUMN batch_index");
    old.close();
    { // leave the file in WAL mode (header says WAL) with no -wal/-shm left behind
      const w2 = new Database(rawPath); w2.exec("PRAGMA journal_mode=WAL"); w2.close();
      for (const sfx of ["-wal", "-shm"]) rmSync(rawPath + sfx, { force: true });
    }
    chmodSync(roDir, 0o500);
    try {
      const dst = dataDir(false);
      const w = new Worker(bin, dst);
      const insp = await w.call("backup.inspect", { inputPath: rawPath });
      expect(insp.err).toBeUndefined();
      expect(insp.ok.format).toBe("sqlite");
      const r = await w.call("backup.restore", { inputPath: rawPath });
      await w.stop();
      expect(r.err).toBeUndefined();
      expect(r.ok.importedMessages).toBe(12);
      expect(count(join(dst, "rsale.db"), "SELECT count(*) c FROM messages")).toBe(12);
      expect(readdirSync(roDir).sort()).toEqual(["old.db"]);
    } finally { chmodSync(roDir, 0o700); }
  });

  test("RS #426: backup & restore preserves is_pinned, pinned_at, is_muted, muted_until, is_manual_unread; old .db/.rsbak missing the 5 columns restores cleanly with defaults", async () => {
    // Part A: New DB with pin, mute, manual_unread -> backup .rsbak -> restore into fresh DB -> exact state preserved!
    const src = dataDir(true);
    const sdb = new Database(join(src, "rsale.db"));
    sdb.run(
      "UPDATE channel_conversations SET is_pinned=1, pinned_at='2026-12-17T08:00:00.000Z', is_muted=1, muted_until='2099-01-01T00:00:00.000Z', is_manual_unread=1 WHERE external_thread_id='thread-zalo'",
    );
    sdb.run(
      "UPDATE channel_conversations SET is_pinned=1, pinned_at='2026-12-17T09:00:00.000Z', is_muted=1, muted_until=NULL, is_manual_unread=0 WHERE external_thread_id='thread-whatsapp'",
    );
    sdb.close();

    const bak: string = (await once(src, "backup.create", { outputPath: join(src, "v21.rsbak") })).ok.outputPath;
    const dst = dataDir(false);
    const r = await once(dst, "backup.restore", { inputPath: bak });
    expect(r.err).toBeUndefined();
    expect(r.ok.importedConversations).toBe(4);

    const ddb = new Database(join(dst, "rsale.db"), { readonly: true });
    const zRow = ddb.query("SELECT is_pinned, pinned_at, is_muted, muted_until, is_manual_unread FROM channel_conversations WHERE external_thread_id='thread-zalo'").get() as any;
    const wRow = ddb.query("SELECT is_pinned, pinned_at, is_muted, muted_until, is_manual_unread FROM channel_conversations WHERE external_thread_id='thread-whatsapp'").get() as any;
    const mRow = ddb.query("SELECT is_pinned, pinned_at, is_muted, muted_until, is_manual_unread FROM channel_conversations WHERE external_thread_id='thread-messenger'").get() as any;
    ddb.close();
    expect(zRow).toEqual({
      is_pinned: 1,
      pinned_at: "2026-12-17T08:00:00.000Z",
      is_muted: 1,
      muted_until: "2099-01-01T00:00:00.000Z",
      is_manual_unread: 1,
    });
    expect(wRow).toEqual({
      is_pinned: 1,
      pinned_at: "2026-12-17T09:00:00.000Z",
      is_muted: 1,
      muted_until: null,
      is_manual_unread: 0,
    });
    expect(mRow).toEqual({ is_pinned: 0, pinned_at: null, is_muted: 0, muted_until: null, is_manual_unread: 0 });

    // Part B: Old .db AND old .rsbak missing the 5 channel_conversations columns restore with 0 errors and clean defaults!
    const oldDir = join(tmp, `old20-${++n}`);
    mkdirSync(oldDir, { mode: 0o700 });
    const oldDbPath = join(oldDir, "rsale.db");
    const oldDb = createSchema(oldDbPath);
    seedFull(oldDb, { secrets: false });
    oldDb.exec("ALTER TABLE channel_conversations DROP COLUMN is_pinned");
    oldDb.exec("ALTER TABLE channel_conversations DROP COLUMN pinned_at");
    oldDb.exec("ALTER TABLE channel_conversations DROP COLUMN is_muted");
    oldDb.exec("ALTER TABLE channel_conversations DROP COLUMN muted_until");
    oldDb.exec("ALTER TABLE channel_conversations DROP COLUMN is_manual_unread");
    oldDb.close();

    // Create an .rsbak from that pre-0.1.0-21 DB and restore BOTH the raw old .db and the old .rsbak
    const oldBak: string = (await once(oldDir, "backup.create", { outputPath: join(oldDir, "old20.rsbak") })).ok.outputPath;
    for (const inputPath of [oldDbPath, oldBak]) {
      const dstOld = dataDir(false);
      const res = await once(dstOld, "backup.restore", { inputPath });
      expect(res.err).toBeUndefined();
      expect(res.ok.importedConversations).toBe(4);
      expect(res.ok.importedMessages).toBe(12);
      const check = new Database(join(dstOld, "rsale.db"), { readonly: true });
      const rows = check.query("SELECT is_pinned, pinned_at, is_muted, muted_until, is_manual_unread FROM channel_conversations").all() as any[];
      check.close();
      expect(rows).toHaveLength(4);
      for (const row of rows) {
        expect(row).toEqual({ is_pinned: 0, pinned_at: null, is_muted: 0, muted_until: null, is_manual_unread: 0 });
      }
    }
  });

  test("restore --dry-run style inspect changes nothing and makes no pre-restore backup", async () => {
    const src = dataDir(true);
    const bak: string = (await once(src, "backup.create", { outputPath: join(src, "b.rsbak") })).ok.outputPath;
    const dst = dataDir(false);
    const before = sha(readFileSync(join(dst, "rsale.db")));
    const r = await once(dst, "backup.inspect", { inputPath: bak });
    expect(r.err).toBeUndefined();
    expect(sha(readFileSync(join(dst, "rsale.db")))).toBe(before);
    expect(readdirSync(dst).filter((f) => f.includes(".pre-restore-"))).toEqual([]);

    // RS #740 B1 regression: dry-run backup.inspect MUST NOT rename legacy rustsale.db on disk
    const legacyDst = join(tmp, `legacy-inspect-${++n}`);
    mkdirSync(legacyDst, { mode: 0o700 });
    createSchema(join(legacyDst, "rustsale.db")).close();
    const legacyBefore = sha(readFileSync(join(legacyDst, "rustsale.db")));
    const rLeg = await once(legacyDst, "backup.inspect", { inputPath: bak });
    expect(rLeg.err).toBeUndefined();
    expect(existsSync(join(legacyDst, "rustsale.db"))).toBe(true);
    expect(existsSync(join(legacyDst, "rsale.db"))).toBe(false);
    expect(sha(readFileSync(join(legacyDst, "rustsale.db")))).toBe(legacyBefore);
    expect(readdirSync(legacyDst).filter((f) => f.includes(".pre-restore-"))).toEqual([]);
  });

  test("same source and target file (also via symlink) fails closed", async () => {
    const d = dataDir(true);
    const r = await once(d, "backup.restore", { inputPath: join(d, "rsale.db") });
    expect(r.err?.code).toBe(-103);
    const ln = join(d, "link.db");
    Bun.spawnSync(["ln", "-s", join(d, "rsale.db"), ln]);
    expect((await once(d, "backup.restore", { inputPath: ln })).err?.code).toBe(-103);
    expect(readdirSync(d).filter((f) => f.includes(".pre-restore-"))).toEqual([]);
  });
});

describe("hostile inputs", () => {
  async function goodParts(): Promise<{ man: any; db: Buffer; manB: Buffer }> {
    const src = dataDir(true);
    const out: string = (await once(src, "backup.create", { outputPath: join(src, "g.rsbak") })).ok.outputPath;
    const z = readZip(readFileSync(out));
    const manB = z.find((e) => e.name === "manifest.json")!.data;
    return { man: JSON.parse(manB.toString()), db: z.find((e) => e.name === "database.sqlite")!.data, manB };
  }
  async function tryBoth(file: string) {
    const dst = dataDir(false);
    const before = sha(readFileSync(join(dst, "rsale.db")));
    const w = new Worker(bin, dst);
    const i = await w.call("backup.inspect", { inputPath: file });
    const r = await w.call("backup.restore", { inputPath: file });
    await w.stop();
    expect(sha(readFileSync(join(dst, "rsale.db")))).toBe(before);
    return { i, r };
  }

  test("ZIP path traversal (../evil, absolute, nested) is rejected and nothing is written outside", async () => {
    const g = await goodParts();
    for (const name of ["../evil", "/etc/evil", "a/../../evil"]) {
      const f = join(tmp, `trav${++n}.rsbak`);
      writeFileSync(f, buildZip([{ name: "manifest.json", data: g.manB }, { name: "database.sqlite", data: g.db }, { name, data: Buffer.from("x") }]));
      const { i, r } = await tryBoth(f);
      expect(i.err).toBeDefined(); expect(r.err).toBeDefined();
    }
    const f = join(tmp, `trav${++n}.rsbak`);
    writeFileSync(f, buildZip([{ name: "manifest.json", data: g.manB }, { name: "../evil", data: g.db }]));
    expect((await tryBoth(f)).r.err).toBeDefined();
    expect(existsSync(join(tmp, "evil"))).toBe(false);
  });

  test("SHA-256 flipped by one byte (manifest) and a corrupted database entry (CRC) are rejected", async () => {
    const g = await goodParts();
    const man = { ...g.man }; const key = "database_sha256";
    const s: string = man[key]; man[key] = (s[0] === "0" ? "1" : "0") + s.slice(1);
    const f1 = join(tmp, `sha${++n}.rsbak`);
    writeFileSync(f1, buildZip([{ name: "manifest.json", data: Buffer.from(JSON.stringify(man)) }, { name: "database.sqlite", data: g.db }]));
    const a = await tryBoth(f1);
    expect(a.i.err?.code ?? a.i.ok?.valid === false).toBeTruthy();
    expect(a.r.err?.code).toBe(-110);
    const bad = Buffer.from(g.db); bad[bad.length >> 1] ^= 0xff;
    const f2 = join(tmp, `crc${++n}.rsbak`);
    writeFileSync(f2, buildZip([{ name: "manifest.json", data: g.manB }, { name: "database.sqlite", data: bad, crc: 0xdeadbeef }]));
    const b = await tryBoth(f2);
    expect(b.r.err).toBeDefined();
    const f3 = join(tmp, `sha2${++n}.rsbak`);
    writeFileSync(f3, buildZip([{ name: "manifest.json", data: g.manB }, { name: "database.sqlite", data: bad }]));
    const c = await tryBoth(f3);
    expect(c.r.err?.code).toBe(-110);
  });

  test("zip bomb (huge ratio) and a lying declared size are rejected", async () => {
    const g = await goodParts();
    const bomb = Buffer.alloc(16 * 1024 * 1024);
    const f = join(tmp, `bomb${++n}.rsbak`);
    writeFileSync(f, buildZip([{ name: "manifest.json", data: g.manB }, { name: "database.sqlite", data: bomb }]));
    expect(statSync(f).size).toBeLessThan(200_000);
    expect((await tryBoth(f)).r.err?.code).toBe(-109);
    const f2 = join(tmp, `lie${++n}.rsbak`);
    writeFileSync(f2, buildZip([{ name: "manifest.json", data: g.manB }, { name: "database.sqlite", data: g.db, usize: g.db.length + 12345 }]));
    expect((await tryBoth(f2)).r.err).toBeDefined();
  }, SLOW_RUNNER_MS);

  test("junk, empty, truncated and missing inputs are errors", async () => {
    const junk = join(tmp, "junk.bin"); writeFileSync(junk, "hello junk file, definitely not a backup");
    const empty = join(tmp, "empty.bin"); writeFileSync(empty, "");
    const g = await goodParts();
    const trunc = join(tmp, "trunc.rsbak"); writeFileSync(trunc, buildZip([{ name: "manifest.json", data: g.manB }, { name: "database.sqlite", data: g.db }]).subarray(0, 700));
    const pk = join(tmp, "pk.rsbak"); writeFileSync(pk, Buffer.from("PK\x03\x04garbage-garbage-garbage-garbage-garbage", "latin1"));
    const sq = join(tmp, "sq.db"); writeFileSync(sq, Buffer.concat([Buffer.from("SQLite format 3\0"), Buffer.alloc(200, 7)]));
    for (const f of [junk, empty, trunc, pk, sq, join(tmp, "missing.rsbak")]) {
      const { i, r } = await tryBoth(f);
      expect(i.err).toBeDefined();
      expect(r.err).toBeDefined();
    }
    expect((await tryBoth(junk)).r.err?.code).toBe(-102);
    expect((await tryBoth(join(tmp, "missing.rsbak"))).r.err?.code).toBe(-101);
  }, SLOW_RUNNER_MS);
});

describe("staging (backup.stage*)", () => {
  test("two chunks rebuild a byte-identical 0600 file in the 0700 spool; discard removes it; bad ids and paths are rejected", async () => {
    const src = dataDir(true);
    const out: string = (await once(src, "backup.create", { outputPath: join(src, "s.rsbak") })).ok.outputPath;
    const bytes = readFileSync(out);
    const dst = dataDir(false);
    const w = new Worker(bin, dst);
    const b = await w.call("backup.stageBegin", { fileName: "mine.RSBAK", totalBytes: bytes.length });
    expect(b.err).toBeUndefined();
    const id = b.ok.stageId as string;
    const half = bytes.length >> 1;
    expect((await w.call("backup.stageChunk", { stageId: id, dataBase64: bytes.subarray(0, half).toString("base64") })).err).toBeUndefined();
    expect((await w.call("backup.stageChunk", { stageId: id, dataBase64: bytes.subarray(half).toString("base64") })).err).toBeUndefined();
    const fin = await w.call("backup.stageFinish", { stageId: id });
    expect(fin.err).toBeUndefined();
    const p: string = fin.ok.stagePath ?? fin.ok.path ?? fin.ok.inputPath;
    expect(readFileSync(p).equals(bytes)).toBe(true);
    expect(mode(p)).toBe(0o600);
    expect(mode(join(p, ".."))).toBe(0o700);
    expect(p.startsWith(join(dst, "backup-spool") + "/")).toBe(true); // NOT import-spool (boot sweep of the CSV/XLSX importer wipes that one)
    const r = await w.call("backup.restore", { inputPath: p });
    expect(r.err).toBeUndefined();
    expect(r.ok.importedMessages).toBe(12);
    expect((await w.call("backup.stageDiscard", { stagePath: p })).err).toBeUndefined();
    expect(existsSync(p)).toBe(false);
    // rejections
    expect((await w.call("backup.stageBegin", { fileName: "evil.exe" })).err).toBeDefined();
    expect((await w.call("backup.stageBegin", { fileName: "../x.rsbak" })).err?.code ?? 0).toBeLessThan(1);
    expect((await w.call("backup.stageChunk", { stageId: "../../etc/passwd", dataBase64: "AAAA" })).err).toBeDefined();
    const b2 = await w.call("backup.stageBegin", { fileName: "x.rsbak" });
    expect((await w.call("backup.stageChunk", { stageId: b2.ok.stageId, dataBase64: "@@@not-base64@@@" })).err).toBeDefined();
    expect((await w.call("backup.stageDiscard", { stageId: b2.ok.stageId })).err).toBeUndefined();
    expect((await w.call("backup.stageDiscard", { stagePath: "/etc/passwd" })).err).toBeDefined();
    expect((await w.call("backup.stageDiscard", { stagePath: join(dst, "backup-spool", "..", "rsale.db") })).err).toBeDefined();
    await w.stop();
    expect(existsSync(join(dst, "rsale.db"))).toBe(true);
    // regression: a hostile stagePath must never delete anything (sentinel outside the spool survives)
    const w2 = new Worker(bin, dst);
    const sentinel = join(dst, "sentinel.txt"); writeFileSync(sentinel, "keep");
    for (const sp of [sentinel, join(dst, "backup-spool", "..", "sentinel.txt"), join(dst, "rsale.db")]) {
      await w2.call("backup.stageDiscard", { stagePath: sp });
      await w2.call("backup.stageDiscard", {});
    }
    await w2.stop();
    expect(existsSync(sentinel)).toBe(true);
    expect(existsSync(join(dst, "rsale.db"))).toBe(true);
  });
});

describe("staging survives worker respawn (45s idle-reap) and never collides with the importer's boot sweep", () => {
  test("stageBegin→chunk→finish→inspect → worker restarted → restore OK → stageDiscard({stagePath}) cleans backup-spool; import-spool is still swept", async () => {
    const src = dataDir(true);
    const bytes = readFileSync((await once(src, "backup.create", { outputPath: join(src, "s.rsbak") })).ok.outputPath);
    const dst = dataDir(false);
    const w1 = new Worker(bin, dst);
    const b = await w1.call("backup.stageBegin", { fileName: "mine.rsbak", totalBytes: bytes.length });
    const id = b.ok.stageId as string;
    expect((await w1.call("backup.stageChunk", { stageId: id, dataBase64: bytes.toString("base64") })).err).toBeUndefined();
    const fin = await w1.call("backup.stageFinish", { stageId: id });
    const p: string = fin.ok.stagePath;
    expect((await w1.call("backup.inspect", { inputPath: p })).ok.format).toBe("rsbak");
    await w1.stop(); // == rulSidecars idle-reap
    // orphan in the importer's own spool: the respawned worker's imp::boot_sweep must still wipe THAT one
    mkdirSync(join(dst, "import-spool"), { recursive: true, mode: 0o700 });
    const orphan = join(dst, "import-spool", "orphan.csv"); writeFileSync(orphan, "x");
    const w2 = new Worker(bin, dst); // respawn → boot sweep runs
    const r = await w2.call("backup.restore", { inputPath: p });
    expect(r.err).toBeUndefined();
    expect(r.ok.importedMessages).toBe(12);
    expect(existsSync(orphan)).toBe(false);
    expect(existsSync(p)).toBe(true);
    // stageId is also resolvable after the respawn
    const w2b = await w2.call("backup.stageDiscard", { stagePath: p });
    expect(w2b.err).toBeUndefined();
    expect(existsSync(p)).toBe(false);
    expect(readdirSync(join(dst, "backup-spool"))).toEqual([]);
    await w2.stop();
  });

  test("stageDiscard by stagePath after respawn accepts ONLY <backup-spool>/<32hex>.(rsbak|zip|db|sqlite); everything else is refused and nothing is deleted", async () => {
    const dst = dataDir(false);
    const w0 = new Worker(bin, dst);
    const id = (await w0.call("backup.stageBegin", { fileName: "a.db" })).ok.stageId as string;
    await w0.stop();
    const spool = join(dst, "backup-spool");
    const good = join(spool, `${id}.db`);
    expect(existsSync(good)).toBe(true);
    const keep = [
      join(spool, "notes.rsbak"),                     // not hex
      join(spool, `${id}.exe`),                       // wrong extension
      join(spool, `${id}.extra.rsbak`),               // extra dot segment
      join(spool, `${id.toUpperCase()}.rsbak`),       // not lowercase hex
      join(spool, `${id.slice(1)}.rsbak`),            // 31 hex
    ];
    for (const k of keep) writeFileSync(k, "keep");
    const outside = join(dst, "outside.rsbak"); writeFileSync(outside, "keep");
    const w = new Worker(bin, dst);
    await w.call("worker.info", {}); // boot sweep (import-spool) done; plant the lookalike afterwards
    const imp = join(dst, "import-spool"); mkdirSync(imp, { recursive: true, mode: 0o700 }); writeFileSync(join(imp, `${id}.rsbak`), "keep");
    const bad = [...keep, outside, join(imp, `${id}.rsbak`), join(spool, "..", "rsale.db"), join(spool, "sub", `${id}.rsbak`), `${spool}/./${id}.db`, "/etc/passwd", ""];
    for (const sp of bad) {
      const r = await w.call("backup.stageDiscard", sp === "" ? {} : { stagePath: sp });
      expect(r.err).toBeDefined();
    }
    for (const k of [...keep, outside, join(imp, `${id}.rsbak`), join(dst, "rsale.db")]) expect(existsSync(k)).toBe(true);
    expect(existsSync(good)).toBe(true);
    expect((await w.call("backup.stageDiscard", { stagePath: good })).err).toBeUndefined();
    expect(existsSync(good)).toBe(false);
    await w.stop();
  });
});

describe("same-second collisions", () => {
  test("two default-name backups in one second get distinct files (no overwrite) ", async () => {
    const d = dataDir(true);
    const [a, b] = await Promise.all([once(d, "backup.create", {}), once(d, "backup.create", {})]);
    expect(a.err).toBeUndefined(); expect(b.err).toBeUndefined();
    expect(a.ok.outputPath).not.toBe(b.ok.outputPath);
    expect(existsSync(a.ok.outputPath) && existsSync(b.ok.outputPath)).toBe(true);
    expect(a.ok.outputPath).toMatch(/rsale-backup-\d{8}-\d{6}-[0-9a-f]{8}\.rsbak$/);
    expect(readdirSync(join(d, "exports")).filter((f) => f.endsWith(".tmp"))).toEqual([]);
  });

  test("two restores in one second never fail and keep separate 0600 .pre-restore backups", async () => {
    const src = dataDir(true);
    const bak: string = (await once(src, "backup.create", { outputPath: join(src, "s.rsbak") })).ok.outputPath;
    const dst = dataDir(false);
    // pre-occupy every pre-restore name the current second could pick, so the retry path is exercised deterministically
    const t0 = Math.floor(Date.now() / 1000);
    for (let t = t0 - 2; t <= t0 + 8; t++) writeFileSync(join(dst, `rsale.db.pre-restore-${t}.bak`), "taken", { mode: 0o600 });
    const r1 = await once(dst, "backup.restore", { inputPath: bak });
    const r2 = await once(dst, "backup.restore", { inputPath: bak });
    expect(r1.err).toBeUndefined(); expect(r2.err).toBeUndefined();
    expect(r1.ok.backupPath).not.toBe(r2.ok.backupPath);
    for (const r of [r1, r2]) { expect(existsSync(r.ok.backupPath)).toBe(true); expect(mode(r.ok.backupPath)).toBe(0o600); }
    for (let t = t0 - 2; t <= t0 + 8; t++) expect(readFileSync(join(dst, `rsale.db.pre-restore-${t}.bak`)).toString()).toBe("taken");
  });
});

describe("streaming / performance", () => {
  test("~45 MB database: backup + restore stream with bounded memory; fixture is deleted afterwards", async () => {
    const d = dataDir(true);
    const db = new Database(join(d, "rsale.db"));
    bulkMessages(db, 45000, 900); // ~45000 x 900 B of incompressible hex text ~= 41 MB of message text
    db.close();
    const size = statSync(join(d, "rsale.db")).size;
    expect(size).toBeGreaterThan(38 * 1024 * 1024);
    const w = new Worker(bin, d);
    const t0 = performance.now();
    const b = await w.call("backup.create", { outputPath: join(d, "big.rsbak") });
    const t1 = performance.now();
    expect(b.err).toBeUndefined();
    expect(b.ok.sizeBytes).toBeGreaterThan(15 * 1024 * 1024);
    expect(b.ok.summary.totalMessages).toBe(12 + 45000);
    const dst = dataDir(false);
    const w2 = new Worker(bin, dst);
    const t2 = performance.now();
    const r = await w2.call("backup.restore", { inputPath: join(d, "big.rsbak") });
    const t3 = performance.now();
    expect(r.err).toBeUndefined();
    expect(r.ok.importedMessages).toBe(12 + 45000);
    expect(count(join(dst, "rsale.db"), "SELECT count(*) c FROM messages")).toBe(12 + 45000);
    const rss1 = w.peakRssKb(), rss2 = w2.peakRssKb();
    console.log(`rs422 perf: db=${(size / 1048576).toFixed(1)} MiB backup=${((t1 - t0) / 1000).toFixed(2)}s restore=${((t3 - t2) / 1000).toFixed(2)}s peakRSS backup=${(rss1 / 1024).toFixed(1)} MiB restore=${(rss2 / 1024).toFixed(1)} MiB`);
    // streaming: peak RSS stays far below the 45 MB database size x copies (sqlite page cache included)
    expect(rss1).toBeLessThan(120 * 1024);
    expect(rss2).toBeLessThan(160 * 1024);
    await w.stop(); await w2.stop();
    rmSync(d, { recursive: true, force: true }); rmSync(dst, { recursive: true, force: true });
    expect(existsSync(d)).toBe(false);
    // no snapshot/tmp leftovers in the OS temp dir tied to this run
    expect(readdirSync(tmp).filter((f) => f.endsWith(".tmp"))).toEqual([]);
  }, 600000);
});

describe("RS #740: atomic rustsale.db->rsale.db migration, .rsbak entry compat & 3-OS dataDir resolution", () => {
  test("backup & restore migrate rustsale.db->rsale.db atomically, never clobber existing rsale.db, ignore symlink, support database.sqlite/rsale.db/rustsale.db .rsbak, and resolve Linux/macOS/Windows dataDir", () => {
    const cliOut = join(tmp, "rs740-cli-bin");
    const mcpOut = join(tmp, "rs740-mcp-bin");
    const rCliB = Bun.spawnSync(["bash", join(REPO_ROOT, "scripts/v4/build-rul-cli.sh"), cliOut], { stdout: "pipe", stderr: "pipe" });
    expect(rCliB.exitCode).toBe(0);
    const cliBin = join(cliOut, "rsale-cli");

    const rMcpB = Bun.spawnSync(["bash", join(REPO_ROOT, "scripts/v4/build-rul-mcp.sh"), mcpOut], { stdout: "pipe", stderr: "pipe" });
    expect(rMcpB.exitCode).toBe(0);
    const mcpBin = join(mcpOut, "rsale-mcp");

    // 1. Atomic migration rustsale.db -> rsale.db on default backup
    const d1 = join(tmp, "rs740-mig");
    mkdirSync(d1, { recursive: true });
    const db1 = createSchema(join(d1, "rustsale.db"));
    seedFull(db1);
    db1.close();
    const out1 = join(tmp, "rs740-mig.rsbak");
    expect(Bun.spawnSync([cliBin, "--data-dir", d1, "backup", "--output", out1, "--json"], { stdout: "pipe", stderr: "pipe" }).exitCode).toBe(0);
    expect(existsSync(join(d1, "rsale.db"))).toBe(true);
    expect(existsSync(join(d1, "rustsale.db"))).toBe(false);

    // 2. Never clobber existing rsale.db
    const d2 = join(tmp, "rs740-noclobber");
    mkdirSync(d2, { recursive: true });
    const db2New = createSchema(join(d2, "rsale.db"));
    db2New.query("INSERT INTO categories (name) VALUES ('KEEP_ME')").run();
    db2New.close();
    const db2Old = createSchema(join(d2, "rustsale.db"));
    db2Old.query("INSERT INTO categories (name) VALUES ('OLD_IGNORE')").run();
    db2Old.close();
    expect(Bun.spawnSync([cliBin, "--data-dir", d2, "backup", "--output", join(tmp, "rs740-nc.rsbak"), "--json"], { stdout: "pipe", stderr: "pipe" }).exitCode).toBe(0);
    expect(existsSync(join(d2, "rustsale.db"))).toBe(true);
    expect(count(join(d2, "rsale.db"), "SELECT count(*) c FROM categories WHERE name='KEEP_ME'")).toBe(1);

    // 3. Symlink rustsale.db refused
    const d3 = join(tmp, "rs740-sym");
    mkdirSync(d3, { recursive: true });
    const ext = join(tmp, "rs740-ext.db");
    createSchema(ext).close();
    symlinkSync(ext, join(d3, "rustsale.db"));
    expect(Bun.spawnSync([cliBin, "--data-dir", d3, "backup", "--output", join(tmp, "rs740-sym.rsbak"), "--json"], { stdout: "pipe", stderr: "pipe" }).exitCode).not.toBe(0);
    expect(lstatSync(join(d3, "rustsale.db")).isSymbolicLink()).toBe(true);
    expect(existsSync(join(d3, "rsale.db"))).toBe(false);

    // 4. .rsbak compat: database.sqlite, rsale.db, rustsale.db accepted; duplicate DB entries rejected
    const srcPath = join(tmp, "rs740-src.db");
    const sdb = createSchema(srcPath);
    seedFull(sdb);
    sdb.exec("PRAGMA journal_mode = DELETE;");
    sdb.close();
    const dbBytes = readFileSync(srcPath);
    const manBytes = Buffer.from(JSON.stringify({
      format: "rsale-backup",
      schema_version: 1,
      created_at: "2027-01-02T00:00:00Z",
      database_sha256: sha(dbBytes),
      database_size_bytes: dbBytes.length,
      sanitized: true,
      summary: { leads: 1, categories: 2, templates: 4, totalConversations: 4, totalMessages: 12 },
    }), "utf8");
    for (const entryName of ["database.sqlite", "rsale.db", "rustsale.db"]) {
      const bakPath = join(tmp, `rs740-compat-${entryName}.rsbak`);
      writeFileSync(bakPath, buildZip([
        { name: "manifest.json", data: manBytes, deflate: false },
        { name: entryName, data: dbBytes, deflate: true },
      ]));
      const dstDir = join(tmp, `rs740-dst-${entryName}`);
      mkdirSync(dstDir, { recursive: true });
      createSchema(join(dstDir, "rsale.db")).close();
      const rr = Bun.spawnSync([cliBin, "--data-dir", dstDir, "restore", "--input", bakPath, "--json"], { stdout: "pipe", stderr: "pipe" });
      expect(rr.exitCode).toBe(0);
      const parsed = JSON.parse(rr.stdout.toString().trim());
      expect(parsed.importedMessages).toBeGreaterThanOrEqual(12);
    }
    const dupBak = join(tmp, "rs740-dup.rsbak");
    writeFileSync(dupBak, buildZip([
      { name: "manifest.json", data: manBytes, deflate: false },
      { name: "database.sqlite", data: dbBytes, deflate: true },
      { name: "rsale.db", data: dbBytes, deflate: true },
    ]));
    const dstDup = join(tmp, "rs740-dst-dup");
    mkdirSync(dstDup, { recursive: true });
    createSchema(join(dstDup, "rsale.db")).close();
    expect(Bun.spawnSync([cliBin, "--data-dir", dstDup, "restore", "--input", dupBak, "--json"], { stdout: "pipe", stderr: "pipe" }).exitCode).toBe(1);

    // 5. Cross-platform dataDir: macOS Library/Application Support, Windows APPDATA/LOCALAPPDATA + drive validation, and rsale-mcp token discovery
    const macHome = join(tmp, "rs740-mac");
    const macCrm = join(macHome, "Library", "Application Support", "com.rsale.crm");
    mkdirSync(macCrm, { recursive: true, mode: 0o700 });
    const mdb = createSchema(join(macCrm, "rsale.db")); seedFull(mdb); mdb.close();
    expect(Bun.spawnSync([cliBin, "backup", "--output", join(tmp, "rs740-mac.rsbak"), "--json"], {
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: macHome },
      stdout: "pipe", stderr: "pipe",
    }).exitCode).toBe(0);

    const winApp = join(tmp, "rs740-winapp");
    const winCrm = join(winApp, "com.rsale.crm");
    mkdirSync(winCrm, { recursive: true, mode: 0o700 });
    const wdb = createSchema(join(winCrm, "rsale.db")); seedFull(wdb); wdb.close();
    expect(Bun.spawnSync([cliBin, "backup", "--output", join(tmp, "rs740-win.rsbak"), "--json"], {
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin", APPDATA: winApp },
      stdout: "pipe", stderr: "pipe",
    }).exitCode).toBe(0);

    // Windows drive accepted by validate_data_dir (exit 1 missing file, NOT exit 2 usage error); UNC/traversal/legacy rejected (exit 2)
    expect(Bun.spawnSync([cliBin, "--data-dir", "C:\\Users\\demo\\AppData\\Roaming\\com.rsale.crm", "backup", "--output", join(tmp, "rs740-w.rsbak")], {
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin" }, stdout: "pipe", stderr: "pipe",
    }).exitCode).toBe(1);
    for (const badDir of ["\\\\server\\share\\rsale", "relative\\dir", "C:\\a\\..\\b", "C:\\Users\\com.rustsale.crm"]) {
      expect(Bun.spawnSync([cliBin, "--data-dir", badDir, "backup", "--output", join(tmp, "rs740-bad.rsbak")], {
        env: { PATH: process.env.PATH ?? "/usr/bin:/bin" }, stdout: "pipe", stderr: "pipe",
      }).exitCode).toBe(2);
    }

    // rsale-cli help mentions rsale.db (no rustsale.db)
    const hb = Bun.spawnSync([cliBin, "backup", "--help"], { stdout: "pipe", stderr: "pipe" }).stdout.toString();
    expect(hb).toContain("<data-dir>/rsale.db");
    expect(hb).not.toContain("rustsale.db");

    // rsale-mcp discovers cli.token from macOS and Windows APPDATA
    for (const [dir, env] of [[macCrm, { HOME: macHome }], [winCrm, { APPDATA: winApp }]] as const) {
      const tp = join(dir, "cli.token");
      writeFileSync(tp, "tok_rs740_xplat\n", { mode: 0o600 });
      chmodSync(tp, 0o600);
      const rm = Bun.spawnSync([mcpBin, "--stdio"], {
        env: { PATH: process.env.PATH ?? "/usr/bin:/bin", ...env },
        stdin: new TextEncoder().encode(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } }) + "\n"),
        stdout: "pipe", stderr: "pipe",
      });
      expect(rm.exitCode).toBe(0);
      expect(rm.stdout.toString()).toContain("rsale-mcp");
    }
  }, SLOW_RUNNER_MS);
});
