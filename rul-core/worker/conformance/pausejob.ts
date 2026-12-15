// RS-V4 #354: state machine of `googleMaps.pauseQueuedJob` against the real worker. No op of the worker creates a
// scrape job (the engine does), so the rows are seeded with the `sqlite3` CLI into the same data dir, then each
// status is driven through the op and the stored row is read back with `googleMaps.getJob`.
import process from "process";
import { RulWorker, WorkerError } from "./worker";

type Report = Record<string, unknown>;

async function outcome(p: Promise<unknown>): Promise<string> {
  return p.then(
    () => "ok",
    (e: unknown) => (e instanceof WorkerError ? `${e.code}: ${e.message}` : String(e)),
  );
}

/** Runs `sqlite3 <db> <sql>` in the data dir and resolves with its exit code. */
function sqlite(db: string, sql: string): Promise<number | null> {
  return new Promise((resolve, reject) => {
    try {
      const child = process.spawn("sqlite3", [db, sql], { lines: true }) as unknown as {
        on(event: string, handler: (payload: never) => void): unknown;
      };
      child.on("exit", ((info: { code: number | null }) => resolve(info.code)) as (p: never) => void);
    } catch (e) {
      reject(e);
    }
  });
}

const STATUSES = ["queued", "running", "paused", "completed", "cancelled", "failed", "partial", "interrupted"];

export async function pauseJob(w: RulWorker, strays: string[]): Promise<Report> {
  const out: Report = {};
  const pid = w.pid;
  const strayCount = strays.length;
  const db = "pause-job.db";
  const { h } = await w.call<{ h: number }>("db.open", { path: db, mode: "rw" });
  const values = STATUSES.map(
    (s) =>
      `('j-${s}','keyword','kw',1,'discovering','${s}','blocked',5,7,'2020-01-01T00:00:00Z','2020-01-01T00:00:00Z')`,
  ).join(",");
  out.seedExit = await sqlite(
    db,
    "INSERT INTO google_maps_scrape_jobs (id, mode, keyword, headless, stage, status, action_required, event_sequence, version, created_at, updated_at) VALUES " +
      values +
      ";",
  );
  const row = async (id: string) => {
    const j = await w.call<Record<string, unknown>>("googleMaps.getJob", { h, job_id: id });
    return {
      status: j.status,
      action_required: j.action_required ?? null,
      event_sequence: j.event_sequence,
      version: j.version,
      updated_at: j.updated_at,
    };
  };

  // queued -> paused: the row moves, the sequence and version rise by one, the action is cleared.
  const before = await row("j-queued");
  out.before = before;
  out.queued = await w.call("googleMaps.pauseQueuedJob", { h, job_id: "j-queued" });
  out.after = await row("j-queued");

  // Every other status is refused and its row is untouched.
  const refused: Record<string, string> = {};
  const untouched: Record<string, boolean> = {};
  for (const s of STATUSES.filter((s) => s !== "queued")) {
    const was = JSON.stringify(await row(`j-${s}`));
    refused[s] = await outcome(w.call("googleMaps.pauseQueuedJob", { h, job_id: `j-${s}` }));
    untouched[s] = JSON.stringify(await row(`j-${s}`)) === was;
  }
  out.refused = refused;
  out.untouched = untouched;

  // The same call again: the job is now paused, so it is refused (no second bump).
  out.again = await outcome(w.call("googleMaps.pauseQueuedJob", { h, job_id: "j-queued" }));
  out.afterAgain = await row("j-queued");

  // The idempotency key is accepted and ignored.
  out.keyedSeedExit = await sqlite(
    db,
    "INSERT INTO google_maps_scrape_jobs (id, mode, keyword, headless, stage, status, event_sequence, version, created_at, updated_at) VALUES ('j-keyed','keyword','kw',1,'queued','queued',0,0,'2020-01-01T00:00:00Z','2020-01-01T00:00:00Z');",
  );
  out.keyed = await w.call("googleMaps.pauseQueuedJob", { h, job_id: "j-keyed", idempotencyKey: "pause-1" });

  // Missing job, bad arguments, bad handle.
  out.missing = await outcome(w.call("googleMaps.pauseQueuedJob", { h, job_id: "no-such-job" }));
  const bad: Record<string, string> = {};
  const call = (name: string, args: Record<string, unknown>) =>
    outcome(w.call("googleMaps.pauseQueuedJob", args)).then((r) => {
      bad[name] = r;
    });
  await call("noJobId", { h });
  await call("emptyJobId", { h, job_id: "" });
  await call("longJobId", { h, job_id: "x".repeat(129) });
  await call("numberJobId", { h, job_id: 5 });
  await call("noHandle", { job_id: "j-queued" });
  await call("stringHandle", { h: String(h), job_id: "j-queued" });
  await call("zeroHandle", { h: 0, job_id: "j-queued" });
  await call("floatHandle", { h: 1.5, job_id: "j-queued" });
  await call("forgedHandle", { h: 12345, job_id: "j-queued" });
  out.bad = bad;
  out.max128 = await outcome(w.call("googleMaps.pauseQueuedJob", { h, job_id: "y".repeat(128) }));

  out.pong = await w.call("ping");
  out.samePid = w.pid === pid;
  out.noStrays = strays.length === strayCount;
  await w.call("db.close", { h });
  return out;
}
