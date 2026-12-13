/**
 * RS-V4 P2 W7-tsx (#181): Google Maps scraper data-side commands (jobs, results, grid planning,
 * preset provinces, and local SQLite administrative catalog reads) on the `googleMaps.*` and
 * `googleMapsMore.*` worker ops (`docs/v4/phase2-tsx-migration-plan.md` §2 W7,
 * `docs/v4/w7-tsx-scraper.md`).
 *
 * `ScraperScreen` and `ScraperAreaPicker` call `GoogleMaps.*` and `GoogleMapsMore.*` through
 * `coreBridge.ts`. This file answers the 12 data-side commands with the legacy positional arguments
 * and answers (same pattern as `templatesWorker.ts` #272 and `settingsWorker.ts`/`aiWorker.ts` #298),
 * so the screens do not change.
 *
 * Boundary (#182 / #232 / #288):
 * - The 8 scraper engine/browser execution commands stay on the native core / `rustsale-engine`
 *   sidecar (`SCRAPER_ENGINE_FALLBACK`) and are never routed to the Rul worker.
 * - `GoogleMapsMore.loadCountry` (`catalog.loadCountry`, #232/#288) downloads and unzips GeoNames
 *   archives in `rustsale-engine` (`SCRAPER_NET_FALLBACK`) and is never routed to the Rul worker.
 *
 * 1 MB reply cap (`WORKER_PROTOCOL.md` §4):
 * - `GoogleMaps.listJobs` and `GoogleMapsMore.countries` read 40-row pages via `readAllPages`
 *   (`pagedWorker.ts`) with `-102` halving down to 1 row.
 * - `GoogleMapsMore.areas` and `GoogleMapsMore.searchAreas` read 40-row pages via `readBoundedPages`
 *   when the caller passes a positive `limit` (such as `AREA_LIMIT = 100`), or `readAllPages` when
 *   omitted, never sending `limit: 0` or a bare `offset`.
 * - `GoogleMaps.resultsPage` clamps each page to at most `PAGE` (40) rows and halves on `-102` /
 *   `REPLY_TOO_LARGE` down to 1 row, normalizing `next_cursor` to `nextCursor`.
 */
import type { CrmHandler, CrmWorker } from "./crmWorker";
import { PAGE, readAllPages, readBoundedPages, replyTooLarge } from "./pagedWorker";

/** The 4 `GoogleMaps.*` data-side commands answered by the worker once its probe passes. */
export const SCRAPER_JOB_KEYS: readonly string[] = [
  "GoogleMaps.listJobs",
  "GoogleMaps.getJob",
  "GoogleMaps.deleteJob",
  "GoogleMaps.resultsPage",
];

/** The 8 `GoogleMapsMore.*` data-side commands answered by the worker once its probe passes. */
export const SCRAPER_CATALOG_KEYS: readonly string[] = [
  "GoogleMapsMore.planGrid",
  "GoogleMapsMore.presetProvinces",
  "GoogleMapsMore.countries",
  "GoogleMapsMore.countryStatus",
  "GoogleMapsMore.areas",
  "GoogleMapsMore.searchAreas",
  "GoogleMapsMore.resolveBounds",
  "GoogleMapsMore.geocodeBbox",
];

/** All 12 W7 data-side commands answered by the worker. */
export const SCRAPER_KEYS: readonly string[] = [...SCRAPER_JOB_KEYS, ...SCRAPER_CATALOG_KEYS];

/** The 8 scraper engine commands belonging to `rustsale-engine` sidecar (#182); never wired to Rul. */
export const SCRAPER_ENGINE_FALLBACK: readonly string[] = [
  "GoogleMaps.runtimeStatus",
  "GoogleMaps.createJob",
  "GoogleMaps.pauseJob",
  "GoogleMaps.resumeJob",
  "GoogleMaps.cancelJob",
  "GoogleMapsMore.prepareRuntime",
  "GoogleMapsMore.retryFailedUnits",
  "GoogleMapsMore.retryEmailEnrichment",
];

/** The country archive downloader belonging to `rustsale-engine` sidecar (`catalog.loadCountry`, #232/#288). */
export const SCRAPER_NET_FALLBACK: readonly string[] = ["GoogleMapsMore.loadCountry"];

/** All 9 scraper commands kept on the native core / engine sidecar. */
export const SCRAPER_NATIVE_FALLBACK: readonly string[] = [...SCRAPER_ENGINE_FALLBACK, ...SCRAPER_NET_FALLBACK];

type Call = (op: string, args?: Record<string, unknown>) => Promise<unknown>;

function asObject(v: unknown): Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

function positiveCap(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.max(1, Math.trunc(v)) : undefined;
}

/** Normalizes v3 `PlaceQuery` (camelCase or snake_case) into flat snake_case worker args. */
function placeQueryArgs(query: unknown): Record<string, unknown> {
  const src = asObject(query);
  const out: Record<string, unknown> = {};
  if (src.search !== undefined && src.search !== null) out.search = src.search;
  const importStatus = src.import_status ?? src.importStatus;
  if (importStatus !== undefined && importStatus !== null) out.import_status = importStatus;
  const hasPhone = src.has_phone ?? src.hasPhone;
  if (hasPhone !== undefined && hasPhone !== null) out.has_phone = hasPhone;
  if (src.sort !== undefined && src.sort !== null) out.sort = src.sort;
  if (src.descending !== undefined && src.descending !== null) out.descending = src.descending;
  return out;
}

/** Renames `next_cursor` to `nextCursor` when the worker answers in snake_case. */
function normalizeCursorPage(reply: unknown): unknown {
  if (reply === null || typeof reply !== "object" || Array.isArray(reply)) return reply;
  const rec = reply as Record<string, unknown>;
  if ("nextCursor" in rec || !("next_cursor" in rec)) return reply;
  const { next_cursor: snake, ...rest } = rec;
  return { ...rest, nextCursor: snake };
}

/** One cursor page of `googleMaps.resultsPage`, capped at `PAGE` (40) rows and halved on `-102` down to 1 row. */
async function readResultsPage(
  call: Call,
  jobId: unknown,
  query: unknown,
  cursor: unknown,
  requestedLimit: unknown,
): Promise<unknown> {
  const base: Record<string, unknown> = {
    job_id: jobId,
    ...placeQueryArgs(query),
    ...(typeof cursor === "string" && cursor !== "" ? { cursor } : {}),
  };
  const cap = positiveCap(requestedLimit);
  let size = cap === undefined ? PAGE : Math.min(cap, PAGE);
  for (;;) {
    try {
      return normalizeCursorPage(await call("googleMaps.resultsPage", { ...base, limit: size }));
    } catch (e) {
      if (!replyTooLarge(e) || size <= 1) throw e;
      size = Math.max(1, Math.floor(size / 2));
    }
  }
}

export function scraperHandlers(worker: CrmWorker): Readonly<Record<string, CrmHandler>> {
  const call: Call = (op, args) => worker.call(op, args);
  const readList = (op: string, base: Record<string, unknown>, limit: unknown) => {
    const cap = positiveCap(limit);
    return cap === undefined ? readAllPages(call, op, base) : readBoundedPages(call, op, base, cap);
  };
  return {
    // GoogleMaps (4 data-side commands)
    "GoogleMaps.listJobs": () => readAllPages(call, "googleMaps.listJobs", {}),
    "GoogleMaps.getJob": ([jobId]) => call("googleMaps.getJob", { job_id: jobId }),
    "GoogleMaps.deleteJob": ([jobId]) => call("googleMaps.deleteJob", { job_id: jobId }),
    "GoogleMaps.resultsPage": ([jobId, query, cursor, limit]) => readResultsPage(call, jobId, query, cursor, limit),

    // GoogleMapsMore (8 data-side commands)
    "GoogleMapsMore.planGrid": ([bbox, stepKm]) => call("googleMapsMore.planGrid", { bbox, step_km: stepKm }),
    "GoogleMapsMore.presetProvinces": () => call("googleMapsMore.presetProvinces", {}),
    "GoogleMapsMore.countries": () => readAllPages(call, "googleMapsMore.countries", {}),
    "GoogleMapsMore.countryStatus": ([countryCode]) => call("googleMapsMore.countryStatus", { country_code: countryCode }),
    "GoogleMapsMore.areas": ([countryCode, parentId, limit]) =>
      readList(
        "googleMapsMore.areas",
        {
          country_code: countryCode,
          ...(typeof parentId === "number" && Number.isFinite(parentId) ? { parent_id: parentId } : {}),
        },
        limit,
      ),
    "GoogleMapsMore.searchAreas": ([countryCode, query, limit]) =>
      readList("googleMapsMore.searchAreas", { country_code: countryCode, query }, limit),
    "GoogleMapsMore.resolveBounds": ([geonameId]) => call("googleMapsMore.resolveBounds", { geoname_id: geonameId }),
    "GoogleMapsMore.geocodeBbox": ([query, countryCode]) =>
      call("googleMapsMore.geocodeBbox", {
        query,
        ...(typeof countryCode === "string" && countryCode.trim() !== "" ? { country_code: countryCode } : {}),
      }),
  };
}
