# NET-1: Facebook account/pages and country loader over TSX `fetch` (#186)

Phase 2 item 22 of `phase2-tsx-migration-plan.md`. Three native functions had no reason to be
native except the network: `Facebook.saveAccount` (the verification half), `Facebook.discoverPages`
and `GoogleMapsMore.loadCountry` (the download half).

## What moved

| Module (`app/stores/`) | Does | Pure (no `rustsale/native`) |
|---|---|---|
| `netGuard.ts` | https + host allowlist, `redirect: "error"`, timeout, secret redaction, `NetError` | yes |
| `facebookNet.ts` | `verifyPageToken`, `saveFacebookAccount`, `discoverPages`, scope mapping, paging guard | yes |
| `countryDownload.ts` | GeoNames download of the country archive and ADM5 archive, 128 MiB limit, zip check | yes |
| `netDefaults.ts` | real `fetch`, the native-backed store and loader | no |

Checks kept from the native code: `/me` id equals the Page id; a non-empty `category` (a personal
profile is rejected); scopes are the Page's tasks intersected with `/me/permissions`; `/me/accounts`
reads at most 5 pages of 100 and follows only `https://graph.facebook.com` links with `access_token`
and `client_secret` removed; a Page token is read through `/me`. The token travels in the
`Authorization` header only, and `redact()` removes it (and `access_token=`/`Bearer` text) from every
error before it is logged or shown (N2).

## What did not move, and why

- **Saving.** No worker op writes a Facebook account yet (W6). `netDefaults.nativeAccountStore` calls
  the native `Facebook.saveAccount`, which verifies the token once more and writes the row. Toro's
  op `facebook.saveAccount` replaces it and the second check goes away.
- **Country import.** Unzip, parse and write need an op that takes the archives by file path
  (W7 / P2-3). `GoogleMapsMore.loadCountry` is still what the picker calls; calling both would
  download ~100 MB twice. `loadCountryViaFetch` is tested and ready for the op.
- **Long-lived token exchange.** It needs the App Secret. The native code read it from the
  environment; the TSX bundle must not hold it. `TokenExchanger` is the seam, the default does
  nothing, and the Pages list shows `TOKEN_EXPIRY_WARNING` whenever no exchange happened. TODO: a
  sidecar/server exchange in W6.

## Capability finding (important)

NSH capability grants are **all-or-nothing**: once `nsh.json` has a `capabilities` block, the app may
do only what the block lists. `app/nsh.json` has one since #185 (file, process, clipboard, notification,
autostart), so **every API the app calls needs its grant there**, including the hosts `fetch` and
`<Image>` reach (`network.http`, https only, one rule per host). `netGuard.ts` stays as the second layer:
the grant says which hosts the app may reach at all, the guard says which host each call may reach.
`nsh test` opens the app with stubbed modules and never meets the grant check, so
`scripts/v4/nsh-capabilities/check-capabilities.ts` (bun test, CI job `buildcfg`) reads the manifest
and the app's source and fails on a use without a grant, a grant nothing uses, or a wider network
grant than needed. `nsh/updater` needs no grant (the docs say its source is fixed in `nsh.json`).
The license client's host is the build-time Supabase URL, so the grant is `*.supabase.co`; a custom
domain for Supabase needs its own rule.

## Tests

`NetGuard.test.ts`, `FacebookNet.test.ts`, `CountryDownload.test.ts` use a fake `fetch` (no network).
They cover redaction in an error URL and in a Meta error body, host/redirect blocking, id mismatch,
personal-profile rejection, scope intersection, paging (cap, stripped secrets, foreign host), the
direct-Page-token fallback, the exchanger, and the download limits. `nsh test` needs the Rust crate
(`"rust": "../native"`), so it runs on GitHub Actions, not here.

## Follow-up #224 (QA of #213, N2–N4)

- **N2, body bound.** `countryDownload.readBodyBounded` reads `res.body` (NSH's `fetch` gives a standard
  `ReadableStream`) chunk by chunk, counts bytes and cancels the reader as soon as the count passes
  128 MiB, so a reply with no `content-length` never fills memory. A host with no `body` falls back to
  `arrayBuffer()` and checks afterwards (the old behaviour).
- **N3, timeout covers the body.** `netGuard.guardedRequest(fetch, url, options, read)` keeps the timer
  until `read(res)` finishes. On expiry it aborts the request and also rejects the call itself, so it
  holds when a host ignores the abort signal. `guardedFetch` stays for callers that only want the head.
  `facebookNet.graphJson` (15 s) and `downloadArchive` (180 s) both read inside it.
- **N4, throttling is not a bad token.** A 400/401/403 whose Meta error has `is_transient: true` or code
  1, 2, 4, 17, 32 or 613 is `unavailable` (retry), not `invalid_request`.
- **N5, not done.** Whether a token is already long-lived cannot be told from `/me` or `/me/accounts`;
  `/debug_token` needs an app access token (the App Secret, which must not ship in the bundle). It stays
  with the W6 token exchanger: once the sidecar exchanges, `notice` is already `null`.
- **Not verified here:** a real stalled or chunked reply over the network (`nsh test` is headless and has
  no network; run `nsh run` against a slow server). The unit tests use fake `fetch`/streams.
