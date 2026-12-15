// RS-V4 #354: molecular state machine of the Google Maps scrape queue (ScraperScreen + the global coordinator `Shell` starts).
// The core is a small stateful stand-in of the engine's job table: one job runs at a time, `resumeJob` on a second one is
// refused with "scrape job is already active" (conflict), `pauseQueuedJob` only takes a queued job. Every press is checked against the
// exact command the core receives and against what the person sees after it (S x E -> S').
import { expect, test } from "nsh/test";
import { canPause, canRunNow, isAlreadyActive, progressLine } from "./screens/ScraperScreen";
import { openTestApp, startTestCore } from "./test/testCore";

const dir = `/tmp/rustsale-v4-mol-area2-queue-${Date.now()}`;

type App = Awaited<ReturnType<typeof openTestApp>>;
const has = (app: App, s: string) => app.texts().some((t) => t.includes(s));

interface Job {
  id: string; keyword: string; location: string | null; status: string; stage: string; created_at: string; started_at: string | null;
  total_units: number; processed_units: number; failed_units: number; businesses_discovered: number;
  last_error_message: string | null; action_required: string | null;
}
const job = (id: string, status: string, created: number, extra: Partial<Job> = {}): Job => ({
  id, keyword: `kw-${id}`, location: "Quận 1", status, stage: status === "running" ? "scraping" : "queued", created_at: `2026-12-14T10:00:0${created}Z`, started_at: status === "queued" ? null : `2026-12-14T10:00:0${created}Z`,
  total_units: 10, processed_units: 3, failed_units: 0, businesses_discovered: 14, last_error_message: null, action_required: null, ...extra,
});

const conflict = (message: string) => Object.assign(new Error(message), { code: "conflict" });

interface Rig {
  jobs: Job[];
  calls: string[];
  /** The next `pauseQueuedJob` raced: the job is running by the time the core sees the press. */
  raceOnPauseQueued: boolean;
}
const newRig = (jobs: Job[]): Rig => ({ jobs, calls: [], raceOnPauseQueued: false });
const find = (rig: Rig, id: string): Job | undefined => rig.jobs.find((j) => j.id === id);
const statusOf = (rig: Rig, id: string): string => find(rig, id)?.status ?? "missing";

async function open(rig: Rig, entry = "./harness/TestApp.tsx", route = "id:nav-scraper"): Promise<App> {
  await startTestCore(dir);
  const app = await openTestApp({
    entry,
    overrides: {
      "GoogleMaps.listJobs": () => rig.jobs.map((j) => ({ ...j })),
      "GoogleMaps.runtimeStatus": () => ({ installed: true }),
      "GoogleMaps.createJob": (req: Record<string, unknown>) => {
        rig.calls.push(`create:${String(req.keyword)}`);
        const id = `new-${rig.jobs.length + 1}`;
        rig.jobs.push(job(id, "queued", rig.jobs.length + 1, { keyword: String(req.keyword) }));
        return { id };
      },
      "GoogleMaps.resumeJob": (id: string) => {
        rig.calls.push(`resume:${id}`);
        if (rig.jobs.some((j) => j.status === "running" && j.id !== id)) throw conflict("scrape job is already active");
        const j = find(rig, id);
        if (j === undefined) throw Object.assign(new Error("scrape job was not found"), { code: "not_found" });
        j.status = "running";
        j.stage = "scraping";
        return { id };
      },
      "GoogleMaps.pauseJob": (id: string) => {
        rig.calls.push(`pause:${id}`);
        const j = find(rig, id);
        if (j === undefined || j.status !== "running") throw conflict("only a running scrape job can be paused");
        j.status = "paused";
        return { id };
      },
      "GoogleMaps.pauseQueuedJob": (id: string) => {
        rig.calls.push(`pauseQueued:${id}`);
        const j = find(rig, id);
        if (j === undefined) throw Object.assign(new Error("scrape job was not found"), { code: "not_found" });
        if (rig.raceOnPauseQueued) { j.status = "running"; throw conflict("scrape job is already active"); }
        if (j.status !== "queued") throw conflict("only a queued scrape job can be paused");
        j.status = "paused";
        return { id, status: "paused" };
      },
      "GoogleMaps.cancelJob": (id: string) => {
        rig.calls.push(`cancel:${id}`);
        const j = find(rig, id);
        if (j !== undefined) j.status = "cancelled";
        return { id };
      },
      "GoogleMaps.deleteJob": (id: string) => { rig.calls.push(`delete:${id}`); return null; },
    },
  });
  await app.setViewport(1280, 800);
  await app.press(route);
  return app;
}
async function openScraper(rig: Rig, entry = "./harness/TestApp.tsx"): Promise<App> {
  const app = await open(rig, entry);
  await app.waitFor("id:scraper-start");
  return app;
}
const setText = async (app: App, id: string, text: string) => { await app.clear(id); await app.type(id, text); };

// ── pure helpers ─────────────────────────────────────────────────────────────────────────────────────────────────

test("MQ-U1: Tạm dừng is offered for running AND queued only; Chạy ngay only for a queued job while nothing runs", () => {
  for (const s of ["running", "queued"]) expect(canPause(s)).toBe(true);
  for (const s of ["paused", "paused_requires_action", "paused_limit_reached", "interrupted", "completed", "partial", "failed", "cancelled"]) expect(canPause(s)).toBe(false);
  expect(canRunNow("queued", [{ status: "paused" }, { status: "queued" }])).toBe(true);
  expect(canRunNow("queued", [{ status: "running" }, { status: "queued" }])).toBe(false);
  expect(canRunNow("paused", [])).toBe(false);
  expect(canRunNow("running", [])).toBe(false);
});

test("MQ-U2: a queued progress line ends with 'đang chờ tới lượt' and never names a running stage", () => {
  const base = { stage: "scraping", processed_units: 0, total_units: 10, failed_units: 0, businesses_discovered: 0 };
  expect(progressLine({ ...base, status: "queued" })).toBe("0/10 ô · 0 địa điểm · đang chờ tới lượt");
  expect(progressLine({ ...base, status: "queued" })).not.toContain("đang quét");
  expect(progressLine({ ...base, status: "running" })).toBe("0/10 ô · 0 địa điểm · đang quét");
  expect(progressLine({ ...base, status: "paused" })).toBe("0/10 ô · 0 địa điểm");
});

test("MQ-U3: isAlreadyActive reads the raced-to-running refusal only", () => {
  expect(isAlreadyActive(new Error("scrape job is already active"))).toBe(true);
  expect(isAlreadyActive("scrape job is already active")).toBe(true);
  expect(isAlreadyActive(new Error("only a queued scrape job can be paused"))).toBe(false);
  expect(isAlreadyActive(new Error("scrape job was not found"))).toBe(false);
});

// ── buttons per state ────────────────────────────────────────────────────────────────────────────────────────────

test("MQ-1: Job1 running + Job2 queued: Job2 reads 'đang chờ tới lượt', has Tạm dừng + Huỷ and neither Chạy ngay nor Xoá", async () => {
  const rig = newRig([job("j1", "running", 1), job("j2", "queued", 2)]);
  const app = await openScraper(rig);
  await app.waitFor("id:job-progress-j2");
  expect(app.texts().some((t) => t === "3/10 ô · 14 địa điểm · đang chờ tới lượt")).toBe(true);
  expect(app.texts().some((t) => t === "3/10 ô · 14 địa điểm · đang quét")).toBe(true);
  // j2
  expect(app.shows("id:pause-j2")).toBe(true);
  expect(app.shows("id:cancel-j2")).toBe(true);
  expect(app.shows("id:resume-j2")).toBe(false);
  expect(app.shows("id:delete-j2")).toBe(false);
  // j1
  expect(app.shows("id:pause-j1")).toBe(true);
  expect(app.shows("id:cancel-j1")).toBe(true);
  expect(app.shows("id:resume-j1")).toBe(false);
});

test("MQ-2: Job1 paused + Job2 queued: Job2 offers Chạy ngay + Tạm dừng + Huỷ, Job1 offers Tiếp tục + Huỷ", async () => {
  const rig = newRig([job("j1", "paused", 1), job("j2", "queued", 2)]);
  const app = await openScraper(rig);
  await app.waitFor("id:resume-j2");
  expect(has(app, "Chạy ngay")).toBe(true);
  expect(app.shows("id:pause-j2")).toBe(true);
  expect(app.shows("id:cancel-j2")).toBe(true);
  expect(app.shows("id:resume-j1")).toBe(true);
  expect(app.shows("id:pause-j1")).toBe(false);
  expect(app.shows("id:cancel-j1")).toBe(true);
  expect(has(app, "Tiếp tục")).toBe(true);
});

// ── S x E -> S' ──────────────────────────────────────────────────────────────────────────────────────────────────

test("MQ-3: pause a QUEUED job while Job1 runs -> pauseQueuedJob (never pauseJob), Job2 becomes paused, Job1 keeps running, no error", async () => {
  const rig = newRig([job("j1", "running", 1), job("j2", "queued", 2)]);
  const app = await openScraper(rig);
  await app.waitFor("id:pause-j2");
  await app.press("id:pause-j2");
  await app.waitUntil(() => rig.calls.includes("pauseQueued:j2"));
  expect(rig.calls).toEqual(["pauseQueued:j2"]);
  expect(statusOf(rig, "j2")).toBe("paused");
  expect(statusOf(rig, "j1")).toBe("running");
  await app.waitFor("id:resume-j2");
  expect(app.shows("id:pause-j2")).toBe(false);
  expect(has(app, "Dữ liệu chưa hợp lệ")).toBe(false);
  expect(has(app, "Trạng thái tác vụ vừa thay đổi")).toBe(false);
  // and the paused Job2 resumes with Tiếp tục only while the person decides; Job1 running is refused as a conflict, refreshed
  expect(has(app, "Tiếp tục")).toBe(true);
});

test("MQ-4: pause the RUNNING job -> pauseJob; the queued one stays queued and shows Chạy ngay", async () => {
  const rig = newRig([job("j1", "running", 1), job("j2", "queued", 2)]);
  const app = await openScraper(rig);
  await app.waitFor("id:pause-j1");
  await app.press("id:pause-j1");
  await app.waitUntil(() => rig.calls.includes("pause:j1"));
  expect(rig.calls).toEqual(["pause:j1"]);
  await app.waitFor("id:resume-j1");
  await app.waitUntil(() => app.shows("id:resume-j2") && has(app, "Chạy ngay"));
  expect(statusOf(rig, "j2")).toBe("queued");
  // nothing started Job2 by itself: a pause is the person's decision
  expect(rig.calls.some((c) => c === "resume:j2")).toBe(false);
});

test("MQ-5: pauseQueuedJob races ('already active') -> the press falls back to pauseJob and the job ends paused", async () => {
  const rig = newRig([job("j2", "queued", 2)]);
  rig.raceOnPauseQueued = true;
  const app = await openScraper(rig);
  await app.waitFor("id:pause-j2");
  await app.press("id:pause-j2");
  await app.waitUntil(() => rig.calls.includes("pause:j2"));
  expect(rig.calls).toEqual(["pauseQueued:j2", "pause:j2"]);
  expect(statusOf(rig, "j2")).toBe("paused");
  expect(has(app, "Trạng thái tác vụ vừa thay đổi")).toBe(false);
});

test("MQ-6: cancel a queued job -> cancelJob, it becomes Đã huỷ with Xoá only", async () => {
  const rig = newRig([job("j1", "running", 1), job("j2", "queued", 2)]);
  const app = await openScraper(rig);
  await app.waitFor("id:cancel-j2");
  await app.press("id:cancel-j2");
  await app.waitUntil(() => rig.calls.includes("cancel:j2"));
  await app.waitFor("id:delete-j2");
  expect(statusOf(rig, "j2")).toBe("cancelled");
  expect(app.shows("id:pause-j2")).toBe(false);
  expect(app.shows("id:resume-j2")).toBe(false);
  expect(statusOf(rig, "j1")).toBe("running");
});

test("MQ-7: Chạy ngay on a queued job (nothing runs) -> resumeJob, the job runs and its line names the stage", async () => {
  const rig = newRig([job("j1", "paused", 1), job("j2", "queued", 2)]);
  const app = await openScraper(rig);
  await app.waitFor("id:resume-j2");
  await app.press("id:resume-j2");
  await app.waitUntil(() => rig.calls.includes("resume:j2"));
  expect(statusOf(rig, "j2")).toBe("running");
  await app.waitUntil(() => app.texts().some((t) => t === "3/10 ô · 14 địa điểm · đang quét"));
  expect(app.shows("id:pause-j2")).toBe(true);
  expect(has(app, "Chạy ngay")).toBe(false);
});

test("MQ-8: a Tiếp tục on a paused job while another runs is a conflict: no 'Dữ liệu chưa hợp lệ', the new sentence and a refreshed list", async () => {
  const rig = newRig([job("j1", "paused", 1), job("j2", "running", 2)]);
  const app = await openScraper(rig);
  await app.waitFor("id:resume-j1");
  await app.press("id:resume-j1");
  await app.waitUntil(() => rig.calls.includes("resume:j1"));
  await app.waitUntil(() => has(app, "Trạng thái tác vụ vừa thay đổi. Đã cập nhật lại danh sách."));
  expect(has(app, "Dữ liệu chưa hợp lệ")).toBe(false);
  expect(statusOf(rig, "j1")).toBe("paused");
  expect(statusOf(rig, "j2")).toBe("running");
});

// ── create while a job runs ──────────────────────────────────────────────────────────────────────────────────────

test("MQ-9: Create job while Job1 runs -> the new job stays queued ('Đã thêm job vào hàng đợi'), is NOT resumed, no error", async () => {
  const rig = newRig([job("j1", "running", 1)]);
  const app = await openScraper(rig);
  await setText(app, "id:scraper-keyword", "tiệm bánh");
  await app.press("id:scraper-start");
  await app.waitUntil(() => rig.calls.includes("create:tiệm bánh"));
  await app.waitUntil(() => has(app, "Đã thêm job vào hàng đợi"));
  expect(rig.calls).toEqual(["create:tiệm bánh"]);
  expect(statusOf(rig, "new-2")).toBe("queued");
  await app.waitFor("id:job-progress-new-2");
  expect(app.texts().some((t) => t.endsWith("đang chờ tới lượt"))).toBe(true);
  expect(has(app, "Dữ liệu chưa hợp lệ")).toBe(false);
  expect(has(app, "Đã tạo job")).toBe(false);
});

test("MQ-10: Create job while nothing runs -> 'Đã tạo job' and the new job is started (resumeJob) and runs", async () => {
  const rig = newRig([job("j1", "completed", 1)]);
  const app = await openScraper(rig);
  await setText(app, "id:scraper-keyword", "cà phê");
  await app.press("id:scraper-start");
  await app.waitUntil(() => rig.calls.includes("resume:new-2"));
  expect(rig.calls).toEqual(["create:cà phê", "resume:new-2"]);
  expect(statusOf(rig, "new-2")).toBe("running");
  expect(has(app, "Đã tạo job")).toBe(true);
});

// ── global coordinator (the person is on another screen) ─────────────────────────────────────────────────────────

async function onLeads(rig: Rig): Promise<App> {
  const app = await open(rig, "./harness/EventApp.tsx", "id:nav-leads");
  await app.waitUntil(() => !app.shows("id:scraper-start"));
  return app;
}

test("MQ-11: Job1 completes while the person is on Khách hàng -> the OLDEST queued job (created_at ASC) is resumed to running", async () => {
  const rig = newRig([job("j1", "running", 1), job("j3", "queued", 3), job("j2", "queued", 2)]);
  const app = await onLeads(rig);
  rig.jobs[0].status = "completed";
  await app.press("id:emit-job-completed");
  await app.waitUntil(() => rig.calls.includes("resume:j2"));
  expect(rig.calls).toEqual(["resume:j2"]);
  expect(statusOf(rig, "j2")).toBe("running");
  expect(statusOf(rig, "j3")).toBe("queued");
});

test("MQ-12: Job1 failed / cancelled also pull the next queued job", async () => {
  for (const [button, status] of [["id:emit-job-failed", "failed"], ["id:emit-job-cancelled", "cancelled"]] as const) {
    const rig = newRig([job("j1", "running", 1), job("j2", "queued", 2)]);
    const app = await onLeads(rig);
    rig.jobs[0].status = status;
    await app.press(button);
    await app.waitUntil(() => rig.calls.includes("resume:j2"));
    expect(statusOf(rig, "j2")).toBe("running");
  }
});

test("MQ-13: Job1 PAUSED -> the coordinator does NOT start Job2, even after the list is re-read", async () => {
  const rig = newRig([job("j1", "running", 1), job("j2", "queued", 2)]);
  const app = await onLeads(rig);
  rig.jobs[0].status = "paused";
  await app.press("id:emit-job-paused");
  await app.press("id:emit-job-paused");
  // give the coordinator every chance to (wrongly) act
  await app.press("id:emit-scrape");
  expect(rig.calls).toEqual([]);
  expect(statusOf(rig, "j2")).toBe("queued");
});

test("MQ-14: a completed event while another job already runs does not start a second one", async () => {
  const rig = newRig([job("j1", "completed", 1), job("j9", "running", 2), job("j2", "queued", 3)]);
  const app = await onLeads(rig);
  await app.press("id:emit-job-completed");
  await app.press("id:emit-scrape");
  expect(rig.calls).toEqual([]);
  expect(statusOf(rig, "j2")).toBe("queued");
});

test("MQ-15: the scraper screen follows the coordinator: Job1 completes on the screen -> Job2 turns running and shows Tạm dừng", async () => {
  const rig = newRig([job("j1", "running", 1), job("j2", "queued", 2)]);
  const app = await openScraper(rig, "./harness/EventApp.tsx");
  await app.waitFor("id:job-progress-j2");
  rig.jobs[0].status = "completed";
  await app.press("id:emit-job-completed");
  await app.waitUntil(() => rig.calls.includes("resume:j2"));
  await app.waitUntil(() => app.texts().filter((t) => t.endsWith("đang quét")).length === 1);
  expect(app.shows("id:pause-j2")).toBe(true);
  expect(app.shows("id:delete-j1")).toBe(true);
  expect(has(app, "đang chờ tới lượt")).toBe(false);
});

test("MQ-16: Job1 PAUSED, Huỷ on queued Job2 -> Job3 stays queued; Huỷ on the paused Job1 -> still nothing starts by itself", async () => {
  const rig = newRig([job("j1", "running", 1), job("j2", "queued", 2), job("j3", "queued", 3)]);
  const app = await onLeads(rig);
  // the person pauses Job1 (the engine's pause event), then cancels the waiting Job2 on the scraper screen
  rig.jobs[0].status = "paused";
  await app.press("id:emit-job-paused");
  await app.press("id:nav-scraper");
  await app.waitFor("id:cancel-j2");
  await app.press("id:cancel-j2");
  await app.waitUntil(() => rig.calls.includes("cancel:j2"));
  await app.press("id:emit-scrape");
  await app.waitFor("id:delete-j2");
  expect(statusOf(rig, "j2")).toBe("cancelled");
  expect(statusOf(rig, "j3")).toBe("queued");
  expect(rig.calls).toEqual(["cancel:j2"]);
  // then cancel the paused Job1
  await app.press("id:cancel-j1");
  await app.waitUntil(() => rig.calls.includes("cancel:j1"));
  await app.press("id:emit-job-cancelled");
  await app.press("id:emit-scrape");
  expect(rig.calls).toEqual(["cancel:j2", "cancel:j1"]);
  expect(statusOf(rig, "j3")).toBe("queued");
});
