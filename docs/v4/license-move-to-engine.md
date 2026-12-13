# RS-V4 #230: move license auth, payment and polling out of TSX

Status: **design approved — Q1–Q4 locked (13/12/2026)** (Elsu; Tech Lead sign-off in PR #300 `#issuecomment-7663379478`).
Engine sidecar lifecycle (#182, PR #281) is merged on `v4/main`; async stdio transport is in PR #292 (`crates/rustsale-engine`).

References: `docs/v4/ARCHITECTURE.md` §3b (rules 1, 3, 5), `docs/v4/secret-store.md` (#229, PR #279),
`docs/v4/net1-move-to-engine.md` (#232, PR #288), `docs/v4/build-config.md` (#169, PR #193).

## 1. Where the work lands: `rustsale-engine` sidecar, not the Rul worker

| Concern | Engine sidecar (`rustsale-engine`) | Rul worker (per-request) |
|---|---|---|
| Headless timer & payment polling (`setInterval` 3 s, session refresh) | Long-lived async process (`tokio`). Owns the payment polling loop and background session refresh even when no UI is open (`ARCHITECTURE.md` §3b rule 1). | Stateless per-request binary; cannot hold background timers or push unsolicited events. |
| Supabase HTTPS / TLS (`/auth/v1/*`, `/rest/v1/*`) | Already owns outbound TLS (`reqwest`) for NET-1 (#232) and channels, with host allowlist, no redirects, timeouts, and secret redaction. | Requires new TLS + JSON + refresh/retry machinery in Rul for low-frequency control-plane calls. |
| Hardware ID (`Util.hardwareId`) | `crates/rustsale-core/src/commands.rs:7307` (`get_hardware_id`, `HWID-XXXX-XXXX-XXXX-XXXX`) is already in Rust and moves into the engine (`ARCHITECTURE.md` §1) with byte-identical v3 parity. | Would need an extra cross-process hop or a Rul re-implementation of OS hardware hashing. |
| Token storage (`SecretStore`, #229) | Links `rustsale_core::secret_store` (`keyring` / `env` / `file`) directly; tokens stay inside the engine process. | Would require duplicating secret-store wiring without gaining background polling. |

Recommendation: **`rustsale-engine` sidecar**. One process owns hardware ID, Supabase auth/refresh,
subscription plans, device verification/revocation, VietQR/SePay payment creation, and payment status polling.
TSX becomes a thin viewer and command sender; headless/server deployments stay licensed with zero UI.

## 2. Token security and `SecretStore` (#229)

Today (`app/stores/license.ts:98, 213–247`), TSX stores raw `access_token` and `refresh_token` as JSON in
NSH `Storage` (`rustsale_license_session`).

Target design:

1. **Single `SecretStore` entry:** persist the session under `SecretName("license_session")`
   (`crates/rustsale-core/src/secret_store.rs`, valid `[a-z0-9_]{1,64}`):
   - Desktop (`keyring`, default): OS keyring service (`rustsale-v4` / configured service), account `license_session`.
   - Server with private volume (`file`): `<secrets_dir>/license_session.secret` (mode `0600`, atomic temp+rename).
   - Container (`env`): `RUSTSALE_SECRET_LICENSE_SESSION` (read-only).
   - Payload stored inside `SecretValue` (well below `MAX_SECRET_BYTES` = 64 KiB):
     `{ "access_token", "refresh_token", "expires_at", "user": { "id", "email" } }`.
2. **Hard NDJSON boundary:** raw `access_token`, `refresh_token`, and passwords **never** cross NDJSON replies,
   `{"event": ...}` lines, `Debug` output (`SecretValue(<redacted>)`), error strings, or logs. TSX receives
   only a redacted `LicenseSnapshot`.
3. **Refresh & `env` backend handling:**
   - Before calling `/rest/v1/*`, or when `/auth/v1/user` returns `401`, the engine refreshes via
     `POST /auth/v1/token?grant_type=refresh_token`.
   - On writable backends (`keyring`, `file`), rotated tokens are persisted back via `SecretStore::set`.
   - On read-only `env` (`SecretError::ReadOnly`), refreshed tokens are kept in engine RAM for the process
     lifetime with a non-secret warning log (never failing startup, never printing token values).
   - If refresh returns `401`/`403`, the engine clears `license_session` (ignoring `ReadOnly` on `env`), stops
     any active payment polling, and emits `license-changed` with `reason: "unauthenticated"`.
4. **Outbound HTTP guard inside the engine:** `https://` only, configured Supabase host only, redirects refused,
   per-call timeout (15 s), response body cap (1 MiB), secret redaction on every error/log path.
   (Only test builds under `#[cfg(test)]` / `test-support` allow an `http://127.0.0.1:<port>` base URL.)
5. **QR transport (§3a rule 1 & §3b rule 4):** payment replies and events carry structured metadata
   (`order_code`, `transfer_memo` = `RS SEVQR TKPRS <order_code>`, `amount`, `qr_code_url` pointing to
   `https://img.vietqr.io/...`) — never a base64 PNG over NDJSON.

## 3. NDJSON ops contract and events

Read vs side-effect grouping follows `ARCHITECTURE.md` §3b rule 5 so an agent or read-only client can check
license state without permission to sign in/out, revoke devices, or create payments.

| Op | Args | Reply (`ok`) | Kind (§3b rule 5) |
|---|---|---|---|
| `license.status` | `{ refresh?: boolean }` | `LicenseSnapshot`: `{ configured, verified, hardware, user, verification, devices, active_payment, polling }` | `read` |
| `license.plans` | `{}` | `{ plans: SubscriptionPlan[], fallback: boolean }` (Supabase `/rest/v1/subscription_plans`, fallback `DEFAULT_PLANS`) | `read` |
| `license.paymentStatus` | `{ order_code?: number }` | `{ transaction: PaymentTransaction \| null, polling: boolean }` (reads active tracked order or fetches one order once) | `read` |
| `license.signIn` | `{ email, password }` | `LicenseSnapshot` (`/auth/v1/token?grant_type=password` → `SecretStore::set` → verify device + list devices) | `side-effect` |
| `license.register` | `{ email, password }` | `{ ok: true }` (`/auth/v1/signup`; leaves current session untouched until sign-in, matching v3/TSX) | `side-effect` |
| `license.signOut` | `{}` | `LicenseSnapshot` (stops polling, best-effort `/auth/v1/logout`, `SecretStore::delete`, clears state) | `side-effect` |
| `license.revokeDevice` | `{ device_id }` | `LicenseSnapshot` (`DELETE /rest/v1/user_devices?id=eq.<id>` + re-verify + reload device list) | `side-effect` |
| `license.createPayment` | `{ plan_id }` | `{ transaction: PaymentTransaction, polling: true }` (`POST /rest/v1/payment_transactions` `provider: "sepay"` + starts 3 s polling loop) | `side-effect` |
| `license.stopPaymentPolling` | `{ cancel_order?: boolean }` | `{ stopped: true }` (bumps poll epoch, cancels timer task; clears `active_payment` when `cancel_order: true`) | `side-effect` |

Contract rules:

- **Async stdio multiplexing (#182 / Q4 of #232):** all network calls and the 3 s polling loop run on Tokio
  tasks; `ping` and short ops still reply in `< 50 ms` while license HTTP or polling runs.
- **Unconfigured dev builds:** when no valid Supabase URL + public anon key is configured, the engine makes
  **zero** network calls and reports `configured: false`, `verification: { allowed: false, reason: "unconfigured" }`.
- **Verification parity:** calls `POST /rest/v1/rpc/check_or_register_device`, falling back to
  `/rest/v1/subscriptions` + `/rest/v1/user_devices` (register / blocked / limit exceeded / expired) identically
  to `app/stores/license.ts:339–441`. A transient network/5xx error never locks out an already-verified session
  (`license.ts:487`).
- **Single-flight polling:** engine holds a monotonic `poll_epoch` and a cancellation handle. Starting a new
  payment or signing out cancels any previous loop immediately; a hard max duration (default 30 min / 600 ticks,
  overridable in tests) prevents unbounded background polling in headless mode.
- **Stable error codes** (TSX maps codes to Vietnamese copy; engine never returns raw secrets):
  `LICENSE_UNCONFIGURED`, `LICENSE_UNAUTHENTICATED`, `LICENSE_INVALID_CREDENTIALS`, `LICENSE_NETWORK_ERROR`,
  `LICENSE_DEVICE_NOT_FOUND`, `LICENSE_PAYMENT_FAILED`, `LICENSE_SECRET_STORE_ERROR`.

### Unsolicited engine events (kebab-case, #214 S1 — notifications only, snake_case payload keys)

- **`license-changed`**: emitted after startup verification, `signIn`, `signOut`, `revokeDevice`, token
  revocation, and payment completion renewal.
  ```json
  {"event":"license-changed","data":{"configured":true,"verified":true,"reason":"existing_device","user":{"id":"...","email":"..."},"plan_id":"pro","expires_at":"2026-12-31T00:00:00Z","max_devices":3,"current_devices":1}}
  ```
- **`license-payment-updated`**: emitted when a payment order is created, changes status (`pending` →
  `completed` | `failed` | `canceled`), or polling stops.
  ```json
  {"event":"license-payment-updated","data":{"order_code":123456789,"plan_id":"pro","status":"pending","polling":true,"qr_code_url":"https://img.vietqr.io/...","transfer_memo":"RS SEVQR TKPRS 123456789"}}
  ```

## 4. What TSX keeps and what is deleted at cut-over

**TSX keeps:**
- `app/components/LicenseModal.tsx` and `app/Shell.tsx` (UI rendering, tabs, modal gate driven by
  `LicenseSnapshot`, Vietnamese error copy mapped from engine error codes).
- `app/stores/licenseFormat.ts` (pure formatters: `formatLicenseDate`, `formatVnd`, `licenseInitials`,
  `transferMemoFor`).
- UI-only clipboard feedback timers (`copyLicenseHwid`, `copyPaymentMemo`, `copiedHwidTimer`,
  `copiedMemoTimer` — permitted by `ARCHITECTURE.md` §3b rule 1).
- Thin reactive store in `app/stores/license.ts` calling `routed()` (`app/stores/coreRoute.ts`) and updating
  signals on `license-changed` / `license-payment-updated`.

**Deleted in the cut-over PR (no TSX `fetch` fallback, matching Q3 of #232):**
- In `app/stores/license.ts`:
  - `supabaseFetch` and every `fetch(...)` call (`/auth/v1/*`, `/rest/v1/*`).
  - `readStoredSession`, `writeStoredSession`, `SESSION_KEY` (`rustsale_license_session`).
  - `getLicenseConfig`, `SUPABASE_URL_KEY`, `SUPABASE_ANON_KEY`, `VIETQR_BANK_ID_KEY`,
    `VIETQR_ACCOUNT_NO_KEY`, `VIETQR_ACCOUNT_NAME_KEY`.
  - `fetchCurrentSessionUser`, `verifyDeviceWithServer`, `verifyDeviceFallback`, `fetchUserDevices`.
  - `pollTimer`, `pollInFlight`, `pollEpoch`, `pollPaymentOnce`, `startPaymentPolling`, `setInterval`.
  - `import { Util } from "rustsale/native"` and `loadHardwareInfo` native call (HWID arrives in `LicenseSnapshot`).
- In `app/nsh.json` `capabilities.network.http`: remove `*.supabase.co` (`img.vietqr.io` `GET` stays for
  `<Image>` rendering unless QR images move to local rendering later).
- In `app/UiLicenseModal.test.tsx`: replace `options.network` HTTP stubs, `Storage` `rustsale_license_session`,
  and `Host.start`/`Util.hardwareId` with engine op/event mocks.
- In `docs/v4/ARCHITECTURE.md` §3b Known gaps: close both `#230` rows (rule 1 and rule 3).

Done-when grep checks:
- `grep -rn "fetch(" app/stores/license.ts` → 0 matches (combined with #232, 0 business-data `fetch(` in `app/stores`).
- `grep -rn "setInterval" app/stores/license.ts` → 0 matches.
- `grep -rn "rustsale_license_session" app/` → 0 matches except the single one-time startup `Storage.removeItem("rustsale_license_session")` scrub (locked Q4).

## 5. Order of work and testing plan (GitHub Actions only)

1. **Blocker:** engine crate skeleton + async stdio transport (#182, PR #281 / #292).
2. **Engine implementation PR:** license service + `SecretStore` session persistence + token refresh + payment
   poller + NDJSON ops/events. All Rust builds/tests run **on GitHub Actions only** (`nsh-v4-core.yml` /
   `heavy-check.yml`, rule of 11/12) using a local `127.0.0.1` mock HTTP server (`#[cfg(test)]` / `test-support`):
   - **Auth & SecretStore:** `license.signIn` stores `license_session` in `FileSecretStore` (`0600`);
     `license.status` returns redacted snapshot; assert `access_token`, `refresh_token`, and password never
     appear in NDJSON replies, events, error strings, or logs.
   - **Token refresh & backends:** mock `/auth/v1/user` returning `401` once → refreshes via
     `/auth/v1/token?grant_type=refresh_token` → retries and persists updated tokens on `FileSecretStore`;
     repeat on read-only `EnvSecretStore` (in-memory refresh succeeds, no crash on `ReadOnly`); revoked refresh
     clears secret and emits `license-changed` (`unauthenticated`).
   - **Verification parity:** RPC `/rest/v1/rpc/check_or_register_device` happy path; RPC error fallback to
     `/rest/v1/subscriptions` + `/rest/v1/user_devices` (`device_registered`, `existing_device`,
     `subscription_expired`, `device_limit_exceeded`, `device_blocked`); transient `500` preserves already
     verified state.
   - **Plans & unconfigured:** `/rest/v1/subscription_plans` success vs offline `DEFAULT_PLANS` (`fallback: true`);
     unconfigured mode asserts 0 HTTP requests received by mock server.
   - **Payment polling & concurrency:** `license.createPayment` with short test poll interval (e.g. 20 ms) →
     `pending` → `completed` emits `license-payment-updated`, refreshes verification, emits `license-changed`,
     and stops; test `failed`/`canceled`, `license.stopPaymentPolling`, second `createPayment` cancelling old
     epoch, and `ping` latency `< 50 ms` while polling is active.
   - **Security negative cases:** `302` redirect refused, non-HTTPS URL rejected by production validator,
     oversize (> 1 MiB) response rejected.
3. **TSX cut-over PR:** switch `app/stores/license.ts` to `routed()` + engine events, delete §4 code and
   `*.supabase.co` capability, update `UiLicenseModal.test.tsx`, verify via `nsh-v4-app-no-rust.yml`
   (`check-capabilities.ts`, `check-env-reads.ts`, `nsh check`, `nsh test --target tui`).

## 6. Locked decisions (13/12)

Approved by Tech Lead (Nakroth, 13/12/2026, PR #300 `#issuecomment-7663379478`):

- **Q1 (Supabase config delivery) — Locked (Yes):** Deliver validated `RUSTSALE_SUPABASE_URL` +
  `RUSTSALE_SUPABASE_ANON_KEY` to `rustsale-engine` via build-time config / env with the same fail-closed
  public-key guard (`sb_secret_` and non-`anon` JWT rejected); drop TSX `Storage` config overrides.
- **Q2 (VietQR bank config) — Locked (Yes):** Keep `DEFAULT_VIETQR_*` defaults plus optional
  `RUSTSALE_VIETQR_*` env overrides inside the engine; remove the three `rustsale_vietqr_*` `Storage` keys
  from TSX.
- **Q3 (Headless periodic re-verification) — Locked (Yes):** Run a 6-hour background re-check in the engine
  when `configured && signed_in`, keeping transient-error grace so brief network/server outages never lock
  out a running headless instance.
- **Q4 (Legacy TSX `Storage` scrub) — Locked (Yes):** Call `Storage.removeItem("rustsale_license_session")`
  once on TSX startup after cut-over without migrating plaintext tokens across the boundary.

## 7. Not verified

No code was compiled or run for this design doc PR (engine implementation is tracked in the follow-up code PR
stacked on PR #292). Line numbers reference `v4/main` (`8890e67`) and may shift. Exact engine crate module
paths and CLI startup flag wiring (`--secret-store`, Supabase config) align with `crates/rustsale-engine`
(PR #292).

## 8. App cut-over (done in `feat/rsv4-230-232-cutover`)

`app/stores/license.ts` is now a thin facade: `createLicenseEngineStore` (`licenseEngine.ts`) wired to
`callEngine` / `onEngineEvent` (`app/stores/engineOps.ts`). It keeps the names `Shell.tsx` and `LicenseModal.tsx`
import. Removed from the TSX bundle: `fetch`, `setInterval` (polling is the engine's), `Util.hardwareId`,
`Util.supabaseConfig`, the stored session, and the `*.supabase.co` network grant. `copyLicenseHwid` and
`copyPaymentMemo` use NSH `Clipboard` (2 s "copied" flash is the only timer left). The legacy
`rustsale_license_session` key is scrubbed once at startup (Q4). `app/UiLicenseModal.test.tsx` now drives the real
`LicenseModal` on `app/harness/LicenseHarness.tsx` with a fake engine. `scripts/v4/build-config` and the
`buildConfig.generated.ts` CI step are no longer read by the app; removing that pipeline is a separate follow-up.
