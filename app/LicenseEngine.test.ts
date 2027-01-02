// RS #738: pure-TSX tests for the Google-only `rsale-license-worker` account adapter (`app/stores/licenseEngine.ts`).
// Runs in the Rust-free `app TSX tests (no Rust)` job (`nsh test`, zero native imports, zero network).
import { expect, test } from "nsh/test";
import { WorkerError } from "./worker/errors";
import {
  LEGACY_LICENSE_SESSION_KEY,
  LICENSE_ENGINE_EFFECT_OPS,
  LICENSE_ENGINE_OPS,
  LICENSE_ENGINE_READ_OPS,
  LICENSE_ERROR_CODES,
  LICENSE_ERROR_MESSAGES,
  LICENSE_EVENTS,
  createLicenseEngineClient,
  createLicenseEngineStore,
  extractLicenseErrorCode,
  formatLicenseEngineError,
  sanitizeGoogleAuthUrl,
  scrubLegacyLicenseSession,
  type EngineCaller,
  type EngineEventHandler,
  type LicenseErrorCode,
  type LicenseSnapshot,
  type LicenseStorage,
} from "./stores/licenseEngine";

interface RecordedCall {
  op: string;
  args: Record<string, unknown> | undefined;
}

function makeSnapshot(overrides: Partial<LicenseSnapshot> = {}): LicenseSnapshot {
  return {
    configured: true,
    authenticated: false,
    verified: false,
    user: null,
    verification: { allowed: false, reason: "unauthenticated" },
    ...overrides,
  };
}

function makeFakeStorage(initial: Record<string, string> = {}) {
  const data = new Map<string, string>(Object.entries(initial));
  const removed: string[] = [];
  const written: { key: string; value: string }[] = [];
  const storage: LicenseStorage & {
    getItem(key: string): Promise<string | null>;
    setItem(key: string, value: string): Promise<void>;
  } = {
    async getItem(key: string) {
      return data.get(key) ?? null;
    },
    async setItem(key: string, value: string) {
      written.push({ key, value });
      data.set(key, value);
    },
    async removeItem(key: string) {
      removed.push(key);
      data.delete(key);
    },
  };
  return { data, removed, written, storage };
}

function createRig(
  handler: (op: string, args: Record<string, unknown> | undefined) => unknown,
  initialStorage: Record<string, string> = {},
) {
  const calls: RecordedCall[] = [];
  const listeners = new Set<EngineEventHandler>();
  const fakeStorage = makeFakeStorage(initialStorage);

  const call: EngineCaller = async (op, args) => {
    calls.push({ op, args });
    return handler(op, args);
  };

  const subscribe = (fn: EngineEventHandler) => {
    listeners.add(fn);
    return () => {
      listeners.delete(fn);
    };
  };

  const emit = (name: string, data: unknown) => {
    for (const fn of [...listeners]) fn(name, data);
  };

  const store = createLicenseEngineStore({
    call,
    subscribe,
    storage: fakeStorage.storage,
  });

  return { store, calls, emit, listeners, fakeStorage };
}

// ---- 1. 6-op wire contract & 2 events ----

test("exposes exactly 6 license.* ops and 2 events matching the Google-only account & workspace contract", async () => {
  expect(LICENSE_ENGINE_READ_OPS).toEqual(["license.status"]);
  expect(LICENSE_ENGINE_EFFECT_OPS).toEqual([
    "license.refresh",
    "license.signInWithGoogle",
    "license.cancelGoogleSignIn",
    "license.signOut",
    "license.prepareUserWorkspace",
  ]);
  expect(LICENSE_ENGINE_OPS).toHaveLength(6);
  expect(LICENSE_EVENTS).toEqual({
    CHANGED: "license-changed",
    GOOGLE_AUTH: "license-google-auth",
  });

  const userId = "11111111-2222-4333-8444-555555555555";
  const calls: RecordedCall[] = [];
  const client = createLicenseEngineClient(async (op, args) => {
    calls.push({ op, args });
    switch (op) {
      case "license.status":
      case "license.refresh":
      case "license.signOut":
        return makeSnapshot({
          authenticated: op !== "license.signOut",
          verified: op !== "license.signOut",
          user: op === "license.signOut" ? null : { id: userId, email: "demo@rsale.test" },
          verification:
            op === "license.signOut"
              ? { allowed: false, reason: "unauthenticated" }
              : { allowed: true, reason: "authenticated" },
        });
      case "license.signInWithGoogle":
        return {
          pending: true,
          auth_url: "https://auth.rsale.test/auth/v1/authorize?provider=google",
          redirect_to: "http://127.0.0.1:43123/callback",
          expires_in_ms: 180000,
        };
      case "license.cancelGoogleSignIn":
        return { canceled: true };
      case "license.prepareUserWorkspace":
        return {
          user_id: userId,
          data_dir: `/tmp/rsale-base/users/${userId}`,
          migrated: true,
        };
      default:
        throw new Error(`unexpected op: ${op}`);
    }
  });

  await client.status();
  await client.refresh();
  await client.signInWithGoogle();
  await client.cancelGoogleSignIn();
  await client.signOut();
  const ws = await client.prepareUserWorkspace(userId);
  expect(ws).toEqual({
    user_id: userId,
    data_dir: `/tmp/rsale-base/users/${userId}`,
    migrated: true,
  });

  // Invalid user_id is rejected before calling the worker.
  await expect(client.prepareUserWorkspace("../escape")).rejects.toThrow("INVALID_REQUEST");

  expect(calls).toEqual([
    { op: "license.status", args: {} },
    { op: "license.refresh", args: {} },
    { op: "license.signInWithGoogle", args: {} },
    { op: "license.cancelGoogleSignIn", args: {} },
    { op: "license.signOut", args: {} },
    { op: "license.prepareUserWorkspace", args: { user_id: userId } },
  ]);
});

test("sanitizeSnapshot supports authenticated, verified, and legacy shell mock shapes", async () => {
  const client = createLicenseEngineClient(async (op) => {
    if (op === "license.status") {
      // Legacy mock with `verified: true`, `existing_device`, and no `authenticated` field.
      return {
        configured: true,
        verified: true,
        user: { id: "u-legacy", email: "legacy@rsale.test", access_token: "strip-me" },
        verification: { allowed: true, reason: "existing_device" },
      };
    }
    if (op === "license.refresh") {
      // New contract with `authenticated: true` only.
      return {
        configured: true,
        authenticated: true,
        user: { id: "u-new", email: "new@rsale.test" },
        verification: { allowed: true, reason: "offline_grace" },
      };
    }
    throw new Error(`unexpected op: ${op}`);
  });

  const legacy = await client.status();
  expect(legacy).toEqual({
    configured: true,
    authenticated: true,
    verified: true,
    user: { id: "u-legacy", email: "legacy@rsale.test" },
    verification: { allowed: true, reason: "authenticated" },
  });
  expect(JSON.stringify(legacy)).not.toContain("strip-me");

  const next = await client.refresh();
  expect(next).toEqual({
    configured: true,
    authenticated: true,
    verified: true,
    user: { id: "u-new", email: "new@rsale.test" },
    verification: { allowed: true, reason: "offline_grace" },
  });
});

// ---- 2. Q4 legacy storage scrub & zero token persistence ----

test("Q4 scrub deletes legacy rustsale_license_session once on activate without touching other keys or storing tokens", async () => {
  const legacySession = JSON.stringify({
    access_token: "legacy-plain-access-token",
    refresh_token: "legacy-plain-refresh-token",
    user: { id: "user-1", email: "old@rsale.test" },
  });

  const rig = createRig(
    (op) => {
      if (op === "license.refresh") {
        // Even if a buggy caller/mock attached extra token fields, TSX must never store or expose them.
        return {
          ...makeSnapshot({
            authenticated: true,
            verified: true,
            user: { id: "user-1", email: "demo@rsale.test" },
            verification: { allowed: true, reason: "authenticated" },
          }),
          access_token: "must-not-be-stored",
          refresh_token: "must-not-be-stored-either",
        };
      }
      if (op === "license.signOut") return makeSnapshot();
      return makeSnapshot();
    },
    {
      [LEGACY_LICENSE_SESSION_KEY]: legacySession,
      theme: "dark",
    },
  );

  await rig.store.activate();
  await rig.store.activate(); // idempotent: scrub runs only once

  expect(rig.fakeStorage.removed).toEqual(["rustsale_license_session"]);
  expect(rig.fakeStorage.data.has("rustsale_license_session")).toBe(false);
  expect(rig.fakeStorage.data.get("theme")).toBe("dark");
  expect(rig.listeners.size).toBe(1);

  await rig.store.refreshVerification();
  await rig.store.signOut();

  // Zero tokens ever written to TSX Storage across the entire auth lifecycle.
  expect(rig.fakeStorage.written).toEqual([]);
  expect(rig.fakeStorage.data.has("rustsale_license_session")).toBe(false);
  expect(JSON.stringify(rig.store.user())).not.toContain("must-not-be-stored");
});

test("scrubLegacyLicenseSession tolerates storage failures without throwing", async () => {
  const failingStorage: LicenseStorage = {
    async removeItem() {
      throw new Error("storage unavailable");
    },
  };
  expect(await scrubLegacyLicenseSession(failingStorage)).toBe(false);
});

test("scrubLegacyLicenseSession reports false when removeItem returns false", async () => {
  const refusing: LicenseStorage = {
    async removeItem() {
      return false;
    },
  };
  expect(await scrubLegacyLicenseSession(refusing)).toBe(false);
});

test("a failed scrub is retried on the next activate() and stops once it succeeds", async () => {
  const outcomes: boolean[] = [false, true];
  let attempts = 0;
  const flaky: LicenseStorage = {
    async removeItem() {
      attempts += 1;
      return outcomes.shift() ?? true;
    },
  };
  const store = createLicenseEngineStore({
    call: async () => makeSnapshot(),
    storage: flaky,
  });
  await store.activate();
  expect(attempts).toBe(1);
  await store.activate(); // first scrub failed: retried
  expect(attempts).toBe(2);
  await store.activate(); // second scrub succeeded: not retried again
  expect(attempts).toBe(2);
});

// ---- 3. Startup gate & unconfigured mode ----

test("unconfigured local self-build runs Q4 scrub + Fast license.status with zero network ops", async () => {
  const rig = createRig(
    (op) => {
      if (op === "license.status") {
        return makeSnapshot({
          configured: false,
          authenticated: false,
          verified: false,
          verification: { allowed: false, reason: "unconfigured" },
        });
      }
      throw new Error(`unexpected op ${op}`);
    },
    { [LEGACY_LICENSE_SESSION_KEY]: '{"access_token":"stale"}' },
  );

  await rig.store.runStartupGate();

  expect(rig.calls).toEqual([{ op: "license.status", args: {} }]);
  expect(rig.fakeStorage.data.has(LEGACY_LICENSE_SESSION_KEY)).toBe(false);
  expect(rig.store.configured()).toBe(false);
  expect(rig.store.modalOpen()).toBe(false);
  expect(rig.store.preventClose()).toBe(false);
});

test("configured unauthenticated startup gate runs only status + refresh (no plans) and locks modal", async () => {
  const rig = createRig((op) => {
    if (op === "license.status") return makeSnapshot({ configured: true });
    if (op === "license.refresh") return makeSnapshot({ configured: true });
    throw new Error(`unexpected op ${op}`);
  });

  await rig.store.runStartupGate();

  expect(rig.calls.map((c) => c.op)).toEqual(["license.status", "license.refresh"]);
  expect(rig.store.modalOpen()).toBe(true);
  expect(rig.store.preventClose()).toBe(true);

  // closeModal is blocked while preventClose is true.
  rig.store.closeModal();
  expect(rig.store.modalOpen()).toBe(true);
});

test("openModal runs refresh only (no plans) and closeModal sends zero payment ops", async () => {
  const rig = createRig((op) => {
    if (op === "license.refresh") {
      return makeSnapshot({
        configured: true,
        authenticated: true,
        verified: true,
        user: { id: "user-1", email: "demo@rsale.test" },
        verification: { allowed: true, reason: "authenticated" },
      });
    }
    throw new Error(`unexpected op ${op}`);
  });

  rig.store.openModal();
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(rig.calls.map((c) => c.op)).toEqual(["license.refresh"]);
  expect(rig.store.modalOpen()).toBe(true);
  expect(rig.store.preventClose()).toBe(false);

  rig.store.closeModal();
  await Promise.resolve();
  expect(rig.store.modalOpen()).toBe(false);
  expect(rig.calls.map((c) => c.op)).toEqual(["license.refresh"]);
});

// ---- 4. Unsolicited `license-changed` event synchronization ----

test("license-changed event updates reactive state for authenticated, offline_grace, transient error grace, and revocation", async () => {
  const rig = createRig(() => makeSnapshot());
  await rig.store.activate();

  // 1. Sign-in / background refresh succeeds.
  rig.emit(LICENSE_EVENTS.CHANGED, {
    configured: true,
    authenticated: true,
    verified: true,
    reason: "authenticated",
    user: { id: "user-1", email: "demo@rsale.test", access_token: "must-strip" },
  });

  expect(rig.store.configured()).toBe(true);
  expect(rig.store.verified()).toBe(true);
  expect(rig.store.preventClose()).toBe(false);
  expect(rig.store.user()).toEqual({ id: "user-1", email: "demo@rsale.test" });
  expect(rig.store.verification()).toEqual({ allowed: true, reason: "authenticated" });

  // 2. Offline grace keeps session allowed while surfacing reason === "offline_grace".
  rig.emit(LICENSE_EVENTS.CHANGED, {
    configured: true,
    authenticated: true,
    verified: true,
    reason: "offline_grace",
    user: { id: "user-1", email: "demo@rsale.test" },
  });
  expect(rig.store.verified()).toBe(true);
  expect(rig.store.preventClose()).toBe(false);
  expect(rig.store.verification()).toEqual({ allowed: true, reason: "offline_grace" });

  // 3. Transient error while already verified must NOT lock out the session (Q3 grace).
  rig.emit(LICENSE_EVENTS.CHANGED, {
    configured: true,
    authenticated: false,
    verified: false,
    reason: "error",
    user: { id: "user-1", email: "demo@rsale.test" },
  });
  expect(rig.store.verified()).toBe(true);
  expect(rig.store.preventClose()).toBe(false);

  // 4. Refresh token revoked in background -> clears user and locks gate.
  rig.emit(LICENSE_EVENTS.CHANGED, {
    configured: true,
    authenticated: false,
    verified: false,
    reason: "unauthenticated",
    user: null,
  });
  expect(rig.store.user()).toBeNull();
  expect(rig.store.verified()).toBe(false);
  expect(rig.store.preventClose()).toBe(true);

  // 5. Removed/unknown events and malformed payloads are ignored safely; dispose stops delivery.
  expect(rig.store.handleEngineEvent("license-payment-updated", {})).toBe(false);
  expect(rig.store.handleEngineEvent("unknown-event", {})).toBe(false);
  expect(rig.store.handleEngineEvent(LICENSE_EVENTS.CHANGED, "not-an-object")).toBe(true);
  rig.store.dispose();
  expect(rig.listeners.size).toBe(0);
  rig.emit(LICENSE_EVENTS.CHANGED, {
    configured: true,
    authenticated: true,
    verified: true,
    reason: "authenticated",
    user: { id: "user-2", email: "after-dispose@rsale.test" },
  });
  expect(rig.store.user()).toBeNull();
});

// ---- 5. Error code mapping & zero token leakage in UI errors ----

test("maps every stable engine error code to static Vietnamese account copy", () => {
  const cases: [unknown, LicenseErrorCode][] = [
    [{ code: LICENSE_ERROR_CODES.UNCONFIGURED }, "LICENSE_UNCONFIGURED"],
    [{ code: LICENSE_ERROR_CODES.UNAUTHENTICATED }, "LICENSE_UNAUTHENTICATED"],
    [{ code: LICENSE_ERROR_CODES.NETWORK_ERROR }, "LICENSE_NETWORK_ERROR"],
    [{ code: LICENSE_ERROR_CODES.SECRET_STORE_ERROR }, "LICENSE_SECRET_STORE_ERROR"],
    ["LICENSE_OAUTH_DENIED", "LICENSE_OAUTH_DENIED"],
    ["LICENSE_OAUTH_TIMEOUT", "LICENSE_OAUTH_TIMEOUT"],
    ["LICENSE_OAUTH_EXCHANGE_FAILED", "LICENSE_OAUTH_EXCHANGE_FAILED"],
    ["LICENSE_OAUTH_INVALID_CALLBACK", "LICENSE_OAUTH_INVALID_CALLBACK"],
    [{ code: LICENSE_ERROR_CODES.BUSY }, "ENGINE_BUSY"],
    [{ code: LICENSE_ERROR_CODES.INVALID_REQUEST }, "INVALID_REQUEST"],
    [{ code: LICENSE_ERROR_CODES.UNSUPPORTED_OP }, "UNSUPPORTED_OP"],
    [{ code: LICENSE_ERROR_CODES.INTERNAL }, "ENGINE_INTERNAL"],
    [{ err: { code: -233, message: "LICENSE_NETWORK_ERROR" } }, "LICENSE_NETWORK_ERROR"],
    [{ code: "ENGINE_NOT_RUNNING", message: "engine is starting" }, "ENGINE_NOT_RUNNING"],
    [{ code: "ENGINE_DEAD", message: "engine exited 75" }, "ENGINE_DEAD"],
    // Transport `WorkerError` codes from EngineClient (class instances and plain records).
    [new WorkerError("WORKER_DEAD", "engine is dead", false), "ENGINE_DEAD"],
    [new WorkerError("WORKER_CLOSED", "the engine was stopped", true), "ENGINE_STOPPED"],
    [new WorkerError("WORKER_EXITED", "engine is stopped", true), "ENGINE_NOT_RUNNING"],
    [new WorkerError("TIMEOUT", "no reply", true), "ENGINE_NOT_RUNNING"],
    [new WorkerError("STDIN_FULL", "stdin quota full", false), "ENGINE_NOT_RUNNING"],
    [{ code: "WORKER_DEAD", message: "engine is dead" }, "ENGINE_DEAD"],
  ];

  for (const [input, expected] of cases) {
    expect(extractLicenseErrorCode(input)).toBe(expected);
    const msg = formatLicenseEngineError(input, "fallback");
    expect(msg).toBe(LICENSE_ERROR_MESSAGES[expected]);
    expect(msg.toLowerCase()).not.toContain("bản quyền");
  }
});

test("UI errors never leak access_token, refresh_token, JWTs, or API keys", async () => {
  const secretAccess = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.accessPayloadSecret.sig123";
  const secretRefresh = "rt_super_secret_refresh_token_99999";
  const secretApiKey = "sb_secret_never_leak_this_key";

  const leakyMessage =
    `HTTP 401 Authorization: Bearer ${secretAccess} refresh_token=${secretRefresh} ` +
    `apikey=${secretApiKey}`;

  const assertNoSecrets = (uiText: string | null) => {
    expect(uiText).not.toBeNull();
    const s = uiText ?? "";
    expect(s.length).toBeGreaterThan(0);
    for (const needle of [
      secretAccess,
      secretRefresh,
      secretApiKey,
      "Bearer",
      "eyJhbGci",
      "access_token",
      "refresh_token",
    ]) {
      expect(s).not.toContain(needle);
    }
  };

  assertNoSecrets(
    formatLicenseEngineError(
      Object.assign(new Error(`LICENSE_UNAUTHENTICATED: ${leakyMessage}`), { code: -231 }),
      "Đăng nhập thất bại.",
    ),
  );
  assertNoSecrets(formatLicenseEngineError(new Error(leakyMessage), "Không thể kiểm tra tài khoản."));
  assertNoSecrets(formatLicenseEngineError(leakyMessage, "Không thể kiểm tra tài khoản."));

  const rig = createRig((op) => {
    if (op === "license.refresh") {
      throw Object.assign(new Error(leakyMessage), { code: LICENSE_ERROR_CODES.NETWORK_ERROR });
    }
    if (op === "license.signOut") {
      throw new Error(leakyMessage);
    }
    if (op === "license.signInWithGoogle") {
      throw Object.assign(new Error(leakyMessage), { code: LICENSE_ERROR_CODES.UNCONFIGURED });
    }
    throw new Error(leakyMessage);
  });

  await rig.store.refreshVerification();
  assertNoSecrets(rig.store.error());
  expect(rig.store.error()).toBe(LICENSE_ERROR_MESSAGES.LICENSE_NETWORK_ERROR);

  await rig.store.signOut();
  assertNoSecrets(rig.store.error());
  expect(rig.store.error()).toBe("Không thể đăng xuất tài khoản.");

  await rig.store.signInWithGoogle();
  assertNoSecrets(rig.store.error());
  expect(rig.store.error()).toBe(LICENSE_ERROR_MESSAGES.LICENSE_UNCONFIGURED);
});

// ---- 6. Google OAuth PKCE flow, fail-closed URL sanitization, events & lifecycle cancellation ----

test("sanitizeGoogleAuthUrl allows only https and loopback http URLs and rejects unsafe schemes", () => {
  expect(
    sanitizeGoogleAuthUrl("https://auth.rsale.test/auth/v1/authorize?provider=google&login_hint=user@rsale.test"),
  ).toBe("https://auth.rsale.test/auth/v1/authorize?provider=google&login_hint=user@rsale.test");
  expect(sanitizeGoogleAuthUrl("http://127.0.0.1:54321/auth/v1/authorize?provider=google")).toBe(
    "http://127.0.0.1:54321/auth/v1/authorize?provider=google",
  );
  expect(sanitizeGoogleAuthUrl("http://localhost:8000/callback")).toBe("http://localhost:8000/callback");
  expect(sanitizeGoogleAuthUrl("http://127.0.0.1/callback")).toBe("http://127.0.0.1/callback");

  for (const unsafe of [
    "javascript:alert(1)",
    "JAVASCRIPT:alert(1)",
    "data:text/html,<script>alert(1)</script>",
    "file:///etc/passwd",
    "http://example.com/authorize",
    "http://127.0.0.1.evil.test/authorize",
    "http://localhost.evil.test/authorize",
    "http://127.0.0.1@evil.test/authorize",
    "https://",
    "https://auth.rsale.test/a b",
    "https://auth.rsale.test/\nInjected",
    "",
    "   ",
    null,
    undefined,
    42,
  ]) {
    expect(sanitizeGoogleAuthUrl(unsafe)).toBeNull();
  }
});

test("Google OAuth sign-in activates event subscription, handles completion, and syncs status", async () => {
  const verifiedSnap = makeSnapshot({
    configured: true,
    authenticated: true,
    verified: true,
    user: { id: "user-g", email: "google-demo@rsale.test" },
    verification: { allowed: true, reason: "authenticated" },
  });

  const rig = createRig((op) => {
    if (op === "license.signInWithGoogle") {
      return {
        pending: true,
        auth_url: "https://auth.rsale.test/auth/v1/authorize?provider=google&code_challenge=xyz",
        redirect_to: "http://127.0.0.1:43123/callback",
        expires_in_ms: 180000,
      };
    }
    if (op === "license.status") return verifiedSnap;
    throw new Error(`unexpected op ${op}`);
  });

  rig.store.error.set("stale error");
  rig.store.success.set("stale success");

  // Do not pre-call activate(): signInWithGoogle() must activate and subscribe automatically.
  await rig.store.signInWithGoogle();
  expect(rig.listeners.size).toBe(1);
  expect(rig.store.googleAuthPending()).toBe(true);
  expect(rig.store.googleAuthUrl()).toBe(
    "https://auth.rsale.test/auth/v1/authorize?provider=google&code_challenge=xyz",
  );
  expect(rig.store.error()).toBeNull();
  expect(rig.store.success()).toBeNull();

  // Backend emits license-changed followed immediately by license-google-auth completed.
  rig.emit(LICENSE_EVENTS.CHANGED, {
    configured: true,
    authenticated: true,
    verified: true,
    reason: "authenticated",
    user: { id: "user-g", email: "google-demo@rsale.test" },
  });
  rig.emit(LICENSE_EVENTS.GOOGLE_AUTH, { status: "completed" });
  await Promise.resolve();
  await Promise.resolve();

  expect(rig.store.googleAuthPending()).toBe(false);
  expect(rig.store.googleAuthUrl()).toBeNull();
  expect(rig.store.verified()).toBe(true);
  expect(rig.store.preventClose()).toBe(false);
  expect(rig.store.user()).toEqual({ id: "user-g", email: "google-demo@rsale.test" });
  expect(rig.store.error()).toBeNull();
  expect(rig.store.success()).toBe("Đăng nhập bằng Google thành công!");
  expect(rig.calls.map((c) => c.op)).toEqual(["license.signInWithGoogle", "license.status"]);
});

test("Google OAuth handles canceled, timeout, typed error codes, unsafe auth_url, and fail-closed unknown errors", async () => {
  const rig = createRig((op) => {
    if (op === "license.signInWithGoogle") {
      return {
        pending: true,
        auth_url: "javascript:alert(1)",
        redirect_to: "http://127.0.0.1:43123/callback",
        expires_in_ms: 180000,
      };
    }
    if (op === "license.cancelGoogleSignIn") return { canceled: true };
    throw new Error(`unexpected op ${op}`);
  });

  // Unsafe URL is stripped to null while pending remains true.
  await rig.store.signInWithGoogle();
  expect(rig.store.googleAuthPending()).toBe(true);
  expect(rig.store.googleAuthUrl()).toBeNull();

  // Canceled event clears pending without setting an error.
  rig.emit(LICENSE_EVENTS.GOOGLE_AUTH, { status: "canceled" });
  expect(rig.store.googleAuthPending()).toBe(false);
  expect(rig.store.error()).toBeNull();

  // Timeout event maps to LICENSE_OAUTH_TIMEOUT.
  await rig.store.signInWithGoogle();
  rig.emit(LICENSE_EVENTS.GOOGLE_AUTH, { status: "timeout", code: "LICENSE_OAUTH_TIMEOUT" });
  expect(rig.store.googleAuthPending()).toBe(false);
  expect(rig.store.error()).toBe(LICENSE_ERROR_MESSAGES.LICENSE_OAUTH_TIMEOUT);

  // Known OAuth error codes map to their static Vietnamese messages.
  for (const code of [
    "LICENSE_OAUTH_DENIED",
    "LICENSE_OAUTH_INVALID_CALLBACK",
    "LICENSE_OAUTH_EXCHANGE_FAILED",
  ] as const) {
    await rig.store.signInWithGoogle();
    rig.emit(LICENSE_EVENTS.GOOGLE_AUTH, { status: "error", code });
    expect(rig.store.googleAuthPending()).toBe(false);
    expect(rig.store.error()).toBe(LICENSE_ERROR_MESSAGES[code]);
  }

  // Unknown/leaky error string never echoes into UI banner (fail-closed).
  await rig.store.signInWithGoogle();
  rig.emit(LICENSE_EVENTS.GOOGLE_AUTH, {
    status: "error",
    code: "access_token=secret_jwt_12345 raw upstream dump",
  });
  expect(rig.store.googleAuthPending()).toBe(false);
  expect(rig.store.error()).toBe("Đăng nhập bằng Google thất bại. Vui lòng thử lại.");
  expect(rig.store.error()).not.toContain("secret_jwt_12345");
});

test("closeModal (when dismissible) and signOut cancel a pending Google OAuth flow", async () => {
  const rig = createRig((op) => {
    if (op === "license.signInWithGoogle") {
      return { pending: true, auth_url: "https://auth.rsale.test/authorize" };
    }
    if (op === "license.cancelGoogleSignIn") return { canceled: true };
    if (op === "license.signOut") return makeSnapshot();
    throw new Error(`unexpected op ${op}`);
  });

  // 1. closeModal blocked by preventClose does NOT cancel pending Google OAuth.
  rig.store.modalOpen.set(true);
  rig.store.preventClose.set(true);
  await rig.store.signInWithGoogle();
  rig.store.closeModal();
  await Promise.resolve();
  expect(rig.store.modalOpen()).toBe(true);
  expect(rig.store.googleAuthPending()).toBe(true);
  expect(rig.calls.filter((c) => c.op === "license.cancelGoogleSignIn")).toHaveLength(0);

  // 2. closeModal when dismissible cancels pending Google OAuth.
  rig.store.preventClose.set(false);
  rig.store.closeModal();
  await Promise.resolve();
  expect(rig.store.modalOpen()).toBe(false);
  expect(rig.store.googleAuthPending()).toBe(false);
  expect(rig.store.googleAuthUrl()).toBeNull();
  expect(rig.calls.filter((c) => c.op === "license.cancelGoogleSignIn")).toHaveLength(1);

  // 3. signOut cancels pending Google OAuth and locks gate on configured build.
  await rig.store.signInWithGoogle();
  expect(rig.store.googleAuthPending()).toBe(true);
  await rig.store.signOut();
  expect(rig.store.googleAuthPending()).toBe(false);
  expect(rig.store.user()).toBeNull();
  expect(rig.store.verified()).toBe(false);
  expect(rig.store.preventClose()).toBe(true);
  expect(rig.calls.filter((c) => c.op === "license.cancelGoogleSignIn")).toHaveLength(2);
});

test("signInWithGoogle maps -230 UNCONFIGURED error cleanly", async () => {
  const rig = createRig((op) => {
    if (op === "license.signInWithGoogle") {
      throw Object.assign(new Error("unconfigured"), { code: LICENSE_ERROR_CODES.UNCONFIGURED });
    }
    throw new Error(`unexpected op ${op}`);
  });

  await rig.store.signInWithGoogle();
  expect(rig.store.googleAuthPending()).toBe(false);
  expect(rig.store.googleAuthUrl()).toBeNull();
  expect(rig.store.error()).toBe(LICENSE_ERROR_MESSAGES.LICENSE_UNCONFIGURED);
});
