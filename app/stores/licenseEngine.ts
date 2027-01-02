/**
 * RS #738: TSX adapter and reactive store for Google-only account auth ops on `rsale-license-worker`.
 *
 * Mirrors the simplified NDJSON contract:
 * - 5 `license.*` ops: read-only Fast `license.status`, effect `license.refresh`,
 *   `license.signInWithGoogle`, `license.cancelGoogleSignIn`, `license.signOut`.
 * - 2 unsolicited engine events: `license-changed` and `license-google-auth`.
 * - Q4 one-time startup scrub: deletes the legacy TSX session key once on activation;
 *   never reads, migrates, or writes tokens in TSX `Storage`.
 * - Zero outbound HTTP, zero polling timers, zero native module imports, zero env reads.
 * - Fail-closed error mapping: stable engine error codes map to static Vietnamese copy so
 *   tokens and raw upstream details can never leak into UI error banners.
 */
import { Storage, signal } from "nsh";
import { formatLicenseDate, licenseInitials } from "./licenseFormat";
import {
  isCrossPlatformAbsolutePath,
  isValidUserId,
  type PrepareUserWorkspaceResult,
} from "./userWorkspace";

export { formatLicenseDate, licenseInitials };

/** Legacy TSX `Storage` key scrubbed once on engine activation (Q4). */
export const LEGACY_LICENSE_SESSION_KEY = "rustsale_license_session";

/** Unsolicited engine event names (kebab-case). */
export const LICENSE_EVENTS = {
  CHANGED: "license-changed",
  GOOGLE_AUTH: "license-google-auth",
} as const;

export const LICENSE_ENGINE_READ_OPS = [
  "license.status",
] as const;

export const LICENSE_ENGINE_EFFECT_OPS = [
  "license.refresh",
  "license.signInWithGoogle",
  "license.cancelGoogleSignIn",
  "license.signOut",
  "license.prepareUserWorkspace",
] as const;

export const LICENSE_ENGINE_OPS = [
  ...LICENSE_ENGINE_READ_OPS,
  ...LICENSE_ENGINE_EFFECT_OPS,
] as const;

export type LicenseEngineOp = (typeof LICENSE_ENGINE_OPS)[number];

/** Minimal transport boundary for calling NDJSON ops on `rsale-license-worker`. */
export type EngineCaller = (op: string, args?: Record<string, unknown>) => Promise<unknown>;

/** Handler for unsolicited engine events (`{"event":"<name>","data":...}`). */
export type EngineEventHandler = (name: string, data: unknown) => void;

/** Subscribes to engine events and returns an unsubscribe function. */
export type EngineEventSubscribe = (handler: EngineEventHandler) => () => void;

/** Minimal storage surface required for Q4 legacy session scrub. */
export interface LicenseStorage {
  removeItem(key: string): Promise<boolean | void>;
}

/** Structural type matching an NSH `signal<T>` cell. */
export interface SignalCell<T> {
  (): T;
  set(value: T): void;
}

export interface LicenseUser {
  id: string;
  email: string;
}

export type VerificationReason =
  | "authenticated"
  | "offline_grace"
  | "unauthenticated"
  | "unconfigured"
  | "error";

export interface AccountVerificationResult {
  allowed: boolean;
  reason: VerificationReason;
}

/** Redacted account snapshot returned over NDJSON. Never holds session tokens. */
export interface LicenseSnapshot {
  configured: boolean;
  authenticated: boolean;
  verified: boolean;
  user: LicenseUser | null;
  verification: AccountVerificationResult;
}

export interface LicenseGoogleSignInReply {
  pending: boolean;
  auth_url: string | null;
  redirect_to?: string;
  expires_in_ms?: number;
}

export interface LicenseCancelGoogleSignInReply {
  canceled: boolean;
}

export type LicensePrepareWorkspaceReply = PrepareUserWorkspaceResult;

export type LicenseGoogleAuthStatus = "completed" | "canceled" | "timeout" | "error";

/** Payload for `{"event":"license-google-auth","data":...}` (snake_case, no tokens). */
export interface LicenseGoogleAuthEvent {
  status: LicenseGoogleAuthStatus;
  code?: string;
}

/** Payload for `{"event":"license-changed","data":...}` (snake_case, no tokens). */
export interface LicenseChangedEvent {
  configured: boolean;
  authenticated: boolean;
  verified: boolean;
  reason: VerificationReason;
  user: LicenseUser | null;
}

/** Stable numeric error codes of the `license.*` ops. */
export const LICENSE_ERROR_CODES = {
  UNCONFIGURED: -230,
  UNAUTHENTICATED: -231,
  NETWORK_ERROR: -233,
  SECRET_STORE_ERROR: -236,
  INVALID_REQUEST: -100,
  UNSUPPORTED_OP: -104,
  BUSY: -108,
  INTERNAL: -109,
} as const;

export type LicenseErrorCode =
  | "LICENSE_UNCONFIGURED"
  | "LICENSE_UNAUTHENTICATED"
  | "LICENSE_NETWORK_ERROR"
  | "LICENSE_SECRET_STORE_ERROR"
  | "LICENSE_OAUTH_DENIED"
  | "LICENSE_OAUTH_TIMEOUT"
  | "LICENSE_OAUTH_EXCHANGE_FAILED"
  | "LICENSE_OAUTH_INVALID_CALLBACK"
  | "INVALID_REQUEST"
  | "UNSUPPORTED_OP"
  | "ENGINE_BUSY"
  | "ENGINE_INTERNAL"
  | "ENGINE_NOT_RUNNING"
  | "ENGINE_DEAD"
  | "ENGINE_STOPPED";

/** Static Vietnamese UI copy for every stable engine error code (never echoes raw upstream text or secrets). */
export const LICENSE_ERROR_MESSAGES: Record<LicenseErrorCode, string> = {
  LICENSE_UNCONFIGURED: "Chưa cấu hình máy chủ tài khoản.",
  LICENSE_UNAUTHENTICATED: "Phiên đăng nhập không hợp lệ hoặc đã hết hạn. Vui lòng đăng nhập lại.",
  LICENSE_NETWORK_ERROR: "Không thể kết nối đến máy chủ tài khoản. Vui lòng thử lại.",
  LICENSE_SECRET_STORE_ERROR: "Không thể lưu hoặc đọc phiên đăng nhập trên thiết bị này.",
  LICENSE_OAUTH_DENIED: "Đăng nhập Google bị huỷ hoặc từ chối quyền truy cập.",
  LICENSE_OAUTH_TIMEOUT: "Hết thời gian chờ xác nhận đăng nhập Google. Vui lòng thử lại.",
  LICENSE_OAUTH_EXCHANGE_FAILED: "Không thể hoàn tất xác thực với máy chủ tài khoản. Vui lòng thử lại.",
  LICENSE_OAUTH_INVALID_CALLBACK: "Phản hồi đăng nhập Google không hợp lệ. Vui lòng thử lại.",
  INVALID_REQUEST: "Thông tin yêu cầu tài khoản không hợp lệ.",
  UNSUPPORTED_OP: "Phiên bản engine hiện tại chưa hỗ trợ thao tác tài khoản này.",
  ENGINE_BUSY: "Đang xử lý yêu cầu tài khoản khác. Vui lòng thử lại sau giây lát.",
  ENGINE_INTERNAL: "Lỗi nội bộ từ dịch vụ tài khoản. Vui lòng thử lại.",
  ENGINE_NOT_RUNNING: "Dịch vụ tài khoản chưa sẵn sàng. Vui lòng thử lại sau giây lát.",
  ENGINE_DEAD: "Dịch vụ tài khoản đã dừng bất ngờ. Vui lòng khởi động lại ứng dụng.",
  ENGINE_STOPPED: "Dịch vụ tài khoản đang dừng.",
};

const NUMERIC_TO_ERROR_CODE: Record<number, LicenseErrorCode> = {
  [LICENSE_ERROR_CODES.UNCONFIGURED]: "LICENSE_UNCONFIGURED",
  [LICENSE_ERROR_CODES.UNAUTHENTICATED]: "LICENSE_UNAUTHENTICATED",
  [LICENSE_ERROR_CODES.NETWORK_ERROR]: "LICENSE_NETWORK_ERROR",
  [LICENSE_ERROR_CODES.SECRET_STORE_ERROR]: "LICENSE_SECRET_STORE_ERROR",
  [LICENSE_ERROR_CODES.INVALID_REQUEST]: "INVALID_REQUEST",
  [LICENSE_ERROR_CODES.UNSUPPORTED_OP]: "UNSUPPORTED_OP",
  [LICENSE_ERROR_CODES.BUSY]: "ENGINE_BUSY",
  [LICENSE_ERROR_CODES.INTERNAL]: "ENGINE_INTERNAL",
};

const STRING_ERROR_CODES = new Set<string>(Object.keys(LICENSE_ERROR_MESSAGES));

/** Transport-level `WorkerError` codes mapped to stable engine error codes. */
const WORKER_ERROR_TO_ERROR_CODE: Record<string, LicenseErrorCode> = {
  WORKER_DEAD: "ENGINE_DEAD",
  WORKER_CLOSED: "ENGINE_STOPPED",
  WORKER_EXITED: "ENGINE_NOT_RUNNING",
  TIMEOUT: "ENGINE_NOT_RUNNING",
  STDIN_FULL: "ENGINE_NOT_RUNNING",
};

const STABLE_LICENSE_CODE_RE =
  /\b(LICENSE_UNCONFIGURED|LICENSE_UNAUTHENTICATED|LICENSE_NETWORK_ERROR|LICENSE_SECRET_STORE_ERROR|LICENSE_OAUTH_DENIED|LICENSE_OAUTH_TIMEOUT|LICENSE_OAUTH_EXCHANGE_FAILED|LICENSE_OAUTH_INVALID_CALLBACK)\b/u;

const VERIFICATION_REASONS = new Set<VerificationReason>([
  "authenticated",
  "offline_grace",
  "unauthenticated",
  "unconfigured",
  "error",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizeReason(value: unknown): VerificationReason {
  if (typeof value === "string") {
    if (VERIFICATION_REASONS.has(value as VerificationReason)) {
      return value as VerificationReason;
    }
    // Backwards-compatible mapping for legacy shell test mocks that still emit device_* reasons.
    if (value === "existing_device" || value === "device_registered") {
      return "authenticated";
    }
  }
  return "error";
}

/**
 * Fail-closed sanitizer for OAuth authorize URLs returned by `license.signInWithGoogle`.
 * Accepts only `https://...`, `http://127.0.0.1...`, or `http://localhost...` with no whitespace/control chars;
 * never accepts `javascript:`, `data:`, `file:`, or untrusted plain-HTTP hosts.
 */
export function sanitizeGoogleAuthUrl(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (trimmed === "" || /[\s\u0000-\u001f\u007f]/u.test(trimmed)) return null;
  if (/^https:\/\/[^/?#]+/u.test(trimmed)) return trimmed;
  if (/^http:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?(?:\/|\?|#|$)/u.test(trimmed)) return trimmed;
  return null;
}

function sanitizeUser(value: unknown): LicenseUser | null {
  if (!isRecord(value)) return null;
  if (typeof value.id !== "string" || typeof value.email !== "string") return null;
  // Explicitly pick only non-secret identity fields so stray token properties can never enter signals.
  return { id: value.id, email: value.email };
}

function sanitizeVerification(
  value: unknown,
  auth: boolean,
  configured: boolean,
): AccountVerificationResult {
  if (!isRecord(value)) {
    if (!configured) return { allowed: auth, reason: auth ? "authenticated" : "unconfigured" };
    return auth ? { allowed: true, reason: "authenticated" } : { allowed: false, reason: "error" };
  }
  const allowed = typeof value.allowed === "boolean" ? value.allowed : auth;
  const reason =
    value.reason !== undefined
      ? normalizeReason(value.reason)
      : auth
        ? "authenticated"
        : configured
          ? "unauthenticated"
          : "unconfigured";
  return { allowed, reason };
}

function sanitizeSnapshot(value: unknown): LicenseSnapshot {
  if (!isRecord(value)) {
    throw new Error("LICENSE_NETWORK_ERROR");
  }
  const configured = value.configured === true;
  // Accept both `authenticated` (new contract) and `verified` (legacy shell test mocks).
  const auth = value.authenticated === true || value.verified === true;
  return {
    configured,
    authenticated: auth,
    verified: auth,
    user: sanitizeUser(value.user),
    verification: sanitizeVerification(value.verification, auth, configured),
  };
}

function parseLicenseChangedEvent(value: unknown): LicenseChangedEvent | null {
  if (!isRecord(value)) return null;
  if (typeof value.configured !== "boolean") return null;
  if (typeof value.authenticated !== "boolean" && typeof value.verified !== "boolean") return null;
  const auth = value.authenticated === true || value.verified === true;
  return {
    configured: value.configured,
    authenticated: auth,
    verified: auth,
    reason: normalizeReason(value.reason),
    user: sanitizeUser(value.user),
  };
}

const GOOGLE_AUTH_STATUSES = new Set<LicenseGoogleAuthStatus>([
  "completed",
  "canceled",
  "timeout",
  "error",
]);

function parseGoogleAuthEvent(value: unknown): LicenseGoogleAuthEvent | null {
  if (!isRecord(value)) return null;
  if (typeof value.status !== "string" || !GOOGLE_AUTH_STATUSES.has(value.status as LicenseGoogleAuthStatus)) {
    return null;
  }
  const ev: LicenseGoogleAuthEvent = { status: value.status as LicenseGoogleAuthStatus };
  if (typeof value.code === "string" && value.code.trim() !== "") {
    ev.code = value.code.trim();
  }
  return ev;
}

function extractCodeFromNode(node: unknown): LicenseErrorCode | null {
  if (typeof node === "string") {
    if (STRING_ERROR_CODES.has(node)) return node as LicenseErrorCode;
    const match = STABLE_LICENSE_CODE_RE.exec(node);
    return match ? (match[1] as LicenseErrorCode) : null;
  }
  if (!isRecord(node) && !(node instanceof Error)) return null;
  const obj = node as unknown as Record<string, unknown>;
  const rawCode = obj.code;
  if (typeof rawCode === "number") {
    const mapped = NUMERIC_TO_ERROR_CODE[rawCode];
    if (mapped !== undefined) return mapped;
  }
  if (typeof rawCode === "string" && STRING_ERROR_CODES.has(rawCode)) {
    return rawCode as LicenseErrorCode;
  }
  if (typeof rawCode === "string") {
    const worker = WORKER_ERROR_TO_ERROR_CODE[rawCode];
    if (worker !== undefined) return worker;
  }
  const rawMsg = node instanceof Error ? node.message : obj.message;
  if (typeof rawMsg === "string") {
    if (STRING_ERROR_CODES.has(rawMsg)) return rawMsg as LicenseErrorCode;
    const match = STABLE_LICENSE_CODE_RE.exec(rawMsg);
    if (match) return match[1] as LicenseErrorCode;
  }
  return null;
}

/** Extracts a known stable account/engine error code without inspecting or leaking raw payloads. */
export function extractLicenseErrorCode(err: unknown): LicenseErrorCode | null {
  const direct = extractCodeFromNode(err);
  if (direct !== null) return direct;
  if (isRecord(err) && "err" in err) {
    return extractCodeFromNode(err.err);
  }
  return null;
}

/**
 * Maps an engine error to static Vietnamese UI copy.
 * Fail-closed: unrecognized error text is NEVER surfaced so tokens and API keys
 * cannot leak into UI error state even if a transport or mock throws raw text.
 */
export function formatLicenseEngineError(err: unknown, fallback: string): string {
  const code = extractLicenseErrorCode(err);
  if (code !== null) return LICENSE_ERROR_MESSAGES[code];
  return fallback;
}

/**
 * Locked Q4 startup scrub: removes the legacy plaintext TSX `Storage` session entry once without
 * reading or migrating tokens across the engine boundary.
 */
export async function scrubLegacyLicenseSession(
  storage: LicenseStorage = Storage,
): Promise<boolean> {
  try {
    const removed = await storage.removeItem(LEGACY_LICENSE_SESSION_KEY);
    return removed !== false;
  } catch {
    return false;
  }
}

/** Typed wrapper over all 6 `license.*` engine ops. */
export interface LicenseEngineClient {
  status(): Promise<LicenseSnapshot>;
  refresh(): Promise<LicenseSnapshot>;
  signInWithGoogle(): Promise<LicenseGoogleSignInReply>;
  cancelGoogleSignIn(): Promise<LicenseCancelGoogleSignInReply>;
  signOut(): Promise<LicenseSnapshot>;
  prepareUserWorkspace(userId: string): Promise<LicensePrepareWorkspaceReply>;
}

/** Creates a typed client wrapping the 6 `license.*` ops over an `EngineCaller`. */
export function createLicenseEngineClient(call: EngineCaller): LicenseEngineClient {
  return {
    async status(): Promise<LicenseSnapshot> {
      const raw = await call("license.status", {});
      return sanitizeSnapshot(raw);
    },

    async refresh(): Promise<LicenseSnapshot> {
      const raw = await call("license.refresh", {});
      return sanitizeSnapshot(raw);
    },

    async signInWithGoogle(): Promise<LicenseGoogleSignInReply> {
      const raw = await call("license.signInWithGoogle", {});
      if (!isRecord(raw)) {
        throw new Error("LICENSE_OAUTH_EXCHANGE_FAILED");
      }
      const out: LicenseGoogleSignInReply = {
        pending: raw.pending === true,
        auth_url: sanitizeGoogleAuthUrl(raw.auth_url),
      };
      if (typeof raw.redirect_to === "string") out.redirect_to = raw.redirect_to;
      if (typeof raw.expires_in_ms === "number" && Number.isFinite(raw.expires_in_ms)) {
        out.expires_in_ms = raw.expires_in_ms;
      }
      return out;
    },

    async cancelGoogleSignIn(): Promise<LicenseCancelGoogleSignInReply> {
      const raw = await call("license.cancelGoogleSignIn", {});
      return { canceled: isRecord(raw) ? raw.canceled === true : false };
    },

    async signOut(): Promise<LicenseSnapshot> {
      const raw = await call("license.signOut", {});
      return sanitizeSnapshot(raw);
    },

    async prepareUserWorkspace(userId: string): Promise<LicensePrepareWorkspaceReply> {
      if (!isValidUserId(userId)) {
        throw new Error("INVALID_REQUEST");
      }
      const raw = await call("license.prepareUserWorkspace", { user_id: userId });
      if (!isRecord(raw)) {
        throw new Error("ENGINE_INTERNAL");
      }
      const returnedUserId = raw.user_id;
      const dataDir = raw.data_dir;
      if (returnedUserId !== userId || !isCrossPlatformAbsolutePath(dataDir)) {
        throw new Error("ENGINE_INTERNAL");
      }
      return {
        user_id: returnedUserId,
        data_dir: dataDir,
        migrated: raw.migrated === true,
      };
    },
  };
}

export interface LicenseEngineStoreOptions {
  /** Calls a single NDJSON op on `rsale-license-worker`. */
  call: EngineCaller;
  /** Optional event subscription wiring `license-changed` and `license-google-auth`. */
  subscribe?: EngineEventSubscribe;
  /** Storage implementation scrubbed once on engine activation (defaults to NSH `Storage`). */
  storage?: LicenseStorage;
}

export interface LicenseEngineStore {
  readonly client: LicenseEngineClient;
  readonly modalOpen: SignalCell<boolean>;
  readonly preventClose: SignalCell<boolean>;
  readonly verified: SignalCell<boolean>;
  readonly configured: SignalCell<boolean>;
  readonly loading: SignalCell<boolean>;
  readonly error: SignalCell<string | null>;
  readonly success: SignalCell<string | null>;
  readonly user: SignalCell<LicenseUser | null>;
  readonly verification: SignalCell<AccountVerificationResult | null>;
  readonly googleAuthPending: SignalCell<boolean>;
  readonly googleAuthUrl: SignalCell<string | null>;
  /** True once `runStartupGate()` has completed its initial auth determination (RS #740). */
  readonly gateSettled: SignalCell<boolean>;
  /** Activates engine mode: subscribes to events and runs the Q4 legacy session scrub once. */
  activate(): Promise<void>;
  /** Unsubscribes from engine events (idempotent). */
  dispose(): void;
  /** Processes one engine event (`license-changed` / `license-google-auth`). Returns true if handled. */
  handleEngineEvent(name: string, data: unknown): boolean;
  /** Applies a full redacted `LicenseSnapshot` to the reactive signals. */
  applySnapshot(snapshot: LicenseSnapshot): void;
  /** Fast read-only cached status snapshot (`license.status`). */
  loadStatus(): Promise<LicenseSnapshot | null>;
  /** Slow explicit server verification + token rotation (`license.refresh`). */
  refreshVerification(): Promise<AccountVerificationResult | null>;
  /** Startup auth gate: activates engine mode, checks status, and opens modal if sign-in is required. */
  runStartupGate(): Promise<void>;
  /** Opens the Account modal and refreshes verification state. */
  openModal(): void;
  /** Closes the modal unless `preventClose` is active; cancels pending Google OAuth if waiting. */
  closeModal(): void;
  /** Starts loopback Google OAuth PKCE sign-in via `license.signInWithGoogle`. */
  signInWithGoogle(): Promise<void>;
  /** Cancels a pending loopback Google OAuth sign-in via `license.cancelGoogleSignIn`. */
  cancelGoogleSignIn(): Promise<void>;
  /** Signs out via `license.signOut`, clearing local reactive state. */
  signOut(): Promise<void>;
}

/**
 * Creates a reactive account store backed entirely by `rsale-license-worker` ops and events.
 * Contains no outbound HTTP calls, no polling timers, and never persists tokens in TSX `Storage`.
 */
export function createLicenseEngineStore(options: LicenseEngineStoreOptions): LicenseEngineStore {
  const client = createLicenseEngineClient(options.call);
  const storage = options.storage ?? Storage;

  const modalOpen = signal(false);
  const preventClose = signal(false);
  const verified = signal(false);
  const configured = signal(false);
  const loading = signal(false);
  const error = signal<string | null>(null);
  const success = signal<string | null>(null);
  const user = signal<LicenseUser | null>(null);
  const verification = signal<AccountVerificationResult | null>(null);
  const googleAuthPending = signal(false);
  const googleAuthUrl = signal<string | null>(null);
  const gateSettled = signal(false);

  let loadingCount = 0;
  let scrubbed = false;
  let scrubPromise: Promise<void> | null = null;
  let unsubscribe: (() => void) | null = null;

  function beginLoad(): void {
    loadingCount += 1;
    loading.set(true);
  }

  function endLoad(): void {
    loadingCount = Math.max(0, loadingCount - 1);
    if (loadingCount === 0) loading.set(false);
  }

  function applyVerificationOutcome(result: AccountVerificationResult, isConfigured: boolean): void {
    // Transient failure must never lock out an already-signed-in session (offline grace, Q3).
    if (result.reason === "error" && verified()) return;
    verification.set(result);
    if (result.allowed) {
      verified.set(true);
      preventClose.set(false);
      return;
    }
    verified.set(false);
    preventClose.set(isConfigured);
  }

  function applySnapshot(snapshot: LicenseSnapshot): void {
    configured.set(snapshot.configured);
    user.set(snapshot.user);
    const isAuth = snapshot.authenticated || snapshot.verified;
    applyVerificationOutcome(
      {
        ...snapshot.verification,
        allowed: isAuth && snapshot.verification.allowed,
      },
      snapshot.configured,
    );
  }

  function applyLicenseChangedEvent(ev: LicenseChangedEvent): void {
    configured.set(ev.configured);
    user.set(ev.user);
    const isAuth = ev.authenticated || ev.verified;
    applyVerificationOutcome({ allowed: isAuth, reason: ev.reason }, ev.configured);
  }

  function applyGoogleAuthEvent(ev: LicenseGoogleAuthEvent): void {
    googleAuthPending.set(false);
    googleAuthUrl.set(null);

    if (ev.status === "completed") {
      error.set(null);
      success.set("Đăng nhập bằng Google thành công!");
      void loadStatus();
      return;
    }

    if (ev.status === "canceled") {
      return;
    }

    success.set(null);
    if (ev.status === "timeout") {
      error.set(LICENSE_ERROR_MESSAGES.LICENSE_OAUTH_TIMEOUT);
      return;
    }

    error.set(
      formatLicenseEngineError(ev.code, "Đăng nhập bằng Google thất bại. Vui lòng thử lại."),
    );
  }

  function handleEngineEvent(name: string, data: unknown): boolean {
    if (name === LICENSE_EVENTS.CHANGED) {
      const ev = parseLicenseChangedEvent(data);
      if (ev !== null) applyLicenseChangedEvent(ev);
      return true;
    }
    if (name === LICENSE_EVENTS.GOOGLE_AUTH) {
      const ev = parseGoogleAuthEvent(data);
      if (ev !== null) applyGoogleAuthEvent(ev);
      return true;
    }
    return false;
  }

  async function activate(): Promise<void> {
    if (unsubscribe === null && options.subscribe !== undefined) {
      unsubscribe = options.subscribe((name, data) => {
        handleEngineEvent(name, data);
      });
    }
    if (scrubbed) return;
    if (scrubPromise === null) {
      scrubPromise = scrubLegacyLicenseSession(storage).then((ok) => {
        scrubbed = ok;
        // A failed scrub (removeItem returned false or threw) must be retried on the next activate().
        if (!ok) scrubPromise = null;
      });
    }
    await scrubPromise;
  }

  function dispose(): void {
    if (unsubscribe !== null) {
      const stop = unsubscribe;
      unsubscribe = null;
      stop();
    }
  }

  async function loadStatus(): Promise<LicenseSnapshot | null> {
    try {
      const snap = await client.status();
      applySnapshot(snap);
      return snap;
    } catch (err) {
      error.set(formatLicenseEngineError(err, "Không thể đọc trạng thái tài khoản."));
      return null;
    }
  }

  async function refreshVerification(): Promise<AccountVerificationResult | null> {
    beginLoad();
    error.set(null);
    try {
      const snap = await client.refresh();
      applySnapshot(snap);
      return snap.configured ? snap.verification : null;
    } catch (err) {
      error.set(formatLicenseEngineError(err, "Không thể kiểm tra trạng thái tài khoản."));
      const failed: AccountVerificationResult = { allowed: false, reason: "error" };
      applyVerificationOutcome(failed, configured());
      return failed;
    } finally {
      endLoad();
    }
  }

  async function runStartupGate(): Promise<void> {
    try {
      await activate();
      const snap = await loadStatus();
      if (!snap || !snap.configured) {
        configured.set(false);
        return;
      }
      const res = await refreshVerification();
      if (!res || !res.allowed) {
        preventClose.set(true);
        modalOpen.set(true);
      }
    } finally {
      gateSettled.set(true);
    }
  }

  function openModal(): void {
    error.set(null);
    success.set(null);
    preventClose.set(configured() && !verified());
    modalOpen.set(true);
    void (async () => {
      await activate();
      await refreshVerification();
    })();
  }

  function closeModal(): void {
    if (preventClose()) return;
    if (googleAuthPending()) {
      void cancelGoogleSignIn();
    }
    modalOpen.set(false);
  }

  async function signInWithGoogle(): Promise<void> {
    await activate();
    beginLoad();
    error.set(null);
    success.set(null);
    try {
      const reply = await client.signInWithGoogle();
      if (reply.pending) {
        googleAuthPending.set(true);
        googleAuthUrl.set(reply.auth_url);
      } else {
        googleAuthPending.set(false);
        googleAuthUrl.set(null);
      }
    } catch (err) {
      googleAuthPending.set(false);
      googleAuthUrl.set(null);
      error.set(
        formatLicenseEngineError(err, "Không thể bắt đầu đăng nhập bằng Google. Vui lòng thử lại."),
      );
    } finally {
      endLoad();
    }
  }

  async function cancelGoogleSignIn(): Promise<void> {
    googleAuthPending.set(false);
    googleAuthUrl.set(null);
    try {
      await client.cancelGoogleSignIn();
    } catch {
      // Canceling Google OAuth wait is best-effort for UI state; the worker enforces its own expiry.
    }
  }

  async function signOut(): Promise<void> {
    if (googleAuthPending()) {
      await cancelGoogleSignIn();
    }
    beginLoad();
    error.set(null);
    success.set(null);
    try {
      const snap = await client.signOut();
      applySnapshot(snap);
    } catch (err) {
      error.set(formatLicenseEngineError(err, "Không thể đăng xuất tài khoản."));
    } finally {
      endLoad();
    }
  }

  return {
    client,
    modalOpen,
    preventClose,
    verified,
    configured,
    loading,
    error,
    success,
    user,
    verification,
    googleAuthPending,
    googleAuthUrl,
    gateSettled,
    activate,
    dispose,
    handleEngineEvent,
    applySnapshot,
    loadStatus,
    refreshVerification,
    runStartupGate,
    openModal,
    closeModal,
    signInWithGoogle,
    cancelGoogleSignIn,
    signOut,
  };
}
