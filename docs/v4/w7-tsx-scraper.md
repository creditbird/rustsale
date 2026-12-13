# W7-tsx (slice): Google Maps scraper data side over the worker

Refs #181 (W7: scraper data side, `docs/v4/phase2-tsx-migration-plan.md` §2 W7).
Boundary refs: #182 (`rustsale-engine` sidecar), #232 / #288 (`docs/v4/net1-move-to-engine.md`).

## What moves

The 12 database/data-side commands of `GoogleMaps` and `GoogleMapsMore` now go through `coreBridge` (`routed("GoogleMaps", ...)` and `routed("GoogleMapsMore", ...)`) and, when their respective worker probes pass, to the `googleMaps.*` and `googleMapsMore.*` Rul worker ops:

| Group | Probe | Commands |
| --- | --- | --- |
| Scraper jobs (`SCRAPER_JOB_KEYS`, 4) | `googleMaps.listJobs` `{ limit: 1 }` | `GoogleMaps.listJobs`, `GoogleMaps.getJob`, `GoogleMaps.deleteJob`, `GoogleMaps.resultsPage` |
| Scraper catalog & grid (`SCRAPER_CATALOG_KEYS`, 8) | `googleMapsMore.countryStatus` `{ country_code: "VN" }` | `GoogleMapsMore.planGrid`, `GoogleMapsMore.presetProvinces`, `GoogleMapsMore.countries`, `GoogleMapsMore.countryStatus`, `GoogleMapsMore.areas`, `GoogleMapsMore.searchAreas`, `GoogleMapsMore.resolveBounds`, `GoogleMapsMore.geocodeBbox` |

Screens updated to import from `../stores/coreBridge` instead of `rustsale/native`:
- `app/screens/ScraperScreen.tsx` (`GoogleMaps`, `GoogleMapsMore`; `Host` stays native until NSH-1)
- `app/screens/ScraperAreaPicker.tsx` (`GoogleMapsMore`; no direct `"rustsale/native"` import remains in this file)

## Stays on native / `rustsale-engine` sidecar (never routed to Rul)

9 commands (`SCRAPER_NATIVE_FALLBACK`) remain outside the Rul worker by design:

| Group | Commands | Owner / Target |
| --- | --- | --- |
| Scraper engine (`SCRAPER_ENGINE_FALLBACK`, 8) | `GoogleMaps.runtimeStatus`, `GoogleMaps.createJob`, `GoogleMaps.pauseJob`, `GoogleMaps.resumeJob`, `GoogleMaps.cancelJob`, `GoogleMapsMore.prepareRuntime`, `GoogleMapsMore.retryFailedUnits`, `GoogleMapsMore.retryEmailEnrichment` | `rustsale-engine` sidecar (#182 — browser runtime, background crawl execution, retries) |
| NET-1 country archive loader (`SCRAPER_NET_FALLBACK`, 1) | `GoogleMapsMore.loadCountry` | `rustsale-engine` sidecar (`catalog.loadCountry`, #232 / #288 — downloads and inflates two GeoNames ZIPs up to 128 MiB each; `app/stores/netDefaults.ts` stays untouched until the #232 cut-over) |

## Independent probes (`-104` and schema fallback)

`app/stores/workerWire.ts` probes the two groups separately with read-only calls:

- **Scraper jobs:** `googleMaps.listJobs` with `{ limit: 1 }`.
- **Scraper catalog:** `googleMapsMore.countryStatus` with `{ country_code: "VN" }`.

A `-104` (`unsupported op`) or any non-success error (such as `no such table` before schema migration) leaves only that group on the native core and records a diagnostic note. This lets W7-tsx merge safely before W7-rul lands, and lets W7-rul ship `googleMaps.*` and `googleMapsMore.*` in one PR or two independent slices.

## 1 MB-safe paging (`pagedWorker.ts`)

Every potentially large list stays under the 1,000,000-byte worker reply cap (`WORKER_PROTOCOL.md` §4):

- **`GoogleMaps.listJobs`** and **`GoogleMapsMore.countries`**: read in 40-row pages (`PAGE = 40`) via `readAllPages` (`app/stores/pagedWorker.ts`). A `-102` / `REPLY_TOO_LARGE` page is halved down to 1 row; a single row over 1 MB fails with the worker's error; lists over `MAX_PAGES` (250 pages / 10,000 rows) throw instead of truncating. `limit: 0` and bare `offset` are never sent.
- **`GoogleMapsMore.areas`** and **`GoogleMapsMore.searchAreas`**: when the caller passes a positive `limit` (for example `AREA_LIMIT = 100` in `ScraperAreaPicker.tsx`), `readBoundedPages` fetches 40-row pages via `readPage` (40, 40, 20) with `-102` halving and stops once `limit` rows are collected or a short page arrives. When `limit` is omitted / `null`, `readAllPages` is used.
- **`GoogleMaps.resultsPage`**: keeps the v3 cursor-page shape (`{ items, total, nextCursor }`), clamps each worker call's `limit` to at most `PAGE` (40) rows (preserving smaller caller limits), halves on `-102` / `REPLY_TOO_LARGE` down to 1 row, and normalizes `next_cursor` to `nextCursor` when the worker replies in snake_case.

## Worker op contract (for Toro / W7-rul)

Every op takes the open handle `h` plus the snake_case fields below (omitted optional fields are absent, never `null`). Return records keep the v3 core's field names verbatim.

| v3 Command | Worker Op | Lane (`READ_OPS`) | Request (besides `h`) | Reply (`ok`) | Handler answer |
| --- | --- | --- | --- | --- | --- |
| `GoogleMaps.listJobs()` | `googleMaps.listJobs` | `read` | `limit`, `offset` | `[ScrapeJob]` (newest first) | joined array |
| `GoogleMaps.getJob(jobId)` | `googleMaps.getJob` | `read` | `job_id` | `ScrapeJob` | pass through |
| `GoogleMaps.deleteJob(jobId)` | `googleMaps.deleteJob` | `write` (`effect`) | `job_id` | `boolean` (`true` if deleted; errors on non-terminal or missing job) | pass through |
| `GoogleMaps.resultsPage(jobId, query?, cursor?, limit?)` | `googleMaps.resultsPage` | `read` | `job_id`, `search?`, `import_status?`, `has_phone?`, `sort?`, `descending?`, `cursor?`, `limit` | `{ items: [ScrapeResult], total, next_cursor }` (or `nextCursor`) | `{ items, total, nextCursor }` |
| `GoogleMapsMore.planGrid(bbox, stepKm)` | `googleMapsMore.planGrid` | `read` | `bbox` (`[latMin, latMax, lngMin, lngMax]`), `step_km` | `GridPlan` | pass through |
| `GoogleMapsMore.presetProvinces()` | `googleMapsMore.presetProvinces` | `read` | — | `Record<string, { minLat, maxLat, minLng, maxLng }>` (63 VN provinces) | pass through |
| `GoogleMapsMore.countries()` | `googleMapsMore.countries` | `read` | `limit`, `offset` | `[AdministrativeCountry]` | joined array |
| `GoogleMapsMore.countryStatus(countryCode)` | `googleMapsMore.countryStatus` | `read` | `country_code` | `AdministrativeCountryStatus` (`state`: `"not_loaded"\|"ready"\|"failed"`) | pass through |
| `GoogleMapsMore.areas(countryCode, parentId?, limit?)` | `googleMapsMore.areas` | `read` | `country_code`, `parent_id?`, `limit`, `offset` | `[AdministrativeAreaSummary]` | joined array (capped at caller `limit`) |
| `GoogleMapsMore.searchAreas(countryCode, query, limit?)` | `googleMapsMore.searchAreas` | `read` | `country_code`, `query`, `limit`, `offset` | `[AdministrativeAreaSummary]` | joined array (capped at caller `limit`) |
| `GoogleMapsMore.resolveBounds(geonameId)` | `googleMapsMore.resolveBounds` | `read` | `geoname_id` | `AdministrativeBounds` (`min_lat`, `max_lat`, `min_lng`, `max_lng`, `source`, `updated_at`) | pass through |
| `GoogleMapsMore.geocodeBbox(query, countryCode?)` | `googleMapsMore.geocodeBbox` | `read` | `query`, `country_code?` | `[min_lat, max_lat, min_lng, max_lng]` or `null` | pass through |

### Notes for W7-rul implementation

1. **PlaceQuery normalization:** v3 `GoogleMaps.resultsPage` accepts camelCase (`importStatus`, `hasPhone`) in `query`. `scraperWorker.ts` normalizes both camelCase and snake_case keys into flat top-level snake_case request arguments (`search`, `import_status`, `has_phone`, `sort`, `descending`), dropping `null`/`undefined` and unknown properties.
2. **Database file layout in v3 vs v4:** in v3 (`crates/rustsale-core/src/lib.rs`), `google_maps_scrape_*` tables live in `rustsale.db`, while `administrative_catalog_*` and `administrative_bounds_cache` live in `administrative-catalog/catalog.db`. If W7-rul keeps `catalog.db` separate instead of consolidating those tables into `rustsale.db`, `workerWire.ts` will need a second `DbRef` (`pool.openDb("administrative-catalog/catalog.db")`) passed to the catalog handlers; the independent `SCRAPER_CATALOG_KEYS` probe (`googleMapsMore.countryStatus`) guarantees safe fallback until that decision is wired.
3. **Local-only bounds & geocoding in Rul:** in v3 (`crates/rustsale-core/src/administrative_catalog/bounds.rs`), `resolve_bounds` checks `administrative_bounds_cache`, attempts an optional Nominatim HTTP lookup (caching authoritative results), and falls back to `compute_centroid_bounds` from `administrative_catalog_areas`; `geocode_query` calls Nominatim HTTP directly. Because the Rul worker is strictly local SQLite (no outbound HTTP), `googleMapsMore.resolveBounds` and `googleMapsMore.geocodeBbox` in W7-rul should stay read-only over `administrative_bounds_cache` + `administrative_catalog_areas` (centroid fallback for `resolveBounds`, catalog search/bounds lookup or `null` for `geocodeBbox`); if online Nominatim lookup is still desired, it belongs in `rustsale-engine` (#182/#232).
4. **Error mapping:** `asCoreError` in `app/stores/workerWire.ts` maps `"scrape job <id> was not found"` and `"administrative area not found: <id>"` to `CoreError("not_found", ...)`, and validation errors such as `"only terminal jobs can be deleted"` or `"unknown country code ..."` to `CoreError("invalid_request", ...)`, matching `native/src/error.rs`.
