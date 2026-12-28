// RS-V4 #422: e2e of `rustsale-cli backup` / `restore` (pure Rul, 0 Rust). Everything runs on temp dirs under /tmp;
// the owner's real data dirs are never touched. CLI_BIN=<prebuilt rustsale-cli> skips the build.
//   Run: bun test rul-core/cli/backup_restore.cli.test.ts
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { REPO_ROOT, SECRETS, createSchema, readZip, seedFull } from "../util/tests/backup_restore.fixture";

let tmp = "";
let bin = process.env.CLI_BIN ?? "";
let n = 0;
const count = (p: string, q: string) => { const d = new Database(p, { readonly: true }); try { return (d.query(q).get() as any).c as number; } finally { d.close(); } };

function run(args: string[], env: Record<string, string> = {}, cwd?: string) {
  const p = Bun.spawnSync([bin, ...args], { cwd, stdin: "ignore", stdout: "pipe", stderr: "pipe", env: { PATH: process.env.PATH ?? "", HOME: join(tmp, "home"), ...env } });
  return { code: p.exitCode, out: p.stdout.toString(), err: p.stderr.toString() };
}
// On an unexpected exit code, show what the CLI printed (CI is the only place the macOS binary runs).
function exits(r: ReturnType<typeof run>, code: number) {
  expect(r.code, `rsale-cli exit ${r.code}, expected ${code}\nstderr: ${r.err}\nstdout: ${r.out}`).toBe(code);
}
function dataDir(seed: boolean, secrets = true): string {
  const d = join(tmp, `d${++n}`); mkdirSync(d, { recursive: true });
  const db = createSchema(join(d, "rustsale.db")); // blank (schema only) when !seed: restore needs an existing target db
  if (seed) seedFull(db, { secrets });
  db.close();
  return d;
}

beforeAll(() => {
  tmp = mkdtempSync(join(tmpdir(), "rs422-clitest-")); mkdirSync(join(tmp, "home"));
  if (!bin) {
    const out = join(tmp, "bin");
    const b = Bun.spawnSync(["bash", join(REPO_ROOT, "scripts/v4/build-rul-cli.sh"), out], { stdout: "pipe", stderr: "pipe" });
    if (b.exitCode !== 0) throw new Error(`cli build failed: ${b.stderr.toString() || b.stdout.toString()}`);
    bin = join(out, "rsale-cli");
  }
});
afterAll(() => { if (tmp) rmSync(tmp, { recursive: true, force: true }); });

describe("rustsale-cli backup / restore", () => {
  test("backup --db --output --json: one 0600 .rsbak, sanitized, source untouched", () => {
    const d = dataDir(true); const out = join(tmp, `o${++n}.rsbak`);
    const before = readFileSync(join(d, "rustsale.db"));
    const r = run(["backup", "--db", join(d, "rustsale.db"), "--output", out, "--json"]);
    exits(r, 0);
    const j = JSON.parse(r.out.trim());
    expect(j.outputPath).toBe(out); expect(j.sanitized).toBe(true); expect(j.summary.totalMessages).toBe(12);
    expect(statSync(out).mode & 0o777).toBe(0o600);
    const z = readZip(readFileSync(out));
    expect(z.map((e) => e.name).sort()).toEqual(["database.sqlite", "manifest.json"]);
    const raw = readFileSync(out); const dbb = z.find((e) => e.name === "database.sqlite")!.data;
    for (const s of SECRETS) { expect(raw.includes(s)).toBe(false); expect(dbb.includes(s)).toBe(false); }
    expect(readFileSync(join(d, "rustsale.db")).equals(before)).toBe(true);
    expect(readdirSync(tmp).filter((f) => f.endsWith(".tmp"))).toEqual([]);
  });

  test("restore --dry-run changes nothing; restore into blank db round-trips and is idempotent (--json + human text)", () => {
    const src = dataDir(true); const bak = join(tmp, `o${++n}.rsbak`);
    exits(run(["backup", "--db", join(src, "rustsale.db"), "--output", bak]), 0);
    const dst = dataDir(false); const dbp = join(dst, "rustsale.db");
    const d = run(["restore", "--input", bak, "--db", dbp, "--dry-run", "--json"]);
    exits(d, 0); expect(JSON.parse(d.out.trim()).importedMessages).toBe(12); // dry-run reports what WOULD be imported
    expect(count(dbp, "SELECT count(*) c FROM messages")).toBe(0); // ...but writes nothing
    expect(readdirSync(dst).filter((f) => f.includes("pre-restore"))).toEqual([]);
    const r = run(["restore", "--input", bak, "--db", dbp, "--json"]); exits(r, 0);
    expect(JSON.parse(r.out.trim()).importedMessages).toBe(12);
    expect(count(dbp, "SELECT count(*) c FROM messages")).toBe(12);
    const pre = readdirSync(dst).filter((f) => f.includes(".pre-restore-"));
    for (const f of pre) expect(statSync(join(dst, f)).mode & 0o777).toBe(0o600);
    const r2 = run(["restore", "--input", bak, "--db", dbp, "--json"]); exits(r2, 0);
    expect(JSON.parse(r2.out.trim()).importedMessages).toBe(0);
    const h = run(["restore", "--input", bak, "--db", dbp]);
    exits(h, 0); expect(h.out).toContain("importedMessages: 0");
    expect(count(dbp, "SELECT count(*) c FROM messages")).toBe(12);
  });

  test("default db: --data-dir, RSALE_DATA_DIR, RUSTSALE_DATA_DIR, existing dirs ($HOME before $XDG_DATA_HOME), else $HOME/.local/share/rsale; default --output under exports/", () => {
    const d = dataDir(true);
    const a = run(["backup", "--json"], { RUSTSALE_DATA_DIR: d }); exits(a, 0);
    const p = JSON.parse(a.out.trim()).outputPath as string;
    expect(p.startsWith(join(d, "exports") + "/rsale-backup-")).toBe(true); expect(p.endsWith(".rsbak")).toBe(true);
    const a2 = run(["backup", "--json"], { RSALE_DATA_DIR: d, RUSTSALE_DATA_DIR: join(tmp, "nonexistent-legacy") }); exits(a2, 0);
    expect(JSON.parse(a2.out.trim()).outputPath.startsWith(join(d, "exports") + "/rsale-backup-")).toBe(true);
    // Explicit --data-dir overrides RSALE_DATA_DIR; empty --data-dir exits 2
    const a3 = run(["backup", "--data-dir", d, "--json"], { RSALE_DATA_DIR: join(tmp, "nonexistent-env") }); exits(a3, 0);
    expect(JSON.parse(a3.out.trim()).outputPath.startsWith(join(d, "exports") + "/rsale-backup-")).toBe(true);
    exits(run(["backup", "--data-dir", "", "--json"]), 2);
    // Existing $XDG_DATA_HOME/rsale is still found when $HOME/.local/share/* does not exist
    const x = join(tmp, `xdg${++n}`); mkdirSync(join(x, "rsale"), { recursive: true });
    const sdb = createSchema(join(x, "rsale", "rustsale.db")); seedFull(sdb); sdb.close();
    const b = run(["backup", "--json"], { XDG_DATA_HOME: x }); exits(b, 0);
    expect(JSON.parse(b.out.trim()).outputPath.startsWith(join(x, "rsale", "exports"))).toBe(true);
    // When both $HOME/.local/share/rsale and $XDG_DATA_HOME/rsale exist, $HOME/.local/share/rsale wins
    const h = join(tmp, `h${++n}`); mkdirSync(join(h, ".local/share/rsale"), { recursive: true });
    const hdb = createSchema(join(h, ".local/share/rsale/rustsale.db")); seedFull(hdb); hdb.close();
    const c = run(["backup", "--json"], { HOME: h, XDG_DATA_HOME: x }); exits(c, 0);
    expect(JSON.parse(c.out.trim()).outputPath.startsWith(join(h, ".local/share/rsale/exports"))).toBe(true);
    // Legacy $HOME/.local/share/rustsale-v4 wins over $XDG_DATA_HOME/rsale when $HOME/.local/share/rsale is absent
    const h4 = join(tmp, `h${++n}`); mkdirSync(join(h4, ".local/share/rustsale-v4"), { recursive: true });
    const h4db = createSchema(join(h4, ".local/share/rustsale-v4/rustsale.db")); seedFull(h4db); h4db.close();
    const c4 = run(["backup", "--json"], { HOME: h4, XDG_DATA_HOME: x }); exits(c4, 0);
    expect(JSON.parse(c4.out.trim()).outputPath.startsWith(join(h4, ".local/share/rustsale-v4/exports"))).toBe(true);
    // Neither exists: fails opening $HOME/.local/share/rsale/rustsale.db and never creates $XDG_DATA_HOME/rsale
    const h0 = join(tmp, `h${++n}`); const x0 = join(tmp, `xdg${++n}`); mkdirSync(h0, { recursive: true });
    const c0 = run(["backup", "--json"], { HOME: h0, XDG_DATA_HOME: x0 }); exits(c0, 1);
    expect(existsSync(join(x0, "rsale"))).toBe(false);
  });

  test("RS #703 B1: backup and restore reject invalid --data-dir and RSALE_DATA_DIR with exit 2 and create nothing", () => {
    const src = dataDir(true);
    const bak = join(tmp, `b1-${++n}.rsbak`);
    exits(run(["backup", "--db", join(src, "rustsale.db"), "--output", bak]), 0);
    const cwd = join(tmp, `b1-cwd-${++n}`);
    const probe = join(tmp, `b1-probe-${++n}`);
    const home = join(tmp, `b1-home-${++n}`);
    mkdirSync(cwd, { recursive: true });
    mkdirSync(probe, { recursive: true });
    mkdirSync(home, { recursive: true });

    const badCases: Array<{ extraArgs: string[]; env: Record<string, string> }> = [
      { extraArgs: ["--data-dir", "rel/dir"], env: {} },
      { extraArgs: ["--data-dir", `${probe}/sub/../bad`], env: {} },
      { extraArgs: ["--data-dir", `${probe}/com.rustsale.crm`], env: {} },
      { extraArgs: ["--data-dir", "-1"], env: {} },
      { extraArgs: ["--data-dir", ""], env: {} },
      { extraArgs: [], env: { RSALE_DATA_DIR: "rel/dir" } },
      { extraArgs: [], env: { RUSTSALE_DATA_DIR: "rel/dir" } },
    ];
    for (const c of badCases) {
      const rb = run(["backup", "--json", ...c.extraArgs], { HOME: home, ...c.env }, cwd);
      exits(rb, 2);
      const rr = run(["restore", "--input", bak, "--json", ...c.extraArgs], { HOME: home, ...c.env }, cwd);
      exits(rr, 2);
      expect(readdirSync(cwd)).toEqual([]);
      expect(readdirSync(probe)).toEqual([]);
      expect(readdirSync(home)).toEqual([]);
    }
  });

  test("exit codes: 2 = usage error, 1 = runtime error (missing / junk / same-file / traversal), nothing destroyed", () => {
    const d = dataDir(true); const dbp = join(d, "rustsale.db");
    const u = run(["restore", "--db", dbp]); exits(u, 2); expect(u.err + u.out).toContain("--input");
    const m = run(["restore", "--input", join(tmp, "nope.rsbak"), "--db", dbp]); exits(m, 1);
    const junk = join(tmp, "junk.rsbak"); writeFileSync(junk, "this is not a backup at all");
    const jr = run(["restore", "--input", junk, "--db", dbp]); exits(jr, 1);
    const same = run(["restore", "--input", dbp, "--db", dbp]); exits(same, 1);
    expect(count(dbp, "SELECT count(*) c FROM messages")).toBe(12);
    exits(run(["backup", "--db", dbp, "--output", "/nonexistent-dir-rs422/x.rsbak"]), 1);
  });

  test("raw .db input (read-only source dir) restores without creating -wal/-shm; help mentions both commands; no legacy-migrate wording", () => {
    const ro = join(tmp, `ro${++n}`); mkdirSync(ro);
    const s = createSchema(join(ro, "old.db")); seedFull(s, { secrets: false }); s.close();
    Bun.spawnSync(["chmod", "0500", ro]);
    try {
      const dst = dataDir(false);
      const r = run(["restore", "--input", join(ro, "old.db"), "--db", join(dst, "rustsale.db"), "--json"]);
      exits(r, 0); expect(JSON.parse(r.out.trim()).importedMessages).toBe(12);
      expect(readdirSync(ro)).toEqual(["old.db"]);
    } finally { Bun.spawnSync(["chmod", "0700", ro]); }
    const help = run(["--help"]).out + run(["backup", "--help"]).out + run(["restore", "--help"]).out;
    expect(help).toContain("backup"); expect(help).toContain("restore"); expect(help.toLowerCase()).not.toContain("v" + "3");
  });

  // Every data page after the first is overwritten: the db still opens, but VACUUM INTO fails part-way.
  function corrupt(p: string) {
    const b = readFileSync(p); b.fill(0xff, 4096); writeFileSync(p, b);
  }

  test("taken .pre-restore names (and a stray .part) are left intact; the new 0600 backup gets a suffix", () => {
    const src = dataDir(true); const bak = join(tmp, `o${++n}.rsbak`);
    exits(run(["backup", "--db", join(src, "rustsale.db"), "--output", bak]), 0);
    const dst = dataDir(false); const taken: string[] = [];
    const t0 = Math.floor(Date.now() / 1000);
    // every unsuffixed name the current second could pick is taken, plus a stray .part next to the first suffix
    for (let t = t0 - 2; t <= t0 + 30; t++) {
      for (const f of [`rustsale.db.pre-restore-${t}.bak`, `rustsale.db.pre-restore-${t}-1.bak.part`]) {
        writeFileSync(join(dst, f), "taken"); taken.push(f);
      }
    }
    exits(run(["restore", "--input", bak, "--db", join(dst, "rustsale.db")]), 0);
    for (const f of taken) expect(readFileSync(join(dst, f)).toString()).toBe("taken");
    const made = readdirSync(dst).filter((f) => f.includes(".pre-restore-") && !taken.includes(f));
    expect(made.length).toBe(1);
    expect(made[0]).toMatch(/\.pre-restore-\d+-2\.bak$/);
    expect(statSync(join(dst, made[0]!)).mode & 0o777).toBe(0o600);
    expect(count(join(dst, made[0]!), "SELECT count(*) c FROM messages")).toBe(0);
  });

  test("a failed snapshot or pre-restore backup leaves no partial file, empty file or temp dir behind", () => {
    const scratch = join(tmp, `scratch${++n}`); mkdirSync(scratch);
    const bad = dataDir(true); corrupt(join(bad, "rustsale.db"));
    const out = join(tmp, `o${++n}.rsbak`);
    const r = run(["backup", "--db", join(bad, "rustsale.db"), "--output", out], { TMPDIR: scratch });
    exits(r, 1); expect(r.err).toContain("cannot snapshot the database");
    expect(existsSync(out)).toBe(false);
    expect(readdirSync(scratch)).toEqual([]);

    const src = dataDir(true); const bak = join(tmp, `o${++n}.rsbak`);
    exits(run(["backup", "--db", join(src, "rustsale.db"), "--output", bak]), 0);
    const dst = dataDir(true); corrupt(join(dst, "rustsale.db"));
    const rr = run(["restore", "--input", bak, "--db", join(dst, "rustsale.db")], { TMPDIR: scratch });
    exits(rr, 1); expect(rr.err).toContain("cannot create the pre-restore backup");
    expect(readdirSync(dst).filter((f) => f.includes("pre-restore"))).toEqual([]);
    expect(readdirSync(scratch)).toEqual([]);
  });

  test("RS #721: backup refuses --output matching --db or -wal/-shm (direct, relative, symlink, even with --force)", () => {
    const d = dataDir(true);
    const dbp = join(d, "rustsale.db");
    const dbBefore = readFileSync(dbp);

    // Symlink to the DB file and symlink to its parent directory
    const dbLink = join(tmp, `dblink-${++n}.db`);
    symlinkSync(dbp, dbLink);
    const dirLink = join(tmp, `dirlink-${++n}`);
    symlinkSync(d, dirLink);

    // Direct, relative, symlink-to-file, symlink-dir, and non-existent -wal/-shm sidecars
    const sameCases: Array<{ label: string; args: string[]; cwd?: string }> = [
      { label: "direct", args: ["--db", dbp, "--output", dbp] },
      { label: "direct + --force", args: ["--db", dbp, "--output", dbp, "--force"] },
      { label: "relative ./", args: ["--db", dbp, "--output", "./rustsale.db"], cwd: d },
      { label: "relative bare + --force", args: ["--db", dbp, "--output", "rustsale.db", "--force"], cwd: d },
      { label: "symlink to db", args: ["--db", dbp, "--output", dbLink] },
      { label: "symlink to db + --force", args: ["--db", dbp, "--output", dbLink, "--force"] },
      { label: "symlink dir + --force", args: ["--db", dbp, "--output", join(dirLink, "rustsale.db"), "--force"] },
      { label: "-wal (missing)", args: ["--db", dbp, "--output", `${dbp}-wal`] },
      { label: "-wal (missing) + --force", args: ["--db", dbp, "--output", `${dbp}-wal`, "--force"] },
      { label: "-shm (missing)", args: ["--db", dbp, "--output", `${dbp}-shm`] },
      { label: "-shm (missing) + --force", args: ["--db", dbp, "--output", `${dbp}-shm`, "--force"] },
      { label: "-wal via symlink dir + --force", args: ["--db", dbp, "--output", join(dirLink, "rustsale.db-wal"), "--force"] },
      { label: "-shm via relative + --force", args: ["--db", dbp, "--output", "rustsale.db-shm", "--force"], cwd: d },
    ];
    for (const c of sameCases) {
      const r = run(["backup", ...c.args], {}, c.cwd);
      exits(r, 1);
      expect(r.err.toLowerCase(), c.label).toContain("source database");
      expect(readFileSync(dbp).equals(dbBefore), c.label).toBe(true);
      expect(count(dbp, "SELECT count(*) c FROM messages"), c.label).toBe(12);
      expect(readdirSync(d).filter((f) => f.startsWith(".rsbak-")), c.label).toEqual([]);
    }
    expect(existsSync(`${dbp}-wal`)).toBe(false);
    expect(existsSync(`${dbp}-shm`)).toBe(false);

    // Also test when -wal and -shm actually exist on disk (WAL mode with active reader)
    const walDb = new Database(dbp);
    walDb.exec("PRAGMA journal_mode=WAL");
    walDb.exec("INSERT INTO categories(name) VALUES ('wal-check-cat')");
    const walPath = `${dbp}-wal`;
    const shmPath = `${dbp}-shm`;
    const walLink = join(tmp, `wallink-${++n}`);
    symlinkSync(walPath, walLink);
    try {
      expect(existsSync(walPath)).toBe(true);
      const walBefore = readFileSync(walPath);
      for (const out of [walPath, shmPath, walLink]) {
        const r = run(["backup", "--db", dbp, "--output", out, "--force"]);
        exits(r, 1);
        expect(r.err.toLowerCase()).toContain("source database");
      }
      expect(readFileSync(walPath).equals(walBefore)).toBe(true);
    } finally {
      walDb.close();
    }
    expect(count(dbp, "SELECT count(*) c FROM messages")).toBe(12);
  });

  test("RS #721: backup refuses to overwrite an existing file without --force; overwrites cleanly with --force (0600)", () => {
    const d = dataDir(true);
    const dbp = join(d, "rustsale.db");
    const dbBefore = readFileSync(dbp);

    // Existing regular file (mode 0644) must NOT be touched without --force
    const target = join(tmp, `existing-${++n}.rsbak`);
    const sentinel = Buffer.from("KEEP-MY-EXISTING-FILE-BYTES-1234567890\n");
    writeFileSync(target, sentinel);
    chmodSync(target, 0o644);

    const rNoForce = run(["backup", "--db", dbp, "--output", target]);
    exits(rNoForce, 1);
    expect(rNoForce.err).toContain("already exists");
    expect(rNoForce.err).toContain("--force");
    expect(readFileSync(target).equals(sentinel)).toBe(true);
    expect(readdirSync(tmp).filter((f) => f.startsWith(".rsbak-"))).toEqual([]);

    // Dangling symlink must also be refused without --force
    const dangling = join(tmp, `dangling-${++n}.rsbak`);
    symlinkSync(join(tmp, "does-not-exist-anywhere"), dangling);
    const rDangling = run(["backup", "--db", dbp, "--output", dangling]);
    exits(rDangling, 1);
    expect(rDangling.err).toContain("already exists");
    expect(lstatSync(dangling).isSymbolicLink()).toBe(true);
    expect(readdirSync(tmp).filter((f) => f.startsWith(".rsbak-"))).toEqual([]);

    // With --force, existing non-DB file is atomically replaced with a valid 0600 .rsbak
    const rForce = run(["backup", "--db", dbp, "--output", target, "--force", "--json"]);
    exits(rForce, 0);
    const j = JSON.parse(rForce.out.trim());
    expect(j.outputPath).toBe(target);
    expect(j.sanitized).toBe(true);
    expect(j.summary.totalMessages).toBe(12);
    expect(statSync(target).mode & 0o777).toBe(0o600);
    const z = readZip(readFileSync(target));
    expect(z.map((e) => e.name).sort()).toEqual(["database.sqlite", "manifest.json"]);
    expect(readFileSync(dbp).equals(dbBefore)).toBe(true);
    expect(readdirSync(tmp).filter((f) => f.startsWith(".rsbak-") || f.endsWith(".tmp"))).toEqual([]);

    // Help mentions --force
    const bh = run(["backup", "--help"]);
    exits(bh, 0);
    expect(bh.out).toContain("--force");
  });

  test("RS #732: agent_webhooks backup sanitizes signing_secret in .rsbak; restore merges idempotently, resets health & sets min_message_id", () => {
    const WEBHOOK_SECRET = "WHSEC_TEST_ONLY_9f8e7d6c5b4a";
    const src = dataDir(true);
    const srcDbPath = join(src, "rustsale.db");
    const sdb = new Database(srcDbPath);
    sdb.exec(`
      CREATE TABLE IF NOT EXISTS agent_webhooks (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL,
        client_name TEXT NOT NULL DEFAULT '',
        enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
        url TEXT NOT NULL,
        signing_secret TEXT,
        channels_json TEXT NOT NULL DEFAULT '[]',
        account_ids_json TEXT NOT NULL DEFAULT '[]',
        include_groups INTEGER NOT NULL DEFAULT 0 CHECK (include_groups IN (0, 1)),
        conversation_ids_json TEXT NOT NULL DEFAULT '[]',
        sender_external_ids_json TEXT NOT NULL DEFAULT '[]',
        project_code TEXT NOT NULL DEFAULT '',
        debounce_ms INTEGER NOT NULL DEFAULT 8000,
        max_wait_ms INTEGER NOT NULL DEFAULT 30000,
        min_message_id INTEGER NOT NULL DEFAULT 0,
        last_status TEXT,
        last_http_code INTEGER,
        last_error_code TEXT,
        last_delivered_at TEXT,
        failure_count INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
    `);
    sdb.query(`
      INSERT INTO agent_webhooks (
        name, client_name, enabled, url, signing_secret,
        channels_json, account_ids_json, include_groups,
        conversation_ids_json, sender_external_ids_json, project_code,
        debounce_ms, max_wait_ms, min_message_id,
        last_status, last_http_code, last_error_code, last_delivered_at, failure_count,
        created_at, updated_at
      ) VALUES (
        'CRM Sink', 'Demo Client', 1, 'https://hooks.example.invalid/v1/inbound', ?,
        '["zalo","whatsapp"]', '[1]', 1,
        '[]', '[]', 'DEMO',
        4000, 15000, 2,
        'error', 502, 'HTTP_5XX', '2026-12-01T11:00:00Z', 7,
        '2026-12-01T10:00:00Z', '2026-12-01T11:00:00Z'
      )
    `).run(WEBHOOK_SECRET);
    sdb.close();

    // 1. Cloud-safe .rsbak backup must scrub signing_secret completely (0 bytes in zip or inner sqlite)
    const bak = join(tmp, `wh-${++n}.rsbak`);
    exits(run(["backup", "--db", srcDbPath, "--output", bak, "--json"]), 0);
    const rawZip = readFileSync(bak);
    const innerDb = readZip(rawZip).find((e) => e.name === "database.sqlite")!.data;
    expect(rawZip.includes(WEBHOOK_SECRET)).toBe(false);
    expect(innerDb.includes(WEBHOOK_SECRET)).toBe(false);

    // Source DB retains signing_secret untouched
    const srcCheck = new Database(srcDbPath, { readonly: true });
    expect((srcCheck.query("SELECT signing_secret FROM agent_webhooks").get() as any).signing_secret).toBe(WEBHOOK_SECRET);
    srcCheck.close();

    // 2. Restore from .rsbak into blank target DB (which does not yet have agent_webhooks table)
    const dst = dataDir(false);
    const dstDbPath = join(dst, "rustsale.db");
    exits(run(["restore", "--input", bak, "--db", dstDbPath, "--json"]), 0);

    const ddb = new Database(dstDbPath, { readonly: true });
    const maxMsgId = (ddb.query("SELECT COALESCE(MAX(id), 0) AS m FROM messages").get() as any).m as number;
    expect(maxMsgId).toBe(12);
    const rows = ddb.query("SELECT * FROM agent_webhooks").all() as any[];
    expect(rows.length).toBe(1);
    expect(rows[0].name).toBe("CRM Sink");
    expect(rows[0].client_name).toBe("Demo Client");
    expect(rows[0].url).toBe("https://hooks.example.invalid/v1/inbound");
    expect(rows[0].signing_secret).toBeNull();
    expect(rows[0].channels_json).toBe('["zalo","whatsapp"]');
    expect(rows[0].include_groups).toBe(1);
    expect(rows[0].project_code).toBe("DEMO");
    expect(rows[0].debounce_ms).toBe(4000);
    expect(rows[0].max_wait_ms).toBe(15000);
    expect(rows[0].min_message_id).toBe(maxMsgId);
    expect(rows[0].last_status).toBeNull();
    expect(rows[0].last_http_code).toBeNull();
    expect(rows[0].last_error_code).toBeNull();
    expect(rows[0].last_delivered_at).toBeNull();
    expect(rows[0].failure_count).toBe(0);
    ddb.close();

    // 3. Re-running restore is idempotent (still 1 webhook row, matched by (name, url))
    exits(run(["restore", "--input", bak, "--db", dstDbPath, "--json"]), 0);
    expect(count(dstDbPath, "SELECT count(*) c FROM agent_webhooks")).toBe(1);

    // 4. Cold raw .db restore preserves signing_secret while still resetting health & setting min_message_id
    const dstCold = dataDir(false);
    const dstColdDb = join(dstCold, "rustsale.db");
    exits(run(["restore", "--input", srcDbPath, "--db", dstColdDb, "--json"]), 0);
    const cdb = new Database(dstColdDb, { readonly: true });
    const coldRow = cdb.query("SELECT * FROM agent_webhooks").get() as any;
    expect(coldRow.signing_secret).toBe(WEBHOOK_SECRET);
    expect(coldRow.min_message_id).toBe(12);
    expect(coldRow.last_status).toBeNull();
    expect(coldRow.failure_count).toBe(0);
    cdb.close();
  });

});
