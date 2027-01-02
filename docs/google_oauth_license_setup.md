# Google (Gmail) OAuth Setup for RSale License Sign-In

RSale supports signing in with a Google (Gmail) account in `rsale-license-worker` using **OAuth 2.0 Authorization Code + PKCE S256** via Supabase GoTrue and an ephemeral loopback callback listener (`http://127.0.0.1:<port>/callback`).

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

## 4. How the Pure-Rul PKCE Flow Works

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
5. The worker's main `poll()` loop watches both `stdin` and the loopback listener concurrently, so `ping`, `license.status`, `license.cancelGoogleSignIn`, and payment polling remain non-blocking.
   - Requests to paths other than `/callback` (e.g. `/favicon.ico`) receive `404 Not Found` (`Cache-Control: no-store`) without closing the listener.
   - On `/callback?code=...`, the listener closes immediately (single-use), exchanges `{ "auth_code": "...", "code_verifier": "..." }` via `POST {SUPABASE_URL}/auth/v1/token?grant_type=pkce`, zeroizes `auth_code` and `code_verifier`, stores the session in `secret_vault` (`0600`), runs `check_or_register_device` + `user_devices`, returns a UTF-8 HTML page (`Cache-Control: no-store`, `X-Content-Type-Options: nosniff`), and emits both `license-changed` and `license-google-auth` (`{"status": "completed"}`).

### Worker Events & Cancellation

- **Cancel in-flight flow:** call `license.cancelGoogleSignIn` → closes listener, zeroizes `code_verifier`, emits `{"event": "license-google-auth", "data": {"status": "canceled"}}`, and replies `{"canceled": true}` (or `{"canceled": false}` when idle).
- **Automatic cleanup:** `license.signIn`, `license.signOut`, and worker shutdown automatically close any open loopback listener and zeroize `code_verifier`.
- **Error / timeout events (`license-google-auth`):**
  - `{"status": "error", "code": "LICENSE_OAUTH_DENIED"}` — user denied consent or provider returned `error` (raw `error_description` is never echoed).
  - `{"status": "error", "code": "LICENSE_OAUTH_INVALID_CALLBACK"}` — `/callback` arrived without a `code`.
  - `{"status": "error", "code": "LICENSE_OAUTH_EXCHANGE_FAILED"}` — PKCE token exchange failed or returned an incomplete session.
  - `{"status": "timeout", "code": "LICENSE_OAUTH_TIMEOUT"}` — attempt expired before callback arrived.

---

## 5. Local / Headless Testing

Set `RSALE_OAUTH_NO_BROWSER=1` when running automated tests or on headless servers so `rsale-license-worker` skips `xdg-open` and lets the caller or UI open `auth_url` directly:

```bash
bun test rul-core/license/tests/license_worker.e2e.test.ts
```
