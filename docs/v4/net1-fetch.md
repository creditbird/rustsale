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
do only what the block lists. Adding a network grant for `graph.facebook.com` would therefore deny
file access, clipboard, process, `openUrl` and every other host the app uses today (the license
client already calls `fetch`). So `app/nsh.json` is unchanged and the allowlist is in `netGuard.ts`.
Whether per-host grants can be added piecemeal is **not verified**; if NSH offers it, move the
allowlist into `nsh.json` and keep `netGuard` as the second layer.

## Tests

`NetGuard.test.ts`, `FacebookNet.test.ts`, `CountryDownload.test.ts` use a fake `fetch` (no network).
They cover redaction in an error URL and in a Meta error body, host/redirect blocking, id mismatch,
personal-profile rejection, scope intersection, paging (cap, stripped secrets, foreign host), the
direct-Page-token fallback, the exchanger, and the download limits. `nsh test` needs the Rust crate
(`"rust": "../native"`), so it runs on GitHub Actions, not here.
