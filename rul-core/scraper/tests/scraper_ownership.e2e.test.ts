/**
 * RS #646: the app's scraper worker and the daemon's worker share one database.
 *
 * A job owned by a live worker is never marked `interrupted` by another one, only one Maps job runs per database, and the
 * job of a worker that died is still recovered. Fake sidecar only: nothing here talks to Google.
 */
import { describe, test, expect, beforeAll, afterAll, afterEach } from "bun:test";
import { Database } from "bun:sqlite";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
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

  constructor(dataDir: string, sidecarPath = sidecar) {
    this.proc = Bun.spawn({
      cmd: [bin, "--stdio", "--data-dir", dataDir],
      stdin: "pipe",
      stdout: "pipe",
      stderr: "ignore",
      env: { ...process.env, RUSTSALE_SIDECAR_PATH: sidecarPath },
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

  /** The abrupt case: no EOF, no chance to tidy up. */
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

function freshDir(name: string): string {
  const dir = join(root, name);
  mkdirSync(dir, { recursive: true });
  return dir;
}

/** The test's own reader. It waits like the workers do: a live owner looks at its job row and may hold the file. */
function openDb(dataDir: string): Database {
  const db = new Database(join(dataDir, "rustsale.db"));
  db.run("PRAGMA busy_timeout=5000");
  return db;
}

function row(dataDir: string, id: string): any {
  const db = openDb(dataDir);
  const r = db.query("SELECT status, event_sequence, last_error_message FROM google_maps_scrape_jobs WHERE id=?").get(id);
  db.close();
  return r;
}

function countRunning(dataDir: string): number {
  const db = openDb(dataDir);
  const r = db.query("SELECT COUNT(*) AS n FROM google_maps_scrape_jobs WHERE status='running'").get() as { n: number };
  db.close();
  return r.n;
}

async function newJob(w: Worker, keyword: string): Promise<string> {
  const r = await w.call("googleMaps.createJob", { mode: "keyword", keyword, location: "Q1", headless: true });
  expect(r.err).toBeUndefined();
  return r.ok.id;
}

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "rsale-646-"));
  const out = join(root, "bin");
  const build = Bun.spawnSync({
    cmd: [BUILD_SCRIPT, out],
    env: { ...process.env, RUL_STDLIB_DIR: process.env.RUL_STDLIB_DIR || "/home/arch/Project/rul/stdlib" },
  });
  if (build.exitCode !== 0) throw new Error(build.stderr.toString());
  bin = join(out, "rsale-scraper-worker");
  // A unit never finishes, so a started job stays running until its worker stops it or dies.
  sidecar = join(root, "hanging-sidecar.sh");
  writeFileSync(
    sidecar,
    `#!/usr/bin/env bash
while IFS= read -r line; do
  [[ "$line" == *'"shutdown"'* ]] && exit 0
done
`,
  );
  chmodSync(sidecar, 0o755);
});

afterEach(async () => {
  await Promise.all(live.splice(0).map((w) => w.kill()));
});

afterAll(() => {
  if (root) rmSync(root, { recursive: true, force: true });
});

describe("RS #646 one live owner per Maps database", () => {
  test("a second worker starting leaves the live worker's job alone and cannot start another", async () => {
    const dir = freshDir("second-worker");
    const a = new Worker(dir);
    const first = await newJob(a, "cafe");
    const second = await newJob(a, "spa");
    expect((await a.call("googleMaps.resumeJob", { jobId: first })).err).toBeUndefined();

    const b = new Worker(dir);
    expect((await b.call("ping")).ok).toBe("pong");
    expect(row(dir, first).status).toBe("running");

    const busy = await b.call("googleMaps.resumeJob", { jobId: second });
    expect(JSON.stringify(busy.err)).toContain("already active");
    expect(row(dir, second).status).toBe("queued");

    const asked = await b.call("googleMaps.createJob", { mode: "keyword", keyword: "gym", location: "Q1", start: true });
    expect(asked.ok.status).toBe("queued");
    expect(countRunning(dir)).toBe(1);

    // Once the owner lets go (pause), the other worker may run a job.
    expect((await a.call("googleMaps.pauseJob", { jobId: first })).err).toBeUndefined();
    expect((await b.call("googleMaps.resumeJob", { jobId: second })).err).toBeUndefined();
    expect(row(dir, second).status).toBe("running");
  });

  test("abrupt kill then reopen: the dead worker's job is interrupted and can be resumed", async () => {
    const dir = freshDir("abrupt-kill");
    const a = new Worker(dir);
    const job = await newJob(a, "cafe");
    await a.call("googleMaps.resumeJob", { jobId: job });
    await a.kill();
    expect(row(dir, job).status).toBe("running");

    const b = new Worker(dir);
    await b.call("ping");
    expect(row(dir, job).status).toBe("interrupted");
    expect((await b.call("googleMaps.resumeJob", { jobId: job })).err).toBeUndefined();
    expect(row(dir, job).status).toBe("running");
  });

  test("a worker that was already open recovers the dead owner's job when it starts its own", async () => {
    const dir = freshDir("survivor");
    const a = new Worker(dir);
    const orphan = await newJob(a, "cafe");
    const next = await newJob(a, "spa");
    await a.call("googleMaps.resumeJob", { jobId: orphan });
    const b = new Worker(dir);
    await b.call("ping");
    await a.kill();

    expect((await b.call("googleMaps.resumeJob", { jobId: next })).err).toBeUndefined();
    expect(row(dir, orphan).status).toBe("interrupted");
    expect(row(dir, next).status).toBe("running");
    expect(countRunning(dir)).toBe(1);
  });

  test("two workers starting at the same time: one recovery, one running job", async () => {
    for (let round = 0; round < 10; round++) {
      const dir = freshDir(`together-${round}`);
      const seed = new Worker(dir);
      const orphan = await newJob(seed, "cafe");
      const one = await newJob(seed, "spa");
      const two = await newJob(seed, "gym");
      await seed.call("googleMaps.resumeJob", { jobId: orphan });
      await seed.kill();
      const before = row(dir, orphan).event_sequence;

      const a = new Worker(dir);
      const b = new Worker(dir);
      const replies = await Promise.all([
        a.call("googleMaps.resumeJob", { jobId: one }),
        b.call("googleMaps.resumeJob", { jobId: two }),
      ]);
      // A loser of the race is told the engine is busy; never two winners.
      expect(replies.filter((r) => r.err === undefined).length).toBeLessThanOrEqual(1);
      expect(countRunning(dir)).toBeLessThanOrEqual(1);
      expect(row(dir, orphan).status).toBe("interrupted");
      expect(row(dir, orphan).event_sequence).toBe(before + 1);
      // And the database is not left stuck: whoever asks next gets to run.
      if (countRunning(dir) === 0) {
        expect((await a.call("googleMaps.resumeJob", { jobId: one })).err).toBeUndefined();
      }
      expect(countRunning(dir)).toBe(1);
      await Promise.all([a.kill(), b.kill()]);
    }
  }, 60_000);

  test("createJob rejects a null bbox corner", async () => {
    const w = new Worker(freshDir("null-bbox"));
    for (let corner = 0; corner < 4; corner++) {
      const bbox: Array<number | null> = [10.76, 10.78, 106.69, 106.71];
      bbox[corner] = null;
      const r = await w.call("googleMaps.createJob", { mode: "grid", keyword: "cafe", location: "Q1", bbox });
      expect(r.err?.code).toBe(-100);
    }
  });

  test("a missing sidecar ends the job with a clear error instead of leaving it running", async () => {
    const dir = freshDir("no-sidecar");
    const w = new Worker(dir, "/nonexistent/cloak-runtime");
    const job = await newJob(w, "cafe");
    const r = await w.call("googleMaps.resumeJob", { jobId: job });
    const deadline = Date.now() + 5000;
    while (row(dir, job).status === "running" && Date.now() < deadline) await Bun.sleep(100);
    const end = row(dir, job);
    expect(end.status).toBe("failed");
    expect(String(end.last_error_message)).toContain("sidecar is unavailable");
    // And the database is free again for the next job.
    expect(countRunning(dir)).toBe(0);
    expect(r).toBeDefined();
  }, 15_000);
});

/** A finished job with one result whose email step failed: what "retry email" acts on. */
async function finishedJobWithFailedEmail(w: Worker, dir: string): Promise<string> {
  const id = await newJob(w, "cafe");
  const db = new Database(join(dir, "rustsale.db"));
  db.query("UPDATE google_maps_scrape_jobs SET status='completed' WHERE id=?").run(id);
  db.query("UPDATE google_maps_scrape_units SET status='done' WHERE job_id=?").run(id);
  db.query(
    "INSERT INTO google_maps_scrape_results (id,job_id,source_unit_id,dedup_key,name,detail_status,enrichment_status,import_status,first_seen_at,last_seen_at) VALUES ('r1',?,'u1','k1','Cafe','done','failed','pending',datetime('now'),datetime('now'))",
  ).run(id);
  db.close();
  return id;
}

async function until(check: () => boolean | Promise<boolean>, ms = 4000): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await check()) return true;
    await Bun.sleep(100);
  }
  return false;
}

describe("RS #652 pause and cancel from the other worker", () => {
  for (const [op, status] of [
    ["googleMaps.pauseJob", "paused"],
    ["googleMaps.cancelJob", "cancelled"],
  ] as const) {
    test(`${op} stops the owner's running job`, async () => {
      const dir = freshDir(`remote-${status}`);
      const owner = new Worker(dir);
      const job = await newJob(owner, "cafe");
      const next = await newJob(owner, "spa");
      expect((await owner.call("googleMaps.resumeJob", { jobId: job })).err).toBeUndefined();

      const other = new Worker(dir);
      expect((await other.call(op, { jobId: job })).err).toBeUndefined();

      // The owner lets the database go only once its child is stopped.
      expect(await until(async () => (await other.call("googleMaps.resumeJob", { jobId: next })).err === undefined)).toBe(true);
      expect(row(dir, job).status).toBe(status);
      const db = new Database(join(dir, "rustsale.db"));
      const busy = db.query("SELECT COUNT(*) AS n FROM google_maps_scrape_units WHERE job_id=? AND status='running'").get(job) as { n: number };
      db.close();
      expect(busy.n).toBe(0);
    }, 15_000);
  }
});

describe("RS #652 retrying the email step", () => {
  test("without a scraper the job is not set to running", async () => {
    const dir = freshDir("email-no-sidecar");
    const w = new Worker(dir, "/nonexistent/cloak-runtime");
    const job = await finishedJobWithFailedEmail(w, dir);
    const r = await w.call("googleMapsMore.retryEmailEnrichment", { jobId: job });
    expect(JSON.stringify(r.err)).toContain("sidecar is unavailable");
    expect(row(dir, job).status).toBe("completed");
  });

  test("with a scraper the job does not stay running with nobody working on it", async () => {
    const dir = freshDir("email-sidecar");
    const w = new Worker(dir);
    const job = await finishedJobWithFailedEmail(w, dir);
    expect((await w.call("googleMapsMore.retryEmailEnrichment", { jobId: job })).err).toBeUndefined();
    expect(await until(() => row(dir, job).status === "completed")).toBe(true);
  }, 15_000);
});

describe("RS #652 what a second worker is told about the lock", () => {
  test("a lock file that cannot be opened is not reported as a running job", async () => {
    const dir = freshDir("lock-unopenable");
    // A directory in the lock file's place: opening it for writing fails for every user.
    mkdirSync(join(dir, "maps-job.lock"));
    const w = new Worker(dir);
    const job = await newJob(w, "cafe");
    const r = await w.call("googleMaps.resumeJob", { jobId: job });
    expect(JSON.stringify(r.err)).toContain("cannot open maps-job.lock");
    expect(JSON.stringify(r.err)).not.toContain("already active");
  });

  test("a job that just completed does not refuse the next one while its sidecar exits", async () => {
    const slow = join(root, "slow-exit-sidecar.sh");
    writeFileSync(
      slow,
      `#!/usr/bin/env bash
while IFS= read -r line; do
  if [[ "$line" == *'"shutdown"'* ]]; then sleep 0.6; exit 0; fi
  echo '{"event":"unit_done"}'
done
`,
    );
    chmodSync(slow, 0o755);
    const dir = freshDir("slow-exit");
    const owner = new Worker(dir, slow);
    const job = await newJob(owner, "cafe");
    const next = await newJob(owner, "spa");
    const other = new Worker(dir);
    const started = owner.call("googleMaps.resumeJob", { jobId: job });
    expect(await until(() => row(dir, job).status === "completed")).toBe(true);
    const r = await other.call("googleMaps.resumeJob", { jobId: next });
    expect(r.err).toBeUndefined();
    await started;
  }, 15_000);
});
