# W7-tsx (slice): Google Maps scraper data side over the worker

Refs #181 (W7, Phase 2 TSX migration — `docs/v4/phase2-tsx-migration-plan.md` §2 W7), aligned with W7-rul (#312, `docs/v4/rul-core-db.md` §15) and #182 slice C (#314).

## Scope & boundary

| Bucket | Commands | Where they run |
| --- | --- | --- |
| `SCRAPER_JOB_KEYS` (3) | `GoogleMaps.listJobs`, `getJob`, `deleteJob` | `rustsale-rul-worker` on `rustsale.db` (probed via `googleMaps.listJobs { limit: 1 }`) |
| `SCRAPER_CATALOG_KEYS` (5) | `GoogleMapsMore.presetProvinces`, `countries`, `countryStatus`, `areas`, `searchAreas` | `rustsale-rul-worker` on a second `DbRef` (`administrative-catalog/catalog.db`) for catalog reads + no-handle static replies for `presetProvinces` / `countries` (probed via `googleMapsMore.countryStatus { country_code: "VN" }` on the catalog handle) |
| `SCRAPER_ENGINE_FALLBACK` (10) | `GoogleMaps.runtimeStatus`, `createJob`, `pauseJob`, `resumeJob`, `cancelJob`, `resultsPage`; `GoogleMapsMore.prepareRuntime`, `retryFailedUnits`, `retryEmailEnrichment`, `planGrid` | Native core / `rustsale-engine` sidecar (#182 slice C, PR #314) — never wired to Rul |
| `SCRAPER_NET_FALLBACK` (3) | `GoogleMapsMore.loadCountry`, `resolveBounds`, `geocodeBbox` | Native core / `rustsale-engine` sidecar (#182/#232/#288) — never wired to Rul (`loadCountry` downloads GeoNames ZIPs; `resolveBounds` and `geocodeBbox` call Nominatim over HTTP in v3 `bounds.rs`) |

Both `app/screens/ScraperScreen.tsx` and `app/screens/ScraperAreaPicker.tsx` import `GoogleMaps` / `GoogleMapsMore` from `../stores/coreBridge` instead of `rustsale/native`. `app/stores/netDefaults.ts` (`loadCountryStatus` → `GoogleMapsMore.loadCountry`) is untouched by this slice.

## Independent probes & two-database layout (`rul-core-db.md` §15)

`workerWire.ts` wires the two scraper groups independently:

1. `SCRAPER_JOB_KEYS` → `googleMaps.listJobs { limit: 1 }` on `core.db.h` (`rustsale.db`).
2. `SCRAPER_CATALOG_KEYS` → opens a second `DbRef` on `CATALOG_DB_PATH = "administrative-catalog/catalog.db"` via `core.pool.openDb(...)` (no SQLite `ATTACH`), then probes `googleMapsMore.countryStatus { country_code: "VN" }` on that catalog handle.

If `openDb("administrative-catalog/catalog.db")` fails (for example, the folder has not been created yet) or the probe fails (`-104` unsupported op, missing table, locked database), `workerWire.ts` closes the catalog handle if opened and leaves only that group on the native core.

## 1 MB reply-cap safety (`WORKER_PROTOCOL.md` §4)

- **`GoogleMaps.listJobs`:** pages in 40-row chunks via `readAllPages` (`app/stores/pagedWorker.ts`), halving on `-102` / `REPLY_TOO_LARGE` down to 1 row and throwing after `MAX_PAGES` (250) pages.
- **`GoogleMapsMore.areas` and `GoogleMapsMore.searchAreas`:** page in 40-row chunks via `readBoundedPages` (new helper in `app/stores/pagedWorker.ts`) whenever the caller passes a positive `limit` (e.g. `ScraperAreaPicker`'s `AREA_LIMIT = 100`), halving on `-102` and stopping once `cap` rows are collected or a short page arrives. When `limit` is omitted / `null`, `readAllPages` is used.
- **`GoogleMapsMore.presetProvinces` and `GoogleMapsMore.countries`:** answered directly in one no-handle reply from compiled-in v3 data (63 VN provinces and ~250 GeoNames countries, ~36 KB total — well below the 1 MB cap).

## Worker op contract (matches W7-rul #312)

Catalog SQLite ops take the `administrative-catalog/catalog.db` handle as `h`; job ops take the `rustsale.db` handle as `h`; `presetProvinces` and `countries` take `{}` (no handle). Omitted optional fields are absent, never `null`.

| v3 Command | Worker Op | Lane (`READ_OPS`) | Handle | Request (besides `h`) | Reply (`ok`) | Handler answer |
| --- | --- | --- | --- | --- | --- | --- |
| `GoogleMaps.listJobs()` | `googleMaps.listJobs` | `read` | `rustsale.db` | `limit`, `offset` | `[ScrapeJob]` (newest first) | joined array |
| `GoogleMaps.getJob(jobId)` | `googleMaps.getJob` | `read` | `rustsale.db` | `job_id` | `ScrapeJob` | pass through |
| `GoogleMaps.deleteJob(jobId)` | `googleMaps.deleteJob` | `write` (`effect`) | `rustsale.db` | `job_id` | `boolean` (`true` if deleted; refuses missing/non-terminal job) | pass through |
| `GoogleMapsMore.presetProvinces()` | `googleMapsMore.presetProvinces` | `read` | none | — | `Record<string, { minLat, maxLat, minLng, maxLng }>` (63 VN provinces) | pass through |
| `GoogleMapsMore.countries()` | `googleMapsMore.countries` | `read` | none | — | `[AdministrativeCountry]` (~250 bundled GeoNames rows) | pass through |
| `GoogleMapsMore.countryStatus(countryCode)` | `googleMapsMore.countryStatus` | `read` | `catalog.db` | `country_code` | `AdministrativeCountryStatus` (`state`: `"not_loaded"\|"ready"\|"failed"`) | pass through |
| `GoogleMapsMore.areas(countryCode, parentId?, limit?)` | `googleMapsMore.areas` | `read` | `catalog.db` | `country_code`, `parent_id?`, `limit`, `offset` | `[AdministrativeAreaSummary]` | joined array (capped at caller `limit`) |
| `GoogleMapsMore.searchAreas(countryCode, query, limit?)` | `googleMapsMore.searchAreas` | `read` | `catalog.db` | `country_code`, `query`, `limit`, `offset` | `[AdministrativeAreaSummary]` | joined array (capped at caller `limit`) |

### Notes

1. **`googleMaps.resultsPage` and `googleMapsMore.planGrid`:** moved to `rustsale-engine` (#182 slice C, PR #314) because they rely on float trigonometry, Unicode folding, and a 25-column keyset cursor. Both stay in `SCRAPER_ENGINE_FALLBACK` and out of `READ_OPS`.
2. **`googleMaps.deleteJob` on active jobs:** matches v3 `google_maps_jobs::repository::delete_terminal_job` (`partial`, `completed`, `failed`, `cancelled` are terminal; active jobs return `"only terminal jobs can be deleted"`).
3. **Error mapping:** `asCoreError` in `app/stores/workerWire.ts` maps `"scrape job <id> was not found"` to `CoreError("not_found", ...)` and validation errors such as `"only terminal jobs can be deleted"`, `"country code must be a two-letter ISO code"`, or limit/query errors to `CoreError("invalid_request", ...)`.
