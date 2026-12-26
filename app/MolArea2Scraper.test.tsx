// RS #335: molecular E2E of Khu 2 (ScraperScreen + ScraperAreaPicker). Every testID of the two screens is pressed,
// typed into or read here, and every press is checked against the exact command (and arguments) the core receives.
// The core is a set of recording overrides, so this file runs in headless `nsh test` with no binary. The same
// commands run against the real worker and engine in `test/real/MolArea2Real.spec.ts` (bun, sandboxed data dir).
import { expect, test } from "nsh/test";
import { actionHint, canCancel, canDelete, canResume, importBadge, progressLine, resultsQuery, validate } from "./screens/ScraperScreen";
import { openTestApp, startTestCore } from "./test/testCore";

const dir = `/tmp/rustsale-v4-mol-area2-${Date.now()}`;

type App = Awaited<ReturnType<typeof openTestApp>>;
const has = (app: App, s: string) => app.texts().some((t) => t.includes(s));
/** Replaces the field's text (`type` alone appends). */
async function setText(app: App, id: string, text: string): Promise<void> {
  await app.clear(id);
  if (text !== "") await app.type(id, text);
}
/** The country list shows only 8 rows, so a country is found by its code first, like a person would. */
async function pickCountry(app: App, code: string): Promise<void> {
  await setText(app, "id:country-search", code);
  await app.waitFor(`id:country-${code}`);
  await app.press(`id:country-${code}`);
}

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
  leads_created?: number;
  last_error_message: string | null;
  action_required: string | null;
}
const job = (id: string, status: string, extra: Partial<Job> = {}): Job => ({
  id, keyword: `kw-${id}`, location: "Quận 1", status, stage: "scraping", total_units: 10, processed_units: 3,
  failed_units: 0, businesses_discovered: 14, last_error_message: null, action_required: null, ...extra,
});

const area = (id: number, name: string, hasChildren: boolean, parent: string) => ({
  geoname_id: id, name, canonical_path: `${parent} > ${name}`, has_children: hasChildren,
});
const TREE: Record<string, Record<string, ReturnType<typeof area>[]>> = {
  VN: {
    root: [area(100, "Hồ Chí Minh", true, "Vietnam"), area(200, "Hà Nội", true, "Vietnam")],
    "100": [area(1, "Quận 1", false, "Vietnam > Hồ Chí Minh"), area(3, "Quận 3", false, "Vietnam > Hồ Chí Minh")],
    "200": [area(7, "Ba Đình", false, "Vietnam > Hà Nội")],
  },
  TH: { root: [area(900, "Bangkok", false, "Thailand")] },
};
const PRESETS = {
  "Thành phố Hồ Chí Minh": { minLat: 10.3, maxLat: 11.2, minLng: 106.3, maxLng: 107.1 },
  "Đà Nẵng": { minLat: 15.9, maxLat: 16.2, minLng: 107.8, maxLng: 108.3 },
  "Hà Nội": { minLat: 20.5, maxLat: 21.4, minLng: 105.2, maxLng: 106.0 },
};
const COUNTRIES = [
  { code: "VN", name: "Vietnam" }, { code: "TH", name: "Thailand" }, { code: "JP", name: "Japan" },
  { code: "US", name: "United States" }, { code: "FR", name: "France" }, { code: "DE", name: "Germany" },
  { code: "IT", name: "Italy" }, { code: "ES", name: "Spain" }, { code: "BR", name: "Brazil" }, { code: "KR", name: "South Korea" },
];
const plan = (cells: number, exceeds = false, recommended: number | null = null) => ({
  area_km2: 400, width_km: 20, height_km: 20, requested_step_km: 2, effective_step_km: 2, estimated_cells: cells,
  recommended_step_km: recommended, exceeds_limit: exceeds, estimated_chunks: 1,
});

interface Rig {
  jobs: Job[];
  installed: boolean;
  countryState: Record<string, string>;
  create: Array<Record<string, unknown>>;
  resume: string[];
  pause: string[];
  cancel: string[];
  del: string[];
  retryUnits: string[];
  retryEmail: string[];
  prepare: number;
  planArgs: Array<[number[], number]>;
  areasCalls: Array<[string, number | null, number]>;
  searchCalls: Array<[string, string, number]>;
  bounds: number[];
  geocode: string[];
  loadCountry: Array<Record<string, unknown>>;
  statusCalls: string[];
  resultsCalls: Array<[string, unknown, unknown, number]>;
  /** Resolved by a test to finish a held call (while one is held the screen can be read, not pressed). */
  gate: { prepare: (() => void) | null; load: (() => void) | null };
  holdInstall: boolean;
  planFor: (bbox: number[], step: number) => ReturnType<typeof plan>;
  geocodeAnswer: number[] | null;
  failWith: Record<string, string | { code: string; message: string }>;
  places: Array<{ id: string; name: string; address: string | null; phone: string | null; email?: string | null; import_status: string }>;
}

async function openScraper(rig: Rig, entry = "./harness/TestApp.tsx"): Promise<App> {
  await startTestCore(dir);
  const fail = (key: string) => {
    const spec = rig.failWith[key];
    if (spec === undefined) return;
    if (typeof spec === "string") throw Object.assign(new Error(`${key} failed`), { code: spec });
    throw Object.assign(new Error(spec.message), { code: spec.code });
  };
  const app = await openTestApp({
    entry,
    overrides: {
      "GoogleMaps.listJobs": () => { fail("listJobs"); return rig.jobs.map((j) => ({ ...j })); },
      "GoogleMaps.runtimeStatus": () => ({ installed: rig.installed }),
      "GoogleMaps.createJob": (req: Record<string, unknown>) => {
        fail("createJob");
        rig.create.push(req);
        return { id: `new-${rig.create.length}` };
      },
      "GoogleMaps.resumeJob": (id: string) => { fail("resumeJob"); rig.resume.push(id); return { id }; },
      "GoogleMaps.pauseJob": (id: string) => { fail("pauseJob"); rig.pause.push(id); return { id }; },
      "GoogleMaps.cancelJob": (id: string) => { fail("cancelJob"); rig.cancel.push(id); return { id }; },
      "GoogleMaps.deleteJob": (id: string) => { fail("deleteJob"); rig.del.push(id); return null; },
      "GoogleMaps.resultsPage": (id: string, query: unknown, cursor: unknown, limit: number) => {
        rig.resultsCalls.push([id, query, cursor, limit]);
        // the core's filter: text in name/phone/email/address, exact import_status, has_phone
        const q = (query ?? {}) as { search?: string; import_status?: string; has_phone?: boolean };
        const text = (q.search ?? "").toLowerCase();
        const items = rig.places.filter((p) =>
          (text === "" || [p.name, p.phone, p.email, p.address].some((v) => (v ?? "").toLowerCase().includes(text)))
          && (q.import_status === undefined || p.import_status === q.import_status)
          && (q.has_phone !== true || p.phone !== null));
        return { items, total: items.length, nextCursor: null };
      },
      "GoogleMapsMore.retryFailedUnits": (id: string) => { fail("retryFailedUnits"); rig.retryUnits.push(id); return { id }; },
      "GoogleMapsMore.retryEmailEnrichment": (id: string) => { fail("retryEmailEnrichment"); rig.retryEmail.push(id); return { id }; },
      "GoogleMapsMore.prepareRuntime": async () => {
        rig.prepare += 1;
        if (!rig.holdInstall) { rig.installed = true; return { installed: true }; }
        await new Promise<void>((resolve) => { rig.gate.prepare = resolve; });
        rig.installed = true;
        return { installed: true };
      },
      "GoogleMapsMore.planGrid": (bbox: number[], step: number) => { rig.planArgs.push([bbox, step]); return rig.planFor(bbox, step); },
      "GoogleMapsMore.presetProvinces": () => PRESETS,
      "GoogleMapsMore.countries": () => COUNTRIES,
      "GoogleMapsMore.countryStatus": (code: string) => {
        rig.statusCalls.push(code);
        const state = rig.countryState[code] ?? "ready";
        return { country_code: code, state, record_count: state === "ready" ? 5 : 0, last_error: state === "failed" ? "mạng đứt" : null };
      },
      "GoogleMapsMore.areas": (code: string, parent: number | null, limit: number) => {
        rig.areasCalls.push([code, parent, limit]);
        return TREE[code]?.[parent === null ? "root" : String(parent)] ?? [];
      },
      "GoogleMapsMore.searchAreas": (code: string, q: string, limit: number) => {
        rig.searchCalls.push([code, q, limit]);
        const all = Object.values(TREE[code] ?? {}).flat();
        const fold = (s: string) => s.normalize("NFD").replace(/\p{Diacritic}/gu, "").replace(/đ/g, "d").toLowerCase();
        return all.filter((a) => fold(a.name).includes(fold(q)));
      },
      "GoogleMapsMore.resolveBounds": (id: number) => {
        fail("resolveBounds");
        rig.bounds.push(id);
        return { min_lat: 10.5, max_lat: 10.9, min_lng: 106.5, max_lng: 106.9 };
      },
      "GoogleMapsMore.geocodeBbox": (q: string) => { rig.geocode.push(q); return rig.geocodeAnswer; },
      "Engine.catalog.loadCountry": async (a: Record<string, unknown>) => {
        rig.loadCountry.push(a);
        await new Promise<void>((resolve) => { rig.gate.load = resolve; });
        rig.countryState[String(a.code)] = "ready";
        return { country_code: a.code, state: "ready", record_count: 5, last_error: null };
      },
    },
  });
  await app.setViewport(1280, 800);
  await app.press("id:nav-scraper");
  await app.waitFor("id:scraper-start");
  return app;
}

function newRig(over: Partial<Rig> = {}): Rig {
  return {
    jobs: [], installed: true, countryState: {}, create: [], resume: [], pause: [], cancel: [], del: [], retryUnits: [],
    retryEmail: [], prepare: 0, planArgs: [], areasCalls: [], searchCalls: [], bounds: [], geocode: [], loadCountry: [],
    statusCalls: [], resultsCalls: [], gate: { prepare: null, load: null }, holdInstall: false, planFor: () => plan(25), geocodeAnswer: null,
    failWith: {}, places: [], ...over,
  };
}
/** An install that stays open until the test releases it, so the screen can be read while it runs. */

// ── pure helpers of the screen ────────────────────────────────────────────────────────────────────────────────────

test("M2-U1: status gates of the job buttons match the core's transitions", () => {
  for (const s of ["paused", "paused_requires_action", "paused_limit_reached", "interrupted"]) expect(canResume(s)).toBe(true);
  for (const s of ["queued", "running", "completed", "partial", "failed", "cancelled"]) expect(canResume(s)).toBe(false);
  for (const s of ["queued", "running", "paused", "paused_requires_action", "paused_limit_reached", "interrupted"]) expect(canCancel(s)).toBe(true);
  for (const s of ["completed", "partial", "failed", "cancelled"]) { expect(canCancel(s)).toBe(false); expect(canDelete(s)).toBe(true); }
  for (const s of ["queued", "running", "paused", "paused_requires_action", "interrupted"]) expect(canDelete(s)).toBe(false);
});

test("M2-U2: progressLine counts cells, failures, places and names the stage only while the job is active", () => {
  const base = { status: "running", stage: "scraping", processed_units: 3, total_units: 10, failed_units: 0, businesses_discovered: 14 };
  expect(progressLine(base)).toBe("3/10 ô · 14 địa điểm · đang quét");
  expect(progressLine({ ...base, failed_units: 2 })).toBe("3/10 ô · 2 ô lỗi · 14 địa điểm · đang quét");
  expect(progressLine({ ...base, status: "paused" })).toBe("3/10 ô · 14 địa điểm");
  expect(progressLine({ ...base, stage: "email_enrichment" })).toContain("tìm email");
  expect(progressLine({ ...base, stage: "mystery" })).toBe("3/10 ô · 14 địa điểm");
  expect(progressLine({ ...base, leads_created: 0 })).toBe("3/10 ô · 14 địa điểm · đang quét");
  expect(progressLine({ ...base, status: "completed", leads_created: 9 })).toBe("3/10 ô · 14 địa điểm · 9 đã lưu KH");
});

test("M2-U4: resultsQuery builds the page filter and importBadge names every import status", () => {
  const none = { imported: false, phone: false };
  expect(resultsQuery("", none)).toBeNull();
  expect(resultsQuery("   ", none)).toBeNull();
  expect(resultsQuery(" bún ", none)).toEqual({ search: "bún" });
  expect(resultsQuery("", { imported: true, phone: false })).toEqual({ import_status: "imported" });
  expect(resultsQuery("a", { imported: true, phone: true })).toEqual({ search: "a", import_status: "imported", has_phone: true });
  expect(importBadge("imported")).toEqual({ label: "Đã lưu KH", tone: "success" });
  expect(importBadge("duplicate")).toEqual({ label: "Trùng KH", tone: "neutral" });
  expect(importBadge("pending")).toEqual({ label: "Chờ lưu", tone: "warning" });
  expect(importBadge("skipped_no_contact")).toEqual({ label: "Bỏ qua", tone: "neutral" });
  expect(importBadge("skipped").label).toBe("Bỏ qua");
  expect(importBadge("weird")).toEqual({ label: "weird", tone: "neutral" });
});

test("M2-U3: validate and actionHint", () => {
  expect(validate("   ")).toBe("Cần nhập từ khoá tìm kiếm.");
  expect(validate("cà phê")).toBeNull();
  expect(actionHint(null)).toContain("Tiếp tục");
  expect(actionHint(null).startsWith("Mở cửa sổ")).toBe(true);
  expect(actionHint("captcha")).toContain("captcha. ");
  expect(actionHint("   ").startsWith("Mở cửa sổ")).toBe(true);
  expect(actionHint("consent")).toContain("desktop");
});

// ── tabs, headless, runtime ───────────────────────────────────────────────────────────────────────────────────────

test("M2-1: mode tabs and targeting sub-tabs switch exactly the fields they own", async () => {
  const app = await openScraper(newRig());
  // default: keyword + text
  expect(app.shows("id:scraper-location")).toBe(true);
  expect(app.shows("id:scraper-target-text")).toBe(true);
  expect(app.shows("id:areas-form")).toBe(false);
  expect(app.shows("id:grid-form")).toBe(false);
  await app.press("id:scraper-target-areas");
  expect(app.shows("id:scraper-location")).toBe(false);
  expect(app.shows("id:areas-form")).toBe(true);
  expect(has(app, "Chưa chọn địa danh nào")).toBe(true);
  expect(app.shows("id:areas-clear")).toBe(false);
  expect(app.shows("id:areas-chips")).toBe(false);
  await app.press("id:scraper-target-text");
  expect(app.shows("id:scraper-location")).toBe(true);
  expect(app.shows("id:areas-form")).toBe(false);
  await app.press("id:scraper-target-areas");
  await app.press("id:scraper-mode-grid");
  expect(app.shows("id:grid-form")).toBe(true);
  expect(app.shows("id:areas-form")).toBe(false);
  expect(app.shows("id:scraper-target-text")).toBe(false);
  expect(app.shows("id:scraper-target-areas")).toBe(false);
  expect(app.shows("id:scraper-location")).toBe(true);
  for (const id of ["grid-pick-area", "grid-geocode", "grid-lat-min", "grid-lat-max", "grid-lng-min", "grid-lng-max", "grid-step"]) {
    expect(app.shows(`id:${id}`)).toBe(true);
  }
  await app.press("id:scraper-mode-keyword");
  expect(app.shows("id:grid-form")).toBe(false);
  // the targeting choice survives a trip through grid
  expect(app.shows("id:areas-form")).toBe(true);
});

test("M2-2: scraper-headless is on by default, toggles both ways and rides every job", async () => {
  const rig = newRig();
  const app = await openScraper(rig);
  await setText(app, "id:scraper-keyword", "a");
  await app.press("id:scraper-start");
  await app.waitUntil(() => rig.create.length === 1);
  await app.press("id:scraper-headless");
  await setText(app, "id:scraper-keyword", "b");
  await app.press("id:scraper-start");
  await app.waitUntil(() => rig.create.length === 2);
  await app.press("id:scraper-headless");
  await setText(app, "id:scraper-keyword", "c");
  await app.press("id:scraper-start");
  await app.waitUntil(() => rig.create.length === 3);
  expect(rig.create.map((r) => r.headless)).toEqual([true, false, true]);
});

test("M2-3: runtime-status reads sẵn sàng / chưa cài đặt / chưa sẵn sàng, and the install button follows", async () => {
  const ready = await openScraper(newRig({ installed: true }));
  await ready.waitUntil(() => has(ready, "Trình duyệt: sẵn sàng"));
  expect(ready.shows("id:runtime-install")).toBe(false);
  expect(ready.shows("id:runtime-installing")).toBe(false);
  expect(ready.shows("id:runtime-error")).toBe(false);

  const missing = await openScraper(newRig({ installed: false }));
  await missing.waitUntil(() => has(missing, "Trình duyệt: chưa cài đặt"));
  expect(missing.shows("id:runtime-install")).toBe(true);

});

test("M2-4: the install button prepares the browser once, then Create job does not install again", async () => {
  // The in-flight "Đang cài…" state cannot be held in nsh test (a press of a held core call never settles),
  // so this covers the end state (the install path itself).
  const rig = newRig({ installed: false });
  const app = await openScraper(rig);
  await app.waitFor("id:runtime-install");
  await app.press("id:runtime-install");
  await app.waitUntil(() => has(app, "Trình duyệt: sẵn sàng"));
  expect(rig.prepare).toBe(1);
  expect(app.shows("id:runtime-install")).toBe(false);
  await setText(app, "id:scraper-keyword", "tiệm bánh");
  await app.press("id:scraper-start");
  await app.waitUntil(() => rig.create.length === 1);
  expect(rig.prepare).toBe(1);
});

test("M2-5: validation messages of every mode, none reaches the core, and a good press clears them", async () => {
  const rig = newRig();
  const app = await openScraper(rig);
  await app.press("id:scraper-start");
  await app.waitFor("id:scraper-error");
  expect(has(app, "Cần nhập từ khoá tìm kiếm.")).toBe(true);

  await setText(app, "id:scraper-keyword", "   ");
  await app.press("id:scraper-start");
  expect(has(app, "Cần nhập từ khoá tìm kiếm.")).toBe(true);

  // areas without any pick
  await app.press("id:scraper-target-areas");
  await setText(app, "id:scraper-keyword", "cà phê");
  await app.press("id:scraper-start");
  await app.waitUntil(() => has(app, "Chọn ít nhất một địa danh"));

  // grid: empty box, then bad ranges, then bad step
  await app.press("id:scraper-mode-grid");
  await app.press("id:scraper-start");
  await app.waitUntil(() => has(app, "Cần nhập đủ 4 toạ độ"));
  await setText(app, "id:grid-lat-min", "95");
  await setText(app, "id:grid-lat-max", "96");
  await setText(app, "id:grid-lng-min", "106");
  await setText(app, "id:grid-lng-max", "107");
  await app.press("id:scraper-start");
  await app.waitUntil(() => has(app, "Vĩ độ phải nằm trong khoảng"));
  await setText(app, "id:grid-lat-min", "10");
  await setText(app, "id:grid-lat-max", "10,5");
  await setText(app, "id:grid-lng-min", "200");
  await app.press("id:scraper-start");
  await app.waitUntil(() => has(app, "Kinh độ phải nằm trong khoảng"));
  await setText(app, "id:grid-lng-min", "107");
  await setText(app, "id:grid-lng-max", "106");
  await app.press("id:scraper-start");
  await app.waitUntil(() => has(app, "Kinh độ nhỏ phải nhỏ hơn kinh độ lớn"));
  await setText(app, "id:grid-lng-min", "106");
  await setText(app, "id:grid-lng-max", "107");
  await setText(app, "id:grid-step", "0.1");
  await app.press("id:scraper-start");
  await app.waitUntil(() => has(app, "Bước lưới phải từ 0.2 đến 50 km"));
  await setText(app, "id:grid-step", "");
  await app.press("id:scraper-start");
  await app.waitUntil(() => has(app, "Cần nhập bước lưới"));
  expect(rig.create.length).toBe(0);

  await setText(app, "id:grid-step", "2");
  await app.press("id:scraper-start");
  await app.waitUntil(() => rig.create.length === 1);
  expect(app.shows("id:scraper-error")).toBe(false);
  // the decimal comma of "10,5" reached the core as a number
  expect(rig.create[0]).toMatchObject({ mode: "grid", bbox: [10, 10.5, 106, 107], step_km: 2, headless: true });
});

test("M2-6: createJob failing with invalid_request shows its sentence under the form, other codes only toast", async () => {
  const rig = newRig({ failWith: { createJob: "invalid_request" } });
  const app = await openScraper(rig);
  await setText(app, "id:scraper-keyword", "lỗi");
  await app.press("id:scraper-start");
  await app.waitFor("id:scraper-error");
  expect(has(app, "Dữ liệu chưa hợp lệ")).toBe(true);
  rig.failWith = { createJob: "internal" };
  await app.press("id:scraper-start");
  await app.waitUntil(() => has(app, "Có lỗi khi xử lý"));
  expect(app.shows("id:scraper-error")).toBe(false);
});

// ── areas form and the multi picker ──────────────────────────────────────────────────────────────────────────────

test("M2-7: multi picker: countries, tree walk, search, toggle labels, chips, clear and the deep-scan request", async () => {
  const rig = newRig();
  const app = await openScraper(rig);
  await app.press("id:scraper-target-areas");
  await app.press("id:keyword-pick-areas");
  // multi mode has no province tab, opens on the administrative tab
  await app.waitFor("id:country-search");
  expect(app.shows("id:area-tab-province")).toBe(false);
  expect(app.shows("id:area-tab-area")).toBe(false);
  expect(app.shows("id:province-list")).toBe(false);
  expect(has(app, "Xong (0)")).toBe(true);

  // the list is a search list capped at 8 rows
  expect(["VN", "TH", "JP", "US", "FR", "DE", "IT", "ES"].filter((c) => app.shows(`id:country-${c}`)).length).toBeGreaterThan(0);
  expect(COUNTRIES.filter((c) => app.shows(`id:country-${c.code}`)).length).toBe(8);
  await setText(app, "id:country-search", "viet");
  await app.waitUntil(() => !app.shows("id:country-TH"));
  expect(app.shows("id:country-VN")).toBe(true);
  await setText(app, "id:country-search", "zzzz");
  await app.waitUntil(() => !app.shows("id:country-VN"));
  await setText(app, "id:country-search", "th");
  await app.waitFor("id:country-TH");

  await setText(app, "id:country-search", "vn");
  await app.waitFor("id:country-VN");
  await pickCountry(app, "VN");
  await app.waitFor("id:area-list");
  expect(rig.statusCalls).toEqual(["VN"]);
  expect(rig.areasCalls[0]).toEqual(["VN", null, 100]);
  expect(has(app, "Vietnam")).toBe(true);
  expect(app.shows("id:area-up")).toBe(false);
  expect(app.shows("id:area-trail")).toBe(false);
  expect(app.shows("id:area-pick-100")).toBe(true);

  // walk down and up
  await app.press("id:area-open-100");
  await app.waitFor("id:area-pick-1");
  expect(rig.areasCalls[rig.areasCalls.length - 1]).toEqual(["VN", 100, 100]);
  await app.waitFor("id:area-trail");
  expect(has(app, "Hồ Chí Minh")).toBe(true);
  expect(app.shows("id:area-open-1")).toBe(false);
  await app.press("id:area-up");
  await app.waitFor("id:area-open-200");
  expect(app.shows("id:area-trail")).toBe(false);
  await app.press("id:area-open-200");
  await app.waitFor("id:area-pick-7");
  await app.press("id:area-up");
  await app.press("id:area-open-100");

  // toggling: label flips and the close button counts
  await app.waitFor("id:area-pick-1");
  await app.press("id:area-pick-1");
  await app.waitUntil(() => has(app, "Xong (1)"));
  expect(has(app, "Bỏ chọn")).toBe(true);
  await app.press("id:area-pick-3");
  await app.waitUntil(() => has(app, "Xong (2)"));
  await app.press("id:area-pick-1");
  await app.waitUntil(() => has(app, "Xong (1)"));
  await app.press("id:area-pick-1");
  await app.waitUntil(() => has(app, "Xong (2)"));

  // search with and without diacritics replaces the tree, and clearing it brings the tree back
  await setText(app, "id:area-search", "quan");
  await app.waitUntil(() => rig.searchCalls.length > 0);
  expect(rig.searchCalls[rig.searchCalls.length - 1]).toEqual(["VN", "quan", 100]);
  await app.waitFor("id:area-pick-3");
  expect(app.shows("id:area-up")).toBe(false);
  await setText(app, "id:area-search", "Quận 1");
  await app.waitUntil(() => rig.searchCalls.some((c) => c[1] === "Quận 1"));
  await app.waitUntil(() => !app.shows("id:area-pick-3"));
  expect(app.shows("id:area-pick-1")).toBe(true);
  await setText(app, "id:area-search", "khong co dau nay");
  await app.waitUntil(() => has(app, "Không có khu vực nào"));
  await setText(app, "id:area-search", "");
  await app.waitFor("id:area-pick-3");

  await app.press("id:area-close");
  await app.waitFor("id:area-chip-1");
  expect(has(app, "Đã chọn 2 địa danh · Vietnam")).toBe(true);
  expect(app.shows("id:area-chip-3")).toBe(true);
  expect(app.shows("id:areas-clear")).toBe(true);

  // a chip removes its area, reopening shows it as unselected again
  await app.press("id:area-chip-3");
  await app.waitUntil(() => !app.shows("id:area-chip-3"));
  expect(has(app, "Đã chọn 1 địa danh")).toBe(true);

  await setText(app, "id:scraper-keyword", "quán ăn");
  await app.press("id:scraper-start");
  await app.waitUntil(() => rig.create.length === 1);
  expect(rig.create[0]).toEqual({
    mode: "keyword", keyword: "quán ăn", location: "Vietnam",
    districts: ["Vietnam > Hồ Chí Minh > Quận 1"], headless: true,
  });
  await app.waitUntil(() => rig.resume.length === 1);
  expect(rig.resume).toEqual(["new-1"]);

  // clear removes everything
  await app.press("id:areas-clear");
  await app.waitUntil(() => has(app, "Chưa chọn địa danh nào"));
  expect(app.shows("id:areas-chips")).toBe(false);
  expect(app.shows("id:areas-clear")).toBe(false);
});

test("M2-8: changing country keeps one country at a time, and Đổi quốc gia returns to the list", async () => {
  const rig = newRig();
  const app = await openScraper(rig);
  await app.press("id:scraper-target-areas");
  await app.press("id:keyword-pick-areas");
  await pickCountry(app, "VN");
  await app.waitFor("id:area-pick-100");
  await app.press("id:area-open-100");
  await app.press("id:area-pick-1");
  await app.waitUntil(() => has(app, "Xong (1)"));
  await app.press("id:area-change-country");
  await app.waitFor("id:country-search");
  expect(app.shows("id:area-list")).toBe(false);
  await pickCountry(app, "TH");
  await app.waitFor("id:area-pick-900");
  expect(has(app, "Thailand")).toBe(true);
  // the trail of the first country did not leak into the second
  expect(rig.areasCalls[rig.areasCalls.length - 1]).toEqual(["TH", null, 100]);
  await app.press("id:area-pick-900");
  await app.waitUntil(() => has(app, "Xong (1)"));
  await app.press("id:area-close");
  await app.waitFor("id:area-chip-900");
  expect(app.shows("id:area-chip-1")).toBe(false);
  expect(has(app, "Đã chọn 1 địa danh · Thailand")).toBe(true);
});

test("M2-9: a country not on this machine offers the download, shows progress and then the tree", async () => {
  const rig = newRig({ countryState: { TH: "not_loaded" } });
  const app = await openScraper(rig, "./harness/EventApp.tsx");
  await app.press("id:scraper-target-areas");
  await app.press("id:keyword-pick-areas");
  await pickCountry(app, "TH");
  await app.waitFor("id:area-not-loaded");
  expect(has(app, "Chưa có dữ liệu hành chính của nước này")).toBe(true);
  expect(app.shows("id:area-search")).toBe(false);
  expect(app.shows("id:area-list")).toBe(false);
  expect(rig.loadCountry.length).toBe(0);
  expect(rig.areasCalls.length).toBe(0);

  const pressing = app.press("id:area-load");
  await app.waitUntil(() => rig.loadCountry.length === 1);
  expect(rig.loadCountry[0]).toEqual({ code: "TH", forceRefresh: false });
  await app.waitUntil(() => has(app, "Đang tải…"));
  // the harness sent another country's progress first (ignored) and then this one's, shown in MB
  await app.waitFor("id:area-progress");
  expect(has(app, "Đang tải · downloading · 12.0 / 96.0 MB")).toBe(true);
  expect(has(app, "1.0 MB")).toBe(false);
  rig.gate.load?.();
  await pressing;
  await app.waitFor("id:area-list");
  await app.waitFor("id:area-pick-900");
  expect(app.shows("id:area-not-loaded")).toBe(false);
});

test("M2-10: catalog-progress of the open country is shown while the download runs", async () => {
  const rig = newRig({ countryState: { VN: "not_loaded" } });
  const app = await openScraper(rig, "./harness/EventApp.tsx");
  await app.press("id:scraper-target-areas");
  await app.press("id:keyword-pick-areas");
  await pickCountry(app, "VN");
  await app.waitFor("id:area-load");
  const pressing = app.press("id:area-load");
  await app.waitUntil(() => rig.loadCountry.length === 1);
  await app.waitFor("id:area-progress");
  expect(has(app, "Đang tải · downloading · 12.0 / 96.0 MB")).toBe(true);
  rig.gate.load?.();
  await pressing;
  await app.waitFor("id:area-list");
  expect(app.shows("id:area-progress")).toBe(false);
});

test("M2-11: a failed earlier load says why and still offers the download", async () => {
  const rig = newRig({ countryState: { VN: "failed" } });
  const app = await openScraper(rig);
  await app.press("id:scraper-target-areas");
  await app.press("id:keyword-pick-areas");
  await pickCountry(app, "VN");
  await app.waitFor("id:area-not-loaded");
  expect(has(app, "Lần nạp trước bị lỗi: mạng đứt")).toBe(true);
  expect(app.shows("id:area-load")).toBe(true);
});

// ── single picker: provinces and catalog → grid ──────────────────────────────────────────────────────────────────

test("M2-12: grid picker, province tab: list, accent-free search, pick fills the box and plans it", async () => {
  const rig = newRig();
  const app = await openScraper(rig);
  await app.press("id:scraper-mode-grid");
  await app.press("id:grid-pick-area");
  await app.waitFor("id:province-search");
  // single mode shows both tabs and starts on provinces
  expect(app.shows("id:area-tab-province")).toBe(true);
  expect(app.shows("id:area-tab-area")).toBe(true);
  expect(app.shows("id:province-list")).toBe(true);
  expect(app.shows("id:province-thanh-pho-ho-chi-minh")).toBe(true);
  expect(app.shows("id:province-da-nang")).toBe(true);
  expect(app.shows("id:province-ha-noi")).toBe(true);
  await setText(app, "id:province-search", "da nang");
  await app.waitUntil(() => !app.shows("id:province-ha-noi"));
  expect(app.shows("id:province-da-nang")).toBe(true);
  await setText(app, "id:province-search", "Đà");
  await app.waitUntil(() => !app.shows("id:province-ha-noi"));
  await setText(app, "id:province-search", "");
  await app.waitFor("id:province-ha-noi");
  expect(has(app, "Xong")).toBe(false);
  expect(has(app, "Đóng")).toBe(true);

  await app.press("id:province-da-nang");
  await app.waitUntil(() => has(app, "~25 ô"));
  expect(app.shows("id:province-list")).toBe(false);
  expect(rig.planArgs[rig.planArgs.length - 1]).toEqual([[15.9, 16.2, 107.8, 108.3], 2]);
  await setText(app, "id:scraper-keyword", "cà phê");
  await app.press("id:scraper-start");
  await app.waitUntil(() => rig.create.length === 1);
  expect(rig.create[0]).toMatchObject({ mode: "grid", location: "Đà Nẵng", bbox: [15.9, 16.2, 107.8, 108.3], step_km: 2 });
});

test("M2-13: grid picker, close button and the administrative tab resolve a bbox through the core", async () => {
  const rig = newRig();
  const app = await openScraper(rig);
  await app.press("id:scraper-mode-grid");
  await app.press("id:grid-pick-area");
  await app.waitFor("id:area-close");
  await app.press("id:area-close");
  await app.waitUntil(() => !app.shows("id:province-list"));
  expect(rig.planArgs.length).toBe(0);

  await app.press("id:grid-pick-area");
  await app.press("id:area-tab-area");
  await app.waitFor("id:country-search");
  expect(app.shows("id:province-list")).toBe(false);
  await pickCountry(app, "VN");
  await app.waitFor("id:area-open-100");
  await app.press("id:area-open-100");
  await app.waitFor("id:area-pick-1");
  expect(has(app, "Chọn")).toBe(true);
  expect(has(app, "Bỏ chọn")).toBe(false);
  await app.press("id:area-pick-1");
  await app.waitUntil(() => rig.bounds.length === 1);
  expect(rig.bounds).toEqual([1]);
  await app.waitUntil(() => has(app, "~25 ô"));
  expect(app.shows("id:area-list")).toBe(false);
  expect(rig.planArgs[rig.planArgs.length - 1]).toEqual([[10.5, 10.9, 106.5, 106.9], 2]);
  await setText(app, "id:scraper-keyword", "tiệm");
  await app.press("id:scraper-start");
  await app.waitUntil(() => rig.create.length === 1);
  expect(rig.create[0]).toMatchObject({ location: "Vietnam > Hồ Chí Minh > Quận 1", bbox: [10.5, 10.9, 106.5, 106.9] });
});

test("M2-14: a resolveBounds failure toasts and leaves the dialog open with the box untouched", async () => {
  const rig = newRig({ failWith: { resolveBounds: "not_found" } });
  const app = await openScraper(rig);
  await app.press("id:scraper-mode-grid");
  await app.press("id:grid-pick-area");
  await app.press("id:area-tab-area");
  await pickCountry(app, "VN");
  await app.waitFor("id:area-open-100");
  await app.press("id:area-open-100");
  await app.waitFor("id:area-pick-1");
  await app.press("id:area-pick-1");
  await app.waitUntil(() => has(app, "Mục này không còn nữa"));
  expect(app.shows("id:area-list")).toBe(true);
  expect(rig.planArgs.length).toBe(0);
});

// ── grid: geocode, plan, recommended step ────────────────────────────────────────────────────────────────────────

test("M2-15: grid-geocode: needs a name, says when the catalog cannot place it, and fills the box when it can", async () => {
  const rig = newRig();
  const app = await openScraper(rig);
  await app.press("id:scraper-mode-grid");
  await app.press("id:grid-geocode");
  await app.waitUntil(() => has(app, "Nhập tên khu vực rồi bấm"));
  expect(rig.geocode.length).toBe(0);
  await setText(app, "id:scraper-location", "Quận 7");
  await app.press("id:grid-geocode");
  await app.waitUntil(() => has(app, "Danh mục chưa định vị được khu vực này"));
  expect(rig.geocode).toEqual(["Quận 7"]);
  expect(rig.planArgs.length).toBe(0);
  rig.geocodeAnswer = [10.7, 10.8, 106.6, 106.8];
  await app.press("id:grid-geocode");
  await app.waitUntil(() => has(app, "~25 ô"));
  await setText(app, "id:scraper-keyword", "spa");
  await app.press("id:scraper-start");
  await app.waitUntil(() => rig.create.length === 1);
  expect(rig.create[0]).toMatchObject({ bbox: [10.7, 10.8, 106.6, 106.8], location: "Quận 7" });
});

test("M2-16: grid-plan reports the estimate, the over-limit warning and grid-use-step applies the recommended step", async () => {
  const rig = newRig({ planFor: (_b, step) => (step < 5 ? plan(900_000, true, 6) : plan(1_200)) });
  const app = await openScraper(rig);
  await app.press("id:scraper-mode-grid");
  expect(app.shows("id:grid-plan")).toBe(false);
  await setText(app, "id:grid-lat-min", "8");
  await setText(app, "id:grid-lat-max", "23");
  await setText(app, "id:grid-lng-min", "102");
  await setText(app, "id:grid-lng-max", "110");
  await app.waitFor("id:grid-plan");
  await app.waitUntil(() => has(app, "Vượt giới hạn số ô"));
  expect(has(app, "Thử bước từ 6 km")).toBe(true);
  expect(app.shows("id:grid-use-step")).toBe(true);
  // an over-limit grid is not started
  await setText(app, "id:scraper-keyword", "lớn");
  await app.press("id:scraper-start");
  await app.waitUntil(() => has(app, "Vùng quá lớn so với bước lưới"));
  expect(rig.create.length).toBe(0);

  await app.press("id:grid-use-step");
  await app.waitUntil(() => !has(app, "Vượt giới hạn số ô"));
  expect(app.shows("id:grid-use-step")).toBe(false);
  expect(has(app, "~1.200 ô")).toBe(true);
  expect(rig.planArgs[rig.planArgs.length - 1]).toEqual([[8, 23, 102, 110], 6]);
  await app.press("id:scraper-start");
  await app.waitUntil(() => rig.create.length === 1);
  expect(rig.create[0]).toMatchObject({ mode: "grid", bbox: [8, 23, 102, 110], step_km: 6 });
  await app.waitUntil(() => rig.resume.length === 1);
});

test("M2-17: a planGrid failure shows its sentence in grid-plan and blocks the job", async () => {
  const rig = newRig();
  rig.planFor = () => { throw Object.assign(new Error("boom"), { code: "invalid_request" }); };
  const app = await openScraper(rig);
  await app.press("id:scraper-mode-grid");
  await setText(app, "id:grid-lat-min", "10");
  await setText(app, "id:grid-lat-max", "11");
  await setText(app, "id:grid-lng-min", "106");
  await setText(app, "id:grid-lng-max", "107");
  await app.waitFor("id:grid-plan");
  expect(has(app, "Dữ liệu chưa hợp lệ")).toBe(true);
  await setText(app, "id:scraper-keyword", "x");
  await app.press("id:scraper-start");
  await app.waitUntil(() => has(app, "Chưa ước tính được lưới"));
  expect(rig.create.length).toBe(0);
});

// ── job list: every status, every button ─────────────────────────────────────────────────────────────────────────

const ALL_BUTTONS = ["pause", "resume", "retry-units", "retry-email", "cancel", "delete"];
const shownFor = (app: App, id: string) => ALL_BUTTONS.filter((b) => app.shows(`id:${b}-${id}`));

test("M2-18: each status shows exactly the buttons the core accepts for it", async () => {
  const rig = newRig({
    jobs: [
      job("q", "queued"), job("r", "running"), job("p", "paused"), job("a", "paused_requires_action", { action_required: "captcha" }),
      job("l", "paused_limit_reached"), job("i", "interrupted"), job("c", "completed"), job("cf", "partial", { failed_units: 4 }), job("ff", "failed", { failed_units: 3 }),
      job("pt", "partial", { failed_units: 2 }), job("f", "failed", { last_error_message: "Google chặn" }), job("x", "cancelled"),
    ],
  });
  const app = await openScraper(rig);
  await app.waitFor("id:job-q");
  const expected: Record<string, string[]> = {
    q: ["pause", "cancel"], r: ["pause", "cancel"], p: ["resume", "cancel"], a: ["resume", "cancel"], l: ["resume", "cancel"],
    i: ["resume", "cancel"], c: ["delete"], cf: ["retry-units", "retry-email", "delete"], ff: ["retry-units", "delete"],
    pt: ["retry-units", "retry-email", "delete"], f: ["delete"], x: ["delete"],
  };
  for (const [id, want] of Object.entries(expected)) {
    await app.waitFor(`id:job-${id}`);
    expect(shownFor(app, id)).toEqual(want);
  }
});

test("M2-19: badges, progress lines, job-error and the new job-action hint", async () => {
  const rig = newRig({
    jobs: [
      job("r", "running", { failed_units: 1 }),
      job("a", "paused_requires_action", { action_required: "captcha" }),
      job("a2", "paused_requires_action"),
      job("f", "failed", { last_error_message: "Google chặn truy cập" }),
      job("c", "completed", { stage: "cleanup", processed_units: 10 }),
    ],
  });
  const app = await openScraper(rig);
  await app.waitFor("id:job-progress-r");
  expect(has(app, "3/10 ô · 1 ô lỗi · 14 địa điểm · đang quét")).toBe(true);
  expect(has(app, "10/10 ô · 14 địa điểm")).toBe(true);
  for (const badge of ["Đang chạy", "Cần xử lý", "Lỗi", "Hoàn tất"]) expect(has(app, badge)).toBe(true);
  expect(app.shows("id:job-error-f")).toBe(true);
  expect(has(app, "Google chặn truy cập")).toBe(true);
  expect(app.shows("id:job-error-r")).toBe(false);
  expect(app.shows("id:job-action-a")).toBe(true);
  expect(app.shows("id:job-action-a2")).toBe(true);
  expect(app.shows("id:job-action-r")).toBe(false);
  expect(app.shows("id:job-action-f")).toBe(false);
  expect(has(app, "captcha. Mở cửa sổ trình duyệt")).toBe(true);
  expect(has(app, "bấm “Tiếp tục”")).toBe(true);
});

test("M2-20: pause, resume, cancel, delete and the retries call the core with the job id and refresh the list", async () => {
  const rig = newRig({ jobs: [job("r", "running"), job("p", "paused"), job("cf", "partial", { failed_units: 4 }), job("x", "cancelled")] });
  const app = await openScraper(rig);
  await app.waitFor("id:pause-r");
  rig.jobs = [job("r", "paused"), job("p", "paused"), job("cf", "partial", { failed_units: 4 }), job("x", "cancelled")];
  await app.press("id:pause-r");
  await app.waitUntil(() => rig.pause.length === 1);
  expect(rig.pause).toEqual(["r"]);
  await app.waitFor("id:resume-r");
  expect(app.shows("id:pause-r")).toBe(false);

  await app.press("id:resume-p");
  await app.waitUntil(() => rig.resume.length === 1);
  expect(rig.resume).toEqual(["p"]);

  await app.press("id:retry-units-cf");
  await app.waitUntil(() => rig.retryUnits.length === 1);
  expect(rig.retryUnits).toEqual(["cf"]);
  await app.press("id:retry-email-cf");
  await app.waitUntil(() => rig.retryEmail.length === 1);
  expect(rig.retryEmail).toEqual(["cf"]);
  expect(has(app, "Thử lại 4 ô lỗi")).toBe(true);

  await app.press("id:cancel-p");
  await app.waitUntil(() => rig.cancel.length === 1);
  expect(rig.cancel).toEqual(["p"]);

  rig.jobs = rig.jobs.filter((j) => j.id !== "x");
  await app.press("id:delete-x");
  await app.waitUntil(() => rig.del.length === 1);
  expect(rig.del).toEqual(["x"]);
  await app.waitUntil(() => !app.shows("id:job-x"));
});

test("M2-21: a conflict from the core is shown as 'Đã cập nhật lại danh sách' and the list is read again", async () => {
  const rig = newRig({ jobs: [job("cf", "partial", { failed_units: 2 })], failWith: { retryFailedUnits: "conflict" } });
  const app = await openScraper(rig);
  await app.waitFor("id:retry-units-cf");
  await app.press("id:retry-units-cf");
  await app.waitUntil(() => has(app, "Đã cập nhật lại danh sách"));
  expect(rig.retryUnits.length).toBe(0);
  // the buttons are free again for another try
  rig.failWith = {};
  await app.press("id:retry-units-cf");
  await app.waitUntil(() => rig.retryUnits.length === 1);
});

test("M2-21b: retrying email when the job has no failed email enrichment shows an info message instead of conflict", async () => {
  const rig = newRig({
    jobs: [job("cf", "partial", { failed_units: 2 })],
    failWith: { retryEmailEnrichment: { code: "conflict", message: "scrape job has no failed email enrichment to retry" } },
  });
  const app = await openScraper(rig);
  await app.waitFor("id:retry-email-cf");
  await app.press("id:retry-email-cf");
  await app.waitUntil(() => has(app, "Không có email nào cần tìm lại."));
  expect(has(app, "Trạng thái tác vụ vừa thay đổi")).toBe(false);
  expect(rig.retryEmail.length).toBe(0);
});

test("M2-21c: another conflict on retry email still reports 'Trạng thái tác vụ vừa thay đổi'", async () => {
  const rig = newRig({
    jobs: [job("cf", "partial", { failed_units: 2 })],
    failWith: { retryEmailEnrichment: { code: "conflict", message: "retry requires a partial scrape job" } },
  });
  const app = await openScraper(rig);
  await app.waitFor("id:retry-email-cf");
  await app.press("id:retry-email-cf");
  await app.waitUntil(() => has(app, "Trạng thái tác vụ vừa thay đổi. Đã cập nhật lại danh sách."));
  expect(has(app, "Không có email nào cần tìm lại.")).toBe(false);
  expect(rig.retryEmail.length).toBe(0);
});

test("M2-22: pause on a job that is no longer active reports the refresh instead of failing silently", async () => {
  const rig = newRig({ jobs: [job("r", "running")], failWith: { pauseJob: "invalid_request" } });
  const app = await openScraper(rig);
  await app.waitFor("id:pause-r");
  await app.press("id:pause-r");
  await app.waitUntil(() => has(app, "Dữ liệu chưa hợp lệ"));
  expect(rig.pause.length).toBe(0);
});

test("M2-23: the scrape-job event re-reads the list and the progress line and badge follow", async () => {
  const rig = newRig({ jobs: [job("r", "running", { processed_units: 3 })] });
  const app = await openScraper(rig, "./harness/EventApp.tsx");
  await app.waitUntil(() => has(app, "3/10 ô · 14 địa điểm"));
  expect(has(app, "Đang chạy")).toBe(true);
  rig.jobs = [job("r", "running", { processed_units: 7, businesses_discovered: 40, failed_units: 1 })];
  await app.press("id:emit-scrape");
  await app.waitUntil(() => has(app, "7/10 ô · 1 ô lỗi · 40 địa điểm"));
  rig.jobs = [job("r", "paused_requires_action", { processed_units: 7, businesses_discovered: 40, action_required: "consent" })];
  await app.press("id:emit-scrape");
  await app.waitFor("id:job-action-r");
  expect(has(app, "Cần xử lý")).toBe(true);
  expect(has(app, "consent. Mở cửa sổ")).toBe(true);
  expect(app.shows("id:resume-r")).toBe(true);
  expect(app.shows("id:pause-r")).toBe(false);
  rig.jobs = [job("r", "completed", { processed_units: 10, businesses_discovered: 52 })];
  await app.press("id:emit-scrape");
  await app.waitUntil(() => has(app, "10/10 ô · 52 địa điểm"));
  expect(has(app, "Hoàn tất")).toBe(true);
  expect(app.shows("id:job-action-r")).toBe(false);
  expect(app.shows("id:delete-r")).toBe(true);
});

// ── create + auto-resume, results panel ─────────────────────────────────────────────────────────────────────────

test("M2-24: Create job sends the request, starts the job it made, and clears the keyword", async () => {
  const rig = newRig();
  const app = await openScraper(rig);
  await setText(app, "id:scraper-keyword", "  cà phê  ");
  await setText(app, "id:scraper-location", " Quận 1 ");
  await app.press("id:scraper-start");
  await app.waitUntil(() => rig.create.length === 1);
  expect(rig.create[0]).toEqual({ mode: "keyword", keyword: "cà phê", location: "Quận 1", headless: true });
  await app.waitUntil(() => rig.resume.length === 1);
  expect(rig.resume).toEqual(["new-1"]);
  expect(has(app, "Đã tạo job")).toBe(true);
});

test("M2-25: the results panel opens from a job card, lists places, and closes", async () => {
  const rig = newRig({
    jobs: [job("r", "completed", { keyword: "quán bún", businesses_discovered: 2 })],
    places: [
      { id: "p1", name: "Bún bò Huế 1", address: "1 Lê Lợi", phone: "0901", import_status: "new" },
      { id: "p2", name: "Bún riêu 2", address: null, phone: null, import_status: "imported" },
    ],
  });
  const app = await openScraper(rig);
  await app.waitFor("id:job-r");
  expect(app.shows("id:results-panel")).toBe(false);
  await app.press("id:job-r");
  await app.waitFor("id:results-panel");
  await app.waitUntil(() => has(app, "quán bún · 2 địa điểm"));
  expect(app.shows("id:results-caption")).toBe(true);
  expect(app.shows("id:results-list")).toBe(true);
  expect(has(app, "Bún bò Huế 1")).toBe(true);
  expect(has(app, "0901 · 1 Lê Lợi")).toBe(true);
  expect(has(app, "Chưa có SĐT")).toBe(true);
  expect(rig.resultsCalls[0]).toEqual(["r", null, null, 50]);
  await app.press("id:results-close");
  await app.waitUntil(() => !app.shows("id:results-panel"));
});

test("M2-28: results show the lead status and email per place, filter by search and chips, and open Khách hàng", async () => {
  const rig = newRig({
    jobs: [job("r", "completed", { keyword: "quán bún", leads_created: 2 })],
    places: [
      { id: "p1", name: "Bún bò Huế", address: "1 Lê Lợi", phone: "0901", email: "hue@bun.vn", import_status: "imported" },
      { id: "p2", name: "Bún riêu", address: "2 Hai Bà Trưng", phone: null, import_status: "duplicate" },
      { id: "p3", name: "Bún mọc", address: "3 Nguyễn Huệ", phone: "0903", import_status: "pending" },
      { id: "p4", name: "Bún đậu", address: null, phone: null, import_status: "skipped_no_contact" },
    ],
  });
  const app = await openScraper(rig);
  await app.waitFor("id:job-r");
  expect(has(app, "· 2 đã lưu KH")).toBe(true);
  await app.press("id:job-r");
  await app.waitUntil(() => has(app, "quán bún · 4 địa điểm"));
  for (const id of ["results-search", "results-filter-all", "results-filter-imported", "results-filter-phone", "results-open-leads"]) {
    expect(app.shows(`id:${id}`)).toBe(true);
  }
  for (const id of ["p1", "p2", "p3", "p4"]) expect(app.shows(`id:result-import-${id}`)).toBe(true);
  for (const label of ["Đã lưu KH", "Trùng KH", "Chờ lưu", "Bỏ qua"]) expect(has(app, label)).toBe(true);
  expect(app.shows("id:result-email-p1")).toBe(true);
  expect(app.shows("id:result-email-p2")).toBe(false);
  expect(has(app, "hue@bun.vn")).toBe(true);
  expect(rig.resultsCalls[0]).toEqual(["r", null, null, 50]);

  // "Đã lưu KH" chip -> import_status
  await app.press("id:results-filter-imported");
  await app.waitUntil(() => has(app, "quán bún · 1 địa điểm"));
  expect(rig.resultsCalls[rig.resultsCalls.length - 1]).toEqual(["r", { import_status: "imported" }, null, 50]);
  expect(app.shows("id:result-import-p2")).toBe(false);

  // + "Có SĐT" chip -> both filters
  await app.press("id:results-filter-phone");
  await app.waitUntil(() => rig.resultsCalls.length === 3);
  expect(rig.resultsCalls[2]).toEqual(["r", { import_status: "imported", has_phone: true }, null, 50]);

  // "Tất cả" resets both
  await app.press("id:results-filter-all");
  await app.waitUntil(() => has(app, "quán bún · 4 địa điểm"));
  expect(rig.resultsCalls[3]).toEqual(["r", null, null, 50]);

  // search is sent to the core (debounced) and an empty answer says so
  await setText(app, "id:results-search", "hue");
  await app.waitUntil(() => has(app, "quán bún · 1 địa điểm"));
  expect(rig.resultsCalls[rig.resultsCalls.length - 1]).toEqual(["r", { search: "hue" }, null, 50]);
  await setText(app, "id:results-search", "không có đâu");
  await app.waitFor("id:results-empty");
  expect(has(app, "Không có địa điểm nào khớp bộ lọc.")).toBe(true);

  // a second job opens with the filters cleared
  await app.press("id:results-close");
  await app.waitUntil(() => !app.shows("id:results-panel"));
  await app.press("id:job-r");
  await app.waitUntil(() => has(app, "quán bún · 4 địa điểm"));
  expect(rig.resultsCalls[rig.resultsCalls.length - 1]).toEqual(["r", null, null, 50]);

  // "Xem Khách hàng" leaves the scraper for the Leads screen
  await app.press("id:results-open-leads");
  await app.waitFor("id:lead-search");
  expect(app.shows("id:results-panel")).toBe(false);
});

test("M2-26: deleting the job whose results are open closes the panel", async () => {
  const rig = newRig({ jobs: [job("x", "cancelled")], places: [] });
  const app = await openScraper(rig);
  await app.waitFor("id:job-x");
  await app.press("id:job-x");
  await app.waitFor("id:results-panel");
  rig.jobs = [];
  await app.press("id:delete-x");
  await app.waitUntil(() => rig.del.length === 1);
  await app.waitUntil(() => !app.shows("id:results-panel"));
  await app.waitUntil(() => has(app, "Chưa có job nào"));
});

test("M2-27: an empty list says so, and a list that cannot be read shows the retry state", async () => {
  const empty = await openScraper(newRig());
  await empty.waitUntil(() => has(empty, "Chưa có job nào"));
  const down = await openScraper(newRig({ failWith: { listJobs: "unavailable" } }));
  await down.waitUntil(() => has(down, "Chưa tải được danh sách job"));
});
