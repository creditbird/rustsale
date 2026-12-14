/**
 * RS-V4 #335 — molecular E2E of Khu 2 (Google Maps scraper) against the REAL `rustsale-rul-worker` and
 * `rustsale-engine`, over the app's own `WorkerPool` / `EngineClient` / `scraperHandlers` / `engineHandlers`.
 *
 * Run: `bun test app/test/real` (optionally `CLOAKBROWSER_CACHE_DIR=~/.cloakbrowser` to let a resumed job start
 * the already installed browser instead of downloading one). Skipped when `/opt/rustsale-v4` is not installed.
 * Every process runs in `/tmp/rs-mol-toro-*`; the owner's data folder and OS keyring are never used.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { realBinariesExist, startRealStack, type RealStack } from "./molecularHarness";

const present = await realBinariesExist();
const suite = present ? describe : describe.skip;
const browserReady = Boolean(process.env.CLOAKBROWSER_CACHE_DIR);
const HCM = [10.37, 11.16, 106.36, 107.03];

type Row = Record<string, unknown>;
const asRow = (v: unknown): Row => v as Row;
const rows = (v: unknown): Row[] => v as Row[];

async function fails(p: Promise<unknown>): Promise<{ code: string; message: string }> {
  try {
    await p;
  } catch (e) {
    const err = e as { code?: string; message?: string };
    return { code: String(err.code), message: String(err.message) };
  }
  throw new Error("expected the call to fail");
}

async function eventually(check: () => Promise<boolean> | boolean, ms = 15_000): Promise<void> {
  const end = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > end) throw new Error("eventually: timed out");
    await new Promise((r) => setTimeout(r, 100));
  }
}

suite("Khu 2 · real worker + engine (RS #335)", () => {
  let s: RealStack;
  const dir = `/tmp/rs-mol-toro-real-${Date.now()}`;
  const db = <T>(sql: string, ...args: (string | number)[]): T[] => {
    const d = new Database(s.dbPath, { readonly: true });
    try {
      return d.query(sql).all(...args) as T[];
    } finally {
      d.close();
    }
  };

  beforeAll(async () => {
    s = await startRealStack(dir);
    const cat = new Database(`${dir}/administrative-catalog/catalog.db`);
    cat.run("INSERT INTO administrative_catalog_countries(country_code,state,record_count,min_lat,max_lat,min_lng,max_lng,updated_at) VALUES('VN','ready',3,8.0,23.4,102.1,109.5,'2026-12-13T00:00:00Z')");
    const ins = cat.prepare("INSERT INTO administrative_catalog_areas VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)");
    ins.run(1, "VN", null, "Hà Nội", "Ha Noi", "", "ADM1", 1, "administrative", 21.03, 105.85, 8000000, "2026-01-01", "Hà Nội", "ha noi hà nội");
    ins.run(2, "VN", 1, "Quận Ba Đình", "Quan Ba Dinh", "", "ADM2", 2, "administrative", 21.04, 105.82, 250000, "2026-01-01", "Hà Nội › Quận Ba Đình", "quan ba dinh quận ba đình");
    ins.run(3, "VN", null, "Đà Nẵng", "Da Nang", "", "ADM1", 1, "administrative", 16.05, 108.2, 1000000, "2026-01-01", "Đà Nẵng", "da nang đà nẵng");
    cat.close();
  }, 60_000);

  afterAll(async () => {
    await s?.stop();
  });

  test("sandbox safety: the engine runs on its own secret store, so no license login of the owner leaks in", () => {
    const lic = s.events.filter((e) => e[0] === "license-changed").map((e) => JSON.stringify(e[1]));
    for (const payload of lic) {
      expect(payload).not.toContain("@");
      expect(payload).not.toContain("\"plan_id\":\"pro\"");
    }
  });

  test("ScraperAreaPicker · provinces tab: 63 preset provinces, each with a bbox", async () => {
    const p = (await s.call("GoogleMapsMore.presetProvinces")) as Record<string, Row>;
    const names = Object.keys(p);
    expect(names).toHaveLength(63);
    expect(names.some((n) => n.includes("Hồ Chí Minh"))).toBe(true);
    for (const n of names) expect(Object.keys(p[n]).length).toBeGreaterThanOrEqual(4);
  });

  test("ScraperAreaPicker · country list: ~250 unique two-letter codes, VN present", async () => {
    const c = rows(await s.call("GoogleMapsMore.countries"));
    expect(c.length).toBeGreaterThanOrEqual(240);
    const codes = new Set(c.map((r) => r.code));
    expect(codes.size).toBe(c.length);
    for (const code of codes) expect(String(code)).toMatch(/^[A-Z]{2}$/);
    expect(c.find((r) => r.code === "VN")?.name).toBeTruthy();
  });

  test("ScraperAreaPicker · countryStatus: not_loaded until the catalog holds the country, then ready with a bbox", async () => {
    const empty = asRow(await s.call("GoogleMapsMore.countryStatus", "JP"));
    expect(empty.state).toBe("not_loaded");
    expect(empty.record_count).toBe(0);
    const vn = asRow(await s.call("GoogleMapsMore.countryStatus", "VN"));
    expect(vn.state).toBe("ready");
    expect(vn.record_count).toBe(3);
    expect(vn.bbox).toEqual([8, 23.4, 102.1, 109.5]);
  });

  test("ScraperAreaPicker · areas tree: roots, drill-down by parent, has_children flag", async () => {
    const roots = rows(await s.call("GoogleMapsMore.areas", "VN", null, 100));
    expect(roots.map((r) => r.geoname_id).sort()).toEqual([1, 3]);
    expect(roots.find((r) => r.geoname_id === 1)?.has_children).toBe(true);
    expect(roots.find((r) => r.geoname_id === 3)?.has_children).toBe(false);
    const kids = rows(await s.call("GoogleMapsMore.areas", "VN", 1, 100));
    expect(kids).toHaveLength(1);
    expect(kids[0].canonical_path).toBe("Hà Nội › Quận Ba Đình");
  });

  test("ScraperAreaPicker · searchAreas finds with and without diacritics, and honours the limit", async () => {
    const withMarks = rows(await s.call("GoogleMapsMore.searchAreas", "VN", "Hà Nội", 100));
    const plain = rows(await s.call("GoogleMapsMore.searchAreas", "VN", "ha noi", 100));
    expect(withMarks.map((r) => r.geoname_id)).toEqual([1]);
    expect(plain.map((r) => r.geoname_id)).toEqual([1]);
    expect(rows(await s.call("GoogleMapsMore.searchAreas", "VN", "da", 100)).map((r) => r.geoname_id)).toEqual([3]);
    expect(rows(await s.call("GoogleMapsMore.searchAreas", "VN", "zzzz", 100))).toEqual([]);
    expect(rows(await s.call("GoogleMapsMore.searchAreas", "VN", "a", 1)).length).toBeLessThanOrEqual(1);
  });

  test("ScraperAreaPicker · resolveBounds: a picked area gives a bbox; an unknown id is a clean not_found", async () => {
    const b = asRow(await s.call("GoogleMapsMore.resolveBounds", 2));
    expect(b.geoname_id).toBe(2);
    expect(Number(b.min_lat)).toBeLessThan(Number(b.max_lat));
    expect(Number(b.min_lng)).toBeLessThan(Number(b.max_lng));
    expect((await fails(s.call("GoogleMapsMore.resolveBounds", 999))).code).toBe("not_found");
  });

  test("ScraperAreaPicker · geocodeBbox: an empty query is refused before any network call", async () => {
    expect((await fails(s.call("GoogleMapsMore.geocodeBbox", ""))).code).toBe("invalid_request");
  });

  test("Grid · planGrid: a normal plan is within the limit; a huge one warns and recommends a step that fits", async () => {
    const ok = asRow(await s.call("GoogleMapsMore.planGrid", HCM, 2));
    expect(ok.exceeds_limit).toBe(false);
    expect(ok.estimated_cells).toBe(1628);
    const big = asRow(await s.call("GoogleMapsMore.planGrid", [8, 23, 102, 109], 0.5));
    expect(big.exceeds_limit).toBe(true);
    const step = Number(big.recommended_step_km);
    expect(step).toBeGreaterThan(0.5);
    const fixed = asRow(await s.call("GoogleMapsMore.planGrid", [8, 23, 102, 109], step));
    expect(fixed.exceeds_limit).toBe(false);
  });

  test("createJob · validation: empty keyword, bad bbox and missing headless are refused", async () => {
    expect((await fails(s.call("GoogleMaps.createJob", { mode: "keyword", keyword: "", headless: true }))).code).toBe("invalid_request");
    expect((await fails(s.call("GoogleMaps.createJob", { mode: "grid", keyword: "cafe", bbox: [11, 10, 107, 106], step_km: 2, headless: true }))).code).toBe("invalid_request");
    expect((await fails(s.call("GoogleMaps.createJob", { mode: "keyword", keyword: "cafe" }))).code).toBe("invalid_request");
  });

  test("scraper-headless checkbox: the flag the UI sends is the `headless` column written (true=1, false=0)", async () => {
    const on = asRow(await s.call("GoogleMaps.createJob", { mode: "keyword", keyword: "hl-on", location: "VN", districts: ["Hà Nội › Quận Ba Đình"], headless: true }));
    const off = asRow(await s.call("GoogleMaps.createJob", { mode: "keyword", keyword: "hl-off", location: "VN", districts: ["Hà Nội › Quận Ba Đình"], headless: false }));
    expect(on.headless).toBe(true);
    expect(off.headless).toBe(false);
    const saved = db<{ keyword: string; headless: number }>("SELECT keyword, headless FROM google_maps_scrape_jobs WHERE keyword IN ('hl-on','hl-off') ORDER BY keyword");
    expect(saved).toEqual([{ keyword: "hl-off", headless: 0 }, { keyword: "hl-on", headless: 1 }]);
    for (const j of [on, off]) {
      expect(j.status).toBe("queued");
      await s.call("GoogleMaps.cancelJob", j.id);
    }
  });

  test("Grid job: createJob keeps bbox + step and sizes the job from the plan; listJobs/getJob agree", async () => {
    const j = asRow(await s.call("GoogleMaps.createJob", { mode: "grid", keyword: "grid-a", location: "HCM", bbox: HCM, step_km: 2, headless: true }));
    expect(j.bbox).toEqual(HCM);
    expect(j.step_km).toBe(2);
    expect(j.total_units).toBe(1628);
    expect(asRow(await s.call("GoogleMaps.getJob", j.id)).keyword).toBe("grid-a");
    expect(rows(await s.call("GoogleMaps.listJobs")).some((r) => r.id === j.id)).toBe(true);
    await s.call("GoogleMaps.cancelJob", j.id);
  });

  test("Job lifecycle · cancel → delete: a terminal job can be deleted, an unknown id cannot", async () => {
    const j = asRow(await s.call("GoogleMaps.createJob", { mode: "keyword", keyword: "life-a", headless: true }));
    const cancelled = asRow(await s.call("GoogleMaps.cancelJob", j.id));
    expect(cancelled.status).toBe("cancelled");
    expect(await s.call("GoogleMaps.deleteJob", j.id)).toBe(true);
    expect(rows(await s.call("GoogleMaps.listJobs")).some((r) => r.id === j.id)).toBe(false);
  });

  test("Job lifecycle · pause is only for the active job; retry buttons refuse while another job is active", async () => {
    const a = asRow(await s.call("GoogleMaps.createJob", { mode: "keyword", keyword: "life-b", headless: true }));
    // #354: the harness now maps worker/engine failures through `asCoreError` like `workerWire.guarded`, so a pause on a job that is not active is the conflict the screen refreshes on.
    expect((await fails(s.call("GoogleMaps.pauseJob", a.id))).code).toBe("conflict");
    await s.call("GoogleMaps.cancelJob", a.id);
  });

  test.skipIf(!browserReady)("Job lifecycle · resume → running + scrape-job event, pause, resume, cancel, delete; retries conflict while active", async () => {
    const a = asRow(await s.call("GoogleMaps.createJob", { mode: "keyword", keyword: "life-c", headless: true }));
    const other = asRow(await s.call("GoogleMaps.createJob", { mode: "keyword", keyword: "life-d", headless: true }));
    try {
      expect(asRow(await s.call("GoogleMaps.resumeJob", a.id)).status).toBe("running");
      await eventually(() => s.events.some((e) => e[0] === "google-maps-scrape-job-event" && asRow(e[1]).job_id === a.id && asRow(e[1]).status === "running"));
      const ev = asRow(s.events.find((e) => e[0] === "google-maps-scrape-job-event" && asRow(e[1]).job_id === a.id)?.[1]);
      for (const k of ["job_id", "sequence", "status", "stage", "processed_units", "total_units", "failed_units", "businesses_discovered", "percentage"]) expect(k in ev).toBe(true);
      expect((await fails(s.call("GoogleMapsMore.retryFailedUnits", other.id))).code).toBe("conflict");
      expect((await fails(s.call("GoogleMapsMore.retryEmailEnrichment", other.id))).code).toBe("conflict");
      expect(asRow(await s.call("GoogleMaps.pauseJob", a.id)).status).toBe("paused");
      expect(asRow(await s.call("GoogleMaps.resumeJob", a.id)).status).toBe("running");
    } finally {
      await s.call("GoogleMaps.cancelJob", a.id).catch(() => undefined);
      await s.call("GoogleMaps.cancelJob", other.id).catch(() => undefined);
    }
    await eventually(async () => asRow(await s.call("GoogleMaps.getJob", a.id)).status === "cancelled");
    expect(await s.call("GoogleMaps.deleteJob", a.id)).toBe(true);
  }, 60_000);

  test("Results table: resultsPage of a job with no places is an empty page; the page size is clamped; a bad query is refused", async () => {
    const j = asRow(await s.call("GoogleMaps.createJob", { mode: "keyword", keyword: "res-a", headless: true }));
    for (const limit of [0, 40, 50]) {
      const page = asRow(await s.call("GoogleMaps.resultsPage", j.id, null, null, limit));
      expect(page).toEqual({ items: [], total: 0, nextCursor: null });
    }
    expect((await fails(s.call("GoogleMaps.resultsPage", j.id, "abc", null, 40))).code).toBe("invalid_request");
    await s.call("GoogleMaps.cancelJob", j.id);
  });

  test("Results table: search, import_status and has_phone filters reach the core (nested snake_case query), email and import_status come back per place", async () => {
    const j = asRow(await s.call("GoogleMaps.createJob", { mode: "keyword", keyword: "res-b", headless: true }));
    const db = new Database(s.dbPath);
    try {
      db.exec("PRAGMA foreign_keys=OFF");
      const ins = db.prepare(
        `INSERT INTO google_maps_scrape_results (id, job_id, source_unit_id, dedup_key, name, phone, email, address,
           detail_status, enrichment_status, import_status, first_seen_at, last_seen_at)
         VALUES (?, ?, 'u1', ?, ?, ?, ?, ?, 'done', 'done', ?, '2026-12-13T00:00:00Z', '2026-12-13T00:00:00Z')`,
      );
      ins.run("r1", j.id, "k1", "Bún bò Huế", "0901", "hue@bun.vn", "1 Lê Lợi", "imported");
      ins.run("r2", j.id, "k2", "Bún riêu", null, null, "2 Hai Bà Trưng", "duplicate");
      ins.run("r3", j.id, "k3", "Bún mọc", "0903", null, "3 Nguyễn Huệ", "pending");
    } finally {
      db.close();
    }
    const names = async (query: unknown) => {
      const page = asRow(await s.call("GoogleMaps.resultsPage", j.id, query, null, 40));
      return { total: page.total as number, names: rows(page.items).map((r) => String(r.name)).sort() };
    };
    expect(await names(null)).toEqual({ total: 3, names: ["Bún bò Huế", "Bún mọc", "Bún riêu"] });
    expect(await names({ import_status: "imported" })).toEqual({ total: 1, names: ["Bún bò Huế"] });
    expect(await names({ has_phone: true })).toEqual({ total: 2, names: ["Bún bò Huế", "Bún mọc"] });
    expect(await names({ import_status: "pending", has_phone: true })).toEqual({ total: 1, names: ["Bún mọc"] });
    expect(await names({ search: "hue@bun" })).toEqual({ total: 1, names: ["Bún bò Huế"] });
    expect((await names({ search: "bun rieu" })).names).toEqual(["Bún riêu"]); // diacritics folded
    expect(await names({ search: "khong co" })).toEqual({ total: 0, names: [] });
    const first = rows(asRow(await s.call("GoogleMaps.resultsPage", j.id, { import_status: "imported" }, null, 40)).items)[0];
    expect(first?.email).toBe("hue@bun.vn");
    expect(first?.import_status).toBe("imported");
    await s.call("GoogleMaps.cancelJob", j.id);
  });

  test("runtimeStatus: reports the pinned browser build, platform and path; prepareRuntime is not run here (it downloads ~800 MB)", async () => {
    const r = asRow(await s.call("GoogleMaps.runtimeStatus"));
    expect(r.version).toBe(r.bundledVersion);
    expect(r.platform).toBe("linux-x64");
    expect(typeof r.installed).toBe("boolean");
    expect(String(r.binaryPath)).toContain("chrome");
    expect(String(r.downloadUrl)).toMatch(/^https:\/\//);
  });
});
