# RS-V4 #232: move NET-1 (Facebook + country fetch) out of TSX

Status: **cut-over done in the stacked PR `feat/rsv4-230-232-cutover` (app side; needs #310 for the engine ops). Original status: design, decisions Q1-Q4 recorded** (Toro 12/12/2026; Nakroth decided §5 on 13/12/2026, see
https://github.com/creditbird/rustsale/pull/288#issuecomment-7662701208). The TSX side is built in the cut-over PR: `app/stores/netEngine.ts` (the three ops, `NetError` mapping, `catalog-progress` parsing) over `app/stores/engineOps.ts` (`callEngine`: starts the sidecar on first use, waits up to 15 s for `running`). Nothing is measured on a real engine yet.
Code starts after the engine crate has a transport (#182, `docs/v4/engine-sidecar-packaging.md`).

## 1. Where the work lands: engine sidecar, not the Rul worker

| | Engine sidecar (`rustsale-engine`) | Rul worker (`http_client` + `tls`) |
|---|---|---|
| Facebook checks (`/me`, `/me/permissions`, `/me/accounts` paging, scope mapping) | Already Rust in `rustsale-core`: `save_managed_facebook_account` (`commands.rs:1990`), `save_managed_facebook_account_internal` (`:2187`), `exchange_facebook_long_lived_token_internal` (`:2302`). The op calls them; nothing is re-ported. | Rewrite in Rul (and the 126-line scope tables, JSON paging, redaction). |
| Country archive (two zips up to 128 MiB each, unzip, parse, write) | `AdministrativeCatalogService::load_country` (`administrative_catalog/service.rs:160`, uses the `zip` crate) already does download, unzip and write. | The worker is one process per request with a 1 MB reply cap; zip inflate in Rul is new code. |
| App Secret for the long-lived token exchange | Read from the SecretStore (#229, PR #279) inside the engine. The TSX bundle never sees it, which closes the `TokenExchanger` seam in `facebookNet.ts`. | Same store, but TLS and streaming a 100 MB body are unproven in the worker. |
| Inventory rows 65, 66, 134 (`native-import-inventory.md`) | Say "Rul `http_client` + `tls` worker **or** FB sidecar": this picks the sidecar. | |

Recommendation: engine. The three ops are thin wrappers over code that already exists and is already
parity-tested through v3. This replaces the plan's `catalog.replaceCountry` (W7, takes archives by path
from TSX): TSX no longer downloads at all, so there is no path to hand over.

## 2. Ops

| Op | Args | Reply | Kind |
|---|---|---|---|
| `facebook.discoverPages` | `{ token }` | `{ pages: [{id,name,category,avatarUrl,permissions}], notice }` | read-only (§3b rule 5) |
| `facebook.saveAccount` | `{ pageRef, pageName?, avatarUrl? }` | `{ ok: true }` (the engine resolves `pageRef` to the Page token, verifies it with Meta, derives scopes, stores the token in the vault, writes the row; TSX does not check anything) | write |
| `catalog.loadCountry` | `{ code, forceRefresh }` | the country status object (same shape as `GoogleMapsMore.loadCountry` today) | write, long (minutes), runs asynchronously (see below) |

- Page access tokens **never cross the NDJSON line to TSX** (decision Q2). `discoverPages` keeps each Page
  token in engine RAM and replies with an opaque `pageRef` per page; `saveAccount` takes `pageRef`
  (not a Page token). Rules for the handle table in the engine:
  - TTL 15 minutes from creation (sliding is not allowed: a `discoverPages` run is the unit), at most 256
    live handles, oldest evicted first; handles are never written to disk or to logs.
  - `pageRef` is random (128 bits, from the OS CSPRNG) and bound to the user token that produced it; an
    unknown, expired or evicted `pageRef` answers a stable code (`PAGE_REF_EXPIRED`) and TSX re-runs
    `discoverPages`.
  - Dropped on engine exit; a restart (supervisor) simply expires all handles.
- `catalog.loadCountry` writes both archives to a temp file under the data dir (0600), unzips from disk,
  deletes the temp files on success and on error, and replies with the status only. No archive byte
  crosses the NDJSON line (§3a rule 1, P2-3). Progress is a `{"event":"catalog-progress","data":{...}}` line
  (kebab-case like the other engine events, `engine-sidecar-packaging.md`; events are notifications only,
  S1 of #214; payload keys snake_case: `code`, `phase`, `bytes_done`, `bytes_total`).
- **`catalog.loadCountry` runs over the engine's single stdio line (decision Q4), on one condition:** the engine
  dispatches every op asynchronously by `id` and never blocks the stdin reader on an op. `ping` and short
  ops (including `facebook.*`) must reply in < 50 ms while a load runs; the reply to the long op arrives
  later, out of order, matched by `id`. The stdin reader also keeps exiting 0 on EOF (no orphaned download).
  At most one `catalog.loadCountry` per country code at a time (a second call answers a stable `BUSY`
  error code, defined with the other op codes in the engine crate). An engine test must prove the 50 ms bound while a slow load is in flight (the stub already has
  `--stub-slow` for the transport side).
- Allowlist kept inside the engine: https only, `graph.facebook.com` and `download.geonames.org` only,
  no redirects, 128 MiB cap per archive counted as bytes arrive, timeout per call, secrets redacted from
  every error and log line. The same cases that `netGuard.test.ts` asserts become engine tests.

## 3. What TSX keeps and what is deleted

Keeps: the screens, the `routed()` call, the Vietnamese `userMessage` mapping (engine errors carry a
stable `code`; the sentence stays in TSX).

**No `fetch` fallback in TSX after the cut-over (decision Q3).** One path only: the engine. If the engine
is `dead` or not packaged for a platform, the screens show the engine error; they do not fall back to
`fetch`. Until the cut-over commit lands, the current TSX path stays as it is (no half state: the cut-over PR
switches the screens and deletes the old code together).

Deleted in that same cut-over PR, once its test is green: `app/stores/netGuard.ts`, `facebookNet.ts`, `countryDownload.ts`,
`netFetch`/`nativeAccountStore`/`saveAccountChecked`/`discoverPagesChecked`/`loadCountryStatus` in
`netDefaults.ts`, their tests, the `NET-1` hosts in `app/nsh.json` capabilities (if any were added for
`fetch`), and the NET-1 rows of the ARCHITECTURE gap table. `docs/v4/net1-fetch.md` becomes a pointer.
Done-when from #232: `grep -rn "fetch(" app/stores` shows no business-data call.

## 4. Order of work and tests

1. Engine crate skeleton and transport (#182, Toro; the supervisor is PR #281). **Blocker for everything below.**
2. `facebook.discoverPages`, `facebook.saveAccount`, `catalog.loadCountry` as engine ops calling the core
   functions. Tests run **on GitHub Actions only** (rule of 11/12): unit tests with a local TLS test server
   on 127.0.0.1 via the `test-support` feature (a host override that exists only in test builds), plus
   the netGuard cases (redirect refused, oversize body cancelled mid-stream, non-zip reply, 404, token
   absent from every error string).
3. TSX cut-over: screens call the ops through `routed()`; delete the §3 files; app gates + v3 `nsh` job.
4. Parity: v3 oracle fixtures for `/me` replies (personal profile rejected, Page accepted) recorded as JSON
   served by the test server.

## 5. Decisions (Nakroth, 13/12/2026)

Recorded at https://github.com/creditbird/rustsale/pull/288#issuecomment-7662701208.

- **Q1: engine sidecar (`rustsale-engine`), not the Rul worker.** Reuse the v3-parity Rust logic in
  `rustsale-core` and the SecretStore (#229) instead of porting TLS and a 128 MiB streaming zip inflate to Rul.
- **Q2: `pageRef` handles.** The engine keeps the Page tokens in RAM with a TTL (~10-15 min; this doc fixes
  15 min, §2). Page access tokens never cross NDJSON to TSX.
- **Q3: no TSX `fetch` fallback after cut-over.** Delete `netGuard.ts`, `facebookNet.ts` and
  `countryDownload.ts` at cut-over (§3).
- **Q4: `catalog.loadCountry` over engine stdio**, provided the engine dispatches ops asynchronously by `id`
  without blocking the stdin reader, so `ping` and quick ops always reply in < 50 ms. Progress event is
  kebab-case `catalog-progress` (§2), per #214.

Consequence for order of work (§4): the engine transport must have async dispatch by `id` before step 2.

## 6. Not verified

No code was run. Line numbers are `v4/main` at b2faa42 and move. Not checked: whether core's current
`load_country` already refuses redirects and counts bytes while streaming (the TSX port does); that is the
first thing to read when the engine crate exists, and any gap is fixed in core, not in the op.

## Status: engine side (RS-V4 #232)

`crates/rustsale-engine/src/net1/` implements `facebook.discoverPages`, `facebook.saveAccount` and
`catalog.loadCountry` (all Slow lane). The TSX files listed above are **not** deleted here: that is the cut-over PR.

- Error codes: `-110 PAGE_REF_EXPIRED`, `-111 NET_UNAVAILABLE` (retry), `-112 NET_REJECTED` (wrong token, blocked
  URL, redirect, oversize, not an archive), plus the protocol's `-100` (bad args) and `-108` (same country already
  loading). Messages never contain a token or the App Secret.
- `catalog.loadCountry` replies with the core's `AdministrativeCountryStatus` (snake_case). A failed download is
  `state: "failed"` with `last_error`, as the native command did. Events: `catalog-progress`
  `{code, phase, bytes_done, bytes_total}` with phases `download-country`, `download-admin5`, `importing`, `done`
  or `failed`, at most every 100 ms.
- App credentials: `facebook_app_secret` in the process secret store, then the same environment variables the core
  reads (`APP_SECRET`, `FACEBOOK_APP_SECRET`, ...); the App ID comes from the `appId` arg or the environment.
- Deviation from the text above, **approved by the Tech Lead (13/12/2026)**: the core service keeps each GeoNames
  archive in RAM (a `Vec<u8>` capped at `MAX_COMPRESSED_BYTES` = 128 MiB, counted as bytes arrive) instead of a
  0600 temp file. The engine therefore writes no temp file (no `/tmp` TOCTOU race); the cost is up to ~256 MiB
  resident during one load (country + adminCode5), one load per country at a time. Approval is conditional on:
  - **Zip-bomb cap:** each entry is read through the core's `BoundedReader`, capped by `MAX_UNCOMPRESSED_BYTES`
    = 512 MiB (the native default was 1 GiB). The declared size is checked first and the stream is checked again,
    and the entry is parsed as a stream, never inflated into one buffer.
  - **Zip-slip:** entries are opened only by their fixed names (`<CC>.txt`, `adminCode5.txt`) and never written to
    disk, so an entry name such as `../x` has nowhere to go (N2 of the QA on #288).
  - **Happy path:** `load_country_imports_a_valid_geonames_archive_from_the_mock` loads a small valid archive
    through the 127.0.0.1 mock and checks `state: ready`, the record count, the events and the cached second load.
- Closing event: the core records a failed load as `Ok(status{state: failed})`, so the engine emits the closing
  `catalog-progress` as `failed` when the status says so (it used to emit `done`).
- The one core change is additive: `AdministrativeCatalogService::with_size_limits(repo, downloader, max_compressed,
  max_extracted)`.

## 7. Cut-over notes (app side)

- **Manual form (Page ID + Page token).** The engine's `facebook.saveAccount` takes only a `pageRef`, never a raw token
  (Q2). The manual form therefore sends the token through `facebook.discoverPages` (it also accepts a Page token),
  picks the entry whose `id` is the typed Page ID, and saves its `pageRef`. A token that does not grant that Page is
  refused in TSX before any save.
- **A `pageRef` is spent by a save** (and expires after 15 minutes, `ERR_PAGE_REF_EXPIRED` -110). The Settings screen
  drops each saved Page from its list, so a retry after a partial failure cannot reuse a spent ref.
- **Errors.** Engine codes are numbers; `failure()`/`report()` read a string `code`. `NetError` carries the string code
  (`invalid_request` | `unavailable` | `internal`) and the Vietnamese sentence.
- **Grants.** `app/nsh.json` keeps only the image hosts (`img.vietqr.io` for the payment QR, `*.zdn.vn`, `*.zadn.vn`,
  `*.fbcdn.net`, `*.fbsbx.com`), all GET. `scripts/v4/nsh-capabilities` fails when `*.supabase.co`,
  `graph.facebook.com` or `download.geonames.org` come back, and when any app code calls `fetch(`.
