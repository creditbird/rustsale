import { List, cleanup, signal, Text, View } from "nsh";
import { Button as Base } from "nsh/base";
import { GoogleMaps, GoogleMapsMore } from "../stores/coreBridge";
import { subscribeCoreEvents } from "../stores/coreEventSource";
import { Badge, Button, CARD, Checkbox, Chip, EmptyState, ErrorState, IconButton, Input, LoadingState, Page as PageFrame, ROW, Tabs } from "../ui";
import type { BadgeTone } from "../ui/Badge";
import { startCore, type Page } from "../stores/core";
import { route } from "../stores/nav";
import { pager } from "../stores/paged";
import { isInstalled, jobRequest, runtimeVerdict, toggleArea, validateAreas, type PickedArea } from "../stores/scraperRuntime";
import {
  STEP_DEFAULT_KM, canRetryEmail, canRetryUnits, fmtCoord, parseBbox, parseStep, planSummary,
  type Bbox, type GridPlan,
} from "../stores/scraperGrid";
import { ScraperAreaPicker } from "./ScraperAreaPicker";
import { notify, report } from "../stores/toast";

interface Job {
  id: string;
  keyword: string;
  location: string | null;
  status: string;
  stage: string;
  total_units: number;
  processed_units: number;
  failed_units: number;
  businesses_discovered: number;
  /** Leads the importer saved from this job's places (0 until the importing stage runs). */
  leads_created?: number;
  last_error_message: string | null;
  action_required: string | null;
  /** When the job was created: the FIFO queue order (`googleMaps.listJobs` returns it). */
  created_at?: string;
  /** Null until the job first runs: a queued job that never ran has no start. */
  started_at?: string | null;
}
interface Place { id: string; name: string; address: string | null; phone: string | null; email?: string | null; import_status: string }

/** The results filter chips: "imported" keeps the places saved as leads, "phone" the ones with a phone number. */
export interface ResultsFilter { imported: boolean; phone: boolean }

/** The `query` of `GoogleMaps.resultsPage` for the search box and the chips; null when nothing filters. */
export function resultsQuery(search: string, f: ResultsFilter): Record<string, unknown> | null {
  const query: Record<string, unknown> = {};
  const text = search.trim();
  if (text !== "") query.search = text;
  if (f.imported) query.import_status = "imported";
  if (f.phone) query.has_phone = true;
  return Object.keys(query).length === 0 ? null : query;
}

/** What a place's `import_status` says about the lead the importer made from it. */
export function importBadge(status: string): { label: string; tone: BadgeTone } {
  if (status === "imported") return { label: "Đã lưu KH", tone: "success" };
  if (status === "duplicate") return { label: "Trùng KH", tone: "neutral" };
  if (status === "pending") return { label: "Chờ lưu", tone: "warning" };
  if (status.startsWith("skipped")) return { label: "Bỏ qua", tone: "neutral" };
  return { label: status, tone: "neutral" };
}

const STATUS_LABEL: Record<string, string> = {
  queued: "Đang chờ", running: "Đang chạy", paused: "Tạm dừng", completed: "Hoàn tất",
  cancelled: "Đã huỷ", failed: "Lỗi", partial: "Một phần",
  paused_requires_action: "Cần xử lý", paused_limit_reached: "Chạm giới hạn", interrupted: "Bị gián đoạn",
};
const STAGE_LABEL: Record<string, string> = {
  planning: "lập kế hoạch", installing_browser_runtime: "cài trình duyệt", scraping: "đang quét",
  email_enrichment: "tìm email", importing: "nhập kết quả", cleanup: "dọn dẹp",
};
function tone(status: string): BadgeTone {
  if (status === "completed") return "success";
  if (status === "partial") return "warning";
  if (status === "failed" || status === "cancelled") return "danger";
  if (status === "paused" || status === "paused_requires_action" || status === "paused_limit_reached" || status === "interrupted") return "warning";
  return "neutral";
}

/** Statuses the pause button covers: a running job (runner stop) and a queued one (`queued -> paused`, #354). */
const PAUSABLE = ["running", "queued"];
/** Statuses the core starts again (runner.start / resume_job maps PausedRequiresAction to confirm_action). */
const RESUMABLE = ["paused", "paused_requires_action", "paused_limit_reached", "interrupted"];
/** Statuses the core cancels: is_valid_transition to Cancelled from UserAction. */
const CANCELLABLE = ["queued", "running", "paused", "paused_requires_action", "paused_limit_reached", "interrupted"];
/** Statuses the core deletes: only terminal jobs. */
const DELETABLE = ["completed", "partial", "failed", "cancelled"];

export function canResume(status: string): boolean {
  return RESUMABLE.includes(status);
}
export function canPause(status: string): boolean {
  return PAUSABLE.includes(status);
}
/** "Chạy ngay" on a queued job is only offered while no other job runs (the engine runs one at a time). */
export function canRunNow(status: string, jobs: readonly { status: string }[]): boolean {
  return status === "queued" && !jobs.some((j) => j.status === "running");
}
/** `already active` from `pauseQueuedJob` means the job raced to running, so the press falls back to a runner pause (`pauseJob`). */
export function isAlreadyActive(e: unknown): boolean {
  return /\balready active\b/iu.test(e instanceof Error ? e.message : String(e));
}
export function canCancel(status: string): boolean {
  return CANCELLABLE.includes(status);
}
export function canDelete(status: string): boolean {
  return DELETABLE.includes(status);
}

/**
 * What a job waiting on the person needs from them (captcha or consent). The core relaunches the browser with a
 * window for this step; without a desktop session no window can open and the "Tiếp tục" press reports why.
 */
export function actionHint(actionRequired: string | null): string {
  const what = actionRequired !== null && actionRequired.trim() !== "" ? `${actionRequired.trim()}. ` : "";
  return `${what}Mở cửa sổ trình duyệt vừa hiện ra, xử lý bước xác minh của Google rồi bấm “Tiếp tục”. Không thấy cửa sổ? Hãy mở RSale trong phiên màn hình desktop.`;
}

/** "3/10 ô · 2 ô lỗi · 14 địa điểm · đang quét": what the job has done, and which step it is on while it runs; "đang chờ tới lượt" while queued. */
export function progressLine(j: Pick<Job, "status" | "stage" | "processed_units" | "total_units" | "failed_units" | "businesses_discovered" | "leads_created"> & { started_at?: string | null }): string {
  const parts = [`${j.processed_units}/${j.total_units} ô`];
  if (j.failed_units > 0) parts.push(`${j.failed_units} ô lỗi`);
  parts.push(`${j.businesses_discovered} địa điểm`);
  if ((j.leads_created ?? 0) > 0) parts.push(`${j.leads_created} đã lưu KH`);
  // A queued job has not started: it waits its turn and never shows a running stage (#354).
  if (j.status === "queued") parts.push("đang chờ tới lượt");
  else if (j.status === "running" && STAGE_LABEL[j.stage]) parts.push(STAGE_LABEL[j.stage]);
  return parts.join(" · ");
}

/** Checks the form before the core is asked. */
export function validate(keyword: string): string | null {
  return keyword.trim() === "" ? "Cần nhập từ khoá tìm kiếm." : null;
}

/** Google Maps scraper: job form, job list with controls, live progress from core events, and a job's places. */
export function ScraperScreen() {
  const keyword = signal("");
  const location = signal("");
  const formError = signal<string | null>(null);
  const mode = signal<"keyword" | "grid">("keyword");
  const latMin = signal("");
  const latMax = signal("");
  const lngMin = signal("");
  const lngMax = signal("");
  const step = signal(String(STEP_DEFAULT_KM));
  const plan = signal<GridPlan | null>(null);
  const planNote = signal<string | null>(null);
  const picking = signal(false);
  const retrying = signal<string | null>(null);
  /** The job a pause/resume/cancel/delete is in flight for: a second press waits (a repeat would fail in the core). */
  const controlling = signal<string | null>(null);
  let autoLabel = "";
  let planGeneration = 0;
  const jobs = signal<Job[]>([]);
  const ready = signal(false);
  const failed = signal(false);
  const selected = signal<Job | null>(null);
  const runtime = signal<string>("đang kiểm tra…");
  /** True once the core says the browser is installed; Create job installs it first while this is false. */
  const runtimeReady = signal(false);
  const installing = signal(false);
  const runtimeError = signal<string | null>(null);
  /** Run the browser without a window (default). Off lets the person handle a cookie prompt or CAPTCHA. */
  const headless = signal(true);
  /** Keyword tab: one typed location, or several administrative areas (deep scan, v2 parity). */
  const targeting = signal<"text" | "areas">("text");
  const areas = signal<PickedArea[]>([]);
  const pickingAreas = signal(false);
  /** A Create job in flight: a second press would queue a duplicate job while the browser installs. */
  const submitting = signal(false);

  /** The results panel's search box and chips; both go to the core as the `query` of the page request. */
  const resultSearch = signal("");
  const resultFilter = signal<ResultsFilter>({ imported: false, phone: false });
  const places = pager<Place>(
    async (cursor) => {
      const job = selected();
      if (!job) return { items: [], total: 0, nextCursor: null };
      return (await GoogleMaps.resultsPage(job.id, resultsQuery(resultSearch(), resultFilter()), cursor, 50)) as Page<Place>;
    },
    (e, retry) => { report(e, { retry }); },
  );

  const refresh = async () => {
    try {
      await startCore();
      jobs.set((await GoogleMaps.listJobs()) as Job[]);
      failed.set(false);
    } catch (e) {
      failed.set(true);
      report(e, { retry: () => { void refresh(); } });
    } finally {
      ready.set(true);
    }
  };
  const checkRuntime = async () => {
    try {
      const status = await GoogleMaps.runtimeStatus();
      const ok = isInstalled(status);
      runtimeReady.set(ok);
      runtime.set(ok ? "sẵn sàng" : "chưa cài đặt");
    } catch (e) {
      runtimeReady.set(false);
      // A missing browser is not fatal: jobs can be listed and read, only running one needs it.
      // Only `unavailable` means that; any other code is a broken check and is reported.
      const verdict = runtimeVerdict(e);
      runtime.set(verdict.label);
      if (verdict.toast) report(e, { retry: () => { void checkRuntime(); } });
    }
  };

  /**
   * Downloads and prepares the browser (can take minutes). Resolves true when it is installed; on failure the
   * reason stays under the form and a toast offers the retry.
   */
  const installRuntime = async (): Promise<boolean> => {
    if (installing()) return false;
    installing.set(true);
    runtimeError.set(null);
    runtime.set("đang cài đặt…");
    try {
      const status = await GoogleMapsMore.prepareRuntime();
      if (!isInstalled(status)) throw new Error("Cài trình duyệt chưa xong: lõi không báo đã cài.");
      runtimeReady.set(true);
      runtime.set("sẵn sàng");
      notify("Đã cài xong trình duyệt", "success");
      return true;
    } catch (e) {
      runtimeReady.set(false);
      runtime.set("cài đặt lỗi");
      const f = report(e, { retry: () => { void installRuntime(); } });
      runtimeError.set(f.message);
      return false;
    } finally {
      installing.set(false);
    }
  };

  /**
   * Asks the core how many cells the typed box and step make. Resolves the bbox and plan when the grid is good to
   * start, `null` otherwise (the note under the fields says why). A newer call drops the answer of an older one.
   */
  const replan = async (): Promise<{ bbox: Bbox; step: number; plan: GridPlan } | null> => {
    planGeneration += 1;
    const mine = planGeneration;
    const untouched = [latMin(), latMax(), lngMin(), lngMax()].every((v) => v.trim() === "");
    const box = parseBbox(latMin(), latMax(), lngMin(), lngMax());
    const size = parseStep(step());
    if (untouched) { plan.set(null); planNote.set(null); return null; }
    if (!box.ok) { plan.set(null); planNote.set(box.error); return null; }
    if (!size.ok) { plan.set(null); planNote.set(size.error); return null; }
    try {
      const p = (await GoogleMapsMore.planGrid(box.value, size.value)) as GridPlan;
      if (mine !== planGeneration) return null;
      plan.set(p);
      planNote.set(planSummary(p));
      return p.exceeds_limit ? null : { bbox: box.value, step: size.value, plan: p };
    } catch (e) {
      if (mine !== planGeneration) return null;
      plan.set(null);
      const f = report(e, { retry: () => { void replan(); } });
      planNote.set(f.message);
      return null;
    }
  };
  const setField = (field: ReturnType<typeof signal<string>>, v: string) => { field.set(v); void replan(); };

  const pickArea = (bbox: Bbox, label: string) => {
    latMin.set(fmtCoord(bbox[0]));
    latMax.set(fmtCoord(bbox[1]));
    lngMin.set(fmtCoord(bbox[2]));
    lngMax.set(fmtCoord(bbox[3]));
    if (location().trim() === "" || location() === autoLabel) { location.set(label); autoLabel = label; }
    picking.set(false);
    void replan();
  };
  const geocode = async () => {
    const q = location().trim();
    if (q === "") { notify("Nhập tên khu vực rồi bấm “Tìm toạ độ”.", "warning"); return; }
    try {
      const box = (await GoogleMapsMore.geocodeBbox(q, null)) as Bbox | null;
      if (!box) { notify("Danh mục chưa định vị được khu vực này. Chọn vùng hoặc nhập toạ độ tay.", "warning"); return; }
      pickArea(box, q);
    } catch (e) {
      report(e, { retry: () => { void geocode(); } });
    }
  };
  const useRecommendedStep = () => {
    const r = plan()?.recommended_step_km;
    if (r === null || r === undefined) return;
    step.set(String(r));
    void replan();
  };

  const retry = async (job: Job, what: "units" | "email") => {
    if (retrying() !== null) return;
    retrying.set(job.id);
    try {
      if (what === "units") await GoogleMapsMore.retryFailedUnits(job.id);
      else await GoogleMapsMore.retryEmailEnrichment(job.id);
      notify(what === "units" ? "Đang thử lại các ô lỗi" : "Đang tìm lại email", "success");
    } catch (e) {
      const msg = e instanceof Error
        ? e.message
        : typeof (e as { message?: unknown } | null)?.message === "string"
          ? (e as { message: string }).message
          : String(e);
      if (what === "email" && msg.toLowerCase().includes("has no failed email enrichment")) {
        notify("Không có email nào cần tìm lại.", "info");
      } else {
        report(e, { refresh: () => { void refresh(); }, retry: () => { void retry(job, what); } });
      }
    } finally {
      retrying.set(null);
    }
    await refresh();
  };

  const startNew = async (id: string) => {
    try {
      await GoogleMaps.resumeJob(id);
    } catch (e) {
      report(e, { refresh: () => { void refresh(); }, retry: () => { void startNew(id); } });
    }
    await refresh();
  };

  const create = async () => {
    if (submitting() || installing()) return;
    const problem = validate(keyword());
    if (problem) { formError.set(problem); return; }
    const deep = mode() === "keyword" && targeting() === "areas";
    if (deep) {
      const bad = validateAreas(areas());
      if (bad) { formError.set(bad); return; }
    }
    let box: { bbox: Bbox; step: number } | null = null;
    if (mode() === "grid") {
      const parsed = parseBbox(latMin(), latMax(), lngMin(), lngMax());
      if (!parsed.ok) { formError.set(parsed.error); return; }
      const size = parseStep(step());
      if (!size.ok) { formError.set(size.error); return; }
      box = await replan();
      if (!box) { formError.set(plan()?.exceeds_limit ? "Vùng quá lớn so với bước lưới. Tăng bước hoặc thu nhỏ vùng." : "Chưa ước tính được lưới, xem dòng bên dưới."); return; }
    }
    formError.set(null);
    submitting.set(true);
    try {
      // v2 installs the browser on the first Create job instead of failing the job later.
      if (!runtimeReady() && !(await installRuntime())) {
        formError.set(runtimeError() ?? "Chưa cài được trình duyệt.");
        return;
      }
      const created = (await GoogleMaps.createJob(jobRequest({ keyword: keyword(), location: location(), areas: deep ? areas() : null, box, headless: headless() }))) as { id?: string } | null;
      keyword.set("");
      const id = created?.id;
      if (!id) { notify("Đã tạo job", "success"); await refresh(); return; }
      // Read the list again (not the screen's copy, which can be stale): the engine runs one job at a time, so a job
      // created while another one runs stays "queued" and waits its turn (#354). Only an idle queue starts it (RS #111).
      let busy = false;
      try {
        busy = ((await GoogleMaps.listJobs()) as Job[]).some((x) => x.id !== id && x.status === "running");
      } catch {
        busy = false;
      }
      if (busy) {
        notify("Đã thêm job vào hàng đợi", "success");
        await refresh();
      } else {
        notify("Đã tạo job", "success");
        await startNew(id);
      }
    } catch (e) {
      const f = report(e, { retry: () => { void create(); } });
      if (f.action === "fix") formError.set(f.message);
    } finally {
      submitting.set(false);
    }
  };
  const pause = async (job: Job) => {
    if (job.status === "queued") {
      try {
        await GoogleMaps.pauseQueuedJob(job.id);
        return;
      } catch (e) {
        // The job raced from queued to running between the render and the press: stop the runner instead.
        if (!isAlreadyActive(e)) throw e;
      }
    }
    // A running job paused by the person: the queue coordinator only advances on a finished job, never on this pause.
    await GoogleMaps.pauseJob(job.id);
  };
  const control = async (job: Job, action: "pause" | "resume" | "cancel" | "delete") => {
    if (controlling() !== null) return;
    controlling.set(job.id);
    try {
      if (action === "pause") await pause(job);
      else if (action === "resume") await GoogleMaps.resumeJob(job.id);
      else if (action === "cancel") await GoogleMaps.cancelJob(job.id);
      else {
        await GoogleMaps.deleteJob(job.id);
        if (selected()?.id === job.id) selected.set(null);
      }
    } catch (e) {
      controlling.set(null);
      report(e, { refresh: () => { void refresh(); }, retry: () => { void control(job, action); } });
      return;
    }
    controlling.set(null);
    await refresh();
  };
  const show = (job: Job) => {
    selected.set(job);
    resultSearch.set("");
    resultFilter.set({ imported: false, phone: false });
    void places.reload();
  };
  let searchTimer: ReturnType<typeof setTimeout> | null = null;
  const onResultSearch = (v: string) => {
    resultSearch.set(v);
    if (searchTimer !== null) clearTimeout(searchTimer);
    searchTimer = setTimeout(() => { void places.reload(); }, 200);
  };
  const setResultFilter = (next: ResultsFilter) => { resultFilter.set(next); void places.reload(); };

  // Progress arrives as core events; re-read the list instead of guessing the payload.
  const stop = subscribeCoreEvents((name) => { if (name === "google-maps-scrape-job-event") void refresh(); });
  cleanup(stop);

  void refresh();
  void checkRuntime();

  return (
    <View class="min-h-0 flex-1 flex-row">
      <View class="min-w-0 flex-1">
      <PageFrame
        title="Thu thập Google Maps"
        subtitle={`Trình duyệt: ${runtime()}`}
        subtitleTestID="runtime-status"
      >
      <View class="min-h-0 flex-1 gap-4 px-6 pb-6">
        <View class={`gap-3 p-4 ${CARD}`}>
          <Tabs
            kind="pill"
            label="Chế độ thu thập"
            value={mode()}
            onValue={(id) => { if (id === "grid") { mode.set("grid"); void replan(); } else mode.set("keyword"); }}
            items={[
              { id: "keyword", label: "Theo từ khoá", testID: "scraper-mode-keyword" },
              { id: "grid", label: "Quét theo lưới", testID: "scraper-mode-grid" },
            ]}
          />
          <If when={mode() === "keyword"}>
            <Tabs
              kind="pill"
              label="Cách chọn khu vực"
              value={targeting()}
              onValue={(id) => targeting.set(id === "areas" ? "areas" : "text")}
              items={[
                { id: "text", label: "Nhập tên khu vực", testID: "scraper-target-text" },
                { id: "areas", label: "Chọn địa danh (quét sâu)", testID: "scraper-target-areas" },
              ]}
            />
          </If>
          <View class="flex-row items-center gap-2">
            <View class="flex-1"><Input testID="scraper-keyword" value={keyword()} placeholder="Từ khoá (vd: quán cà phê)" onValue={(v) => keyword.set(v)} onSubmit={() => { void create(); }} /></View>
            <If when={mode() === "grid" || targeting() === "text"}>
              <View class="flex-1"><Input testID="scraper-location" value={location()} placeholder="Khu vực (vd: Quận 1, TP.HCM)" onValue={(v) => location.set(v)} /></View>
            </If>
            <Button testID="scraper-start" label={installing() ? "Đang cài trình duyệt…" : "Tạo job"} variant="primary" disabled={submitting() || installing()} onPress={() => { void create(); }} />
          </View>
          <If when={mode() === "keyword" && targeting() === "areas"}>
            <View testID="areas-form" class="gap-2">
              <View class="flex-row items-center gap-2">
                <Button testID="keyword-pick-areas" label="Chọn địa danh…" onPress={() => pickingAreas.set(true)} />
                <Text testID="areas-count" class="text-[13px] text-ink-secondary">
                  {areas().length === 0 ? "Chưa chọn địa danh nào" : `Đã chọn ${areas().length} địa danh · ${areas()[0].country}`}
                </Text>
                <If when={areas().length > 0}>
                  <Button testID="areas-clear" size="sm" variant="ghost" label="Bỏ hết" onPress={() => areas.set([])} />
                </If>
              </View>
              <If when={areas().length > 0}>
                <View testID="areas-chips" class="flex-row flex-wrap gap-2">
                  <Each of={areas()} key={(a) => String(a.geoname_id)}>
                    {(a) => <Chip testID={`area-chip-${a().geoname_id}`} label={`${a().name} ×`} selected onPress={() => areas.set(toggleArea(areas(), a()))} />}
                  </Each>
                </View>
              </If>
            </View>
          </If>
          <View class="flex-row flex-wrap items-center gap-3">
            <Checkbox testID="scraper-headless" checked={headless()} onChange={(v) => headless.set(v)} label="Chạy ngầm (headless): ẩn cửa sổ trình duyệt" />
            <If when={!runtimeReady() || installing()}>
              <Button testID="runtime-install" size="sm" label={installing() ? "Đang cài…" : "Cài đặt trình duyệt"} disabled={installing()} onPress={() => { void installRuntime(); }} />
            </If>
            <If when={installing()}>
              <Text testID="runtime-installing" class="text-xs text-ink-secondary">Đang tải trình duyệt, có thể mất vài phút. Đừng đóng ứng dụng.</Text>
            </If>
          </View>
          <If when={runtimeError()}>{(m) => <Text testID="runtime-error" class="text-[13px] text-danger">{`Cài trình duyệt lỗi: ${m()}`}</Text>}</If>
          <If when={mode() === "grid"}>
            <View testID="grid-form" class="gap-2">
              <View class="flex-row items-center gap-2">
                <Button testID="grid-pick-area" label="Chọn vùng…" onPress={() => picking.set(true)} />
                <Button testID="grid-geocode" label="Tìm toạ độ theo tên khu vực" variant="ghost" onPress={() => { void geocode(); }} />
              </View>
              <View class="flex-row items-center gap-2">
                <View class="flex-1"><Input testID="grid-lat-min" value={latMin()} placeholder="Vĩ độ nhỏ" onValue={(v) => setField(latMin, v)} /></View>
                <View class="flex-1"><Input testID="grid-lat-max" value={latMax()} placeholder="Vĩ độ lớn" onValue={(v) => setField(latMax, v)} /></View>
                <View class="flex-1"><Input testID="grid-lng-min" value={lngMin()} placeholder="Kinh độ nhỏ" onValue={(v) => setField(lngMin, v)} /></View>
                <View class="flex-1"><Input testID="grid-lng-max" value={lngMax()} placeholder="Kinh độ lớn" onValue={(v) => setField(lngMax, v)} /></View>
                <View class="w-28"><Input testID="grid-step" value={step()} placeholder="Bước (km)" onValue={(v) => setField(step, v)} /></View>
              </View>
              <If when={planNote()}>
                {(note) => (
                  <View class="flex-row items-center gap-2">
                    <Text testID="grid-plan" class={`flex-1 text-[13px] ${plan()?.exceeds_limit || plan() === null ? "text-danger" : "text-ink-secondary"}`}>{note()}</Text>
                    <If when={plan()?.exceeds_limit && plan()?.recommended_step_km !== null}>
                      <Button testID="grid-use-step" size="sm" label="Dùng bước gợi ý" onPress={useRecommendedStep} />
                    </If>
                  </View>
                )}
              </If>
            </View>
          </If>
          <If when={formError()}>{(m) => <Text testID="scraper-error" class="text-[13px] text-danger">{m()}</Text>}</If>
        </View>
        <If when={!ready()}><LoadingState rows={3} /></If>
        <If when={ready() && failed() && jobs().length === 0}><ErrorState message="Chưa tải được danh sách job. Thử lại." onRetry={() => { void refresh(); }} /></If>
        <If when={ready() && !failed() && jobs().length === 0}><EmptyState icon="map-pin" title="Chưa có job nào" hint="Nhập từ khoá rồi bấm “Tạo job”." /></If>
        <List testID="job-list" each={jobs()} keyExtractor={(j) => j.id} estimatedItemSize={104} class="min-h-0 flex-1">
            {(j) => (
              <View class={`mb-2 gap-2 p-3 ${CARD}`}>
                <View class="flex-row items-center gap-3">
                  <Base testID={`job-${j().id}`} onPress={() => show(j())} class={`flex-1 gap-1 cursor-pointer disabled:cursor-default ${ROW}`}>
                    <Text class="text-[13px] font-medium text-ink">{`${j().keyword}${j().location ? ` · ${j().location}` : ""}`}</Text>
                    <Text testID={`job-progress-${j().id}`} class="text-xs text-ink-secondary">{progressLine(j())}</Text>
                  </Base>
                  <Badge label={STATUS_LABEL[j().status] ?? j().status} tone={tone(j().status)} />
                </View>
                <If when={j().last_error_message}>
                  {(m) => <Text testID={`job-error-${j().id}`} class="text-xs text-danger">{m()}</Text>}
                </If>
                <If when={j().status === "paused_requires_action"}>
                  <Text testID={`job-action-${j().id}`} class="text-xs text-warning">{actionHint(j().action_required)}</Text>
                </If>
                <View class="flex-row flex-wrap items-center gap-2">
                  <If when={canPause(j().status)}>
                    <Button testID={`pause-${j().id}`} size="sm" label="Tạm dừng" disabled={controlling() !== null} onPress={() => { void control(j(), "pause"); }} />
                  </If>
                  <If when={canResume(j().status)}>
                    <Button testID={`resume-${j().id}`} size="sm" label="Tiếp tục" disabled={controlling() !== null} onPress={() => { void control(j(), "resume"); }} />
                  </If>
                  <If when={canRunNow(j().status, jobs())}>
                    <Button testID={`resume-${j().id}`} size="sm" label="Chạy ngay" disabled={controlling() !== null} onPress={() => { void control(j(), "resume"); }} />
                  </If>
                  <If when={canRetryUnits(j().status, j().failed_units)}>
                    <Button testID={`retry-units-${j().id}`} size="sm" label={`Thử lại ${j().failed_units} ô lỗi`} disabled={retrying() !== null} onPress={() => { void retry(j(), "units"); }} />
                  </If>
                  <If when={canRetryEmail(j().status)}>
                    <Button testID={`retry-email-${j().id}`} size="sm" label="Thử lại tìm email" disabled={retrying() !== null} onPress={() => { void retry(j(), "email"); }} />
                  </If>
                  <If when={canCancel(j().status)}>
                    <IconButton testID={`cancel-${j().id}`} icon="x" label="Huỷ job" disabled={controlling() !== null} onPress={() => { void control(j(), "cancel"); }} />
                  </If>
                  <If when={canDelete(j().status)}>
                    <IconButton testID={`delete-${j().id}`} icon="trash-2" label="Xoá job" disabled={controlling() !== null} onPress={() => { void control(j(), "delete"); }} />
                  </If>
                </View>
              </View>
            )}
        </List>
      </View>
      </PageFrame>
      </View>
      <If when={selected()}>
        {(job) => (
          <View testID="results-panel" class="w-[380px] shrink-0 border-l-[0.5px] border-edge bg-panel">
            <View class="flex-row items-center justify-between border-b-[0.5px] border-edge px-4 py-3">
              <View class="min-w-0 flex-1">
                <Text class="text-[15px] font-semibold text-ink">Kết quả</Text>
                <Text testID="results-caption" class="truncate text-xs text-ink-secondary">{`${job().keyword} · ${places.total()} địa điểm`}</Text>
              </View>
              <IconButton testID="results-close" icon="x" label="Đóng bảng kết quả" onPress={() => selected.set(null)} />
            </View>
            <View class="gap-2 border-b-[0.5px] border-edge px-4 py-2.5">
              <Input testID="results-search" variant="search" value={resultSearch()} placeholder="Tìm tên, SĐT, email, địa chỉ…" onValue={onResultSearch} />
              <View class="flex-row flex-wrap items-center gap-2">
                <Chip testID="results-filter-all" label="Tất cả" selected={!resultFilter().imported && !resultFilter().phone}
                  onPress={() => setResultFilter({ imported: false, phone: false })} />
                <Chip testID="results-filter-imported" label="Đã lưu KH" selected={resultFilter().imported}
                  onPress={() => setResultFilter({ ...resultFilter(), imported: !resultFilter().imported })} />
                <Chip testID="results-filter-phone" label="Có SĐT" selected={resultFilter().phone}
                  onPress={() => setResultFilter({ ...resultFilter(), phone: !resultFilter().phone })} />
                <View class="flex-1" />
                <Button testID="results-open-leads" size="sm" label="Xem Khách hàng" onPress={() => route.set("leads")} />
              </View>
            </View>
            <If when={places.ready() && places.items().length === 0}>
              <Text testID="results-empty" class="px-4 py-6 text-center text-xs text-ink-secondary">
                {resultsQuery(resultSearch(), resultFilter()) === null ? "Job này chưa có địa điểm nào." : "Không có địa điểm nào khớp bộ lọc."}
              </Text>
            </If>
            <List testID="results-list" each={places.items()} keyExtractor={(p) => p.id} estimatedItemSize={64}
              onLoadMore={() => { void places.more(); }} class="flex-1">
              {(p) => (
                <View class="gap-0.5 border-b-[0.5px] border-edge px-4 py-2.5">
                  <View class="flex-row items-center justify-between gap-2">
                    <Text class="min-w-0 flex-1 truncate text-[13px] font-medium text-ink">{p().name}</Text>
                    <View testID={`result-import-${p().id}`}><Badge label={importBadge(p().import_status).label} tone={importBadge(p().import_status).tone} /></View>
                  </View>
                  <Text class="truncate text-xs text-ink-secondary">{`${p().phone ?? "Chưa có SĐT"} · ${p().address ?? ""}`}</Text>
                  <If when={p().email}>
                    <Text testID={`result-email-${p().id}`} class="truncate text-xs text-ink-secondary">{p().email}</Text>
                  </If>
                </View>
              )}
            </List>
          </View>
        )}
      </If>
      <ScraperAreaPicker open={picking()} onClose={() => picking.set(false)} onPick={pickArea} />
      <ScraperAreaPicker multi open={pickingAreas()} onClose={() => pickingAreas.set(false)} selected={areas()} onToggle={(a) => areas.set(toggleArea(areas(), a))} />
    </View>
  );
}
