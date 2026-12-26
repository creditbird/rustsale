/**
 * RS #655: after the last unit, the worker looks up an email on the website of every place that has no phone, one
 * website at a time, before the import. Fake sidecar only; every name, site and address here is synthetic.
 */
import { describe, test, expect, beforeAll, afterAll, afterEach } from "bun:test";
import { Database } from "bun:sqlite";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const REPO_ROOT = resolve(import.meta.dir, "..", "..", "..");
const BUILD_SCRIPT = join(REPO_ROOT, "scripts", "v4", "build-rul-scraper-worker.sh");

let root = "";
let bin = "";
let sidecar = "";
const live: Worker[] = [];

class Worker {
  proc: ReturnType<typeof Bun.spawn>;
  private replies = new Map<number, (msg: any) => void>();
  private nextId = 1;

  constructor(dataDir: string, env: Record<string, string> = {}) {
    this.proc = Bun.spawn({
      cmd: [bin, "--stdio", "--data-dir", dataDir],
      stdin: "pipe",
      stdout: "pipe",
      stderr: "ignore",
      env: { ...process.env, RUSTSALE_SIDECAR_PATH: sidecar, FAKE_DIR: dataDir, ...env },
    });
    void this.pump();
    live.push(this);
  }

  private async pump() {
    const dec = new TextDecoder();
    let buf = "";
    for await (const chunk of this.proc.stdout as ReadableStream<Uint8Array>) {
      buf += dec.decode(chunk, { stream: true });
      let nl = buf.indexOf("\n");
      while (nl !== -1) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (line) {
          const msg = JSON.parse(line);
          if (typeof msg.event !== "string") this.replies.get(Number(msg.id))?.(msg);
        }
        nl = buf.indexOf("\n");
      }
    }
  }

  call(op: string, args: Record<string, unknown> = {}): Promise<any> {
    const id = this.nextId++;
    return new Promise((done, fail) => {
      const timer = setTimeout(() => fail(new Error(`timeout: ${op}`)), 8000);
      this.replies.set(id, (msg) => {
        clearTimeout(timer);
        done(msg);
      });
      const stdin = this.proc.stdin as any;
      stdin.write(JSON.stringify({ id, op, args }) + "\n");
      stdin.flush();
    });
  }

  async kill() {
    this.proc.kill("SIGKILL");
    await this.proc.exited;
  }

  async close() {
    try {
      (this.proc.stdin as any).end();
    } catch {}
    await this.proc.exited;
  }
}

/** Places come from `$FAKE_DIR/places.json`; what a website answers is decided by its host name. */
const FAKE_SIDECAR = `#!/usr/bin/env bun
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { createInterface } from "node:readline";
const dir = process.env.FAKE_DIR;
const say = (m) => process.stdout.write(JSON.stringify(m) + "\\n");
let stuck = false;
for await (const line of createInterface({ input: process.stdin })) {
  if (stuck || !line.trim()) continue;
  if (line.includes('"shutdown"')) process.exit(0);
  const req = JSON.parse(line);
  if (req.command === "enrich_email") {
    const url = req.payload.url;
    appendFileSync(dir + "/asked.log", url + "\\n");
    const host = new URL(url).hostname;
    if (host.startsWith("found")) say({ id: req.id, ok: true, result: { status: "found", email: "hello@" + host, finalUrl: url } });
    else if (host.startsWith("none")) say({ id: req.id, ok: true, result: { status: "not_found", email: null, finalUrl: url } });
    else if (host.startsWith("retry")) say({ id: req.id, ok: false, error: { kind: "timeout", message: "site did not load", retryable: true } });
    else if (host.startsWith("broken")) say({ id: req.id, ok: false, error: { kind: "blocked_url", message: "address not allowed", retryable: false } });
    else if (host.startsWith("late")) say({ id: req.id, ok: true, result: existsSync(dir + "/heal") ? { status: "found", email: "hello@" + host, finalUrl: url } : { status: "not_found", email: null, finalUrl: url } });
    else if (host.startsWith("exit")) process.exit(1);
    else if (host.startsWith("flaky") && existsSync(dir + "/heal")) say({ id: req.id, ok: true, result: { status: "found", email: "hello@" + host, finalUrl: url } });
    else stuck = true; // hang / flaky: like the real sidecar, nothing behind a hung website is read
  } else if (line.includes("scrape_unit")) {
    for (const p of JSON.parse(readFileSync(dir + "/places.json", "utf8"))) say({ event: "result", address: "1 Test St", ...p });
    say({ id: req.id, ok: true, result: { places: [], placeUrls: [], reachedEnd: true } });
  }
}
`;

function site(name: string, extra: Record<string, string> = {}) {
  return { name, phone: "", email: "", website: `https://${name}.example.com/`, place_id: `id-${name}`, ...extra };
}

function freshDir(name: string, places: object[]): string {
  const dir = join(root, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "places.json"), JSON.stringify(places));
  return dir;
}

function query(dir: string, sql: string, ...args: string[]): any[] {
  const db = new Database(join(dir, "rustsale.db"));
  db.run("PRAGMA busy_timeout=5000");
  const rows = db.query(sql).all(...args);
  db.close();
  return rows;
}

function job(dir: string, id: string): any {
  return query(dir, "SELECT status, stage FROM google_maps_scrape_jobs WHERE id=?", id)[0];
}

function results(dir: string, id: string): Record<string, any> {
  const rows = query(
    dir,
    "SELECT name, enrichment_status, email, import_status, last_error_message FROM google_maps_scrape_results WHERE job_id=?",
    id,
  );
  return Object.fromEntries(rows.map((r) => [r.name, r]));
}

function asked(dir: string): string[] {
  const log = join(dir, "asked.log");
  if (!existsSync(log)) return [];
  return readFileSync(log, "utf8").split("\n").filter(Boolean).map((u) => new URL(u).hostname.split(".")[0]);
}

async function start(w: Worker, keyword = "cafe"): Promise<string> {
  const made = await w.call("googleMaps.createJob", { mode: "keyword", keyword, location: "Q1", headless: true });
  expect(made.err).toBeUndefined();
  expect((await w.call("googleMaps.resumeJob", { jobId: made.ok.id })).err).toBeUndefined();
  return made.ok.id;
}

async function until(check: () => boolean, ms = 8000): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (check()) return true;
    await Bun.sleep(50);
  }
  return false;
}

const settled = (dir: string, id: string) => until(() => !["queued", "running"].includes(job(dir, id).status));

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "rsale-655-"));
  const out = join(root, "bin");
  const build = Bun.spawnSync({
    cmd: [BUILD_SCRIPT, out],
    env: { ...process.env, RUL_STDLIB_DIR: process.env.RUL_STDLIB_DIR || "/home/arch/Project/rul/stdlib" },
  });
  if (build.exitCode !== 0) throw new Error(build.stderr.toString());
  bin = join(out, "rsale-scraper-worker");
  sidecar = join(root, "fake-sidecar");
  writeFileSync(sidecar, FAKE_SIDECAR);
  chmodSync(sidecar, 0o755);
}, 180_000);

afterEach(async () => {
  for (const w of live.splice(0)) await w.kill();
});

afterAll(() => {
  if (root) rmSync(root, { recursive: true, force: true });
});

describe("RS #655 email step", () => {
  test("asks only websites of places without a phone, then imports", async () => {
    const dir = freshDir("happy", [
      site("found-a"),
      site("none-b"),
      site("found-phone", { phone: "0901000001" }),
      { name: "no-site", phone: "", email: "", website: "", place_id: "id-no-site" },
    ]);
    const w = new Worker(dir);
    const id = await start(w);
    expect(await settled(dir, id)).toBe(true);
    expect(job(dir, id).status).toBe("completed");
    expect(asked(dir)).toEqual(["found-a", "none-b"]);
    const r = results(dir, id);
    expect(r["found-a"]).toMatchObject({ enrichment_status: "found", email: "hello@found-a.example.com", import_status: "imported" });
    expect(r["none-b"]).toMatchObject({ enrichment_status: "not_found", import_status: "skipped_no_contact" });
    expect(r["found-phone"]).toMatchObject({ enrichment_status: "not_found", import_status: "imported" });
    expect(r["no-site"]).toMatchObject({ enrichment_status: "not_found", import_status: "skipped_no_contact" });
  }, 20_000);

  test("errors leave the job partial, and retry email picks them up again", async () => {
    const dir = freshDir("errors", [site("retry-a"), site("broken-b"), site("found-c")]);
    const w = new Worker(dir);
    const id = await start(w);
    expect(await settled(dir, id)).toBe(true);
    expect(job(dir, id).status).toBe("partial");
    let r = results(dir, id);
    expect(r["retry-a"]).toMatchObject({ enrichment_status: "retry_wait", last_error_message: "site did not load" });
    expect(r["broken-b"]).toMatchObject({ enrichment_status: "failed", last_error_message: "address not allowed" });
    expect(r["found-c"]).toMatchObject({ enrichment_status: "found", import_status: "imported" });

    const again = await w.call("googleMapsMore.retryEmailEnrichment", { jobId: id });
    expect(again.err).toBeUndefined();
    expect(await until(() => asked(dir).length === 5 && job(dir, id).status === "partial")).toBe(true);
    expect(asked(dir).slice(3)).toEqual(["retry-a", "broken-b"]);
  }, 25_000);

  // RS #702: each write of the row is one commit, so a trigger sees every state a second connection could read.
  for (const [name, places, units, status] of [
    ["clean", ["found-a"], null, "completed"],
    ["email-errors", ["retry-a", "found-b"], null, "partial"],
    ["some-units-failed", ["found-a"], { failed: 1, processed: 1 }, "partial"],
    ["all-units-failed", ["retry-a"], { failed: 1, processed: 0 }, "failed"],
  ] as const) {
    test(`the final status is written once: ${name}`, async () => {
      const dir = freshDir(`once-${name}`, places.map((p) => site(p)));
      const w = new Worker(dir);
      const made = await w.call("googleMaps.createJob", { mode: "keyword", keyword: "cafe", location: "Q1", headless: true });
      const id = made.ok.id;
      query(dir, "CREATE TABLE seen (status TEXT, version INT, event_sequence INT, stamped INT, was_version INT, was_sequence INT)");
      query(
        dir,
        `CREATE TRIGGER seen_final AFTER UPDATE ON google_maps_scrape_jobs WHEN NEW.status NOT IN ('queued','running')
         BEGIN INSERT INTO seen VALUES (NEW.status, NEW.version, NEW.event_sequence, NEW.updated_at = NEW.completed_at, OLD.version, OLD.event_sequence); END`,
      );
      // Unit failures come from the Maps stage; set the counters the final statement reads.
      if (units) {
        query(
          dir,
          `CREATE TRIGGER units AFTER UPDATE OF stage ON google_maps_scrape_jobs WHEN NEW.stage='email_enrichment'
           BEGIN UPDATE google_maps_scrape_jobs SET failed_units=${units.failed}, processed_units=${units.processed} WHERE id=NEW.id; END`,
        );
      }
      expect((await w.call("googleMaps.resumeJob", { jobId: id })).err).toBeUndefined();
      expect(await settled(dir, id)).toBe(true);
      await w.close();
      const seen = query(dir, "SELECT * FROM seen");
      expect(seen.map((r) => r.status)).toEqual([status]);
      expect(seen[0]).toMatchObject({ version: seen[0].was_version + 1, event_sequence: seen[0].was_sequence + 1, stamped: 1 });
    }, 25_000);
  }

  test("retry email also takes places skipped before the step existed", async () => {
    const dir = freshDir("old-rows", [site("late-old")]);
    const w = new Worker(dir);
    const id = await start(w);
    expect(await settled(dir, id)).toBe(true);
    expect(results(dir, id)["late-old"].import_status).toBe("skipped_no_contact");
    query(dir, "UPDATE google_maps_scrape_results SET enrichment_status='skipped' WHERE job_id=?", id);
    writeFileSync(join(dir, "heal"), "");
    const again = await w.call("googleMapsMore.retryEmailEnrichment", { jobId: id });
    expect(again.err).toBeUndefined();
    expect(await until(() => results(dir, id)["late-old"].import_status === "imported")).toBe(true);
    expect(results(dir, id)["late-old"]).toMatchObject({ enrichment_status: "found", email: "hello@late-old.example.com" });
    expect(await settled(dir, id)).toBe(true);
    const nothing = await w.call("googleMapsMore.retryEmailEnrichment", { jobId: id });
    expect(nothing.err?.message ?? nothing.err).toBeDefined();
  }, 25_000);

  for (const [kind, message] of [
    ["hang", "email lookup did not answer in time"],
    ["exit", null],
  ] as const) {
    test(`a website that makes the sidecar ${kind} costs only itself, and the Maps lock is released`, async () => {
      const dir = freshDir(kind, [site(`${kind}-a`), site("found-b")]);
      const w = new Worker(dir, { RSALE_EMAIL_SITE_TIMEOUT_MS: "1500" });
      const id = await start(w);
      expect(await settled(dir, id)).toBe(true);
      expect(job(dir, id).status).toBe("partial");
      const r = results(dir, id);
      expect(r[`${kind}-a`].enrichment_status).toBe("retry_wait");
      if (message) expect(r[`${kind}-a`].last_error_message).toBe(message);
      expect(r["found-b"]).toMatchObject({ enrichment_status: "found", import_status: "imported" });

      const other = new Worker(dir);
      await start(other, "spa");
    }, 25_000);
  }

  for (const [op, status] of [
    ["googleMaps.pauseJob", "paused"],
    ["googleMaps.cancelJob", "cancelled"],
  ] as const) {
    for (const who of ["owner", "other"] as const) {
      test(`${op} from the ${who} worker stops between websites`, async () => {
        const dir = freshDir(`${status}-${who}`, [site("hang-a"), site("found-b")]);
        const owner = new Worker(dir);
        const id = await start(owner);
        expect(await until(() => asked(dir).length === 1)).toBe(true);
        expect(job(dir, id).stage).toBe("email_enrichment");
        const caller = who === "owner" ? owner : new Worker(dir);
        expect((await caller.call(op, { jobId: id })).err).toBeUndefined();
        expect(await until(() => results(dir, id)["hang-a"].enrichment_status === "pending")).toBe(true);
        await Bun.sleep(500);
        expect(job(dir, id).status).toBe(status);
        expect(asked(dir)).toEqual(["hang-a"]);
        expect(results(dir, id)["found-b"]).toMatchObject({ enrichment_status: "pending", import_status: "pending" });
      }, 25_000);
    }
  }

  test("resume after a killed worker continues with the website that was in flight", async () => {
    const dir = freshDir("resume", [site("flaky-a"), site("found-b")]);
    const first = new Worker(dir);
    const id = await start(first);
    expect(await until(() => asked(dir).length === 1)).toBe(true);
    await first.kill();
    writeFileSync(join(dir, "heal"), "");
    const second = new Worker(dir);
    expect(await until(() => job(dir, id).status === "interrupted")).toBe(true);
    expect((await second.call("googleMaps.resumeJob", { jobId: id })).err).toBeUndefined();
    expect(await settled(dir, id)).toBe(true);
    expect(job(dir, id).status).toBe("completed");
    expect(asked(dir)).toEqual(["flaky-a", "flaky-a", "found-b"]);
    expect(results(dir, id)["flaky-a"]).toMatchObject({ enrichment_status: "found", import_status: "imported" });
  }, 25_000);
});
