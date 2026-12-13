# W7-tsx (slice): Google Maps scraper data side over the worker

Refs #181 (W7: scraper data side, `docs/v4/phase2-tsx-migration-plan.md` §2 W7).
Boundary refs: #182 (`rustsale-engine` sidecar), #232 / #288 (`docs/v4/net1-move-to-engine.md`).

## What moves

The 10 local database/data-side commands of `GoogleMaps` and `GoogleMapsMore` now go through `coreBridge` (`routed("GoogleMaps", ...)` and `routed("GoogleMapsMore", ...)`) and, when their respective worker probes pass, to the `googleMaps.*` and `googleMapsMore.*` Rul worker ops:

| Group | Probe | Commands |
| --- | --- | --- |
| Scraper jobs (`SCRAPER_JOB_KEYS`, 4) | `googleMaps.listJobs` `{ limit: 1 }` | `GoogleMaps.listJobs`, `GoogleMaps.getJob`, `GoogleMaps.deleteJob`, `GoogleMaps.resultsPage` |
| Scraper catalog & grid (`SCRAPER_CATALOG_KEYS`, 6) | `googleMapsMore.countryStatus` `{ country_code: "VN" }` | `GoogleMapsMore.planGrid`, `GoogleMapsMore.presetProvinces`, `GoogleMapsMore.countries`, `GoogleMapsMore.countryStatus`, `GoogleMapsMore.areas`, `GoogleMapsMore.searchAreas` |

Screens updated to import from `../stores/coreBridge` instead of `rustsale/native`:
- `app/screens/ScraperScreen.tsx` (`GoogleMaps`, `GoogleMapsMore`; `Host` stays native until NSH-1)
- `app/screens/ScraperAreaPicker.tsx` (`GoogleMapsMore`; no direct `"rustsale/native"` import remains in this file)

## Stays on native / `rustsale-engine` sidecar (never routed to Rul)

11 commands (`SCRAPER_NATIVE_FALLBACK`) remain outside the offline SQLite Rul worker by design:

| Group | Commands | Owner / Target |
| --- | --- | --- |
| Scraper engine (`SCRAPER_ENGINE_FALLBACK`, 8) | `GoogleMaps.runtimeStatus`, `GoogleMaps.createJob`, `GoogleMaps.pauseJob`, `GoogleMaps.resumeJob`, `GoogleMaps.cancelJob`, `GoogleMapsMore.prepareRuntime`, `GoogleMapsMore.retryFailedUnits`, `GoogleMapsMore.retryEmailEnrichment` | `rustsale-engine` sidecar (#182 — browser runtime, background crawl execution, retries) |
| HTTP / network catalog (`SCRAPER_NET_FALLBACK`, 3) | `GoogleMapsMore.loadCountry`, `GoogleMapsMore.resolveBounds`, `GoogleMapsMore.geocodeBbox` | `rustsale-engine` sidecar (#182 / #232 / #288). `loadCountry` downloads and inflates two GeoNames ZIPs up to 128 MiB each (`app/stores/netDefaults.ts` stays untouched until the #232 cut-over). `resolveBounds` and `geocodeBbox` call Nominatim over HTTP in v3 (`crates/rustsale-core/src/administrative_catalog/bounds.rs`: `try_structured_geocoding` / `geocode_query`); routing them to the local-SQLite Rul worker would regress out-of-catalog search to `null` and real bounding boxes to centroid-only boxes, so they stay native until moved to `rustsale-engine`. |

## Independent probes (`-104` and schema fallback)

`app/stores/workerWire.ts` probes the two groups separately with read-only calls:

- **Scraper jobs:** `googleMaps.listJobs` with `{ limit: 1 }`.
- **Scraper catalog:** `googleMapsMore.countryStatus` with `{ country_code: "VN" }`.

A `-104` (`unsupported op`) or any non-success error (such as `no such table` before schema migration) leaves only that group on the native core and records a diagnostic note. This lets W7-tsx merge safely before W7-rul lands, and lets W7-rul ship `googleMaps.*` and `googleMapsMore.*` in one PR or two independent slices.

**All-or-nothing per group (N1):** `guarded()` translates worker errors into `CoreError` and does **not** fall back to native on `-104` at call time. Each group's single probe therefore assumes all ops in that group ship together in the worker binary (all 4 `googleMaps.*` ops together; all 6 `googleMapsMore.*` catalog/grid ops together in one W7-rul slice).

## 1 MB-safe paging (`pagedWorker.ts`)

Every potentially large list stays under the 1,000,000-byte worker reply cap (`WORKER_PROTOCOL.md` §4):

- **`GoogleMaps.listJobs`** and **`GoogleMapsMore.countries`**: read in 40-row pages (`PAGE = 40`) via `readAllPages` (`app/stores/pagedWorker.ts`). A `-102` / `REPLY_TOO_LARGE` page is halved down to 1 row; a single row over 1 MB fails with the worker's error; lists over `MAX_PAGES` (250 pages / 10,000 rows) throw instead of truncating. `limit: 0` and bare `offset` are never sent.
- **`GoogleMapsMore.areas`** and **`GoogleMapsMore.searchAreas`**: when the caller passes a positive `limit` (for example `AREA_LIMIT = 100` in `ScraperAreaPicker.tsx`), `readBoundedPages` fetches 40-row pages via `readPage` (40, 40, 20) with `-102` halving and stops once `limit` rows are collected or a short page arrives. When `limit` is omitted / `null`, `readAllPages` is used.
- **`GoogleMaps.resultsPage` (N2):** keeps the v3 cursor-page shape (`{ items, total, nextCursor }`), clamps each worker call's `limit` to at most `PAGE` (40) rows (preserving smaller caller limits), halves on `-102` / `REPLY_TOO_LARGE` down to 1 row, and normalizes `next_cursor` to `nextCursor` when the worker replies in snake_case. `ScraperScreen.tsx` asks for `limit = 50` through `pager()` (`app/stores/paged.ts`) and now receives at most 40 rows per page (or fewer after `-102` halving); this is safe because `app/stores/paged.ts` (`reload`/`more`) and `ScraperScreen.tsx` stop pagination solely when `nextCursor === null` — there is no `items.length < limit` end-of-list check anywhere in the UI.

## Worker op contract (for Toro / W7-rul)

Every op takes the open handle `h` plus the snake_case fields below (omitted optional fields are absent, never `null`). Return records keep the v3 core's field names verbatim.

| v3 Command | Worker Op | Lane (`READ_OPS`) | Request (besides `h`) | Reply (`ok`) | Handler answer |
| --- | --- | --- | --- | --- | --- |
| `GoogleMaps.listJobs()` | `googleMaps.listJobs` | `read` | `limit`, `offset` | `[ScrapeJob]` (newest first) | joined array |
| `GoogleMaps.getJob(jobId)` | `googleMaps.getJob` | `read` | `job_id` | `ScrapeJob` | pass through |
| `GoogleMaps.deleteJob(jobId)` | `googleMaps.deleteJob` | `write` (`effect`) | `job_id` | `boolean` (`true` if deleted; refuses non-terminal or missing job) | pass through |
| `GoogleMaps.resultsPage(jobId, query?, cursor?, limit?)` | `googleMaps.resultsPage` | `read` | `job_id`, `search?`, `import_status?`, `has_phone?`, `sort?`, `descending?`, `cursor?`, `limit` | `{ items: [ScrapeResult], total, next_cursor }` (or `nextCursor`) | `{ items, total, nextCursor }` |
| `GoogleMapsMore.planGrid(bbox, stepKm)` | `googleMapsMore.planGrid` | `read` | `bbox` (`[latMin, latMax, lngMin, lngMax]`), `step_km` | `GridPlan` | pass through |
| `GoogleMapsMore.presetProvinces()` | `googleMapsMore.presetProvinces` | `read` | — | `Record<string, { minLat, maxLat, minLng, maxLng }>` (63 VN provinces) | pass through |
| `GoogleMapsMore.countries()` | `googleMapsMore.countries` | `read` | `limit`, `offset` | `[AdministrativeCountry]` | joined array |
| `GoogleMapsMore.countryStatus(countryCode)` | `googleMapsMore.countryStatus` | `read` | `country_code` | `AdministrativeCountryStatus` (`state`: `"not_loaded"\|"ready"\|"failed"`) | pass through |
| `GoogleMapsMore.areas(countryCode, parentId?, limit?)` | `googleMapsMore.areas` | `read` | `country_code`, `parent_id?`, `limit`, `offset` | `[AdministrativeAreaSummary]` | joined array (capped at caller `limit`) |
| `GoogleMapsMore.searchAreas(countryCode, query, limit?)` | `googleMapsMore.searchAreas` | `read` | `country_code`, `query`, `limit`, `offset` | `[AdministrativeAreaSummary]` | joined array (capped at caller `limit`) |

### Notes for W7-rul implementation

1. **PlaceQuery normalization:** v3 `GoogleMaps.resultsPage` accepts camelCase (`importStatus`, `hasPhone`) in `query`. `scraperWorker.ts` normalizes both camelCase and snake_case keys into flat top-level snake_case request arguments (`search`, `import_status`, `has_phone`, `sort`, `descending`), dropping `null`/`undefined` and unknown properties.
2. **Database file layout in v3 vs v4:** in v3 (`crates/rustsale-core/src/lib.rs`), `google_maps_scrape_*` tables live in `rustsale.db`, while `administrative_catalog_*` and `administrative_bounds_cache` live in `administrative-catalog/catalog.db`. If W7-rul keeps `catalog.db` separate instead of consolidating those tables into `rustsale.db`, `workerWire.ts` will need a second `DbRef` (`pool.openDb("administrative-catalog/catalog.db")`) passed to the catalog handlers; the independent `SCRAPER_CATALOG_KEYS` probe (`googleMapsMore.countryStatus`) guarantees safe fallback until that decision is wired.
3. **`googleMaps.deleteJob` on active jobs (N3):** matches v3 `crates/rustsale-core/src/google_maps_jobs/repository.rs::delete_terminal_job`. Inside a `BEGIN IMMEDIATE` transaction, the op loads the job (returning `"scrape job <id> was not found"` if missing), **refuses** any non-terminal job (`queued`, `running`, `paused`) with `"only terminal jobs can be deleted"` — it never cancels or interrupts a job executing in `rustsale-engine` — and deletes only terminal jobs (`completed`, `failed`, `cancelled`, `partial_completed`), answering `true` when one row was deleted.
4. **Error mapping:** `asCoreError` in `app/stores/workerWire.ts` maps `"scrape job <id> was not found"` and `"administrative area not found: <id>"` to `CoreError("not_found", ...)`, and validation errors such as `"only terminal jobs can be deleted"` or `"unknown country code ..."` to `CoreError("invalid_request", ...)`, matching `native/src/error.rs`.
