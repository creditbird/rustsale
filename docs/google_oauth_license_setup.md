# Google (Gmail) OAuth Setup for RSale Sign-In

RSale authenticates official builds exclusively with a **Google (Gmail) account** in `rsale-license-worker` using **OAuth 2.0 Authorization Code + PKCE S256** via Supabase GoTrue and an ephemeral loopback callback listener (`http://127.0.0.1:<port>/callback`).

> [!IMPORTANT]
> No Google Client Secret is embedded in the RSale desktop binary. Google OAuth credentials stay server-side in your Supabase project, while RSale uses the public Supabase URL + anon/publishable key and a per-attempt CSPRNG PKCE `code_verifier`.

---

## 1. Create a Google Cloud Console OAuth 2.0 Client

1. Open [Google Cloud Console](https://console.cloud.google.com/) and select or create your project.
2. Go to **APIs & Services → OAuth consent screen**:
   - Choose **External** (or **Internal** for Google Workspace-only deployments).
   - Fill in app name (`RSale`), support email (e.g. `support@example.com`), and authorized domain (e.g. `example.com`).
   - Add scopes: `openid`, `.../auth/userinfo.email`, `.../auth/userinfo.profile`.
3. Go to **APIs & Services → Credentials → Create Credentials → OAuth client ID**:
   - Application type: **Web application** (Supabase exchanges the Google authorization code on the server).
   - Name: `RSale Supabase Auth`.
   - **Authorized JavaScript origins**: `https://your-app.example.com` (optional if web is also used).
   - **Authorized redirect URIs**: add your Supabase callback URL:
     ```text
     https://<supabase-project-ref>.supabase.co/auth/v1/callback
     ```
     (Or, when using a custom Supabase domain, `https://auth.example.com/auth/v1/callback`.)
4. Save and copy the generated **Client ID** and **Client Secret**.

---

## 2. Enable the Google Provider in Supabase Dashboard

1. Open your project in **Supabase Dashboard → Authentication → Providers → Google**.
2. Toggle **Enable Sign in with Google** to **ON**.
3. Paste the **Client ID** and **Client Secret** from Google Cloud Console.
4. Click **Save**.

---

## 3. Allow Loopback Redirect URLs in Supabase

Because `rsale-license-worker` binds an OS-assigned ephemeral loopback port (`127.0.0.1:0`) for each sign-in attempt, Supabase must allow loopback redirects:

1. Go to **Supabase Dashboard → Authentication → URL Configuration → Redirect URLs**.
2. Add the wildcard loopback pattern:
   ```text
   http://127.0.0.1:*/*
   ```
   *(If you prefer a narrower path allowlist, `http://127.0.0.1:*/callback` is also accepted by Supabase wildcard matching; `http://127.0.0.1:*/*` matches all loopback callback paths.)*
3. Click **Save**.

> [!NOTE]
> Never add `0.0.0.0` or non-loopback `http://` URLs. `rsale-license-worker` binds strictly to `127.0.0.1` and enforces HTTPS (`SSL_VERIFY_PEER`) for all non-loopback Supabase endpoints.

---

## 4. Supabase `public.user_profiles` Table

Apply `docs/supabase_schema.sql` (or the versioned Supabase migrations, including `supabase/migrations/20270102000002_drop_membership_and_billing.sql`) to keep a read-only user directory in `public.user_profiles`:

- **Columns:** `id` (`UUID PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE`), `email`, `full_name`, `avatar_url`, `provider`, `created_at`, `last_sign_in_at`, `updated_at`.
- **Automatic sync:** Trigger `trigger_sync_google_user_profile` (`AFTER INSERT OR UPDATE OF last_sign_in_at, email, raw_user_meta_data ON auth.users`) calls `public.handle_google_user_profile()` (`SECURITY DEFINER`, `SET search_path = ''`, revoked from `PUBLIC`, `anon`, and `authenticated`) to upsert Google account metadata into `public.user_profiles`.
- **Strict RLS:** `ROW LEVEL SECURITY` is enabled on `public.user_profiles`; `authenticated` users receive `SELECT` only via policy `"Users view own profile"` (`auth.uid() = id`), with no client `INSERT`, `UPDATE`, or `DELETE` grants.

---

## 5. Pure-Rul Google-Only Auth Ops & PKCE Flow

`rsale-license-worker` exposes 5 Google-only auth operations over stdio NDJSON:

| Op | Purpose |
|---|---|
| `license.status` | Returns the cached Google sign-in state (or bypasses the gate when compiled without Supabase config). |
| `license.refresh` | Validates the stored session against `GET {SUPABASE_URL}/auth/v1/user` (refreshing the access token when needed). Preserves access during transient network errors within the offline grace window; revokes and clears the local session on HTTP `401` / `403`. |
| `license.signInWithGoogle` | Starts an OAuth 2.0 PKCE S256 sign-in attempt on an ephemeral loopback port (`127.0.0.1:0`). |
| `license.cancelGoogleSignIn` | Cancels an in-flight Google sign-in attempt, closes the loopback listener, and zeroizes `code_verifier`. |
| `license.signOut` | Clears the local session from `secret_vault`, closes any open loopback listener, and zeroizes `code_verifier`. |

### PKCE Sign-In Sequence

1. The UI sends NDJSON op `license.signInWithGoogle` (optional `{ "timeout_ms": 180000 }`, clamped to `500..300000` ms).
   - Fails closed with `-230 LICENSE_UNCONFIGURED` if Supabase is not configured.
   - Any previous pending loopback listener is closed and its `code_verifier` zeroized before starting a new attempt.
2. `rsale-license-worker` generates 32 random bytes (`getrandom`) → 43-char unpadded Base64URL `code_verifier`, computes `code_challenge = BASE64URL_NOPAD(SHA256(code_verifier))`, and binds a non-blocking `SOCK_CLOEXEC` socket on `127.0.0.1:0`.
3. It builds the authorize URL with lowercase `code_challenge_method=s256` (Supabase GoTrue requirement):
   ```text
   {SUPABASE_URL}/auth/v1/authorize?provider=google&redirect_to=http%3A%2F%2F127.0.0.1%3A<port>%2Fcallback&code_challenge=<challenge>&code_challenge_method=s256
   ```
4. It opens the default browser via detached double-fork `xdg-open` (skipped when `RSALE_OAUTH_NO_BROWSER=1` for headless/E2E runs) and immediately replies:
   ```json
   {"id": 1, "ok": {"pending": true, "auth_url": "...", "redirect_to": "http://127.0.0.1:<port>/callback", "expires_in_ms": 180000}}
   ```
5. The worker's main `poll()` loop watches both `stdin` and the loopback listener concurrently, so `ping`, `license.status`, `license.refresh`, and `license.cancelGoogleSignIn` remain non-blocking.
   - Requests to paths other than `/callback` (e.g. `/favicon.ico`) receive `404 Not Found` (`Cache-Control: no-store`) without closing the listener.
   - On `/callback?code=...`, the listener closes immediately (single-use), exchanges `{ "auth_code": "...", "code_verifier": "..." }` via `POST {SUPABASE_URL}/auth/v1/token?grant_type=pkce`, zeroizes `auth_code` and `code_verifier`, checks `user.banned_until`, stores the session in `secret_vault` (`0600`), returns a UTF-8 HTML page (`Cache-Control: no-store`, `X-Content-Type-Options: nosniff`), and emits both `license-changed` and `license-google-auth` (`{"status": "completed"}`). Subsequent `license.refresh` calls validate the session against `GET {SUPABASE_URL}/auth/v1/user`.

### Worker Events & Cancellation

- **Cancel in-flight flow:** call `license.cancelGoogleSignIn` → closes listener, zeroizes `code_verifier`, emits `{"event": "license-google-auth", "data": {"status": "canceled"}}`, and replies `{"canceled": true}` (or `{"canceled": false}` when idle).
- **Automatic cleanup:** `license.signOut` and worker shutdown automatically close any open loopback listener and zeroize `code_verifier`.
- **Error / timeout events (`license-google-auth`):**
  - `{"status": "error", "code": "LICENSE_OAUTH_DENIED"}` — user denied consent or provider returned `error` (raw `error_description` is never echoed).
  - `{"status": "error", "code": "LICENSE_OAUTH_INVALID_CALLBACK"}` — `/callback` arrived without a `code`.
  - `{"status": "error", "code": "LICENSE_OAUTH_EXCHANGE_FAILED"}` — PKCE token exchange failed or returned an incomplete session.
  - `{"status": "timeout", "code": "LICENSE_OAUTH_TIMEOUT"}` — attempt expired before callback arrived.

---

## 6. Local / Headless Testing

Set `RSALE_OAUTH_NO_BROWSER=1` when running automated tests or on headless servers so `rsale-license-worker` skips `xdg-open` and lets the caller or UI open `auth_url` directly:

```bash
bun test rul-core/license/tests/license_worker.e2e.test.ts
```
