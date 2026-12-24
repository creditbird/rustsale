/**
 * RS-V4 #354: the global FIFO coordinator of the Google Maps scraper queue.
 *
 * The engine runs ONE scrape job at a time. A job created while another one is `running` stays `queued`. When the running
 * job ends on its own (`completed`, `partial`, `failed`) or is cancelled (`cancelled`), the oldest `queued` job
 * (`created_at ASC`, tie-break `id ASC`) is started with `GoogleMaps.resumeJob` (`queued -> running`).
 *
 * This lives in the store layer and `Shell` starts it, so the queue keeps moving when the person has left the scraper
 * screen. It never starts a job on a `paused`, `paused_requires_action`, `paused_limit_reached`, `interrupted`,
 * `running` or `queued` event: a person who pauses the running job decides for themself what the queued one does.
 *
 * State machine (`S x E -> S'`, matches `is_valid_transition` in the engine):
 * - running  + done event(completed|partial|failed|cancelled) -> oldest queued becomes running
 * - running  + pause/interrupt/requires-action/limit event    -> nothing moves
 * - queued|paused + cancelled event (Huỷ on a waiting job)    -> nothing moves (only a cancelled RUNNING job frees the engine)
 * - queued   + resumeJob while another job runs               -> conflict ("is already active"), swallowed, list refreshed,
 *                                                                and tried again on the next look
 *
 * RS #652: a job the daemon's worker runs sends no event to this app, so the coordinator also looks at the list every
 * `WATCH_MS` and treats a job that reached an ended status like the event it never got. That covers a job that started and
 * ended between two looks (RS #663): first seen already ended, or `queued` then ended.
 */
import { GoogleMaps } from "./coreBridge";
import { emitCoreEvent, subscribeCoreEvents } from "./coreEventSource";
import { codeOf, startCore } from "./core";
import { isConflictMessage } from "./coreError";

export const SCRAPE_JOB_EVENT = "google-maps-scrape-job-event";

/** The event statuses after which the next queued job is pulled. Paused/interrupted ones are deliberately absent. */
export const DRAIN_STATUSES: readonly string[] = ["completed", "partial", "failed", "cancelled"];

/** The job fields the queue reads (`googleMaps.listJobs` already returns them). */
export interface QueueJob {
  id: string;
  status: string;
  created_at?: string | null;
  started_at?: string | null;
  /** Goes up each time the engine starts or resumes the job. */
  run_generation?: number | null;
}

/** The statuses of a job the person (or a limit) stopped: it is not running and is never an "ended" job that frees the engine. */
const STOPPED_STATUSES: readonly string[] = ["paused", "paused_requires_action", "paused_limit_reached", "interrupted"];

export interface ScraperQueueDeps {
  listJobs: () => Promise<unknown>;
  resumeJob: (jobId: string) => Promise<unknown>;
  emit: (name: string, payload: unknown) => void;
  subscribe: (listener: (name: string, payload: unknown) => void) => () => void;
  /** Waits `ms`; a test passes an instant one. */
  sleep?: (ms: number) => Promise<void>;
  /** Runs `run` every `ms` until the returned function is called. Without it the queue moves on events only. */
  every?: (ms: number, run: () => Promise<void>) => () => void;
}

/** The finished job's row can still read `running` for a moment after its event: look again this many times. */
const SETTLE_TRIES = 4;
const SETTLE_MS = 300;
export const WATCH_MS = 3000;
/** How many times a start that fails (not a conflict) is tried before the queue waits for another job to end. */
export const START_TRIES = 10;

export function realScraperQueueDeps(): ScraperQueueDeps {
  return {
    sleep: (ms) => new Promise((resolve) => { setTimeout(resolve, ms); }),
    every: (ms, run) => {
      const timer = setInterval(() => { void run(); }, ms);
      return () => clearInterval(timer);
    },
    // RS #414: `Shell` starts the queue synchronously at mount, before `startCore()` has wired `SCRAPER_JOB_KEYS` onto the Rul
    // worker. Wait for the core first, or the seed `listJobs` falls through to the engine path and spawns `rsale-scraper-worker`.
    listJobs: async () => {
      await startCore();
      return GoogleMaps.listJobs();
    },
    resumeJob: async (jobId) => {
      await startCore();
      return GoogleMaps.resumeJob(jobId);
    },
    emit: emitCoreEvent,
    subscribe: subscribeCoreEvents,
  };
}

/** The status carried by a scrape-job event payload, or `null` when the event has none (never throws). */
export function eventStatus(payload: unknown): string | null {
  if (payload === null || typeof payload !== "object") return null;
  const status = (payload as { status?: unknown }).status;
  return typeof status === "string" && status !== "" ? status : null;
}

/** True when this event means a job just ended and the queue may advance. */
export function shouldDrain(payload: unknown): boolean {
  const status = eventStatus(payload);
  return status !== null && DRAIN_STATUSES.includes(status);
}

/** FIFO order: `created_at` ascending, a missing or equal one falls back to `id` ascending. */
export function fifoOrder(a: QueueJob, b: QueueJob): number {
  const ca = a.created_at ?? "";
  const cb = b.created_at ?? "";
  if (ca !== cb) return ca < cb ? -1 : 1;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/** The `job_id` of an event payload, or `null`. */
export function eventJobId(payload: unknown): string | null {
  if (payload === null || typeof payload !== "object") return null;
  const id = (payload as { job_id?: unknown }).job_id;
  return typeof id === "string" && id !== "" ? id : null;
}

/** The queued job that runs next, `null` while one is running or none is queued. */
export function nextQueued(jobs: readonly QueueJob[]): QueueJob | null {
  if (jobs.some((j) => j.status === "running")) return null;
  const queued = jobs.filter((j) => j.status === "queued").sort(fifoOrder);
  return queued[0] ?? null;
}

function isConflict(e: unknown): boolean {
  return codeOf(e) === "conflict" || isConflictMessage(e instanceof Error ? e.message : String(e));
}

/**
 * Starts the coordinator: listens to scrape-job events and drains the queue on a finished job. Returns the stop function.
 * `drain` is also returned through `drainScraperQueue` so a test can call it without an event.
 */
export function startScraperQueue(deps: ScraperQueueDeps = realScraperQueueDeps()): () => void {
  let draining = false;
  let again = false;
  /** The last pull was refused or failed: try again on the next look. */
  let waiting = false;
  /** Starts that failed in a row for another reason than a conflict (RS #663). */
  let failures = 0;
  /** A list has been read, so a job missing from `lastStatus` is new and not history. */
  let listed = false;
  /**
   * The last status seen per job (seeded from `listJobs`, then kept by events). A `cancelled` event only frees the engine when
   * the cancelled job was `running`: cancelling a `queued` or `paused` job (Job1 paused, Job2 queued -> Huỷ) must not pull Job3.
   */
  const lastStatus = new Map<string, string>();
  /** `run_generation` per job as last listed: it shows a job resumed and paused again while its status reads the same. */
  const lastRun = new Map<string, number>();
  /** Pause/interrupt/limit events so far: one that arrives while a start is in flight must survive that start's failure. */
  let stops = 0;
  const drain = async (endedJobId: string | null, requireStarted: boolean): Promise<void> => {
    // Single flight: an event that arrives mid-drain asks for one more pass instead of racing the first one.
    if (draining) { again = true; return; }
    draining = true;
    if (endedJobId !== null) failures = 0;
    // A retry skips the `requireStarted` check, so it is only asked for once that check has passed.
    let checked = !requireStarted;
    let stopsBefore = stops;
    try {
      do {
        again = false;
        waiting = false;
        stopsBefore = stops;
        let jobs = (await deps.listJobs()) as QueueJob[];
        // The ended job's row can lag its event: wait for it to leave `running` before judging "someone else runs".
        for (let i = 0; i < SETTLE_TRIES && endedJobId !== null && jobs.some((j) => j.id === endedJobId && j.status === "running"); i += 1) {
          await (deps.sleep ?? (() => Promise.resolve()))(SETTLE_MS);
          jobs = (await deps.listJobs()) as QueueJob[];
        }
        if (requireStarted) {
          // A `cancelled` event of a job whose history is unknown: only a job that really started (`started_at`) while no job sits paused
          // frees the engine; a queued job cancelled on its own never started, and a paused one is the person's decision.
          const ended = jobs.find((j) => j.id === endedJobId);
          if (ended === undefined || ended.started_at === null || ended.started_at === undefined || jobs.some((j) => STOPPED_STATUSES.includes(j.status))) continue;
          checked = true;
        }
        const next = nextQueued(jobs);
        if (next === null) continue;
        try {
          await deps.resumeJob(next.id);
          failures = 0;
        } catch (e) {
          // The person (or a late event) started a job first: not an error, no toast; the screen only refreshes.
          if (!isConflict(e)) throw e;
          failures = 0;
          waiting = stops === stopsBefore;
        }
        deps.emit(SCRAPE_JOB_EVENT, { job_id: next.id, status: "running" });
      } while (again);
    } catch {
      // The coordinator is background work: a failed list/resume must not surface as a toast on an unrelated screen.
      // It is tried again on the next looks (the worker may be restarting), then left to the next finished job.
      failures += 1;
      waiting = checked && failures < START_TRIES && stops === stopsBefore;
    } finally {
      draining = false;
    }
  };
  // Seed what each job was doing when the app opened, so the first `cancelled` event already has a history. Events win over the seed.
  void (async () => {
    try {
      for (const j of (await deps.listJobs()) as QueueJob[]) {
        if (!lastStatus.has(j.id)) lastStatus.set(j.id, j.status);
        if (!lastRun.has(j.id) && typeof j.run_generation === "number") lastRun.set(j.id, j.run_generation);
      }
      listed = true;
    } catch { /* the fallback in `drain` covers an unseeded job */ }
  })();
  const watch = async (): Promise<void> => {
    if (draining) return;
    let jobs: QueueJob[];
    try {
      jobs = (await deps.listJobs()) as QueueJob[];
    } catch {
      return; // Looked at again on the next tick.
    }
    let ended: string | null = null;
    /** A job that ended as `cancelled` without being seen running: it frees the engine only if it had started. */
    let cancelled: string | null = null;
    for (const job of jobs) {
      const before = lastStatus.get(job.id);
      lastStatus.set(job.id, job.status);
      const runBefore = lastRun.get(job.id);
      if (typeof job.run_generation === "number") lastRun.set(job.id, job.run_generation);
      const ranAgain = runBefore !== undefined && typeof job.run_generation === "number" && job.run_generation !== runBefore;
      // RS #669: resumed and paused again between two looks, so only the generation shows it.
      if (ranAgain && STOPPED_STATUSES.includes(job.status)) waiting = false;
      if (before === job.status) continue;
      // RS #669: a job stopped since the last look, even one started and paused between two looks, ends the retry.
      if (listed && STOPPED_STATUSES.includes(job.status)) waiting = false;
      if (before === "running") {
        if (DRAIN_STATUSES.includes(job.status)) ended = job.id;
      } else if (listed && (before === undefined || before === "queued") && DRAIN_STATUSES.includes(job.status)) {
        if (job.status === "cancelled") cancelled = job.id;
        else ended = job.id;
      }
    }
    listed = true;
    if (ended !== null || waiting) await drain(ended, false);
    else if (cancelled !== null) await drain(cancelled, true);
  };
  const stopWatch = deps.every?.(WATCH_MS, watch);
  const unsubscribe = deps.subscribe((name, payload) => {
    if (name !== SCRAPE_JOB_EVENT) return;
    const status = eventStatus(payload);
    const jobId = eventJobId(payload);
    if (status === null) return;
    const before = jobId === null ? undefined : lastStatus.get(jobId);
    if (jobId !== null) lastStatus.set(jobId, status);
    // RS #669: a pause (or interrupt/limit) leaves the queued job to the person, so a pending retry is dropped.
    if (STOPPED_STATUSES.includes(status)) { stops += 1; waiting = false; }
    if (!shouldDrain(payload)) return;
    // Only a job that ran can end as completed/partial/failed; `cancelled` also comes from queued/paused jobs.
    if (status !== "cancelled") { void drain(jobId, false); return; }
    if (before === "running") void drain(jobId, false);
    else if (before === undefined) void drain(jobId, true);
  });
  return () => {
    stopWatch?.();
    unsubscribe();
  };
}

/** One drain pass without an event, for tests and for a manual "run the queue" action. */
export async function drainScraperQueue(deps: ScraperQueueDeps = realScraperQueueDeps()): Promise<string | null> {
  const next = nextQueued((await deps.listJobs()) as QueueJob[]);
  if (next === null) return null;
  try {
    await deps.resumeJob(next.id);
  } catch (e) {
    if (!isConflict(e)) throw e;
  }
  deps.emit(SCRAPE_JOB_EVENT, { job_id: next.id, status: "running" });
  return next.id;
}
