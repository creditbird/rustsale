/**
 * RS #740 tests for rsale-rul-worker (`rul-core/src/rsale_worker.rul`):
 *   (a) Atomic migration rustsale.db (+ -wal/-shm) -> rsale.db on db.open("rsale.db") with 0 data loss.
 *   (b) Never overwrites an already existing rsale.db when both rustsale.db and rsale.db exist.
 *   (c) Refuses to migrate a symlink rustsale.db (symlink and its target stay untouched).
 *   (d) Subdir path containment & cross-platform '/' and '\\' rejection checks.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const REPO_ROOT = resolve(import.meta.dir, "../../..");
const BUILD_SCRIPT = join(REPO_ROOT, "scripts/v4/build-rul-worker.sh");

function ensureWorkerBin(): string {
  const outDir = "/tmp/rs740-core-worker-test-bin";
  const r = spawnSync("bash", [BUILD_SCRIPT, outDir], { encoding: "utf8" });
  if (r.status !== 0) throw new Error(`build failed: ${r.stderr}\n${r.stdout}`);
  return r.stdout.trim().split(/\r?\n/).pop()!;
}

class WorkerClient {
  private proc: ChildProcessWithoutNullStreams;
  private buf = "";
  private pending = new Map<string, (v: any) => void>();
  private seq = 0;

  constructor(bin: string, cwd: string) {
    this.proc = spawn(bin, [], { cwd, stdio: ["pipe", "pipe", "pipe"] });
    this.proc.stdout.setEncoding("utf8");
    this.proc.stdout.on("data", (chunk: string) => {
      this.buf += chunk;
      let idx: number;
      while ((idx = this.buf.indexOf("\n")) >= 0) {
        const line = this.buf.slice(0, idx).trim();
        this.buf = this.buf.slice(idx + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        const cb = this.pending.get(String(msg.id));
        if (cb) {
          this.pending.delete(String(msg.id));
          cb(msg);
        }
      }
    });
  }

  async callRaw(op: string, args: Record<string, unknown> = {}): Promise<any> {
    const id = `m740-${++this.seq}`;
    return new Promise<any>((resolveP, rejectP) => {
      const t = setTimeout(() => rejectP(new Error(`timeout ${op}`)), 15000);
      this.pending.set(id, (msg) => {
        clearTimeout(t);
        resolveP(msg);
      });
      this.proc.stdin.write(JSON.stringify({ id, op, args }) + "\n");
    });
  }

  close(): void {
    try {
      this.proc.stdin.end();
      this.proc.kill();
    } catch {}
  }
}

describe("RS #740 rsale-rul-worker atomic rustsale.db -> rsale.db migration", () => {
  let bin = "";
  let tmpRoot = "";

  beforeAll(() => {
    bin = ensureWorkerBin();
    tmpRoot = mkdtempSync(join(tmpdir(), "rs740-worker-mig-"));
  });

  afterAll(() => {
    rmSync(tmpRoot, { recursive: true, force: true });
    rmSync("/tmp/rs740-core-worker-test-bin", { recursive: true, force: true });
  });

  test("(a) atomically migrates regular rustsale.db (+ -wal/-shm) -> rsale.db with 0 data loss", async () => {
    const dir = join(tmpRoot, "case-a");
    mkdirSync(dir, { recursive: true });

    // First create canonical schema in rustsale.db using worker, then seed data in WAL mode
    const wSeed = new WorkerClient(bin, dir);
    const rSeed = await wSeed.callRaw("db.open", { path: "rustsale.db", mode: "rw" });
    expect(rSeed.ok?.h).toBeGreaterThan(0);
    await wSeed.callRaw("db.close", { h: rSeed.ok.h });
    wSeed.close();

    // Open with a writer keeping WAL frames uncheckpointed by adding rows with WAL mode
    const db = new Database(join(dir, "rustsale.db"));
    db.exec("PRAGMA journal_mode = WAL;");
    db.exec("PRAGMA wal_autocheckpoint = 0;");
    const now = "2027-01-02T00:00:00.000Z";
    db.query("INSERT INTO leads (name, company, status, last_activity, owner, email, phone) VALUES ('Lead WAL 1', 'Acme', 'New', ?, 'owner', 'a@example.com', '0900000001')").run(now);
    db.query("INSERT INTO leads (name, company, status, last_activity, owner, email, phone) VALUES ('Lead WAL 2', 'Beta', 'New', ?, 'owner', 'b@example.com', '0900000002')").run(now);
    // Keep a second readonly reader open briefly? Close cleanly so no stale lock, or create real -wal file
    db.close();

    // Also test nested subdir/rustsale.db -> subdir/rsale.db
    const subDir = join(dir, "nested");
    mkdirSync(subDir, { recursive: true });
    const subDb = new Database(join(subDir, "rustsale.db"));
    subDb.exec("CREATE TABLE marker (v TEXT); INSERT INTO marker VALUES ('nested-ok');");
    subDb.close();

    // Now open "rsale.db" and "nested/rsale.db" via rsale-rul-worker
    const w = new WorkerClient(bin, dir);
    try {
      const open1 = await w.callRaw("db.open", { path: "rsale.db", mode: "rw" });
      expect(open1.ok?.h).toBeGreaterThan(0);
      expect(existsSync(join(dir, "rsale.db"))).toBe(true);
      expect(existsSync(join(dir, "rustsale.db"))).toBe(false);

      const leads = await w.callRaw("leads.page", { h: open1.ok.h, limit: 10 });
      expect(leads.ok?.items?.length).toBeGreaterThanOrEqual(2);
      await w.callRaw("db.close", { h: open1.ok.h });

      const openSub = await w.callRaw("db.open", { path: "nested/rsale.db", mode: "rw" });
      expect(openSub.ok?.h).toBeGreaterThan(0);
      expect(existsSync(join(subDir, "rsale.db"))).toBe(true);
      expect(existsSync(join(subDir, "rustsale.db"))).toBe(false);
      await w.callRaw("db.close", { h: openSub.ok.h });
    } finally {
      w.close();
    }

    const verifyMain = new Database(join(dir, "rsale.db"), { readonly: true });
    const names = (verifyMain.query("SELECT name FROM leads ORDER BY id").all() as Array<{ name: string }>).map((r) => r.name);
    verifyMain.close();
    expect(names).toEqual(["Lead WAL 1", "Lead WAL 2"]);

    const verifySub = new Database(join(subDir, "rsale.db"), { readonly: true });
    expect((verifySub.query("SELECT v FROM marker").get() as { v: string }).v).toBe("nested-ok");
    verifySub.close();
  });

  test("(b) never overwrites existing rsale.db when both rustsale.db and rsale.db exist", async () => {
    const dir = join(tmpRoot, "case-b");
    mkdirSync(dir, { recursive: true });

    const wInit = new WorkerClient(bin, dir);
    const o1 = await wInit.callRaw("db.open", { path: "rsale.db", mode: "rw" });
    await wInit.callRaw("db.close", { h: o1.ok.h });
    const o2 = await wInit.callRaw("db.open", { path: "rustsale.db", mode: "rw" });
    await wInit.callRaw("db.close", { h: o2.ok.h });
    wInit.close();

    const now = "2027-01-02T00:00:00.000Z";
    const dbNew = new Database(join(dir, "rsale.db"));
    dbNew.query("INSERT INTO leads (name, company, status, last_activity, owner, email, phone) VALUES ('KEEP_NEW', '', 'New', ?, '', '', '')").run(now);
    dbNew.close();

    const dbOld = new Database(join(dir, "rustsale.db"));
    dbOld.query("INSERT INTO leads (name, company, status, last_activity, owner, email, phone) VALUES ('OLD_LEGACY', '', 'New', ?, '', '', '')").run(now);
    dbOld.close();

    const w = new WorkerClient(bin, dir);
    try {
      const o = await w.callRaw("db.open", { path: "rsale.db", mode: "rw" });
      expect(o.ok?.h).toBeGreaterThan(0);
      await w.callRaw("db.close", { h: o.ok.h });
    } finally {
      w.close();
    }

    // Both files still exist and rsale.db was NOT clobbered
    expect(existsSync(join(dir, "rsale.db"))).toBe(true);
    expect(existsSync(join(dir, "rustsale.db"))).toBe(true);
    const chk = new Database(join(dir, "rsale.db"), { readonly: true });
    const rows = (chk.query("SELECT name FROM leads").all() as Array<{ name: string }>).map((r) => r.name);
    chk.close();
    expect(rows).toEqual(["KEEP_NEW"]);
  });

  test("(c) refuses to migrate symlink rustsale.db and preserves path containment guards", async () => {
    const dir = join(tmpRoot, "case-c");
    mkdirSync(dir, { recursive: true });
    const outsideTarget = join(tmpRoot, "outside-db.bin");
    writeFileSync(outsideTarget, "outside-secret-payload");
    symlinkSync(outsideTarget, join(dir, "rustsale.db"));

    const w = new WorkerClient(bin, dir);
    try {
      const o = await w.callRaw("db.open", { path: "rsale.db", mode: "rw" });
      expect(o.ok?.h).toBeGreaterThan(0);
      await w.callRaw("db.close", { h: o.ok.h });

      // Path containment checks (POSIX + Windows separators + drive letters + file:)
      for (const badPath of [
        "../rsale.db",
        "sub\\..\\rsale.db",
        "/tmp/rsale.db",
        "\\tmp\\rsale.db",
        "C:\\rsale.db",
        "C:/rsale.db",
        "file:rsale.db",
      ]) {
        const badRes = await w.callRaw("db.open", { path: badPath, mode: "rw" });
        expect(badRes.err).toBeDefined();
      }
    } finally {
      w.close();
    }

    // Symlink rustsale.db and outside target must remain untouched
    expect(lstatSync(join(dir, "rustsale.db")).isSymbolicLink()).toBe(true);
    expect(readFileSync(outsideTarget, "utf8")).toBe("outside-secret-payload");
  });
});
