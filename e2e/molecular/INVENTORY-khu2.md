# Khu 2 (ScraperScreen + ScraperAreaPicker) — Molecular Inventory Matrix (RS #335)

UI tests: `app/MolArea2Scraper.test.tsx` (`nsh test MolArea2Scraper.test.tsx`, M2-*).
Real stack: `e2e/molecular/MolArea2Real.spec.ts` (`bun test e2e/molecular`; needs `/opt/rustsale-v4`, skipped otherwise;
set `CLOAKBROWSER_CACHE_DIR=<existing browser cache>` to also run the real job lifecycle). Sandbox is always `/tmp/rs-mol-toro-*`.

| Component (testID / control) | Backend command | UI test | Real-stack test | Result |
|---|---|---|---|---|
| mode tabs keyword/grid, targeting text/areas | – | M2-1 | – | PASS |
| `scraper-headless` checkbox (default on) | `createJob.headless` -> `google_maps_scrape_jobs.headless` | M2-2 | headless column | PASS |
| `runtime-status`, `runtime-install`, `runtime-installing`, `runtime-error` | `GoogleMapsMore.runtimeStatus` / `prepareRuntime` | M2-3, M2-4 | runtimeStatus | PASS (in-flight install state: end state only, see notes) |
| validation messages (keyword, location, areas, grid box) | none reaches the core | M2-5, M2-U3 | createJob validation | PASS |
| createJob error codes (fix / refresh / retry) | `Engine.createJob` | M2-6 | – | PASS |
| area picker: country search (cap 8 rows), change country | `catalog.countries` / `countryStatus` | M2-7, M2-8 | countries | PASS |
| `loadCountry` + `catalog-progress` | `catalog.loadCountry`, event `catalog-progress` | M2-9, M2-10, M2-11 | catalog | PASS |
| area tree walk, search (with/without diacritics), toggle, chips, clear | `catalog.areas`, `searchAreas` | M2-7 | areas/search | PASS |
| province preset tab (63) | `catalog.provinces` | M2-12 | provinces | PASS |
| admin tab -> bounds | `resolveBounds` | M2-13, M2-14 | resolveBounds | PASS |
| geocode box | `geocodeBbox` | M2-15 | geocodeBbox (offline contract) | PASS (network call unverified) |
| grid plan, over-limit warning, `use-step` | `planGrid` | M2-16, M2-17 | planGrid | PASS |
| create + auto-resume | `createJob` + `resumeJob` | M2-24 | lifecycle | PASS |
| job row buttons per status, badges, `job-action-<id>` | – | M2-U1, M2-18, M2-19 | – | PASS |
| pause / resume / cancel / delete | `pauseJob` `resumeJob` `cancelJob` `deleteJob` | M2-20, M2-22, M2-26 | lifecycle | PASS |
| retry units / retry email | `retryFailedUnits` `retryEmailEnrichment` | M2-18, M2-21 | – | PASS |
| `scrape-job` event -> `progressLine` | event `google-maps-scrape-job-event` | M2-U2, M2-23 | – | PASS |
| results panel (`results-close`, paging) | `resultsPage` | M2-25, M2-27 | resultsPage clamp (limit 40) | PASS |
| `results-search`, `results-filter-all/imported/phone` (filter by search, `import_status`, `has_phone`) | `resultsPage` `query` | M2-28, M2-U4 | filters test | PASS |
| `result-import-<id>` badge (Đã lưu KH / Trùng KH / Chờ lưu / Bỏ qua), `result-email-<id>`, `results-empty` | `import_status`, `email` | M2-28, M2-U4 | filters test | PASS |
| job line "N đã lưu KH" (`leads_created`) | `listJobs` | M2-U2, M2-28 | – | PASS |
| `results-open-leads` ("Xem Khách hàng") | `route.set("leads")` | M2-28 | – | PASS |

Notes: `nsh test` cannot spawn processes, so the in-flight install state cannot be held there. A browser resume without a
cached browser downloads ~800 MB (no error surfaced for a long time).
