# RS-V4 #182 (Slice C): Google Maps Scraper & Nominatim Bounds Engine Ops

Module: `crates/rustsale-engine/src/scraper_ops/` (single public entry point: `scraper_ops::register(&mut Registry) -> Result<ScraperHandle, ScraperEngineError>`, wired with one line in `crates/rustsale-engine/src/lib.rs`).

## 10 NDJSON Ops Contract

All 10 ops match the v3 `rustsale-core` & `native/` argument and return types 1-to-1. Malformed JSON, unknown fields, missing required fields, or out-of-range values fail at the protocol boundary with `-100` (`ERR_INVALID_REQUEST`). Domain failures return legacy v3 string errors (`{"id":N,"err":"..."}`) so TSX `asCoreError` classification stays identical.

| # | Op | v3 Native Equivalent | Group | Lane | Args (JSON object) | Reply (`ok`) |
|---|---|---|---|---|---|---|
| 1 | `googleMaps.runtimeStatus` | `GoogleMaps.runtimeStatus()` | `Read` | `Fast` | `{}` | `RuntimeStatus` (`camelCase`: `installed`, `version`, `bundledVersion`, `tier`, `platform`, `binaryPath`, `cacheDir`, `downloadUrl`, `wrapperVersion`) |
| 2 | `googleMaps.createJob` | `GoogleMaps.createJob(request)` | `Effect` | `Slow` | `{ mode: "keyword"\|"grid", keyword, location?, bbox?: [f64; 4], step_km? (alias `stepKm`), districts?: string[], headless: bool }` | `ScrapeJob` (snake_case, `status: "queued"`) |
| 3 | `googleMaps.pauseJob` | `GoogleMaps.pauseJob(jobId)` | `Effect` | `Slow` | `{ job_id }` (alias `jobId`, non-empty) | `ScrapeJob` (`status: "paused"`) |
| 4 | `googleMaps.resumeJob` | `GoogleMaps.resumeJob(jobId)` | `Effect` | `Slow` | `{ job_id }` (alias `jobId`, non-empty) | `ScrapeJob` (`status: "running"` or unchanged if action probe not ready) |
| 5 | `googleMaps.cancelJob` | `GoogleMaps.cancelJob(jobId)` | `Effect` | `Slow` | `{ job_id }` (alias `jobId`, non-empty) | `ScrapeJob` (`status: "cancelled"`) |
| 6 | `googleMapsMore.prepareRuntime` | `GoogleMapsMore.prepareRuntime()` | `Effect` | `Slow` | `{}` | `RuntimeStatus` (`camelCase`) |
| 7 | `googleMapsMore.retryFailedUnits` | `GoogleMapsMore.retryFailedUnits(jobId)` | `Effect` | `Slow` | `{ job_id }` (alias `jobId`, non-empty) | `ScrapeJob` (`status: "running"`) |
| 8 | `googleMapsMore.retryEmailEnrichment` | `GoogleMapsMore.retryEmailEnrichment(jobId)` | `Effect` | `Slow` | `{ job_id }` (alias `jobId`, non-empty) | `ScrapeJob` (`status: "running"`, `stage: "email_enrichment"`) |
| 9 | `googleMapsMore.resolveBounds` | `GoogleMapsMore.resolveBounds(geonameId)` | `Effect` | `Slow` | `{ geoname_id }` (alias `geonameId`, positive integer `> 0`) | `AdministrativeBounds` (`geoname_id`, `country_code`, `min_lat`, `max_lat`, `min_lng`, `max_lng`, `source`, `updated_at`) |
| 10 | `googleMapsMore.geocodeBbox` | `GoogleMapsMore.geocodeBbox(query, countryCode?)` | `Read` | `Slow` | `{ query (1..=200 chars), country_code? (alias `countryCode`, ASCII letters/commas) }` | `[min_lat, max_lat, min_lng, max_lng]` or `null` |

## Events & Shutdown

- **Progress & status events:** `ScrapeEventPublisher` broadcasts are forwarded on the private Tokio runtime to the engine `Outbox` as single-line NDJSON:
  ```json
  {"event":"google-maps-scrape-job-event","data":{"job_id":"...","sequence":2,"status":"running","stage":"scraping",...}}
  ```
- **SQLite storage:** Lazily initialized on first DB-backed op under `--data-dir`:
  - `rustsale.db` + `google-maps-profiles/` for scrape jobs (with `0600`/`0700` permissions via `rustsale_core::data_perms` and `recover_startup_exclusive()` on first init).
  - `administrative-catalog/catalog.db` for `resolveBounds` / `geocodeBbox`.
- **Nominatim HTTP guard (`resolveBounds` & `geocodeBbox`):** Delegates to `rustsale_core::administrative_catalog::bounds::GeoBoundsResolver` with `reqwest::redirect::Policy::none()`, 5 s connect timeout, 6 s request timeout, and HTTPS-only base URL validation (`RUSTSALE_NOMINATIM_BASE_URL` or `https://geo.rustsale.trantrongtri.com`, refusing userinfo/query/fragment/non-HTTPS). Loopback `http://127.0.0.1:<port>` override exists only under `#[cfg(test)]`.
- **Clean EOF shutdown:** When `stdin` reaches EOF, `serve()` returns and `ScraperHandle::shutdown()` (also invoked on `Drop`) cancels in-flight ops, pauses any active scrape job and shuts down its browser processor within bounded timeouts, aborts the event forwarder, and shuts down the private Tokio runtime so `rustsale-engine` exits `0` without hanging.
