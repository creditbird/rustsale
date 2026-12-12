# RS-V4 #232: move NET-1 (Facebook + country fetch) out of TSX

Status: **draft design** (Toro, 12/12/2026). Nothing here is built or measured. Code starts after the
decisions in §5 and after the engine crate has a transport (#182, `docs/v4/engine-sidecar-packaging.md`).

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
| `facebook.saveAccount` | `{ pageId, token, pageName?, avatarUrl? }` | `{ ok: true }` (the engine verifies the token with Meta, derives scopes, stores the token in the vault, writes the row; TSX does not check anything) | write |
| `catalog.loadCountry` | `{ code, forceRefresh }` | the country status object (same shape as `GoogleMapsMore.loadCountry` today) | write, long (minutes) |

- Page access tokens are **not** returned by `discoverPages` to TSX any more than v3 returned them; the
  reply carries a `pageRef` the later `saveAccount` can use, so the Page token never sits in the UI.
  (Open question Q2.)
- `catalog.loadCountry` writes both archives to a temp file under the data dir (0600), unzips from disk,
  deletes the temp files on success and on error, and replies with the status only. No archive byte
  crosses the NDJSON line (§3a rule 1, P2-3). Progress is an `{"event":"catalog.progress",...}` line
  (events are notifications only, S1 of #214).
- Allowlist kept inside the engine: https only, `graph.facebook.com` and `download.geonames.org` only,
  no redirects, 128 MiB cap per archive counted as bytes arrive, timeout per call, secrets redacted from
  every error and log line. The same cases that `netGuard.test.ts` asserts become engine tests.

## 3. What TSX keeps and what is deleted

Keeps: the screens, the `routed()` call, the Vietnamese `userMessage` mapping (engine errors carry a
stable `code`; the sentence stays in TSX).

Deleted once the cut-over test is green: `app/stores/netGuard.ts`, `facebookNet.ts`, `countryDownload.ts`,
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

## 5. Decisions needed (Nakroth)

- **Q1.** Engine sidecar (recommended) vs Rul worker for these three ops. The worker route needs TLS plus
  streaming zip in Rul and is not measured.
- **Q2.** `discoverPages` returns `pageRef` handles (engine keeps the Page tokens in memory for N minutes)
  vs returning Page tokens to TSX as v3 does. The first is safer and a little more code.
- **Q3.** Do we keep a TSX `fetch` fallback until the engine ships on all three desktop platforms? Recommended
  no: one path, deleted at cut-over (the engine builds on linux-x86_64 on every PR, the others on dispatch).
- **Q4.** `catalog.loadCountry` runs for minutes: allowed over the engine's single stdio line? It needs
  the engine to answer `ping` independent of ops (#281 review B2); otherwise the supervisor kills it.

## 6. Not verified

No code was run. Line numbers are `v4/main` at b2faa42 and move. Not checked: whether core's current
`load_country` already refuses redirects and counts bytes while streaming (the TSX port does); that is the
first thing to read when the engine crate exists, and any gap is fixed in core, not in the op.
