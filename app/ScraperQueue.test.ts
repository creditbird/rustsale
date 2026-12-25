// RS-V4 #354: unit tests of the global FIFO coordinator (`stores/scraperQueue.ts`) with fake dependencies, and of the
// conflict classification of a refused state transition. They lock the `S x E -> S'` matrix of the scrape queue:
// only a job that ENDED (completed/partial/failed/cancelled) pulls the next queued one; a pause never does.
import { expect, test } from "nsh/test";
import { configureCoreRuntime, failure } from "./stores/core";
import { registerRulPort } from "./stores/coreBridge";
import { resetRoute, setRouteAllForTests } from "./stores/coreRoute";
import { CoreError, asCoreError, isConflictMessage, isStateConflict } from "./stores/coreError";
import { mapEngineError } from "./stores/engineBridge";
import {
  DRAIN_STATUSES,
  SCRAPE_JOB_EVENT,
  START_TRIES,
  drainScraperQueue,
  eventJobId,
  eventStatus,
  fifoOrder,
  nextQueued,
  realScraperQueueDeps,
  shouldDrain,
  startScraperQueue,
  type QueueJob,
  type ScraperQueueDeps,
} from "./stores/scraperQueue";
import { SCRAPER_JOB_KEYS, scraperHandlers } from "./stores/scraperWorker";
import type { CrmWorker } from "./stores/crmWorker";
import { WorkerError } from "./worker/errors";

const j = (id: string, status: string, created_at?: string | null, started_at?: string | null): QueueJob => ({ id, status, created_at, started_at });

interface Rig {
  jobs: QueueJob[];
  /** each `listJobs` call returns the next snapshot (the last one repeats) when set. */
  snapshots: QueueJob[][] | null;
  resumed: string[];
  emitted: Array<{ name: string; payload: unknown }>;
  listCalls: number;
  resumeError: Error | null;
  sleeps: number[];
  fire: (name: string, payload: unknown) => void;
  stopped: boolean;
  deps: ScraperQueueDeps;
}
function rig(jobs: QueueJob[]): Rig {
  const r: Rig = {
    jobs, snapshots: null, resumed: [], emitted: [], listCalls: 0, resumeError: null, sleeps: [], stopped: false,
    fire: () => undefined,
    deps: undefined as unknown as ScraperQueueDeps,
  };
  let listener: ((name: string, payload: unknown) => void) | null = null;
  r.deps = {
    listJobs: async () => {
      r.listCalls += 1;
      if (r.snapshots !== null) return r.snapshots[Math.min(r.listCalls - 1, r.snapshots.length - 1)];
      return r.jobs.map((x) => ({ ...x }));
    },
    resumeJob: async (id) => {
      if (r.resumeError !== null) throw r.resumeError;
      r.resumed.push(id);
      return { id };
    },
    emit: (name, payload) => { r.emitted.push({ name, payload }); },
    subscribe: (l) => { listener = l; return () => { r.stopped = true; listener = null; }; },
    sleep: async (ms) => { r.sleeps.push(ms); },
  };
  r.fire = (name, payload) => { listener?.(name, payload); };
  return r;
}
/** Lets the coordinator's async drain run to its end. */
const settle = async () => { for (let i = 0; i < 30; i += 1) await Promise.resolve(); await new Promise<void>((resolve) => { setTimeout(resolve, 5); }); };

// ── pure helpers ───────────────────────────────────────────────────────────────────────────────────────────────

test("Q-1: only ended statuses drain the queue; pause/interrupt/requires-action/limit/running/queued never do", () => {
  expect([...DRAIN_STATUSES].sort()).toEqual(["cancelled", "completed", "failed", "partial"]);
  for (const s of ["completed", "partial", "failed", "cancelled"]) expect(shouldDrain({ job_id: "a", status: s })).toBe(true);
  for (const s of ["paused", "paused_requires_action", "paused_limit_reached", "interrupted", "running", "queued", "weird", ""]) {
    expect(shouldDrain({ job_id: "a", status: s })).toBe(false);
  }
  expect(shouldDrain(null)).toBe(false);
  expect(shouldDrain(undefined)).toBe(false);
  expect(shouldDrain({})).toBe(false);
  expect(shouldDrain({ status: 3 })).toBe(false);
  expect(shouldDrain("completed")).toBe(false);
  expect(eventStatus({ status: "failed" })).toBe("failed");
  expect(eventStatus({ status: 1 })).toBeNull();
  expect(eventJobId({ job_id: "x" })).toBe("x");
  expect(eventJobId({ job_id: 4 })).toBeNull();
  expect(eventJobId(null)).toBeNull();
});

test("Q-2: FIFO is created_at ASC, ties and missing created_at fall back to id ASC", () => {
  const sorted = (jobs: QueueJob[]) => [...jobs].sort(fifoOrder).map((x) => x.id);
  expect(sorted([j("c", "queued", "2026-01-03"), j("a", "queued", "2026-01-01"), j("b", "queued", "2026-01-02")])).toEqual(["a", "b", "c"]);
  expect(sorted([j("b", "queued", "2026-01-01"), j("a", "queued", "2026-01-01")])).toEqual(["a", "b"]);
  expect(sorted([j("b", "queued"), j("a", "queued", null), j("c", "queued", "")])).toEqual(["a", "b", "c"]);
});

test("Q-3: nextQueued is the oldest queued job, and null while any job runs or none is queued", () => {
  expect(nextQueued([j("r", "running", "1"), j("q", "queued", "2")])).toBeNull();
  expect(nextQueued([j("p", "paused", "1"), j("q2", "queued", "3"), j("q1", "queued", "2")])?.id).toBe("q1");
  expect(nextQueued([j("p", "paused", "1"), j("i", "interrupted", "2"), j("d", "completed", "3")])).toBeNull();
  expect(nextQueued([])).toBeNull();
});

// ── the coordinator ───────────────────────────────────────────────────────────────────────────────────────────

test("Q-4: a completed/partial/failed/cancelled event pulls the OLDEST queued job to running (resumeJob) and refreshes the screen", async () => {
  for (const status of ["completed", "partial", "failed", "cancelled"]) {
    const r = rig([j("j1", status, "1"), j("j3", "queued", "3"), j("j2", "queued", "2")]);
    const stop = startScraperQueue(r.deps);
    // Job1 ran first: its running event is how the coordinator knows a cancel frees the engine.
    r.fire(SCRAPE_JOB_EVENT, { job_id: "j1", status: "running" });
    r.fire(SCRAPE_JOB_EVENT, { job_id: "j1", sequence: 5, status });
    await settle();
    expect(r.resumed).toEqual(["j2"]);
    expect(r.emitted).toEqual([{ name: SCRAPE_JOB_EVENT, payload: { job_id: "j2", status: "running" } }]);
    stop();
  }
});

test("Q-5: a paused/interrupted/requires-action/limit/running/queued event never starts a queued job", async () => {
  const r = rig([j("j1", "paused", "1"), j("j2", "queued", "2")]);
  const stop = startScraperQueue(r.deps);
  for (const status of ["paused", "paused_requires_action", "paused_limit_reached", "interrupted", "running", "queued"]) {
    r.fire(SCRAPE_JOB_EVENT, { job_id: "j1", status });
  }
  r.fire(SCRAPE_JOB_EVENT, { job_id: "j1" });
  r.fire(SCRAPE_JOB_EVENT, null);
  r.fire("some-other-event", { job_id: "j1", status: "completed" });
  await settle();
  expect(r.resumed).toEqual([]);
  expect(r.listCalls).toBe(1); // only the start-up seed; no event drained
  expect(r.emitted).toEqual([]);
  stop();
  expect(r.stopped).toBe(true);
});

test("Q-6: while another job still runs, nothing starts (the paused Job1 case: Job2 waits for the person)", async () => {
  const running = rig([j("j9", "running", "1"), j("j2", "queued", "2")]);
  const stop = startScraperQueue(running.deps);
  running.fire(SCRAPE_JOB_EVENT, { job_id: "j8", status: "completed" });
  await settle();
  expect(running.resumed).toEqual([]);
  expect(running.emitted).toEqual([]);
  stop();
  // a paused job in the list does not block the queue once another one ends
  const paused = rig([j("j1", "paused", "1"), j("j0", "completed", "0"), j("j2", "queued", "2")]);
  const stop2 = startScraperQueue(paused.deps);
  paused.fire(SCRAPE_JOB_EVENT, { job_id: "j0", status: "completed" });
  await settle();
  expect(paused.resumed).toEqual(["j2"]);
  stop2();
});

test("Q-7: an empty queue does nothing; a conflict from resumeJob is swallowed and the screen is refreshed", async () => {
  const empty = rig([j("j1", "completed", "1")]);
  const stopA = startScraperQueue(empty.deps);
  empty.fire(SCRAPE_JOB_EVENT, { job_id: "j1", status: "completed" });
  await settle();
  expect(empty.resumed).toEqual([]);
  expect(empty.emitted).toEqual([]);
  stopA();

  for (const text of ["scrape job is already active", "invalid transition from running to running"]) {
    const r = rig([j("j1", "completed", "1"), j("j2", "queued", "2")]);
    r.resumeError = new CoreError("conflict", text);
    const stop = startScraperQueue(r.deps);
    r.fire(SCRAPE_JOB_EVENT, { job_id: "j1", status: "failed" });
    await settle();
    expect(r.emitted).toEqual([{ name: SCRAPE_JOB_EVENT, payload: { job_id: "j2", status: "running" } }]);
    stop();
  }
  // an untyped worker error carrying the conflict sentence is a conflict too
  const raw = rig([j("j1", "completed", "1"), j("j2", "queued", "2")]);
  raw.resumeError = new Error("scrape job is already active");
  const stopRaw = startScraperQueue(raw.deps);
  raw.fire(SCRAPE_JOB_EVENT, { job_id: "j1", status: "completed" });
  await settle();
  expect(raw.emitted).toHaveLength(1);
  stopRaw();
});

test("Q-8: any other failure stays in the background: no throw, no emit, and the next event drains again", async () => {
  const r = rig([j("j1", "completed", "1"), j("j2", "queued", "2")]);
  r.resumeError = new CoreError("internal", "boom");
  const stop = startScraperQueue(r.deps);
  r.fire(SCRAPE_JOB_EVENT, { job_id: "j1", status: "completed" });
  await settle();
  expect(r.emitted).toEqual([]);
  r.resumeError = null;
  r.fire(SCRAPE_JOB_EVENT, { job_id: "j1", status: "completed" });
  await settle();
  expect(r.resumed).toEqual(["j2"]);
  stop();
});

test("Q-9: single flight: a burst of ended events resumes the queued job exactly once", async () => {
  const r = rig([j("j1", "completed", "1"), j("j2", "queued", "2")]);
  // after the first resume the engine reports j2 running, so a second pass finds nothing to start
  r.deps.resumeJob = async (id) => { r.resumed.push(id); r.jobs = r.jobs.map((x) => (x.id === id ? { ...x, status: "running" } : x)); return { id }; };
  const stop = startScraperQueue(r.deps);
  for (let i = 0; i < 5; i += 1) r.fire(SCRAPE_JOB_EVENT, { job_id: "j1", status: "completed" });
  await settle();
  expect(r.resumed).toEqual(["j2"]);
  stop();
});

test("Q-10: an ended job whose row still reads running is waited for, then the queue moves", async () => {
  const r = rig([]);
  r.snapshots = [
    [j("j1", "running", "1"), j("j2", "queued", "2")], // the start-up seed
    [j("j1", "running", "1"), j("j2", "queued", "2")],
    [j("j1", "running", "1"), j("j2", "queued", "2")],
    [j("j1", "completed", "1"), j("j2", "queued", "2")],
  ];
  const stop = startScraperQueue(r.deps);
  r.fire(SCRAPE_JOB_EVENT, { job_id: "j1", status: "completed" });
  await settle();
  expect(r.sleeps.length).toBe(2);
  expect(r.resumed).toEqual(["j2"]);
  stop();
});

test("Q-11: drainScraperQueue starts the oldest queued job once, or none", async () => {
  const r = rig([j("a", "queued", "5"), j("b", "queued", "4"), j("c", "paused", "1")]);
  expect(await drainScraperQueue(r.deps)).toBe("b");
  expect(r.resumed).toEqual(["b"]);
  const none = rig([j("a", "running", "1"), j("b", "queued", "2")]);
  expect(await drainScraperQueue(none.deps)).toBeNull();
  expect(none.resumed).toEqual([]);
});

// ── cancel of a waiting job must not pull the queue (Nakroth review of #354) ──────────────────────────────────

test("Q-16: cancelling the RUNNING job pulls the next queued one (running event seen, or running at app open)", async () => {
  // (a) the running event was seen
  const seen = rig([j("j1", "cancelled", "1", "t"), j("j2", "queued", "2")]);
  const stopA = startScraperQueue(seen.deps);
  seen.fire(SCRAPE_JOB_EVENT, { job_id: "j1", status: "running" });
  seen.fire(SCRAPE_JOB_EVENT, { job_id: "j1", status: "cancelled" });
  await settle();
  expect(seen.resumed).toEqual(["j2"]);
  stopA();
  // (b) the job was already running when the app opened: the seed from listJobs knows it
  const seeded = rig([j("j1", "running", "1", "t"), j("j2", "queued", "2")]);
  const stopB = startScraperQueue(seeded.deps);
  await settle();
  seeded.jobs = [j("j1", "cancelled", "1", "t"), j("j2", "queued", "2")];
  seeded.fire(SCRAPE_JOB_EVENT, { job_id: "j1", status: "cancelled" });
  await settle();
  expect(seeded.resumed).toEqual(["j2"]);
  stopB();
});

test("Q-17: Job1 paused, Huỷ on queued Job2 -> Job3 stays queued (a cancelled queued job never frees the engine)", async () => {
  const r = rig([j("j1", "running", "1", "t"), j("j2", "queued", "2"), j("j3", "queued", "3")]);
  const stop = startScraperQueue(r.deps);
  await settle();
  r.jobs = [j("j1", "paused", "1", "t"), j("j2", "queued", "2"), j("j3", "queued", "3")];
  r.fire(SCRAPE_JOB_EVENT, { job_id: "j1", status: "paused" });
  r.jobs = [j("j1", "paused", "1", "t"), j("j2", "cancelled", "2"), j("j3", "queued", "3")];
  r.fire(SCRAPE_JOB_EVENT, { job_id: "j2", status: "queued" });
  r.fire(SCRAPE_JOB_EVENT, { job_id: "j2", status: "cancelled" });
  await settle();
  expect(r.resumed).toEqual([]);
  expect(r.emitted).toEqual([]);
  stop();
});

test("Q-18: Huỷ on the PAUSED Job1 -> Job2 stays queued too; a job seen paused or queued at app open behaves the same", async () => {
  const r = rig([j("j1", "paused", "1", "t"), j("j2", "queued", "2")]);
  const stop = startScraperQueue(r.deps);
  await settle();
  r.jobs = [j("j1", "cancelled", "1", "t"), j("j2", "queued", "2")];
  r.fire(SCRAPE_JOB_EVENT, { job_id: "j1", status: "cancelled" });
  // the event the pause itself produced, then the cancel of that paused job
  r.fire(SCRAPE_JOB_EVENT, { job_id: "j3", status: "paused" });
  r.fire(SCRAPE_JOB_EVENT, { job_id: "j3", status: "cancelled" });
  await settle();
  expect(r.resumed).toEqual([]);
  stop();
});

test("Q-19: a cancelled event of a job with no history needs started_at and no paused job; completed/failed always drain", async () => {
  // a job that never started (queued, cancelled on its own) frees nothing
  const never = rig([j("j1", "cancelled", "1", null), j("j2", "queued", "2")]);
  never.deps.listJobs = async () => never.jobs.map((x) => ({ ...x }));
  const stopA = startScraperQueue({ ...never.deps, listJobs: async () => { throw new Error("seed unavailable"); } , subscribe: never.deps.subscribe });
  never.deps.listJobs = async () => never.jobs.map((x) => ({ ...x }));
  never.fire(SCRAPE_JOB_EVENT, { job_id: "j1", status: "cancelled" });
  await settle();
  expect(never.resumed).toEqual([]);
  stopA();
  // started + nothing paused -> the engine is free
  const started = rig([j("j1", "cancelled", "1", "t"), j("j2", "queued", "2")]);
  const stopB = startScraperQueue(started.deps);
  started.fire(SCRAPE_JOB_EVENT, { job_id: "j1", status: "cancelled" });
  await settle();
  expect(started.resumed).toEqual(["j2"]);
  stopB();
  // started but another job sits paused -> the person is mid-decision
  const held = rig([j("j1", "cancelled", "1", "t"), j("jp", "paused", "0", "t"), j("j2", "queued", "2")]);
  const stopC = startScraperQueue(held.deps);
  held.fire(SCRAPE_JOB_EVENT, { job_id: "j9", status: "cancelled" });
  held.jobs = [j("j9", "cancelled", "1", "t"), j("jp", "paused", "0", "t"), j("j2", "queued", "2")];
  held.fire(SCRAPE_JOB_EVENT, { job_id: "j9", status: "cancelled" });
  await settle();
  expect(held.resumed).toEqual([]);
  stopC();
  // completed / partial / failed never need history
  for (const status of ["completed", "partial", "failed"]) {
    const r = rig([j("j1", status, "1"), j("j2", "queued", "2")]);
    const stop = startScraperQueue(r.deps);
    r.fire(SCRAPE_JOB_EVENT, { job_id: "j1", status });
    await settle();
    expect(r.resumed).toEqual(["j2"]);
    stop();
  }
});

// ── conflict classification ───────────────────────────────────────────────────────────────────────────────────

const CONFLICT_TEXTS = [
  "only a running scrape job can be paused",
  "only a running scrape job can change stage",
  "only a queued scrape job can be paused",
  "only terminal scrape jobs can be deleted",
  "scrape job is already active",
  "campaign cannot start from running",
  "cannot confirm action from completed",
  "scrape job cannot be cancelled from completed",
  "scrape job cannot pause from paused",
  "invalid transition from running to paused",
  "scrape job requires action confirmation",
  "retry requires a partial scrape job",
  "scrape job has no failed email enrichment",
  "scrape job changed while enriching",
  "worker lost a lease on the job",
];

test("Q-12: every state-machine refusal is CoreError(conflict), asks for a refresh and says the new sentence", () => {
  for (const text of CONFLICT_TEXTS) {
    expect(isStateConflict(text)).toBe(true);
    expect(isConflictMessage(text)).toBe(true);
    const viaWorker = asCoreError(new WorkerError("APP_ERROR", text, true));
    expect(viaWorker instanceof CoreError).toBe(true);
    expect((viaWorker as CoreError).code).toBe("conflict");
    const viaEngine = mapEngineError(new WorkerError(-100, text, true));
    expect((viaEngine as CoreError).code).toBe("conflict");
    const f = failure(viaWorker);
    expect(f.code).toBe("conflict");
    expect(f.action).toBe("refresh");
    expect(f.message).toBe("Trạng thái tác vụ vừa thay đổi. Đã cập nhật lại danh sách.");
  }
});

test("Q-13: a real validation error stays invalid_request, a missing row stays not_found, a lost channel stays unavailable", () => {
  expect((asCoreError(new WorkerError("APP_ERROR", "keyword is required", true)) as CoreError).code).toBe("invalid_request");
  expect((asCoreError(new WorkerError("APP_ERROR", "unsupported channel", true)) as CoreError).code).toBe("invalid_request");
  expect((asCoreError(new WorkerError("APP_ERROR", "scrape job was not found", true)) as CoreError).code).toBe("not_found");
  expect((asCoreError(new WorkerError("APP_ERROR", "account already disconnected", true)) as CoreError).code).toBe("unavailable");
  expect((mapEngineError(new WorkerError(-100, "keyword is required", true)) as CoreError).code).toBe("invalid_request");
  expect(isStateConflict("keyword is required")).toBe(false);
});

// ── the new worker command ────────────────────────────────────────────────────────────────────────────────────

test("Q-14: GoogleMaps.pauseQueuedJob is a worker job command that sends googleMaps.pauseQueuedJob {job_id}", async () => {
  expect(SCRAPER_JOB_KEYS).toContain("GoogleMaps.pauseQueuedJob");
  const calls: Array<{ op: string; args: unknown }> = [];
  const worker: CrmWorker = { call: async (op, args) => { calls.push({ op, args }); return { id: "q1", status: "paused" }; } };
  const got = await scraperHandlers(worker)["GoogleMaps.pauseQueuedJob"]?.(["q1"]);
  expect(got).toEqual({ id: "q1", status: "paused" });
  expect(calls).toEqual([{ op: "googleMaps.pauseQueuedJob", args: { job_id: "q1" } }]);
});

test("Q-15: pauseQueuedJob refusals reach the caller as conflict / not_found", async () => {
  const refuse = (text: string): CrmWorker => ({ call: async () => { throw new WorkerError("APP_ERROR", text, true); } });
  for (const text of ["scrape job is already active", "only a queued scrape job can be paused"]) {
    let caught: unknown = null;
    try { await scraperHandlers(refuse(text))["GoogleMaps.pauseQueuedJob"]?.(["q1"]); } catch (e) { caught = e; }
    expect(caught).not.toBeNull();
    expect((asCoreError(caught) as CoreError).code).toBe("conflict");
  }
  let nf: unknown = null;
  try { await scraperHandlers(refuse("scrape job was not found"))["GoogleMaps.pauseQueuedJob"]?.(["zz"]); } catch (e) { nf = e; }
  expect((asCoreError(nf) as CoreError).code).toBe("not_found");
});

test("RS #414: realScraperQueueDeps().listJobs()/resumeJob() wait for startCore() (SCRAPER_JOB_KEYS wired) before GoogleMaps", async () => {
  const order: string[] = [];
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  configureCoreRuntime({
    isWorkerEnabled: () => false,
    connectWorker: async () => {
      order.push("connect:start");
      await gate;
      order.push("connect:done");
    },
  });
  resetRoute();
  registerRulPort({
    call: async (mod, cmd) => {
      order.push(`${mod}.${cmd}`);
      return [];
    },
  });
  setRouteAllForTests(true);
  try {
    const deps = realScraperQueueDeps();
    const listing = deps.listJobs();
    const resuming = deps.resumeJob("job-1");
    await new Promise((resolve) => { setTimeout(resolve, 5); });
    // core is still booting: nothing may have reached GoogleMaps (that is what spawned rsale-scraper-worker)
    expect(order).toEqual(["connect:start"]);
    release();
    await listing;
    await resuming;
    expect(order).toEqual(["connect:start", "connect:done", "GoogleMaps.listJobs", "GoogleMaps.resumeJob"]);
  } finally {
    resetRoute();
    registerRulPort(null);
    configureCoreRuntime(null);
  }
});

// ── RS #652: the daemon's worker sends this app no event ──────────────────────────────────────────────────────

/** The rig plus a hand-cranked clock: `tick` is one periodic look at the list. */
function watched(jobs: QueueJob[]) {
  const r = rig(jobs);
  const clock = { run: null as (() => Promise<void>) | null, stopped: false };
  r.deps.every = (_ms, run) => { clock.run = run; return () => { clock.stopped = true; }; };
  const tick = async () => { await clock.run?.(); await settle(); };
  return { r, clock, tick };
}

test("Q-W1: a queued job starts when the daemon's job ends, without any event", async () => {
  const { r, clock, tick } = watched([j("d1", "running", "1"), j("q1", "queued", "2")]);
  const stop = startScraperQueue(r.deps);
  await settle();
  await tick();
  expect(r.resumed).toEqual([]);
  r.jobs[0].status = "completed";
  await tick();
  expect(r.resumed).toEqual(["q1"]);
  stop();
  expect(clock.stopped).toBe(true);
  expect(r.stopped).toBe(true);
});

test("Q-W2: a job the other worker pauses does not move the queue", async () => {
  const { r, tick } = watched([j("d1", "running", "1"), j("q1", "queued", "2")]);
  const stop = startScraperQueue(r.deps);
  await settle();
  r.jobs[0].status = "paused";
  await tick();
  expect(r.resumed).toEqual([]);
  stop();
});

test("Q-W3: a pull refused because the engine is still held is tried again", async () => {
  const { r, tick } = watched([j("d1", "running", "1"), j("q1", "queued", "2")]);
  const stop = startScraperQueue(r.deps);
  await settle();
  r.jobs[0].status = "completed";
  r.resumeError = new Error("another scrape job is already active");
  await tick();
  expect(r.resumed).toEqual([]);
  r.resumeError = null;
  await tick();
  expect(r.resumed).toEqual(["q1"]);
  stop();
});

// ── RS #663: a short daemon job, and a start that fails ───────────────────────────────────────────────────────

test("Q-W4: a daemon job that started and ended between two looks still pulls the next one", async () => {
  for (const status of ["completed", "partial", "failed"]) {
    const { r, tick } = watched([j("q1", "queued", "2")]);
    const stop = startScraperQueue(r.deps);
    await settle();
    await tick();
    expect(r.resumed).toEqual([]);
    r.jobs.push(j("d1", status, "3", "t"));
    await tick();
    expect(r.resumed).toEqual(["q1"]);
    stop();
  }
});

test("Q-W5: a job seen queued and next seen completed counts as ended too", async () => {
  const { r, tick } = watched([j("d1", "queued", "1"), j("q1", "queued", "2")]);
  const stop = startScraperQueue(r.deps);
  await settle();
  r.jobs[0] = j("d1", "completed", "1", "t");
  await tick();
  expect(r.resumed).toEqual(["q1"]);
  stop();
});

test("Q-W6: a first-seen cancelled job pulls only if it had started; the first look without a seed pulls nothing", async () => {
  const { r, tick } = watched([j("q1", "queued", "2")]);
  const stop = startScraperQueue(r.deps);
  await settle();
  r.jobs.push(j("c1", "cancelled", "3", null));
  await tick();
  expect(r.resumed).toEqual([]);
  r.jobs.push(j("c2", "cancelled", "4", "t"));
  await tick();
  expect(r.resumed).toEqual(["q1"]);
  stop();

  // the start-up seed failed: old finished jobs in the first list are history, not an end
  const unseeded = watched([j("old", "completed", "1", "t"), j("q1", "queued", "2")]);
  const list = unseeded.r.deps.listJobs;
  let fail = true;
  unseeded.r.deps.listJobs = async () => { if (fail) throw new Error("not ready"); return list(); };
  const stop2 = startScraperQueue(unseeded.r.deps);
  await settle();
  fail = false;
  await unseeded.tick();
  await unseeded.tick();
  expect(unseeded.r.resumed).toEqual([]);
  stop2();
});

test("Q-W7: a start that fails for another reason is tried again", async () => {
  const { r, tick } = watched([j("d1", "running", "1"), j("q1", "queued", "2")]);
  const stop = startScraperQueue(r.deps);
  await settle();
  r.jobs[0].status = "completed";
  r.resumeError = new CoreError("unavailable", "worker is restarting");
  await tick();
  await tick();
  expect(r.resumed).toEqual([]);
  r.resumeError = null;
  await tick();
  expect(r.resumed).toEqual(["q1"]);
  stop();
});

test("Q-W8: a start that keeps failing is given up, until another job ends", async () => {
  const { r, tick } = watched([j("d1", "running", "1"), j("q1", "queued", "2")]);
  let tries = 0;
  let fail = true;
  r.deps.resumeJob = async (id) => { tries += 1; if (fail) throw new CoreError("internal", "boom"); r.resumed.push(id); return { id }; };
  const stop = startScraperQueue(r.deps);
  await settle();
  r.jobs[0].status = "completed";
  for (let i = 0; i < START_TRIES + 5; i += 1) await tick();
  expect(tries).toBe(START_TRIES);
  fail = false;
  await tick();
  expect(r.resumed).toEqual([]);
  r.jobs.push(j("d2", "completed", "3", "t"));
  await tick();
  expect(r.resumed).toEqual(["q1"]);
  stop();
});

// RS #669: after a failed start, a job started by hand and paused before the next look leaves the queue to the person.
for (const [name, withEvent] of [["with its pause event", true], ["without any event (daemon-run job)", false]] as const) {
  test(`Q-W9: a manual start paused within one look stops the retry, ${name}`, async () => {
    const { r, tick } = watched([j("d1", "running", "1"), j("q1", "queued", "2"), j("q2", "queued", "3")]);
    const stop = startScraperQueue(r.deps);
    await settle();
    r.jobs[0].status = "completed";
    r.resumeError = new CoreError("unavailable", "worker is restarting");
    await tick();
    r.resumeError = null;
    // Between two looks the person starts q1 and pauses it.
    r.jobs[1].status = "paused";
    if (withEvent) r.fire(SCRAPE_JOB_EVENT, { job_id: "q1", status: "paused" });
    await tick();
    await tick();
    expect(r.resumed).toEqual([]);
    stop();
  });
}

// RS #669: a job already paused that is resumed and paused again between two looks keeps its status; only `run_generation` moves.
test("Q-W10: a paused job resumed and paused again within one look stops the retry", async () => {
  for (const restarted of [true, false]) {
    const { r, tick } = watched([{ ...j("p1", "paused", "1", "t"), run_generation: 1 }, j("d1", "running", "2"), j("q1", "queued", "3")]);
    const stop = startScraperQueue(r.deps);
    await settle();
    r.jobs[1].status = "completed";
    r.resumeError = new CoreError("unavailable", "worker is restarting");
    await tick();
    r.resumeError = null;
    // Between two looks the person resumes p1 and pauses it again; no event reaches the app.
    if (restarted) r.jobs[0].run_generation = 2;
    await tick();
    await tick();
    // A job that merely stays paused does not cancel the retry.
    expect(r.resumed).toEqual(restarted ? [] : ["q1"]);
    stop();
  }
});

// RS #669: the pause lands while the start is in flight, and that start then fails.
for (const [name, error] of [
  ["a failed start", new CoreError("unavailable", "worker is restarting")],
  ["a refused start", new Error("another scrape job is already active")],
] as const) {
  test(`Q-W11: a pause arriving during ${name} is not lost`, async () => {
    const { r, tick } = watched([j("d1", "running", "1"), j("q1", "queued", "2"), j("q2", "queued", "3")]);
    let refuse: (e: Error) => void = () => undefined;
    let starts = 0;
    r.deps.resumeJob = (id) => {
      starts += 1;
      if (starts === 1) return new Promise((_resolve, reject) => { refuse = reject; });
      r.resumed.push(id);
      return Promise.resolve({ id });
    };
    const stop = startScraperQueue(r.deps);
    await settle();
    r.jobs[0].status = "completed";
    // This look stays open until the start answers.
    const looking = tick();
    await settle();
    expect(starts).toBe(1);
    r.jobs[1].status = "paused";
    r.fire(SCRAPE_JOB_EVENT, { job_id: "q1", status: "paused" });
    refuse(error);
    await looking;
    await tick();
    await tick();
    expect(r.resumed).toEqual([]);
    // The next job that ends moves the queue again.
    r.jobs.push(j("d2", "completed", "4", "t"));
    await tick();
    expect(r.resumed).toEqual(["q2"]);
    stop();
  });
}
