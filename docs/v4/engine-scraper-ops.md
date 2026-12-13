# RS-V4 #182 (Slice C): Google Maps Scraper, Grid Planning & Nominatim Bounds Engine Ops

Module: `crates/rustsale-engine/src/scraper_ops/` (single public entry point: `scraper_ops::register(&mut Registry) -> Result<ScraperHandle, ScraperEngineError>`, wired with one line in `crates/rustsale-engine/src/lib.rs`).

## 12 NDJSON Ops Contract

All 12 ops match the v3 `rustsale-core` & `native/` argument and return types 1-to-1 (including `googleMapsMore.planGrid` and `googleMaps.resultsPage` moved from `#181` W7 under the Wave-8 80/20 decision to preserve float trig + bisection and Vietnamese `unicode_fold` keyset paging). Malformed JSON, unknown fields, missing required fields, or out-of-range values fail at the protocol boundary with `-100` (`ERR_INVALID_REQUEST`). Domain failures return legacy v3 string errors (`{"id":N,"err":"..."}`) so TSX `asCoreError` classification stays identical.

| # | Op | v3 Native Equivalent | Group | Lane | Args (JSON object) | Reply (`ok`) |
|---|---|---|---|---|---|---|
| 1 | `googleMaps.runtimeStatus` | `GoogleMaps.runtimeStatus()` | `Read` | `Fast` | `{}` | `RuntimeStatus` (`camelCase`: `installed`, `version`, `bundledVersion`, `tier`, `platform`, `binaryPath`, `cacheDir`, `downloadUrl`, `wrapperVersion`) |
| 2 | `googleMaps.createJob` | `GoogleMaps.createJob(request)` | `Effect` | `Slow` | `{ mode: "keyword"\|"grid", keyword, location?, bbox?: [f64; 4], step_km? (alias `stepKm`), districts?: string[], headless: bool }` | `ScrapeJob` (snake_case, `status: "queued"`) |
| 3 | `googleMaps.pauseJob` | `GoogleMaps.pauseJob(jobId)` | `Effect` | `Slow` | `{ job_id }` (alias `jobId`, non-empty) | `ScrapeJob` (`status: "paused"`) |
| 4 | `googleMaps.resumeJob` | `GoogleMaps.resumeJob(jobId)` | `Effect` | `Slow` | `{ job_id }` (alias `jobId`, non-empty) | `ScrapeJob` (`status: "running"` or unchanged if action probe not ready) |
| 5 | `googleMaps.cancelJob` | `GoogleMaps.cancelJob(jobId)` | `Effect` | `Slow` | `{ job_id }` (alias `jobId`, non-empty) | `ScrapeJob` (`status: "cancelled"`) |
| 6 | `googleMaps.resultsPage` | `GoogleMaps.resultsPage(jobId, query?, cursor?, limit?)` | `Read` | `Slow` | `{ job_id (alias jobId), search?, import_status? (alias importStatus), has_phone? (alias hasPhone), sort?, descending?, query?: { ... }, cursor?, limit? (clamped <= 40) }` | `{ items: ScrapeResult[], total: u64, nextCursor: string \| null }` (`unicode_fold` search + 25-column keyset cursor) |
| 7 | `googleMapsMore.prepareRuntime` | `GoogleMapsMore.prepareRuntime()` | `Effect` | `Slow` | `{}` | `RuntimeStatus` (`camelCase`) |
| 8 | `googleMapsMore.retryFailedUnits` | `GoogleMapsMore.retryFailedUnits(jobId)` | `Effect` | `Slow` | `{ job_id }` (alias `jobId`, non-empty) | `ScrapeJob` (`status: "running"`) |
| 9 | `googleMapsMore.retryEmailEnrichment` | `GoogleMapsMore.retryEmailEnrichment(jobId)` | `Effect` | `Slow` | `{ job_id }` (alias `jobId`, non-empty) | `ScrapeJob` (`status: "running"`, `stage: "email_enrichment"`) |
| 10 | `googleMapsMore.resolveBounds` | `GoogleMapsMore.resolveBounds(geonameId)` | `Effect` | `Slow` | `{ geoname_id }` (alias `geonameId`, positive integer `> 0`) | `AdministrativeBounds` (`geoname_id`, `country_code`, `min_lat`, `max_lat`, `min_lng`, `max_lng`, `source`, `updated_at`) |
| 11 | `googleMapsMore.geocodeBbox` | `GoogleMapsMore.geocodeBbox(query, countryCode?)` | `Read` | `Slow` | `{ query (1..=200 chars), country_code? (alias `countryCode`, ASCII letters/commas) }` | `[min_lat, max_lat, min_lng, max_lng]` or `null` |
| 12 | `googleMapsMore.planGrid` | `GoogleMapsMore.planGrid(bbox, stepKm)` | `Read` | `Fast` | `{ bbox: [latMin, latMax, lngMin, lngMax], step_km (alias stepKm, finite > 0) }` | `GridPlan` (`bbox`, `area_km2`, `width_km`, `height_km`, `requested_step_km`, `effective_step_km`, `estimated_cells`, `recommended_step_km`, `exceeds_limit`, `estimated_chunks`) |

## Startup Ordering, Schema Ownership, Events & Shutdown

- **Schema ownership & startup ordering:** `rustsale-engine` owns SQLite schema initialization for both `rustsale.db` (via `ScrapeJobRepository::new` -> `init_db`) and `administrative-catalog/catalog.db` (via `AdministrativeCatalogRepository::new`), with `0600`/`0700` permissions via `rustsale_core::data_perms`. The Rul worker (`rustsale-rul-worker`) only reads/deletes these tables through its own handles. Therefore, the supervisor **must start `rustsale-engine` and wait for its first `ping` reply before issuing Rul worker queries** against scraper or catalog tables on a fresh `--data-dir`; otherwise the Rul worker may see `"no such table"`.
- **Eager startup recovery (`serve_with_on_start`):** `main.rs` calls `ScraperHandle::start(ctx)` inside `serve_with_on_start` before the stdin loop begins reading requests. This attaches the live `EventSink`, ensures both `rustsale.db` and `administrative-catalog/catalog.db` schemas exist, and executes `recover_startup_exclusive()` immediately so any stale `running` job left by a prior crash is transitioned to `interrupted` before Rul `googleMaps.listJobs` or any scraper op runs.
- **Progress & status events:** `ScrapeEventPublisher` broadcasts are forwarded on the private Tokio runtime to the engine `Outbox` as single-line NDJSON:
  ```json
  {"event":"google-maps-scrape-job-event","data":{"job_id":"...","sequence":2,"status":"running","stage":"scraping",...}}
  ```
- **Nominatim HTTP guard (`resolveBounds` & `geocodeBbox`):** Delegates to `rustsale_core::administrative_catalog::bounds::GeoBoundsResolver` with `reqwest::redirect::Policy::none()`, 5 s connect timeout, 6 s request timeout, and HTTPS-only base URL validation (`RUSTSALE_NOMINATIM_BASE_URL` or `https://geo.rustsale.trantrongtri.com`, refusing userinfo/query/fragment/non-HTTPS). Loopback `http://127.0.0.1:<port>` is accepted only in tests or builds compiled with `--features test-support`.
- **Clean EOF shutdown (v3 parity):** When `stdin` reaches EOF, `serve_with_on_start()` returns and `ScraperHandle::shutdown()` (also invoked on `Drop`) cancels in-flight ops, shuts down the browser processor and runtime manager within bounded timeouts, aborts the event forwarder, and shuts down the private Tokio runtime so `rustsale-engine` exits `0` without hanging. Matching v3 app-exit behavior, an active `running` job is **not** mutated to `paused` on EOF; the next engine startup's `recover_startup_exclusive()` marks it `interrupted` and restores interrupted unit attempt counts.
