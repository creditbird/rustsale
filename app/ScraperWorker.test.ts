import { expect, test } from "nsh/test";
import type { CrmWorker } from "./stores/crmWorker";
import { MAX_PAGES, PAGE } from "./stores/pagedWorker";
import {
  SCRAPER_CATALOG_KEYS,
  SCRAPER_ENGINE_FALLBACK,
  SCRAPER_JOB_KEYS,
  SCRAPER_KEYS,
  SCRAPER_NATIVE_FALLBACK,
  SCRAPER_NET_FALLBACK,
  scraperHandlers,
} from "./stores/scraperWorker";
import { WorkerError } from "./worker/errors";
import { laneOf } from "./worker/pool";

type Call = { op: string; args: Record<string, unknown> | undefined };

function fake(reply: (op: string, args: Record<string, unknown> | undefined) => unknown) {
  const calls: Call[] = [];
  const worker: CrmWorker = {
    call: async (op, args) => {
      calls.push({ op, args });
      return reply(op, args);
    },
  };
  return { worker, calls };
}

/** `n` rows `{id: 1..n}`, served in `limit`/`offset` pages like the worker ops. */
function pager(n: number) {
  return (_op: string, args: Record<string, unknown> | undefined) => {
    const limit = typeof args?.limit === "number" && args.limit > 0 ? args.limit : n;
    const offset = typeof args?.offset === "number" ? args.offset : 0;
    const out: { id: number }[] = [];
    for (let i = offset; i < Math.min(n, offset + limit); i += 1) out.push({ id: i + 1 });
    return out;
  };
}

const rows = (v: unknown) => (Array.isArray(v) ? v.length : -1);

test("the slice answers 9 W7 data-side commands; the 10 engine commands (including resultsPage and planGrid) and 3 HTTP catalog commands stay native/engine", () => {
  const h = scraperHandlers(fake(() => true).worker);
  expect([...SCRAPER_KEYS].sort()).toEqual(Object.keys(h).sort());
  expect(SCRAPER_JOB_KEYS).toHaveLength(4);
  expect(SCRAPER_CATALOG_KEYS).toHaveLength(5);
  expect(SCRAPER_KEYS).toHaveLength(9);
  expect(SCRAPER_ENGINE_FALLBACK).toHaveLength(10);
  expect(SCRAPER_ENGINE_FALLBACK).toContain("GoogleMaps.resultsPage");
  expect(SCRAPER_ENGINE_FALLBACK).toContain("GoogleMapsMore.planGrid");
  expect(SCRAPER_NET_FALLBACK).toEqual([
    "GoogleMapsMore.loadCountry",
    "GoogleMapsMore.resolveBounds",
    "GoogleMapsMore.geocodeBbox",
  ]);
  expect(SCRAPER_NATIVE_FALLBACK).toHaveLength(13);
  for (const key of SCRAPER_NATIVE_FALLBACK) {
    expect(SCRAPER_KEYS).not.toContain(key);
    expect(h[key]).toBeUndefined();
  }
});

test("laneOf puts the 7 W7 read ops on the reader lane and keeps deleteJob plus engine/HTTP ops out of READ_OPS", () => {
  for (const op of [
    "googleMaps.listJobs",
    "googleMaps.getJob",
    "googleMapsMore.presetProvinces",
    "googleMapsMore.countries",
    "googleMapsMore.countryStatus",
    "googleMapsMore.areas",
    "googleMapsMore.searchAreas",
  ]) {
    expect(laneOf(op)).toBe("read");
  }
  expect(laneOf("googleMaps.deleteJob")).toBe("write");
  // Moved to rustsale-wa-worker (#314) or HTTP/Nominatim: not registered in worker READ_OPS.
  expect(laneOf("googleMaps.resultsPage")).toBe("write");
  expect(laneOf("googleMapsMore.planGrid")).toBe("write");
  expect(laneOf("googleMapsMore.resolveBounds")).toBe("write");
  expect(laneOf("googleMapsMore.geocodeBbox")).toBe("write");
});

test("listJobs reads in pages of 40 and joins them, never as one unbounded call", async () => {
  expect(PAGE).toBe(40);
  const { worker, calls } = fake(pager(90));
  const got = await scraperHandlers(worker)["GoogleMaps.listJobs"]?.([]);
  expect(rows(got)).toBe(90);
  expect(calls.map((c) => [c.op, c.args])).toEqual([
    ["googleMaps.listJobs", { limit: 40, offset: 0 }],
    ["googleMaps.listJobs", { limit: 40, offset: 40 }],
    ["googleMaps.listJobs", { limit: 40, offset: 80 }],
  ]);
});

test("listJobs halves on -102 down to 1 row, fails on an oversized row, and throws at MAX_PAGES", async () => {
  const serve = pager(100);
  const { worker, calls } = fake((op, args) => {
    if ((args?.limit as number) > 10) throw new WorkerError(-102, "reply larger than 1000000 bytes", true);
    return serve(op, args);
  });
  const got = await scraperHandlers(worker)["GoogleMaps.listJobs"]?.([]);
  expect(rows(got)).toBe(100);
  expect(calls.some((c) => c.args?.limit === 40) && calls.some((c) => c.args?.limit === 10)).toBe(true);

  const big = fake(() => {
    throw new WorkerError(-102, "reply larger than 1000000 bytes", true);
  });
  let code: unknown = null;
  try {
    await scraperHandlers(big.worker)["GoogleMaps.listJobs"]?.([]);
  } catch (e) {
    code = e instanceof WorkerError ? e.code : String(e);
  }
  expect(code).toBe(-102);
  expect(big.calls.map((c) => c.args?.limit)).toEqual([40, 20, 10, 5, 3, 2, 1]);

  const endless = fake(() => Array.from({ length: PAGE }, (_, i) => ({ id: i })));
  let message = "";
  try {
    await scraperHandlers(endless.worker)["GoogleMaps.listJobs"]?.([]);
  } catch (e) {
    message = e instanceof Error ? e.message : String(e);
  }
  expect(endless.calls).toHaveLength(MAX_PAGES);
  expect(message).toContain("more than");
});

test("getJob and deleteJob send snake_case job_id and preserve v3 answers", async () => {
  const job = { id: "job-7", keyword: "cafe", status: "completed" };
  const { worker, calls } = fake((op) => (op === "googleMaps.getJob" ? job : true));
  const h = scraperHandlers(worker);
  expect(await h["GoogleMaps.getJob"]?.(["job-7"])).toEqual(job);
  expect(await h["GoogleMaps.deleteJob"]?.(["job-7"])).toBe(true);
  expect(calls).toEqual([
    { op: "googleMaps.getJob", args: { job_id: "job-7" } },
    { op: "googleMaps.deleteJob", args: { job_id: "job-7" } },
  ]);
});

test("areas and searchAreas page in 40-row chunks via pagedWorker, respect positive limit, and halve on -102", async () => {
  const full = fake(pager(130));
  const got100 = await scraperHandlers(full.worker)["GoogleMapsMore.areas"]?.(["VN", null, 100]);
  expect(rows(got100)).toBe(100);
  expect(full.calls.map((c) => [c.op, c.args])).toEqual([
    ["googleMapsMore.areas", { country_code: "VN", limit: 40, offset: 0 }],
    ["googleMapsMore.areas", { country_code: "VN", limit: 40, offset: 40 }],
    ["googleMapsMore.areas", { country_code: "VN", limit: 20, offset: 80 }],
  ]);

  const child = fake(pager(55));
  const got55 = await scraperHandlers(child.worker)["GoogleMapsMore.areas"]?.(["VN", 1566083, 100]);
  expect(rows(got55)).toBe(55);
  expect(child.calls.map((c) => c.args)).toEqual([
    { country_code: "VN", parent_id: 1566083, limit: 40, offset: 0 },
    { country_code: "VN", parent_id: 1566083, limit: 40, offset: 40 },
  ]);

  const small = fake(pager(100));
  const got25 = await scraperHandlers(small.worker)["GoogleMapsMore.areas"]?.(["VN", null, 25]);
  expect(rows(got25)).toBe(25);
  expect(small.calls.map((c) => c.args)).toEqual([{ country_code: "VN", limit: 25, offset: 0 }]);

  const serve = pager(100);
  const searchHalved = fake((op, args) => {
    if ((args?.limit as number) > 10) throw new WorkerError(-102, "reply larger than 1000000 bytes", true);
    return serve(op, args);
  });
  const searched = await scraperHandlers(searchHalved.worker)["GoogleMapsMore.searchAreas"]?.(["VN", "Quận", 100]);
  expect(rows(searched)).toBe(100);
  expect(searchHalved.calls.some((c) => c.args?.limit === 40) && searchHalved.calls.some((c) => c.args?.limit === 10)).toBe(true);

  const unbounded = fake(pager(65));
  const allFound = await scraperHandlers(unbounded.worker)["GoogleMapsMore.searchAreas"]?.(["VN", "Quận", null]);
  expect(rows(allFound)).toBe(65);
  expect(unbounded.calls.map((c) => c.args)).toEqual([
    { country_code: "VN", query: "Quận", limit: 40, offset: 0 },
    { country_code: "VN", query: "Quận", limit: 40, offset: 40 },
  ]);

  const endless = fake(() => Array.from({ length: PAGE }, (_, i) => ({ id: i })));
  let message = "";
  try {
    await scraperHandlers(endless.worker)["GoogleMapsMore.areas"]?.(["VN", null, 20_000]);
  } catch (e) {
    message = e instanceof Error ? e.message : String(e);
  }
  expect(endless.calls).toHaveLength(MAX_PAGES);
  expect(message).toContain("more than");
});

test("presetProvinces, countries and countryStatus match W7-rul (#312) single-reply contract", async () => {
  const presets = { "Thành phố Hồ Chí Minh": { minLat: 10.37, maxLat: 11.16, minLng: 106.36, maxLng: 107.03 } };
  const countries = [{ code: "VN", name: "Vietnam" }, { code: "US", name: "United States" }];
  const status = { country_code: "VN", state: "ready", record_count: 11000, last_error: null };
  const { worker, calls } = fake((op) => {
    if (op === "googleMapsMore.presetProvinces") return presets;
    if (op === "googleMapsMore.countries") return countries;
    if (op === "googleMapsMore.countryStatus") return status;
    return null;
  });
  const h = scraperHandlers(worker);
  expect(await h["GoogleMapsMore.presetProvinces"]?.([])).toEqual(presets);
  expect(await h["GoogleMapsMore.countries"]?.([])).toEqual(countries);
  expect(await h["GoogleMapsMore.countryStatus"]?.(["VN"])).toEqual(status);
  expect(calls).toEqual([
    { op: "googleMapsMore.presetProvinces", args: {} },
    { op: "googleMapsMore.countries", args: {} },
    { op: "googleMapsMore.countryStatus", args: { country_code: "VN" } },
  ]);
});

test("scraperHandlers separates jobsWorker (rustsale.db), catalogWorker (catalog.db) and staticWorker (no handle)", async () => {
  const jobs = fake(() => ({ id: "job-1" }));
  const catalog = fake(() => []);
  const statics = fake(() => ({}));
  const h = scraperHandlers(jobs.worker, catalog.worker, statics.worker);

  await h["GoogleMaps.getJob"]?.(["job-1"]);
  await h["GoogleMapsMore.countryStatus"]?.(["VN"]);
  await h["GoogleMapsMore.areas"]?.(["VN", null, 10]);
  await h["GoogleMapsMore.presetProvinces"]?.([]);
  await h["GoogleMapsMore.countries"]?.([]);

  expect(jobs.calls.map((c) => c.op)).toEqual(["googleMaps.getJob"]);
  expect(catalog.calls.map((c) => c.op)).toEqual(["googleMapsMore.countryStatus", "googleMapsMore.areas"]);
  expect(statics.calls.map((c) => c.op)).toEqual(["googleMapsMore.presetProvinces", "googleMapsMore.countries"]);
});

test("worker errors reach the caller with their v3 text and are not retried", async () => {
  const { worker, calls } = fake(() => {
    throw new WorkerError("APP_ERROR", "only terminal jobs can be deleted", true);
  });
  let message = "";
  try {
    await scraperHandlers(worker)["GoogleMaps.deleteJob"]?.(["job-running"]);
  } catch (e) {
    message = e instanceof Error ? e.message : String(e);
  }
  expect(message).toBe("only terminal jobs can be deleted");
  expect(calls).toHaveLength(1);
});
