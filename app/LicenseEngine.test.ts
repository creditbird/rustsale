// RS-V4 #230: pure-TSX tests for the `rsale-wa-worker` license adapter (`app/stores/licenseEngine.ts`).
// Runs in the Rust-free `app TSX tests (no Rust)` job (`nsh test`, zero native imports, zero network).
import { expect, test } from "nsh/test";
import { WorkerError } from "./worker/errors";
import {
  DEFAULT_LICENSE_PLANS,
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
  type HardwareInfo,
  type LicenseErrorCode,
  type LicenseSnapshot,
  type LicenseStorage,
  type PaymentTransaction,
  type SubscriptionPlan,
  type UserDevice,
} from "./stores/licenseEngine";

interface RecordedCall {
  op: string;
  args: Record<string, unknown> | undefined;
}

const HW: HardwareInfo = {
  hardware_id: "HWID-AAAA-BBBB-CCCC-DDDD",
  hostname: "workstation-01",
  os_info: "linux (x86_64)",
};

const DEVICE_1: UserDevice = {
  id: "550e8400-e29b-41d4-a716-446655440000",
  user_id: "user-1",
  hardware_id: HW.hardware_id,
  device_name: HW.hostname,
  os_info: HW.os_info,
  status: "active",
  last_active: "2026-12-13T08:00:00Z",
  created_at: "2026-12-01T08:00:00Z",
};

const DEVICE_2: UserDevice = {
  id: "660e8400-e29b-41d4-a716-446655440001",
  user_id: "user-1",
  hardware_id: "HWID-1111-2222-3333-4444",
  device_name: "laptop-02",
  os_info: "macos (aarch64)",
  status: "active",
  last_active: "2026-12-12T08:00:00Z",
  created_at: "2026-11-20T08:00:00Z",
};

const SAMPLE_TX: PaymentTransaction = {
  id: "tx-100",
  order_code: 123456789,
  user_id: "user-1",
  amount: 199000,
  provider: "sepay",
  plan_id: "pro",
  duration_days: 30,
  status: "pending",
  qr_code_url:
    "https://img.vietqr.io/image/ICB-101874355801-compact2.png?amount=199000&addInfo=RS%20SEVQR%20TKPRS%20123456789",
  created_at: "2026-12-13T08:30:00Z",
};

function makeSnapshot(overrides: Partial<LicenseSnapshot> = {}): LicenseSnapshot {
  return {
    configured: true,
    verified: false,
    hardware: HW,
    user: null,
    verification: { allowed: false, reason: "unauthenticated" },
    devices: [],
    active_payment: null,
    polling: false,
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

// ---- 1. 12-op wire contract ----

test("exposes all 12 license.* engine ops matching read/effect split", async () => {
  expect(LICENSE_ENGINE_READ_OPS).toEqual([
    "license.status",
    "license.plans",
    "license.paymentStatus",
  ]);
  expect(LICENSE_ENGINE_EFFECT_OPS).toEqual([
    "license.refresh",
    "license.signIn",
    "license.signInWithGoogle",
    "license.cancelGoogleSignIn",
    "license.register",
    "license.signOut",
    "license.revokeDevice",
    "license.createPayment",
    "license.stopPaymentPolling",
  ]);
  expect(LICENSE_ENGINE_OPS).toHaveLength(12);

  const calls: RecordedCall[] = [];
  const client = createLicenseEngineClient(async (op, args) => {
    calls.push({ op, args });
    switch (op) {
      case "license.status":
      case "license.refresh":
      case "license.signIn":
      case "license.signOut":
      case "license.revokeDevice":
        return makeSnapshot({
          verified: op !== "license.signOut",
          user: op === "license.signOut" ? null : { id: "user-1", email: "demo@rustsale.test" },
          verification:
            op === "license.signOut"
              ? { allowed: false, reason: "unauthenticated" }
              : { allowed: true, reason: "existing_device", plan_id: "pro", max_devices: 3 },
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
      case "license.plans":
        return { plans: [...DEFAULT_LICENSE_PLANS], fallback: false };
      case "license.paymentStatus":
        return { transaction: SAMPLE_TX, polling: true };
      case "license.register":
        return { ok: true };
      case "license.createPayment":
        return { transaction: SAMPLE_TX, polling: true };
      case "license.stopPaymentPolling":
        return { stopped: true };
      default:
        throw new Error(`unexpected op: ${op}`);
    }
  });

  await client.status();
  await client.refresh();
  await client.plans();
  await client.paymentStatus();
  await client.paymentStatus(123456789);
  await client.signIn("demo@rustsale.test", "pw-123");
  await client.signInWithGoogle();
  await client.cancelGoogleSignIn();
  await client.register("new@rustsale.test", "pw-456");
  await client.signOut();
  await client.revokeDevice(DEVICE_1.id);
  await client.createPayment("pro");
  await client.stopPaymentPolling();
  await client.stopPaymentPolling(true);

  expect(calls).toEqual([
    { op: "license.status", args: {} },
    { op: "license.refresh", args: {} },
    { op: "license.plans", args: {} },
    { op: "license.paymentStatus", args: {} },
    { op: "license.paymentStatus", args: { order_code: 123456789 } },
    { op: "license.signIn", args: { email: "demo@rustsale.test", password: "pw-123" } },
    { op: "license.signInWithGoogle", args: {} },
    { op: "license.cancelGoogleSignIn", args: {} },
    { op: "license.register", args: { email: "new@rustsale.test", password: "pw-456" } },
    { op: "license.signOut", args: {} },
    { op: "license.revokeDevice", args: { device_id: DEVICE_1.id } },
    { op: "license.createPayment", args: { plan_id: "pro" } },
    { op: "license.stopPaymentPolling", args: {} },
    { op: "license.stopPaymentPolling", args: { cancel_order: true } },
  ]);
});

// ---- 2. Q4 legacy storage scrub & zero token persistence ----

test("Q4 scrub deletes legacy rustsale_license_session once on activate without touching other keys or storing tokens", async () => {
  const legacySession = JSON.stringify({
    access_token: "legacy-plain-access-token",
    refresh_token: "legacy-plain-refresh-token",
    user: { id: "user-1", email: "old@rustsale.test" },
  });

  const rig = createRig(
    (op) => {
      if (op === "license.signIn") {
        // Even if a buggy caller/mock attached extra token fields, TSX must never store or expose them.
        return {
          ...makeSnapshot({
            verified: true,
            user: { id: "user-1", email: "demo@rustsale.test" },
            verification: { allowed: true, reason: "device_registered", plan_id: "pro", max_devices: 3 },
            devices: [DEVICE_1],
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

  await rig.store.signIn("demo@rustsale.test", "secret-pass");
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

// ---- 3. Auth lifecycle: signIn, register, signOut, revokeDevice ----

test("signIn, register, revokeDevice and signOut update reactive signals cleanly", async () => {
  const verifiedSnap = makeSnapshot({
    configured: true,
    verified: true,
    user: { id: "user-1", email: "demo@rustsale.test" },
    verification: {
      allowed: true,
      reason: "device_registered",
      device_id: DEVICE_1.id,
      plan_id: "pro",
      expires_at: "2027-01-15T00:00:00Z",
      max_devices: 3,
      current_devices: 2,
    },
    devices: [DEVICE_1, DEVICE_2],
  });

  const rig = createRig((op, args) => {
    if (op === "license.register") return { ok: true };
    if (op === "license.signIn") return verifiedSnap;
    if (op === "license.revokeDevice") {
      expect(args?.device_id).toBe(DEVICE_2.id);
      return makeSnapshot({
        ...verifiedSnap,
        devices: [DEVICE_1],
        verification: { ...verifiedSnap.verification, current_devices: 1 },
      });
    }
    if (op === "license.signOut") {
      // Simulate PR #305 emitting payment canceled during signOut.
      rig.emit(LICENSE_EVENTS.PAYMENT_UPDATED, {
        order_code: SAMPLE_TX.order_code,
        plan_id: "pro",
        status: "canceled",
        polling: false,
        transfer_memo: "RS SEVQR TKPRS 123456789",
      });
      return makeSnapshot({ configured: true, verified: false, user: null });
    }
    throw new Error(`unexpected op ${op}`);
  });

  await rig.store.activate();

  // Blank validation does not call engine.
  await rig.store.signIn("   ", "pw");
  expect(rig.calls).toHaveLength(0);
  expect(rig.store.error()).toBe("Vui lòng nhập đầy đủ Email và Mật khẩu.");
  expect(await rig.store.register("demo@rustsale.test", "")).toBe(false);
  expect(rig.calls).toHaveLength(0);

  // Register succeeds and leaves current session unauthenticated until signIn.
  const registered = await rig.store.register("  demo@rustsale.test  ", "pw-123");
  expect(registered).toBe(true);
  expect(rig.calls[0]).toEqual({
    op: "license.register",
    args: { email: "demo@rustsale.test", password: "pw-123" },
  });
  expect(rig.store.user()).toBeNull();
  expect(rig.store.verified()).toBe(false);
  expect(rig.store.success()).toContain("Đăng ký thành công");

  // Sign in populates reactive signals and unlocks modal gate.
  rig.store.tab.set("auth");
  rig.store.preventClose.set(true);
  await rig.store.signIn("  demo@rustsale.test  ", "pw-123");
  expect(rig.store.verified()).toBe(true);
  expect(rig.store.preventClose()).toBe(false);
  expect(rig.store.user()).toEqual({ id: "user-1", email: "demo@rustsale.test" });
  expect(rig.store.hwInfo()).toEqual(HW);
  expect(rig.store.devices()).toHaveLength(2);
  expect(rig.store.tab()).toBe("status");
  expect(rig.store.loading()).toBe(false);

  // Revoke device removes device from reactive list.
  await rig.store.revokeDevice(` ${DEVICE_2.id} `);
  expect(rig.store.devices()).toHaveLength(1);
  expect(rig.store.devices()[0]?.id).toBe(DEVICE_1.id);
  expect(rig.store.success()).toContain("Đã thu hồi thiết bị");

  // Active payment canceled during signOut does not flash a payment error banner.
  rig.store.transaction.set(SAMPLE_TX);
  rig.store.polling.set(true);
  await rig.store.signOut();
  expect(rig.store.user()).toBeNull();
  expect(rig.store.verified()).toBe(false);
  expect(rig.store.devices()).toEqual([]);
  expect(rig.store.transaction()).toBeNull();
  expect(rig.store.polling()).toBe(false);
  expect(rig.store.preventClose()).toBe(true);
  expect(rig.store.tab()).toBe("auth");
  expect(rig.store.error()).toBeNull();
});

test("signIn when device limit is exceeded keeps gate locked and switches to upgrade tab", async () => {
  const rig = createRig((op) => {
    if (op === "license.signIn") {
      return makeSnapshot({
        configured: true,
        verified: false,
        user: { id: "user-1", email: "demo@rustsale.test" },
        verification: {
          allowed: false,
          reason: "device_limit_exceeded",
          plan_id: "pro",
          max_devices: 3,
          current_devices: 3,
        },
        devices: [DEVICE_1, DEVICE_2],
      });
    }
    throw new Error(`unexpected op ${op}`);
  });

  await rig.store.signIn("demo@rustsale.test", "pw-123");
  expect(rig.store.verified()).toBe(false);
  expect(rig.store.preventClose()).toBe(true);
  expect(rig.store.tab()).toBe("upgrade");
  expect(rig.store.verification()?.reason).toBe("device_limit_exceeded");
});

// ---- 4. Startup gate & unconfigured mode ----

test("unconfigured dev build runs Q4 scrub + Fast license.status with zero network ops", async () => {
  const rig = createRig(
    (op) => {
      if (op === "license.status") {
        return makeSnapshot({
          configured: false,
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
  expect(rig.store.hwInfo()).toEqual(HW);
});

test("configured unauthenticated startup gate opens non-dismissible modal on auth tab", async () => {
  const rig = createRig((op) => {
    if (op === "license.status") return makeSnapshot({ configured: true });
    if (op === "license.plans") return { plans: [...DEFAULT_LICENSE_PLANS], fallback: false };
    if (op === "license.refresh") return makeSnapshot({ configured: true });
    throw new Error(`unexpected op ${op}`);
  });

  await rig.store.runStartupGate();

  expect(rig.calls.map((c) => c.op)).toEqual([
    "license.status",
    "license.plans",
    "license.refresh",
  ]);
  expect(rig.store.modalOpen()).toBe(true);
  expect(rig.store.preventClose()).toBe(true);
  expect(rig.store.tab()).toBe("auth");

  // closeModal is blocked while preventClose is true.
  rig.store.closeModal();
  expect(rig.store.modalOpen()).toBe(true);
});

// ---- 5. Unsolicited `license-changed` event synchronization ----

test("license-changed event updates reactive state for renewal, expiry, revocation, and transient grace", async () => {
  const rig = createRig(() => makeSnapshot());
  await rig.store.activate();

  // 1. Background renewal / startup verification succeeds.
  rig.emit(LICENSE_EVENTS.CHANGED, {
    configured: true,
    verified: true,
    reason: "existing_device",
    user: { id: "user-1", email: "demo@rustsale.test", access_token: "must-strip" },
    plan_id: "enterprise",
    expires_at: "2027-06-01T00:00:00Z",
    max_devices: 10,
    current_devices: 2,
  });

  expect(rig.store.configured()).toBe(true);
  expect(rig.store.verified()).toBe(true);
  expect(rig.store.preventClose()).toBe(false);
  expect(rig.store.user()).toEqual({ id: "user-1", email: "demo@rustsale.test" });
  expect(rig.store.verification()).toEqual({
    allowed: true,
    reason: "existing_device",
    plan_id: "enterprise",
    expires_at: "2027-06-01T00:00:00Z",
    max_devices: 10,
    current_devices: 2,
  });

  // 2. Transient error while already verified must NOT lock out the session (Q3 grace).
  rig.emit(LICENSE_EVENTS.CHANGED, {
    configured: true,
    verified: false,
    reason: "error",
    user: { id: "user-1", email: "demo@rustsale.test" },
  });
  expect(rig.store.verified()).toBe(true);
  expect(rig.store.preventClose()).toBe(false);
  expect(rig.store.verification()?.plan_id).toBe("enterprise");

  // 3. Subscription expires -> locks gate and routes to upgrade tab.
  rig.emit(LICENSE_EVENTS.CHANGED, {
    configured: true,
    verified: false,
    reason: "subscription_expired",
    user: { id: "user-1", email: "demo@rustsale.test" },
    plan_id: "pro",
    expires_at: "2026-01-01T00:00:00Z",
  });
  expect(rig.store.verified()).toBe(false);
  expect(rig.store.preventClose()).toBe(true);
  expect(rig.store.tab()).toBe("upgrade");

  // 4. Refresh token revoked in background -> clears user, devices, active payment, switches to auth.
  rig.store.devices.set([DEVICE_1]);
  rig.store.transaction.set(SAMPLE_TX);
  rig.store.polling.set(true);
  rig.emit(LICENSE_EVENTS.CHANGED, {
    configured: true,
    verified: false,
    reason: "unauthenticated",
  });
  expect(rig.store.user()).toBeNull();
  expect(rig.store.devices()).toEqual([]);
  expect(rig.store.transaction()).toBeNull();
  expect(rig.store.polling()).toBe(false);
  expect(rig.store.preventClose()).toBe(true);
  expect(rig.store.tab()).toBe("auth");

  // 5. Malformed events are ignored safely; dispose stops delivery.
  expect(rig.store.handleEngineEvent("unknown-event", {})).toBe(false);
  expect(rig.store.handleEngineEvent(LICENSE_EVENTS.CHANGED, "not-an-object")).toBe(true);
  rig.store.dispose();
  expect(rig.listeners.size).toBe(0);
  rig.emit(LICENSE_EVENTS.CHANGED, {
    configured: true,
    verified: true,
    reason: "existing_device",
    user: { id: "user-2", email: "after-dispose@rustsale.test" },
  });
  expect(rig.store.user()).toBeNull();
});

// ---- 6. VietQR Payment, `license-payment-updated`, and `stopPaymentPolling` ----

test("VietQR payment creation, paymentStatus, license-payment-updated completion, and stopPaymentPolling", async () => {
  const customPlans: SubscriptionPlan[] = [
    {
      id: "starter",
      name: "Starter",
      price: 99000,
      duration_days: 30,
      max_devices: 1,
      description: "1 thiết bị",
      is_active: true,
      sort_order: 1,
    },
    {
      id: "enterprise",
      name: "Enterprise",
      price: 499000,
      duration_days: 30,
      max_devices: 10,
      description: "10 thiết bị",
      is_active: true,
      sort_order: 2,
    },
  ];

  const rig = createRig((op, args) => {
    if (op === "license.plans") return { plans: customPlans, fallback: false };
    if (op === "license.createPayment") {
      return {
        transaction: {
          ...SAMPLE_TX,
          plan_id: String(args?.plan_id ?? "starter"),
          amount: args?.plan_id === "enterprise" ? 499000 : 99000,
        },
        polling: true,
      };
    }
    if (op === "license.paymentStatus") {
      return { transaction: SAMPLE_TX, polling: true };
    }
    if (op === "license.stopPaymentPolling") {
      return { stopped: true };
    }
    throw new Error(`unexpected op ${op}`);
  });

  await rig.store.activate();

  // Plans load and auto-adjust selectedPlan because "pro" is absent from customPlans.
  const loadedPlans = await rig.store.loadPlans();
  expect(loadedPlans.map((p) => p.id)).toEqual(["starter", "enterprise"]);
  expect(rig.store.selectedPlan()).toBe("starter");

  // Create VietQR payment starts engine-side polling (no TSX setInterval).
  await rig.store.createPayment();
  expect(rig.calls[1]).toEqual({ op: "license.createPayment", args: { plan_id: "starter" } });
  expect(rig.store.transaction()?.order_code).toBe(SAMPLE_TX.order_code);
  expect(rig.store.transaction()?.qr_code_url).toBe(SAMPLE_TX.qr_code_url);
  expect(rig.store.polling()).toBe(true);

  // Explicit paymentStatus query passes order_code.
  const statusReply = await rig.store.getPaymentStatus(SAMPLE_TX.order_code);
  expect(statusReply?.polling).toBe(true);
  expect(rig.calls[2]).toEqual({
    op: "license.paymentStatus",
    args: { order_code: SAMPLE_TX.order_code },
  });

  // `license-payment-updated` pending keeps transaction and updates QR URL (rejecting data: PNGs).
  rig.emit(LICENSE_EVENTS.PAYMENT_UPDATED, {
    order_code: SAMPLE_TX.order_code,
    plan_id: "starter",
    status: "pending",
    polling: true,
    qr_code_url: "data:image/png;base64,iVBORw0KGgo=",
    transfer_memo: "RS SEVQR TKPRS 123456789",
  });
  expect(rig.store.transaction()?.qr_code_url).toBe(SAMPLE_TX.qr_code_url);

  // `license-payment-updated` completed clears transaction, stops polling, shows Vietnamese copy, switches tab.
  rig.emit(LICENSE_EVENTS.PAYMENT_UPDATED, {
    order_code: SAMPLE_TX.order_code,
    plan_id: "starter",
    status: "completed",
    polling: false,
    transfer_memo: "RS SEVQR TKPRS 123456789",
  });
  expect(rig.store.transaction()).toBeNull();
  expect(rig.store.polling()).toBe(false);
  expect(rig.store.error()).toBeNull();
  expect(rig.store.success()).toContain("Thanh toán thành công");
  expect(rig.store.tab()).toBe("status");

  // Followed by `license-changed` renewal event from the engine poller.
  rig.emit(LICENSE_EVENTS.CHANGED, {
    configured: true,
    verified: true,
    reason: "existing_device",
    user: { id: "user-1", email: "demo@rustsale.test" },
    plan_id: "starter",
    expires_at: "2027-01-13T00:00:00Z",
    max_devices: 1,
    current_devices: 1,
  });
  expect(rig.store.verified()).toBe(true);
  expect(rig.store.verification()?.plan_id).toBe("starter");

  // Start another payment, then test failed status event -> error banner.
  await rig.store.createPayment("enterprise");
  expect(rig.store.polling()).toBe(true);
  rig.emit(LICENSE_EVENTS.PAYMENT_UPDATED, {
    order_code: SAMPLE_TX.order_code,
    plan_id: "enterprise",
    status: "failed",
    polling: false,
    transfer_memo: "RS SEVQR TKPRS 123456789",
  });
  expect(rig.store.transaction()).toBeNull();
  expect(rig.store.polling()).toBe(false);
  expect(rig.store.error()).toContain("huỷ hoặc thất bại");

  // Start another payment, then cancel locally via resetPayment() -> calls stopPaymentPolling({ cancel_order: true })
  // and does not flash an error when the engine echoes the canceled event.
  await rig.store.createPayment("enterprise");
  rig.store.error.set(null);
  await rig.store.resetPayment();
  expect(rig.calls[rig.calls.length - 1]).toEqual({
    op: "license.stopPaymentPolling",
    args: { cancel_order: true },
  });
  expect(rig.store.transaction()).toBeNull();
  expect(rig.store.polling()).toBe(false);
  rig.emit(LICENSE_EVENTS.PAYMENT_UPDATED, {
    order_code: SAMPLE_TX.order_code,
    plan_id: "enterprise",
    status: "canceled",
    polling: false,
    transfer_memo: "RS SEVQR TKPRS 123456789",
  });
  expect(rig.store.error()).toBeNull();

  // Start another payment, then closeModal() stops polling with cancel_order: false.
  rig.store.modalOpen.set(true);
  rig.store.preventClose.set(false);
  await rig.store.createPayment("enterprise");
  rig.store.closeModal();
  await Promise.resolve();
  expect(rig.store.modalOpen()).toBe(false);
  expect(rig.store.polling()).toBe(false);
  expect(rig.calls[rig.calls.length - 1]).toEqual({
    op: "license.stopPaymentPolling",
    args: { cancel_order: false },
  });
});

test("selectPlan cancels an active payment order for a different plan and loadPlans falls back offline", async () => {
  const rig = createRig((op) => {
    if (op === "license.plans") throw new Error("LICENSE_NETWORK_ERROR");
    if (op === "license.createPayment") return { transaction: SAMPLE_TX, polling: true };
    if (op === "license.stopPaymentPolling") return { stopped: true };
    throw new Error(`unexpected op ${op}`);
  });

  const fallback = await rig.store.loadPlans();
  expect(fallback).toEqual([...DEFAULT_LICENSE_PLANS]);

  await rig.store.createPayment("pro");
  expect(rig.store.transaction()?.plan_id).toBe("pro");

  rig.store.selectPlan("enterprise");
  await Promise.resolve();
  expect(rig.store.selectedPlan()).toBe("enterprise");
  expect(rig.store.transaction()).toBeNull();
  expect(rig.store.polling()).toBe(false);
  expect(rig.calls[rig.calls.length - 1]).toEqual({
    op: "license.stopPaymentPolling",
    args: { cancel_order: true },
  });
});

test("rejects non-HTTPS / base64 data URI qr_code_url on createPayment and synthesizes late payment events", async () => {
  const rig = createRig((op) => {
    if (op === "license.createPayment") {
      return {
        transaction: {
          ...SAMPLE_TX,
          qr_code_url: "data:image/png;base64,AAAA",
        },
        polling: true,
      };
    }
    throw new Error(`unexpected op ${op}`);
  });

  await rig.store.activate();
  await rig.store.createPayment("pro");
  expect(rig.store.transaction()?.qr_code_url).toBeUndefined();

  // Late-attached UI receiving a pending event for a new order synthesizes transaction metadata.
  rig.emit(LICENSE_EVENTS.PAYMENT_UPDATED, {
    order_code: 987654321,
    plan_id: "enterprise",
    status: "pending",
    polling: true,
    qr_code_url: "https://img.vietqr.io/image/ICB-101874355801-compact2.png?amount=499000",
    transfer_memo: "RS SEVQR TKPRS 987654321",
  });
  expect(rig.store.transaction()?.order_code).toBe(987654321);
  expect(rig.store.transaction()?.amount).toBe(499000);
  expect(rig.store.transaction()?.qr_code_url).toContain("https://img.vietqr.io/");
  expect(rig.store.polling()).toBe(true);
});

// ---- 7. Error code mapping & zero token/password leakage in UI errors ----

test("maps every stable engine error code to localized Vietnamese copy", () => {
  const cases: [unknown, LicenseErrorCode][] = [
    [{ code: LICENSE_ERROR_CODES.UNCONFIGURED }, "LICENSE_UNCONFIGURED"],
    [{ code: LICENSE_ERROR_CODES.UNAUTHENTICATED }, "LICENSE_UNAUTHENTICATED"],
    [{ code: LICENSE_ERROR_CODES.INVALID_CREDENTIALS }, "LICENSE_INVALID_CREDENTIALS"],
    [{ code: LICENSE_ERROR_CODES.NETWORK_ERROR }, "LICENSE_NETWORK_ERROR"],
    [{ code: LICENSE_ERROR_CODES.DEVICE_NOT_FOUND }, "LICENSE_DEVICE_NOT_FOUND"],
    [{ code: LICENSE_ERROR_CODES.PAYMENT_FAILED }, "LICENSE_PAYMENT_FAILED"],
    [{ code: LICENSE_ERROR_CODES.SECRET_STORE_ERROR }, "LICENSE_SECRET_STORE_ERROR"],
    ["LICENSE_OAUTH_DENIED", "LICENSE_OAUTH_DENIED"],
    ["LICENSE_OAUTH_TIMEOUT", "LICENSE_OAUTH_TIMEOUT"],
    ["LICENSE_OAUTH_EXCHANGE_FAILED", "LICENSE_OAUTH_EXCHANGE_FAILED"],
    ["LICENSE_OAUTH_INVALID_CALLBACK", "LICENSE_OAUTH_INVALID_CALLBACK"],
    [{ code: LICENSE_ERROR_CODES.BUSY }, "ENGINE_BUSY"],
    [{ code: LICENSE_ERROR_CODES.INVALID_REQUEST }, "INVALID_REQUEST"],
    [{ code: LICENSE_ERROR_CODES.UNSUPPORTED_OP }, "UNSUPPORTED_OP"],
    [{ code: LICENSE_ERROR_CODES.INTERNAL }, "ENGINE_INTERNAL"],
    [{ err: { code: -234, message: "LICENSE_DEVICE_NOT_FOUND" } }, "LICENSE_DEVICE_NOT_FOUND"],
    [new Error("LICENSE_PAYMENT_FAILED"), "LICENSE_PAYMENT_FAILED"],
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
    expect(formatLicenseEngineError(input, "fallback")).toBe(LICENSE_ERROR_MESSAGES[expected]);
  }
});

test("UI errors never leak passwords, access_token, refresh_token, JWTs, or API keys", async () => {
  const secretPassword = "MyUltraSecretPassword!9876";
  const secretAccess = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.accessPayloadSecret.sig123";
  const secretRefresh = "rt_super_secret_refresh_token_99999";
  const secretApiKey = "sb_secret_never_leak_this_key";

  const leakyMessage =
    `HTTP 401 Authorization: Bearer ${secretAccess} refresh_token=${secretRefresh} ` +
    `password=${secretPassword} apikey=${secretApiKey}`;

  const assertNoSecrets = (uiText: string | null) => {
    expect(uiText).not.toBeNull();
    const s = uiText ?? "";
    expect(s.length).toBeGreaterThan(0);
    for (const needle of [
      secretPassword,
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

  // Direct formatter checks on both coded and uncoded leaky errors.
  assertNoSecrets(
    formatLicenseEngineError(
      Object.assign(new Error(`LICENSE_INVALID_CREDENTIALS: ${leakyMessage}`), { code: -232 }),
      "Đăng nhập thất bại.",
    ),
  );
  assertNoSecrets(formatLicenseEngineError(new Error(leakyMessage), "Không thể kiểm tra bản quyền."));
  assertNoSecrets(formatLicenseEngineError(leakyMessage, "Không thể kiểm tra bản quyền."));

  // End-to-end store actions with leaky thrown errors.
  const rig = createRig((op) => {
    if (op === "license.signIn") {
      throw Object.assign(new Error(leakyMessage), { code: LICENSE_ERROR_CODES.INVALID_CREDENTIALS });
    }
    if (op === "license.register") {
      throw new Error(leakyMessage);
    }
    if (op === "license.refresh") {
      throw Object.assign(new Error(leakyMessage), { code: LICENSE_ERROR_CODES.NETWORK_ERROR });
    }
    if (op === "license.revokeDevice") {
      throw Object.assign(new Error(leakyMessage), { code: LICENSE_ERROR_CODES.DEVICE_NOT_FOUND });
    }
    if (op === "license.createPayment") {
      throw Object.assign(new Error(leakyMessage), { code: LICENSE_ERROR_CODES.UNAUTHENTICATED });
    }
    throw new Error(leakyMessage);
  });

  await rig.store.signIn("demo@rustsale.test", secretPassword);
  assertNoSecrets(rig.store.error());
  expect(rig.store.error()).toBe(LICENSE_ERROR_MESSAGES.LICENSE_INVALID_CREDENTIALS);

  expect(await rig.store.register("demo@rustsale.test", secretPassword)).toBe(false);
  assertNoSecrets(rig.store.error());
  expect(rig.store.error()).toBe("Đăng ký thất bại.");

  await rig.store.refreshVerification();
  assertNoSecrets(rig.store.error());
  expect(rig.store.error()).toBe(LICENSE_ERROR_MESSAGES.LICENSE_NETWORK_ERROR);

  await rig.store.revokeDevice(DEVICE_1.id);
  assertNoSecrets(rig.store.error());
  expect(rig.store.error()).toBe(LICENSE_ERROR_MESSAGES.LICENSE_DEVICE_NOT_FOUND);

  await rig.store.createPayment("pro");
  assertNoSecrets(rig.store.error());
  expect(rig.store.error()).toBe(LICENSE_ERROR_MESSAGES.LICENSE_UNAUTHENTICATED);
  expect(rig.store.tab()).toBe("auth");
});

// ---- 8. Google OAuth PKCE flow, fail-closed URL sanitization, events & lifecycle cancellation ----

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

test("Google OAuth sign-in activates event subscription, handles completion, syncs devices and switches tab", async () => {
  const verifiedSnap = makeSnapshot({
    configured: true,
    verified: true,
    user: { id: "user-g", email: "google-demo@rsale.test" },
    verification: {
      allowed: true,
      reason: "device_registered",
      device_id: DEVICE_1.id,
      plan_id: "pro",
      expires_at: "2027-06-01T00:00:00Z",
      max_devices: 3,
      current_devices: 2,
    },
    devices: [DEVICE_1, DEVICE_2],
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

  rig.store.tab.set("auth");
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
    verified: true,
    reason: "device_registered",
    user: { id: "user-g", email: "google-demo@rsale.test" },
    plan_id: "pro",
    expires_at: "2027-06-01T00:00:00Z",
    max_devices: 3,
    current_devices: 2,
  });
  rig.emit(LICENSE_EVENTS.GOOGLE_AUTH, { status: "completed" });
  await Promise.resolve();
  await Promise.resolve();

  expect(rig.store.googleAuthPending()).toBe(false);
  expect(rig.store.googleAuthUrl()).toBeNull();
  expect(rig.store.verified()).toBe(true);
  expect(rig.store.preventClose()).toBe(false);
  expect(rig.store.tab()).toBe("status");
  expect(rig.store.error()).toBeNull();
  expect(rig.store.success()).toBe("Đăng nhập bằng Google thành công!");
  expect(rig.store.devices()).toHaveLength(2);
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

test("closeModal (when dismissible), signOut, and password signIn cancel a pending Google OAuth flow", async () => {
  const rig = createRig((op) => {
    if (op === "license.signInWithGoogle") {
      return { pending: true, auth_url: "https://auth.rsale.test/authorize" };
    }
    if (op === "license.cancelGoogleSignIn") return { canceled: true };
    if (op === "license.stopPaymentPolling") return { stopped: true };
    if (op === "license.signOut") return makeSnapshot();
    if (op === "license.signIn") {
      return makeSnapshot({
        verified: true,
        user: { id: "user-1", email: "demo@rustsale.test" },
        verification: { allowed: true, reason: "existing_device", plan_id: "pro", max_devices: 3 },
      });
    }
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

  // 3. signOut cancels pending Google OAuth.
  await rig.store.signInWithGoogle();
  expect(rig.store.googleAuthPending()).toBe(true);
  await rig.store.signOut();
  expect(rig.store.googleAuthPending()).toBe(false);
  expect(rig.calls.filter((c) => c.op === "license.cancelGoogleSignIn")).toHaveLength(2);

  // 4. Starting password signIn cancels pending Google OAuth.
  await rig.store.signInWithGoogle();
  expect(rig.store.googleAuthPending()).toBe(true);
  await rig.store.signIn("demo@rustsale.test", "secret123");
  expect(rig.store.googleAuthPending()).toBe(false);
  expect(rig.store.verified()).toBe(true);
  expect(rig.calls.filter((c) => c.op === "license.cancelGoogleSignIn")).toHaveLength(3);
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
