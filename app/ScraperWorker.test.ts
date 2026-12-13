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

test("the slice answers 12 W7 data-side commands; the 8 engine commands and loadCountry stay native/engine", () => {
  const h = scraperHandlers(fake(() => true).worker);
  expect([...SCRAPER_KEYS].sort()).toEqual(Object.keys(h).sort());
  expect(SCRAPER_JOB_KEYS).toHaveLength(4);
  expect(SCRAPER_CATALOG_KEYS).toHaveLength(8);
  expect(SCRAPER_KEYS).toHaveLength(12);
  expect(SCRAPER_ENGINE_FALLBACK).toHaveLength(8);
  expect(SCRAPER_NET_FALLBACK).toEqual(["GoogleMapsMore.loadCountry"]);
  expect(SCRAPER_NATIVE_FALLBACK).toHaveLength(9);
  for (const key of SCRAPER_NATIVE_FALLBACK) expect(SCRAPER_KEYS).not.toContain(key);
});

test("laneOf puts the 11 W7 read ops on the reader lane and deleteJob on the writer lane", () => {
  for (const op of [
    "googleMaps.listJobs",
    "googleMaps.getJob",
    "googleMaps.resultsPage",
    "googleMapsMore.planGrid",
    "googleMapsMore.presetProvinces",
    "googleMapsMore.countries",
    "googleMapsMore.countryStatus",
    "googleMapsMore.areas",
    "googleMapsMore.searchAreas",
    "googleMapsMore.resolveBounds",
    "googleMapsMore.geocodeBbox",
  ]) {
    expect(laneOf(op)).toBe("read");
  }
  expect(laneOf("googleMaps.deleteJob")).toBe("write");
});

test("listJobs and countries read in pages of 40 and join them, never as one unbounded call", async () => {
  expect(PAGE).toBe(40);
  for (const [key, op] of [
    ["GoogleMaps.listJobs", "googleMaps.listJobs"],
    ["GoogleMapsMore.countries", "googleMapsMore.countries"],
  ] as const) {
    const { worker, calls } = fake(pager(90));
    const got = await scraperHandlers(worker)[key]?.([]);
    expect(rows(got)).toBe(90);
    expect(calls.map((c) => [c.op, c.args])).toEqual([
      [op, { limit: 40, offset: 0 }],
      [op, { limit: 40, offset: 40 }],
      [op, { limit: 40, offset: 80 }],
    ]);
  }
});

test("listJobs and countries halve on -102 down to 1 row, fail on an oversized row, and throw at MAX_PAGES", async () => {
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
    await scraperHandlers(big.worker)["GoogleMapsMore.countries"]?.([]);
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

test("getJob and deleteJob send snake_case job_id and keep v3 answers", async () => {
  const job = { id: "job-42", keyword: "cafe", status: "completed" };
  const { worker, calls } = fake((op, args) => {
    if (op === "googleMaps.getJob") return job;
    if (op === "googleMaps.deleteJob") return args?.job_id === "job-42";
    return null;
  });
  const h = scraperHandlers(worker);
  expect(await h["GoogleMaps.getJob"]?.(["job-42"])).toEqual(job);
  expect(await h["GoogleMaps.deleteJob"]?.(["job-42"])).toBe(true);
  expect(await h["GoogleMaps.deleteJob"]?.(["missing"])).toBe(false);
  expect(calls).toEqual([
    { op: "googleMaps.getJob", args: { job_id: "job-42" } },
    { op: "googleMaps.deleteJob", args: { job_id: "job-42" } },
    { op: "googleMaps.deleteJob", args: { job_id: "missing" } },
  ]);
});

test("resultsPage maps PlaceQuery to snake_case, caps limit at 40, normalizes next_cursor, and halves on -102", async () => {
  const { worker, calls } = fake((_op, args) => ({
    items: [{ id: "p1", name: "Cafe 1" }],
    total: 12,
    next_cursor: args?.cursor ? null : "cur-2",
  }));
  const h = scraperHandlers(worker);
  const first = await h["GoogleMaps.resultsPage"]?.([
    "job-1",
    { search: "cafe", importStatus: "pending", hasPhone: true, sort: "name", descending: true, junk: 1 },
    null,
    50,
  ]);
  expect(first).toEqual({ items: [{ id: "p1", name: "Cafe 1" }], total: 12, nextCursor: "cur-2" });

  const second = await h["GoogleMaps.resultsPage"]?.(["job-1", null, "cur-2", 25]);
  expect(second).toEqual({ items: [{ id: "p1", name: "Cafe 1" }], total: 12, nextCursor: null });

  await h["GoogleMaps.resultsPage"]?.(["job-1", { import_status: "imported", has_phone: false }, "", undefined]);

  expect(calls).toEqual([
    {
      op: "googleMaps.resultsPage",
      args: {
        job_id: "job-1",
        search: "cafe",
        import_status: "pending",
        has_phone: true,
        sort: "name",
        descending: true,
        limit: 40,
      },
    },
    { op: "googleMaps.resultsPage", args: { job_id: "job-1", cursor: "cur-2", limit: 25 } },
    { op: "googleMaps.resultsPage", args: { job_id: "job-1", import_status: "imported", has_phone: false, limit: 40 } },
  ]);

  const halved = fake((_op, args) => {
    if ((args?.limit as number) > 10) throw new WorkerError(-102, "reply larger than 1000000 bytes", true);
    return { items: [{ id: "p1" }], total: 50, nextCursor: "cur-next" };
  });
  expect(await scraperHandlers(halved.worker)["GoogleMaps.resultsPage"]?.(["job-1", null, null, 50])).toEqual({
    items: [{ id: "p1" }],
    total: 50,
    nextCursor: "cur-next",
  });
  expect(halved.calls.map((c) => c.args?.limit)).toEqual([40, 20, 10]);

  const tooBig = fake(() => {
    throw new WorkerError(-102, "reply larger than 1000000 bytes", true);
  });
  let code: unknown = null;
  try {
    await scraperHandlers(tooBig.worker)["GoogleMaps.resultsPage"]?.(["job-1", null, null, 50]);
  } catch (e) {
    code = e instanceof WorkerError ? e.code : String(e);
  }
  expect(code).toBe(-102);
  expect(tooBig.calls.map((c) => c.args?.limit)).toEqual([40, 20, 10, 5, 2, 1]);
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

test("planGrid, presetProvinces, countryStatus, resolveBounds and geocodeBbox send snake_case args and keep v3 answers", async () => {
  const plan = { bbox: [10.37, 11.16, 106.36, 107.03], area_km2: 6400, estimated_cells: 1600, exceeds_limit: false };
  const presets = { "Thành phố Hồ Chí Minh": { minLat: 10.37, maxLat: 11.16, minLng: 106.36, maxLng: 107.03 } };
  const status = { country_code: "VN", state: "ready", record_count: 11000, last_error: null };
  const bounds = { geoname_id: 1566083, country_code: "VN", min_lat: 10.37, max_lat: 11.16, min_lng: 106.36, max_lng: 107.03, source: "centroid_radius", updated_at: "2026-12-13T00:00:00Z" };
  const { worker, calls } = fake((op, args) => {
    if (op === "googleMapsMore.planGrid") return plan;
    if (op === "googleMapsMore.presetProvinces") return presets;
    if (op === "googleMapsMore.countryStatus") return status;
    if (op === "googleMapsMore.resolveBounds") return bounds;
    if (op === "googleMapsMore.geocodeBbox") return args?.country_code ? [10.76, 10.79, 106.68, 106.71] : null;
    return null;
  });
  const h = scraperHandlers(worker);
  expect(await h["GoogleMapsMore.planGrid"]?.([[10.37, 11.16, 106.36, 107.03], 2])).toEqual(plan);
  expect(await h["GoogleMapsMore.presetProvinces"]?.([])).toEqual(presets);
  expect(await h["GoogleMapsMore.countryStatus"]?.(["VN"])).toEqual(status);
  expect(await h["GoogleMapsMore.resolveBounds"]?.([1566083])).toEqual(bounds);
  expect(await h["GoogleMapsMore.geocodeBbox"]?.(["Quận 1", null])).toBeNull();
  expect(await h["GoogleMapsMore.geocodeBbox"]?.(["Quận 1", "   "])).toBeNull();
  expect(await h["GoogleMapsMore.geocodeBbox"]?.(["Quận 1", "VN"])).toEqual([10.76, 10.79, 106.68, 106.71]);
  expect(calls).toEqual([
    { op: "googleMapsMore.planGrid", args: { bbox: [10.37, 11.16, 106.36, 107.03], step_km: 2 } },
    { op: "googleMapsMore.presetProvinces", args: {} },
    { op: "googleMapsMore.countryStatus", args: { country_code: "VN" } },
    { op: "googleMapsMore.resolveBounds", args: { geoname_id: 1566083 } },
    { op: "googleMapsMore.geocodeBbox", args: { query: "Quận 1" } },
    { op: "googleMapsMore.geocodeBbox", args: { query: "Quận 1" } },
    { op: "googleMapsMore.geocodeBbox", args: { query: "Quận 1", country_code: "VN" } },
  ]);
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
