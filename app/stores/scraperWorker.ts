/**
 * RS-V4 P2 W7-tsx (#181): Google Maps scraper data-side commands (jobs, preset provinces, and
 * local SQLite administrative catalog reads) on the `googleMaps.*` and `googleMapsMore.*` worker
 * ops (`docs/v4/phase2-tsx-migration-plan.md` §2 W7, `docs/v4/w7-tsx-scraper.md`,
 * `docs/v4/rul-core-db.md` §15).
 *
 * `ScraperScreen` and `ScraperAreaPicker` call `GoogleMaps.*` and `GoogleMapsMore.*` through
 * `coreBridge.ts`. This file answers the 8 pure database/static commands matching W7-rul (#312)
 * with the legacy positional arguments and answers, so the screens do not change.
 *
 * Two database files (`rul-core-db.md` §15):
 * - `SCRAPER_JOB_KEYS` (3 commands: `listJobs`, `getJob`, `deleteJob`) run against `rustsale.db`
 *   (`jobsWorker`).
 * - `SCRAPER_CATALOG_KEYS` (5 commands: `presetProvinces`, `countries`, `countryStatus`, `areas`,
 *   `searchAreas`) use a second `DbRef` opened on `administrative-catalog/catalog.db`
 *   (`catalogWorker`) for the SQLite catalog reads, and no handle (`staticWorker`) for the two
 *   compiled-in v3 tables (`presetProvinces`, `countries`).
 *
 * Boundary (#182 / #232 / #288 / #312 / #314):
 * - The 10 scraper engine commands — the 8 browser/runtime job commands plus `GoogleMaps.resultsPage`
 *   and `GoogleMapsMore.planGrid` (float trigonometry, Unicode folding, 25-column keyset cursor;
 *   PR #314) — stay on the native core / `rustsale-wa-worker` sidecar (`SCRAPER_ENGINE_FALLBACK`) and
 *   are never routed to the Rul worker.
 * - The 3 HTTP/network catalog commands (`GoogleMapsMore.loadCountry` GeoNames ZIP download,
 *   plus `GoogleMapsMore.resolveBounds` and `GoogleMapsMore.geocodeBbox` which call Nominatim
 *   over HTTP in v3 `bounds.rs`) stay on the native core / `rustsale-wa-worker` sidecar
 *   (`SCRAPER_NET_FALLBACK`) and are never routed to the offline SQLite Rul worker.
 *
 * 1 MB reply cap (`WORKER_PROTOCOL.md` §4):
 * - `GoogleMaps.listJobs` reads 40-row pages via `readAllPages` (`pagedWorker.ts`) with `-102`
 *   halving down to 1 row.
 * - `GoogleMapsMore.areas` and `GoogleMapsMore.searchAreas` read 40-row pages via `readBoundedPages`
 *   when the caller passes a positive `limit` (such as `AREA_LIMIT = 100`), or `readAllPages` when
 *   omitted, never sending `limit: 0` or a bare `offset`.
 * - `GoogleMapsMore.presetProvinces` (63 provinces) and `GoogleMapsMore.countries` (~250 bundled
 *   GeoNames rows, ~36 KB) are answered directly in one reply from compiled-in worker data (#312).
 */
import type { CrmHandler, CrmWorker } from "./crmWorker";
import { readAllPages, readBoundedPages } from "./pagedWorker";

/**
 * The 4 `GoogleMaps.*` job commands answered by the worker on `rustsale.db` once its probe passes.
 * `GoogleMaps.pauseQueuedJob` (#354) is a pure DB transition `queued -> paused`: a queued job has no runner to stop.
 */
export const SCRAPER_JOB_KEYS: readonly string[] = [
  "GoogleMaps.listJobs",
  "GoogleMaps.getJob",
  "GoogleMaps.deleteJob",
  "GoogleMaps.pauseQueuedJob",
];

/** The 5 `GoogleMapsMore.*` catalog/preset commands answered by the worker (second `DbRef` on `catalog.db` + compiled-in data). */
export const SCRAPER_CATALOG_KEYS: readonly string[] = [
  "GoogleMapsMore.presetProvinces",
  "GoogleMapsMore.countries",
  "GoogleMapsMore.countryStatus",
  "GoogleMapsMore.areas",
  "GoogleMapsMore.searchAreas",
];

/** All 8 W7 data-side commands answered by the worker. */
export const SCRAPER_KEYS: readonly string[] = [...SCRAPER_JOB_KEYS, ...SCRAPER_CATALOG_KEYS];

/** The 10 scraper engine commands belonging to `rustsale-wa-worker` sidecar (#182 / #314); never wired to Rul. */
export const SCRAPER_ENGINE_FALLBACK: readonly string[] = [
  "GoogleMaps.runtimeStatus",
  "GoogleMaps.createJob",
  "GoogleMaps.pauseJob",
  "GoogleMaps.resumeJob",
  "GoogleMaps.cancelJob",
  "GoogleMaps.resultsPage",
  "GoogleMapsMore.prepareRuntime",
  "GoogleMapsMore.retryFailedUnits",
  "GoogleMapsMore.retryEmailEnrichment",
  "GoogleMapsMore.planGrid",
];

/** The 3 HTTP/network catalog commands (GeoNames ZIP download + Nominatim geocoding/bounds) kept on native / `rustsale-wa-worker` (#182/#232/#288). */
export const SCRAPER_NET_FALLBACK: readonly string[] = [
  "GoogleMapsMore.loadCountry",
  "GoogleMapsMore.resolveBounds",
  "GoogleMapsMore.geocodeBbox",
];

/** All 13 scraper commands kept on the native core / engine sidecar. */
export const SCRAPER_NATIVE_FALLBACK: readonly string[] = [...SCRAPER_ENGINE_FALLBACK, ...SCRAPER_NET_FALLBACK];

type Call = (op: string, args?: Record<string, unknown>) => Promise<unknown>;

function positiveCap(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.max(1, Math.trunc(v)) : undefined;
}

export function scraperHandlers(
  jobsWorker: CrmWorker,
  catalogWorker: CrmWorker = jobsWorker,
  staticWorker: CrmWorker = catalogWorker,
): Readonly<Record<string, CrmHandler>> {
  const jobsCall: Call = (op, args) => jobsWorker.call(op, args);
  const catalogCall: Call = (op, args) => catalogWorker.call(op, args);
  const staticCall: Call = (op, args) => staticWorker.call(op, args);
  const readCatalogList = (op: string, base: Record<string, unknown>, limit: unknown) => {
    const cap = positiveCap(limit);
    return cap === undefined ? readAllPages(catalogCall, op, base) : readBoundedPages(catalogCall, op, base, cap);
  };
  return {
    // GoogleMaps (4 job commands on rustsale.db)
    "GoogleMaps.listJobs": () => readAllPages(jobsCall, "googleMaps.listJobs", {}),
    "GoogleMaps.getJob": ([jobId]) => jobsCall("googleMaps.getJob", { job_id: jobId }),
    "GoogleMaps.deleteJob": ([jobId]) => jobsCall("googleMaps.deleteJob", { job_id: jobId }),
    // #354: answers `{ id, status: "paused" }`; a job that raced to running is refused with "scrape job is already active".
    "GoogleMaps.pauseQueuedJob": ([jobId]) => jobsCall("googleMaps.pauseQueuedJob", { job_id: jobId }),

    // GoogleMapsMore (2 compiled-in static commands + 3 catalog.db commands)
    "GoogleMapsMore.presetProvinces": () => staticCall("googleMapsMore.presetProvinces", {}),
    "GoogleMapsMore.countries": () => staticCall("googleMapsMore.countries", {}),
    "GoogleMapsMore.countryStatus": ([countryCode]) =>
      catalogCall("googleMapsMore.countryStatus", { country_code: countryCode }),
    "GoogleMapsMore.areas": ([countryCode, parentId, limit]) =>
      readCatalogList(
        "googleMapsMore.areas",
        {
          country_code: countryCode,
          ...(typeof parentId === "number" && Number.isFinite(parentId) ? { parent_id: parentId } : {}),
        },
        limit,
      ),
    "GoogleMapsMore.searchAreas": ([countryCode, query, limit]) =>
      readCatalogList("googleMapsMore.searchAreas", { country_code: countryCode, query }, limit),
  };
}
