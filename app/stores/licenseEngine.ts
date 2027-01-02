/**
 * RS-V4 #230: TSX adapter and reactive store for `license.*` ops on `rsale-wa-worker`.
 *
 * Mirrors the NDJSON contract of the `license.*` ops written down in
 * `docs/v4/license-move-to-engine.md` (Q1–Q4 locked 13/12/2026):
 * - All 10 `license.*` ops (read-only Fast `license.status`, Slow effect `license.refresh`,
 *   `license.plans`, `license.paymentStatus`, `license.signIn`, `license.register`,
 *   `license.signOut`, `license.revokeDevice`, `license.createPayment`,
 *   Fast effect `license.stopPaymentPolling`).
 * - Reactive NSH signals synchronized by `license-changed` and `license-payment-updated`.
 * - Q4 one-time startup scrub: deletes the legacy TSX session key once on activation;
 *   never reads, migrates, or writes tokens in TSX `Storage`.
 * - Zero outbound HTTP, zero polling timers, zero native module imports, zero env reads.
 * - Fail-closed error mapping: stable engine error codes map to static Vietnamese copy so
 *   passwords and tokens can never leak into UI error banners.
 */
import { Storage, signal } from "nsh";
import {
  formatLicenseDate,
  formatVnd,
  licenseInitials,
  transferMemoFor,
} from "./licenseFormat";

export { formatLicenseDate, formatVnd, licenseInitials, transferMemoFor };

/** Legacy TSX `Storage` key scrubbed once on engine activation (Q4). */
export const LEGACY_LICENSE_SESSION_KEY = "rustsale_license_session";

/** Unsolicited engine event names (kebab-case per `WORKER_PROTOCOL.md` §8 and #214 S1). */
export const LICENSE_EVENTS = {
  CHANGED: "license-changed",
  PAYMENT_UPDATED: "license-payment-updated",
  GOOGLE_AUTH: "license-google-auth",
} as const;

export const LICENSE_ENGINE_READ_OPS = [
  "license.status",
  "license.plans",
  "license.paymentStatus",
] as const;

export const LICENSE_ENGINE_EFFECT_OPS = [
  "license.refresh",
  "license.signIn",
  "license.signInWithGoogle",
  "license.cancelGoogleSignIn",
  "license.register",
  "license.signOut",
  "license.revokeDevice",
  "license.createPayment",
  "license.stopPaymentPolling",
] as const;

export const LICENSE_ENGINE_OPS = [
  ...LICENSE_ENGINE_READ_OPS,
  ...LICENSE_ENGINE_EFFECT_OPS,
] as const;

export type LicenseEngineOp = (typeof LICENSE_ENGINE_OPS)[number];

/** Minimal transport boundary so this adapter plugs straight into `EngineClient` at cut-over. */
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

export interface HardwareInfo {
  hardware_id: string;
  hostname: string;
  os_info: string;
}

export interface LicenseUser {
  id: string;
  email: string;
}

export interface UserDevice {
  id: string;
  user_id: string;
  hardware_id: string;
  device_name: string;
  os_info: string;
  status: "active" | "blocked" | string;
  last_active: string;
  created_at: string;
}

export type VerificationReason =
  | "device_registered"
  | "existing_device"
  | "subscription_expired"
  | "device_limit_exceeded"
  | "device_blocked"
  | "unauthenticated"
  | "unconfigured"
  | "error";

export interface DeviceVerificationResult {
  allowed: boolean;
  reason: VerificationReason;
  device_id?: string;
  plan_id?: string;
  expires_at?: string;
  max_devices?: number;
  current_devices?: number;
}

export interface SubscriptionPlan {
  id: string;
  name: string;
  price: number;
  duration_days: number;
  max_devices: number;
  description: string;
  badge_text?: string;
  is_active: boolean;
  sort_order: number;
}

export interface PaymentTransaction {
  id: string;
  order_code: number;
  user_id: string;
  amount: number;
  provider: "payos" | "sepay" | "vietqr" | string;
  plan_id: string;
  duration_days: number;
  status: "pending" | "completed" | "failed" | "canceled" | string;
  payment_url?: string;
  qr_code_url?: string;
  created_at: string;
}

export type LicenseTab = "status" | "devices" | "upgrade" | "auth";

/** Redacted license snapshot returned over NDJSON. Never holds session tokens. */
export interface LicenseSnapshot {
  configured: boolean;
  verified: boolean;
  hardware: HardwareInfo;
  user: LicenseUser | null;
  verification: DeviceVerificationResult;
  devices: UserDevice[];
  active_payment: PaymentTransaction | null;
  polling: boolean;
}

export interface LicensePlansReply {
  plans: SubscriptionPlan[];
  fallback: boolean;
}

export interface LicensePaymentStatusReply {
  transaction: PaymentTransaction | null;
  polling: boolean;
}

export interface LicenseRegisterReply {
  ok: boolean;
}

export interface LicenseCreatePaymentReply {
  transaction: PaymentTransaction;
  polling: boolean;
}

export interface LicenseStopPaymentPollingReply {
  stopped: boolean;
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

export type LicenseGoogleAuthStatus = "completed" | "canceled" | "timeout" | "error";

/** Payload for `{"event":"license-google-auth","data":...}` (snake_case, no tokens). */
export interface LicenseGoogleAuthEvent {
  status: LicenseGoogleAuthStatus;
  code?: string;
}

/** Payload for `{"event":"license-changed","data":...}` (snake_case, no tokens). */
export interface LicenseChangedEvent {
  configured: boolean;
  verified: boolean;
  reason: VerificationReason;
  user?: LicenseUser | null;
  plan_id?: string;
  expires_at?: string;
  max_devices?: number;
  current_devices?: number;
}

/** Payload for `{"event":"license-payment-updated","data":...}` (snake_case, QR URL only). */
export interface LicensePaymentUpdatedEvent {
  order_code: number;
  plan_id: string;
  status: "pending" | "completed" | "failed" | "canceled" | string;
  polling: boolean;
  qr_code_url?: string;
  transfer_memo: string;
}

/** Offline fallback plans (exact parity with `app/stores/license.ts`). */
export const DEFAULT_LICENSE_PLANS: readonly SubscriptionPlan[] = [
  {
    id: "pro",
    name: "PRO Plan",
    price: 199000,
    duration_days: 30,
    max_devices: 3,
    description: "Bao gồm 3 thiết bị + đầy đủ tính năng Scraper & Zalo/Email Outreach.",
    badge_text: "PRO Plan",
    is_active: true,
    sort_order: 1,
  },
  {
    id: "enterprise",
    name: "ENTERPRISE Plan",
    price: 499000,
    duration_days: 30,
    max_devices: 10,
    description: "Bao gồm 10 thiết bị + tốc độ Scraper ưu tiên & hỗ trợ 24/7.",
    badge_text: "ENTERPRISE Plan",
    is_active: true,
    sort_order: 2,
  },
];

/** Stable numeric and string error codes of the `license.*` ops (`docs/v4/license-move-to-engine.md`). */
export const LICENSE_ERROR_CODES = {
  UNCONFIGURED: -230,
  UNAUTHENTICATED: -231,
  INVALID_CREDENTIALS: -232,
  NETWORK_ERROR: -233,
  DEVICE_NOT_FOUND: -234,
  PAYMENT_FAILED: -235,
  SECRET_STORE_ERROR: -236,
  INVALID_REQUEST: -100,
  UNSUPPORTED_OP: -104,
  BUSY: -108,
  INTERNAL: -109,
} as const;

export type LicenseErrorCode =
  | "LICENSE_UNCONFIGURED"
  | "LICENSE_UNAUTHENTICATED"
  | "LICENSE_INVALID_CREDENTIALS"
  | "LICENSE_NETWORK_ERROR"
  | "LICENSE_DEVICE_NOT_FOUND"
  | "LICENSE_PAYMENT_FAILED"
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
  LICENSE_UNCONFIGURED: "Chưa cấu hình máy chủ bản quyền.",
  LICENSE_UNAUTHENTICATED: "Phiên đăng nhập không hợp lệ hoặc đã hết hạn. Vui lòng đăng nhập lại.",
  LICENSE_INVALID_CREDENTIALS: "Email hoặc mật khẩu không đúng. Vui lòng kiểm tra lại.",
  LICENSE_NETWORK_ERROR: "Không thể kết nối đến máy chủ bản quyền. Vui lòng thử lại.",
  LICENSE_DEVICE_NOT_FOUND: "Không tìm thấy thiết bị cần thu hồi.",
  LICENSE_PAYMENT_FAILED: "Không thể tạo hoặc xử lý đơn thanh toán. Vui lòng thử lại.",
  LICENSE_SECRET_STORE_ERROR: "Không thể lưu hoặc đọc phiên bản quyền trên thiết bị này.",
  LICENSE_OAUTH_DENIED: "Đăng nhập Google bị huỷ hoặc từ chối quyền truy cập.",
  LICENSE_OAUTH_TIMEOUT: "Hết thời gian chờ xác nhận đăng nhập Google. Vui lòng thử lại.",
  LICENSE_OAUTH_EXCHANGE_FAILED: "Không thể hoàn tất xác thực với máy chủ bản quyền. Vui lòng thử lại.",
  LICENSE_OAUTH_INVALID_CALLBACK: "Phản hồi đăng nhập Google không hợp lệ. Vui lòng thử lại.",
  INVALID_REQUEST: "Thông tin yêu cầu bản quyền không hợp lệ.",
  UNSUPPORTED_OP: "Phiên bản engine hiện tại chưa hỗ trợ thao tác bản quyền này.",
  ENGINE_BUSY: "Đang xử lý yêu cầu bản quyền khác. Vui lòng thử lại sau giây lát.",
  ENGINE_INTERNAL: "Lỗi nội bộ từ dịch vụ bản quyền. Vui lòng thử lại.",
  ENGINE_NOT_RUNNING: "Dịch vụ bản quyền chưa sẵn sàng. Vui lòng thử lại sau giây lát.",
  ENGINE_DEAD: "Dịch vụ bản quyền đã dừng bất ngờ. Vui lòng khởi động lại ứng dụng.",
  ENGINE_STOPPED: "Dịch vụ bản quyền đang dừng.",
};

const NUMERIC_TO_ERROR_CODE: Record<number, LicenseErrorCode> = {
  [LICENSE_ERROR_CODES.UNCONFIGURED]: "LICENSE_UNCONFIGURED",
  [LICENSE_ERROR_CODES.UNAUTHENTICATED]: "LICENSE_UNAUTHENTICATED",
  [LICENSE_ERROR_CODES.INVALID_CREDENTIALS]: "LICENSE_INVALID_CREDENTIALS",
  [LICENSE_ERROR_CODES.NETWORK_ERROR]: "LICENSE_NETWORK_ERROR",
  [LICENSE_ERROR_CODES.DEVICE_NOT_FOUND]: "LICENSE_DEVICE_NOT_FOUND",
  [LICENSE_ERROR_CODES.PAYMENT_FAILED]: "LICENSE_PAYMENT_FAILED",
  [LICENSE_ERROR_CODES.SECRET_STORE_ERROR]: "LICENSE_SECRET_STORE_ERROR",
  [LICENSE_ERROR_CODES.INVALID_REQUEST]: "INVALID_REQUEST",
  [LICENSE_ERROR_CODES.UNSUPPORTED_OP]: "UNSUPPORTED_OP",
  [LICENSE_ERROR_CODES.BUSY]: "ENGINE_BUSY",
  [LICENSE_ERROR_CODES.INTERNAL]: "ENGINE_INTERNAL",
};

const STRING_ERROR_CODES = new Set<string>(Object.keys(LICENSE_ERROR_MESSAGES));

/** Transport-level `WorkerError` codes (EngineClient) mapped to the stable engine error codes. */
const WORKER_ERROR_TO_ERROR_CODE: Record<string, LicenseErrorCode> = {
  WORKER_DEAD: "ENGINE_DEAD",
  WORKER_CLOSED: "ENGINE_STOPPED",
  WORKER_EXITED: "ENGINE_NOT_RUNNING",
  TIMEOUT: "ENGINE_NOT_RUNNING",
  STDIN_FULL: "ENGINE_NOT_RUNNING",
};

const STABLE_LICENSE_CODE_RE =
  /\b(LICENSE_UNCONFIGURED|LICENSE_UNAUTHENTICATED|LICENSE_INVALID_CREDENTIALS|LICENSE_NETWORK_ERROR|LICENSE_DEVICE_NOT_FOUND|LICENSE_PAYMENT_FAILED|LICENSE_SECRET_STORE_ERROR|LICENSE_OAUTH_DENIED|LICENSE_OAUTH_TIMEOUT|LICENSE_OAUTH_EXCHANGE_FAILED|LICENSE_OAUTH_INVALID_CALLBACK)\b/u;

const VERIFICATION_REASONS = new Set<VerificationReason>([
  "device_registered",
  "existing_device",
  "subscription_expired",
  "device_limit_exceeded",
  "device_blocked",
  "unauthenticated",
  "unconfigured",
  "error",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizeReason(value: unknown): VerificationReason {
  if (typeof value === "string" && VERIFICATION_REASONS.has(value as VerificationReason)) {
    return value as VerificationReason;
  }
  return "error";
}

function sanitizeHttpsUrl(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed.startsWith("https://")) return undefined;
  return trimmed;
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

function sanitizeHardware(value: unknown): HardwareInfo {
  if (!isRecord(value)) {
    return { hardware_id: "", hostname: "", os_info: "" };
  }
  return {
    hardware_id: typeof value.hardware_id === "string" ? value.hardware_id : "",
    hostname: typeof value.hostname === "string" ? value.hostname : "",
    os_info: typeof value.os_info === "string" ? value.os_info : "",
  };
}

function sanitizeVerification(value: unknown): DeviceVerificationResult {
  if (!isRecord(value)) {
    return { allowed: false, reason: "error" };
  }
  const out: DeviceVerificationResult = {
    allowed: value.allowed === true,
    reason: normalizeReason(value.reason),
  };
  if (typeof value.device_id === "string") out.device_id = value.device_id;
  if (typeof value.plan_id === "string") out.plan_id = value.plan_id;
  if (typeof value.expires_at === "string") out.expires_at = value.expires_at;
  if (typeof value.max_devices === "number" && Number.isFinite(value.max_devices)) {
    out.max_devices = value.max_devices;
  }
  if (typeof value.current_devices === "number" && Number.isFinite(value.current_devices)) {
    out.current_devices = value.current_devices;
  }
  return out;
}

function sanitizeDevice(value: unknown): UserDevice | null {
  if (!isRecord(value)) return null;
  if (typeof value.id !== "string" || typeof value.hardware_id !== "string") return null;
  return {
    id: value.id,
    user_id: typeof value.user_id === "string" ? value.user_id : "",
    hardware_id: value.hardware_id,
    device_name: typeof value.device_name === "string" ? value.device_name : "",
    os_info: typeof value.os_info === "string" ? value.os_info : "",
    status: typeof value.status === "string" ? value.status : "active",
    last_active: typeof value.last_active === "string" ? value.last_active : "",
    created_at: typeof value.created_at === "string" ? value.created_at : "",
  };
}

function sanitizeTransaction(value: unknown): PaymentTransaction | null {
  if (!isRecord(value)) return null;
  if (typeof value.order_code !== "number" || !Number.isFinite(value.order_code) || value.order_code <= 0) {
    return null;
  }
  const out: PaymentTransaction = {
    id: typeof value.id === "string" ? value.id : "",
    order_code: value.order_code,
    user_id: typeof value.user_id === "string" ? value.user_id : "",
    amount: typeof value.amount === "number" && Number.isFinite(value.amount) ? value.amount : 0,
    provider: typeof value.provider === "string" ? value.provider : "sepay",
    plan_id: typeof value.plan_id === "string" ? value.plan_id : "pro",
    duration_days:
      typeof value.duration_days === "number" && Number.isFinite(value.duration_days)
        ? value.duration_days
        : 30,
    status: typeof value.status === "string" ? value.status : "pending",
    created_at: typeof value.created_at === "string" ? value.created_at : "",
  };
  const paymentUrl = sanitizeHttpsUrl(value.payment_url);
  if (paymentUrl !== undefined) out.payment_url = paymentUrl;
  const qrCodeUrl = sanitizeHttpsUrl(value.qr_code_url);
  if (qrCodeUrl !== undefined) out.qr_code_url = qrCodeUrl;
  return out;
}

function sanitizePlan(value: unknown): SubscriptionPlan | null {
  if (!isRecord(value)) return null;
  if (typeof value.id !== "string" || typeof value.name !== "string") return null;
  const out: SubscriptionPlan = {
    id: value.id,
    name: value.name,
    price: typeof value.price === "number" && Number.isFinite(value.price) ? value.price : 0,
    duration_days:
      typeof value.duration_days === "number" && Number.isFinite(value.duration_days)
        ? value.duration_days
        : 30,
    max_devices:
      typeof value.max_devices === "number" && Number.isFinite(value.max_devices)
        ? value.max_devices
        : 1,
    description: typeof value.description === "string" ? value.description : "",
    is_active: value.is_active !== false,
    sort_order: typeof value.sort_order === "number" && Number.isFinite(value.sort_order) ? value.sort_order : 0,
  };
  if (typeof value.badge_text === "string") out.badge_text = value.badge_text;
  return out;
}

function sanitizeSnapshot(value: unknown): LicenseSnapshot {
  if (!isRecord(value)) {
    throw new Error("LICENSE_NETWORK_ERROR");
  }
  const devices = Array.isArray(value.devices)
    ? value.devices.map(sanitizeDevice).filter((d): d is UserDevice => d !== null)
    : [];
  return {
    configured: value.configured === true,
    verified: value.verified === true,
    hardware: sanitizeHardware(value.hardware),
    user: sanitizeUser(value.user),
    verification: sanitizeVerification(value.verification),
    devices,
    active_payment: sanitizeTransaction(value.active_payment),
    polling: value.polling === true,
  };
}

function parseLicenseChangedEvent(value: unknown): LicenseChangedEvent | null {
  if (!isRecord(value)) return null;
  if (typeof value.configured !== "boolean" || typeof value.verified !== "boolean") return null;
  const ev: LicenseChangedEvent = {
    configured: value.configured,
    verified: value.verified,
    reason: normalizeReason(value.reason),
    user: sanitizeUser(value.user),
  };
  if (typeof value.plan_id === "string") ev.plan_id = value.plan_id;
  if (typeof value.expires_at === "string") ev.expires_at = value.expires_at;
  if (typeof value.max_devices === "number" && Number.isFinite(value.max_devices)) {
    ev.max_devices = value.max_devices;
  }
  if (typeof value.current_devices === "number" && Number.isFinite(value.current_devices)) {
    ev.current_devices = value.current_devices;
  }
  return ev;
}

function parsePaymentUpdatedEvent(value: unknown): LicensePaymentUpdatedEvent | null {
  if (!isRecord(value)) return null;
  if (
    typeof value.order_code !== "number" ||
    !Number.isFinite(value.order_code) ||
    value.order_code <= 0 ||
    typeof value.plan_id !== "string" ||
    typeof value.status !== "string" ||
    typeof value.polling !== "boolean"
  ) {
    return null;
  }
  const ev: LicensePaymentUpdatedEvent = {
    order_code: value.order_code,
    plan_id: value.plan_id,
    status: value.status,
    polling: value.polling,
    transfer_memo:
      typeof value.transfer_memo === "string" && value.transfer_memo.trim() !== ""
        ? value.transfer_memo
        : transferMemoFor(value.order_code),
  };
  const qr = sanitizeHttpsUrl(value.qr_code_url);
  if (qr !== undefined) ev.qr_code_url = qr;
  return ev;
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

/** Extracts a known stable license/engine error code without inspecting or leaking raw payloads. */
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
 * Fail-closed: unrecognized error text is NEVER surfaced so tokens, API keys, and passwords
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

/** Typed wrapper over all 12 `license.*` engine ops. */
export interface LicenseEngineClient {
  status(): Promise<LicenseSnapshot>;
  refresh(): Promise<LicenseSnapshot>;
  plans(): Promise<LicensePlansReply>;
  paymentStatus(orderCode?: number): Promise<LicensePaymentStatusReply>;
  signIn(email: string, password: string): Promise<LicenseSnapshot>;
  signInWithGoogle(): Promise<LicenseGoogleSignInReply>;
  cancelGoogleSignIn(): Promise<LicenseCancelGoogleSignInReply>;
  register(email: string, password: string): Promise<LicenseRegisterReply>;
  signOut(): Promise<LicenseSnapshot>;
  revokeDevice(deviceId: string): Promise<LicenseSnapshot>;
  createPayment(planId: string): Promise<LicenseCreatePaymentReply>;
  stopPaymentPolling(cancelOrder?: boolean): Promise<LicenseStopPaymentPollingReply>;
}

/** Creates a typed client wrapping the 12 `license.*` ops over an `EngineCaller`. */
export function createLicenseEngineClient(call: EngineCaller): LicenseEngineClient {
  return {
    async status(): Promise<LicenseSnapshot> {
      // `license.status` is Fast read-only in `rsale-wa-worker`; never pass `refresh: true`.
      const raw = await call("license.status", {});
      return sanitizeSnapshot(raw);
    },

    async refresh(): Promise<LicenseSnapshot> {
      const raw = await call("license.refresh", {});
      return sanitizeSnapshot(raw);
    },

    async plans(): Promise<LicensePlansReply> {
      const raw = await call("license.plans", {});
      if (!isRecord(raw) || !Array.isArray(raw.plans)) {
        return { plans: [...DEFAULT_LICENSE_PLANS], fallback: true };
      }
      const parsed = raw.plans.map(sanitizePlan).filter((p): p is SubscriptionPlan => p !== null);
      if (parsed.length === 0) {
        return { plans: [...DEFAULT_LICENSE_PLANS], fallback: true };
      }
      return { plans: parsed, fallback: raw.fallback === true };
    },

    async paymentStatus(orderCode?: number): Promise<LicensePaymentStatusReply> {
      const args: Record<string, unknown> = orderCode !== undefined ? { order_code: orderCode } : {};
      const raw = await call("license.paymentStatus", args);
      if (!isRecord(raw)) {
        return { transaction: null, polling: false };
      }
      return {
        transaction: sanitizeTransaction(raw.transaction),
        polling: raw.polling === true,
      };
    },

    async signIn(email: string, password: string): Promise<LicenseSnapshot> {
      const raw = await call("license.signIn", { email, password });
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

    async register(email: string, password: string): Promise<LicenseRegisterReply> {
      const raw = await call("license.register", { email, password });
      return { ok: isRecord(raw) ? raw.ok !== false : true };
    },

    async signOut(): Promise<LicenseSnapshot> {
      const raw = await call("license.signOut", {});
      return sanitizeSnapshot(raw);
    },

    async revokeDevice(deviceId: string): Promise<LicenseSnapshot> {
      const raw = await call("license.revokeDevice", { device_id: deviceId });
      return sanitizeSnapshot(raw);
    },

    async createPayment(planId: string): Promise<LicenseCreatePaymentReply> {
      const raw = await call("license.createPayment", { plan_id: planId });
      if (!isRecord(raw)) {
        throw new Error("LICENSE_PAYMENT_FAILED");
      }
      const tx = sanitizeTransaction(raw.transaction);
      if (tx === null) {
        throw new Error("LICENSE_PAYMENT_FAILED");
      }
      return {
        transaction: tx,
        polling: raw.polling === true,
      };
    },

    async stopPaymentPolling(cancelOrder?: boolean): Promise<LicenseStopPaymentPollingReply> {
      const args: Record<string, unknown> =
        cancelOrder !== undefined ? { cancel_order: cancelOrder } : {};
      const raw = await call("license.stopPaymentPolling", args);
      return { stopped: isRecord(raw) ? raw.stopped !== false : true };
    },
  };
}

export interface LicenseEngineStoreOptions {
  /** Calls a single NDJSON op on `rsale-wa-worker`. */
  call: EngineCaller;
  /** Optional event subscription wiring `license-changed` and `license-payment-updated`. */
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
  readonly tab: SignalCell<LicenseTab>;
  readonly user: SignalCell<LicenseUser | null>;
  readonly hwInfo: SignalCell<HardwareInfo | null>;
  readonly verification: SignalCell<DeviceVerificationResult | null>;
  readonly devices: SignalCell<UserDevice[]>;
  readonly plans: SignalCell<SubscriptionPlan[]>;
  readonly selectedPlan: SignalCell<string>;
  readonly transaction: SignalCell<PaymentTransaction | null>;
  readonly polling: SignalCell<boolean>;
  readonly googleAuthPending: SignalCell<boolean>;
  readonly googleAuthUrl: SignalCell<string | null>;
  /** Activates engine mode: subscribes to events and runs the Q4 legacy session scrub once. */
  activate(): Promise<void>;
  /** Unsubscribes from engine events (idempotent). */
  dispose(): void;
  /** Processes one engine event (`license-changed` / `license-payment-updated` / `license-google-auth`). Returns true if handled. */
  handleEngineEvent(name: string, data: unknown): boolean;
  /** Applies a full redacted `LicenseSnapshot` to the reactive signals. */
  applySnapshot(snapshot: LicenseSnapshot): void;
  /** Fast read-only cached status snapshot (`license.status`). */
  loadStatus(): Promise<LicenseSnapshot | null>;
  /** Slow explicit server verification + token rotation (`license.refresh`). */
  refreshVerification(): Promise<DeviceVerificationResult | null>;
  /** Loads subscription plans with offline fallback (`license.plans`). */
  loadPlans(): Promise<SubscriptionPlan[]>;
  /** Queries active payment or one specific order (`license.paymentStatus`). */
  getPaymentStatus(orderCode?: number): Promise<LicensePaymentStatusReply | null>;
  /** Startup license gate: activates engine mode, checks status, and opens modal if activation is required. */
  runStartupGate(): Promise<void>;
  /** Opens the license modal and loads plans + refreshed status. */
  openModal(): void;
  /** Closes the modal unless `preventClose` is active; stops polling without canceling the order. */
  closeModal(): void;
  /** Authenticates via `license.signIn` (tokens stay inside `rsale-wa-worker`). */
  signIn(email: string, password: string): Promise<void>;
  /** Starts loopback Google OAuth PKCE sign-in via `license.signInWithGoogle`. */
  signInWithGoogle(): Promise<void>;
  /** Cancels a pending loopback Google OAuth sign-in via `license.cancelGoogleSignIn`. */
  cancelGoogleSignIn(): Promise<void>;
  /** Registers an account via `license.register`; leaves current session untouched. */
  register(email: string, password: string): Promise<boolean>;
  /** Signs out via `license.signOut`, clearing local reactive state. */
  signOut(): Promise<void>;
  /** Revokes a registered device via `license.revokeDevice`. */
  revokeDevice(deviceId: string): Promise<void>;
  /** Selects a plan; cancels any active payment order for a different plan. */
  selectPlan(planId: string): void;
  /** Creates a VietQR/SePay payment order via `license.createPayment` (engine runs polling). */
  createPayment(planId?: string): Promise<void>;
  /** Stops engine-side payment polling via `license.stopPaymentPolling`. */
  stopPaymentPolling(cancelOrder?: boolean): Promise<void>;
  /** Cancels the current pending payment order and stops engine polling. */
  resetPayment(): Promise<void>;
}

/**
 * Creates a reactive license store backed entirely by `rsale-wa-worker` ops and events.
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
  const tab = signal<LicenseTab>("status");
  const user = signal<LicenseUser | null>(null);
  const hwInfo = signal<HardwareInfo | null>(null);
  const verification = signal<DeviceVerificationResult | null>(null);
  const devices = signal<UserDevice[]>([]);
  const plans = signal<SubscriptionPlan[]>([...DEFAULT_LICENSE_PLANS]);
  const selectedPlan = signal<string>("pro");
  const transaction = signal<PaymentTransaction | null>(null);
  const polling = signal(false);
  const googleAuthPending = signal(false);
  const googleAuthUrl = signal<string | null>(null);

  let loadingCount = 0;
  let scrubbed = false;
  let scrubPromise: Promise<void> | null = null;
  let unsubscribe: (() => void) | null = null;
  let locallyCanceledOrderCode: number | null = null;

  function beginLoad(): void {
    loadingCount += 1;
    loading.set(true);
  }

  function endLoad(): void {
    loadingCount = Math.max(0, loadingCount - 1);
    if (loadingCount === 0) loading.set(false);
  }

  function applyVerificationOutcome(result: DeviceVerificationResult, isConfigured: boolean): void {
    // Transient failure must never lock out an already-verified session (`license.ts:487`, Q3).
    if (result.reason === "error" && verified()) return;
    verification.set(result);
    if (result.allowed) {
      verified.set(true);
      preventClose.set(false);
      return;
    }
    verified.set(false);
    preventClose.set(isConfigured);
    if (result.reason === "unauthenticated") {
      tab.set("auth");
    } else if (
      result.reason === "subscription_expired" ||
      result.reason === "device_limit_exceeded"
    ) {
      tab.set("upgrade");
    }
  }

  function applySnapshot(snapshot: LicenseSnapshot): void {
    configured.set(snapshot.configured);
    hwInfo.set(snapshot.hardware);
    user.set(snapshot.user);
    devices.set([...snapshot.devices]);
    transaction.set(snapshot.active_payment);
    polling.set(snapshot.polling);
    applyVerificationOutcome(
      {
        ...snapshot.verification,
        allowed: snapshot.verified && snapshot.verification.allowed,
      },
      snapshot.configured,
    );
  }

  function applyLicenseChangedEvent(ev: LicenseChangedEvent): void {
    configured.set(ev.configured);
    const nextUser = ev.user ?? null;
    user.set(nextUser);

    if (ev.reason === "unauthenticated" || ev.reason === "unconfigured" || nextUser === null) {
      devices.set([]);
      if (ev.reason === "unauthenticated" || nextUser === null) {
        transaction.set(null);
        polling.set(false);
      }
    }

    const prev = verification();
    const nextVerification: DeviceVerificationResult = {
      allowed: ev.verified,
      reason: ev.reason,
      ...(prev?.device_id !== undefined && ev.verified ? { device_id: prev.device_id } : {}),
      ...(ev.plan_id !== undefined ? { plan_id: ev.plan_id } : {}),
      ...(ev.expires_at !== undefined ? { expires_at: ev.expires_at } : {}),
      ...(ev.max_devices !== undefined ? { max_devices: ev.max_devices } : {}),
      ...(ev.current_devices !== undefined ? { current_devices: ev.current_devices } : {}),
    };
    applyVerificationOutcome(nextVerification, ev.configured);
  }

  function planDetailsFor(planId: string): { amount: number; durationDays: number } {
    const found = plans().find((p) => p.id === planId);
    if (found) return { amount: found.price, durationDays: found.duration_days };
    return {
      amount: planId === "enterprise" ? 499000 : 199000,
      durationDays: 30,
    };
  }

  function applyPaymentUpdatedEvent(ev: LicensePaymentUpdatedEvent): void {
    polling.set(ev.polling);

    if (ev.status === "completed") {
      locallyCanceledOrderCode = null;
      polling.set(false);
      transaction.set(null);
      error.set(null);
      success.set("Thanh toán thành công! Gói bản quyền của bạn đã được gia hạn.");
      tab.set("status");
      return;
    }

    if (ev.status === "failed" || ev.status === "canceled") {
      polling.set(false);
      transaction.set(null);
      if (ev.status === "canceled" && locallyCanceledOrderCode === ev.order_code) {
        locallyCanceledOrderCode = null;
        return;
      }
      locallyCanceledOrderCode = null;
      success.set(null);
      error.set("Đơn thanh toán đã bị huỷ hoặc thất bại. Vui lòng tạo đơn mới.");
      return;
    }

    const current = transaction();
    if (current && current.order_code === ev.order_code) {
      const nextQr = ev.qr_code_url ?? current.qr_code_url;
      transaction.set({
        ...current,
        plan_id: ev.plan_id,
        status: ev.status,
        ...(nextQr !== undefined ? { qr_code_url: nextQr } : {}),
      });
      return;
    }

    const { amount, durationDays } = planDetailsFor(ev.plan_id);
    transaction.set({
      id: "",
      order_code: ev.order_code,
      user_id: user()?.id ?? "",
      amount,
      provider: "sepay",
      plan_id: ev.plan_id,
      duration_days: durationDays,
      status: ev.status,
      ...(ev.qr_code_url !== undefined ? { qr_code_url: ev.qr_code_url } : {}),
      created_at: "",
    });
  }

  function applyGoogleAuthEvent(ev: LicenseGoogleAuthEvent): void {
    googleAuthPending.set(false);
    googleAuthUrl.set(null);

    if (ev.status === "completed") {
      error.set(null);
      success.set("Đăng nhập bằng Google thành công!");
      if (verified()) {
        tab.set("status");
      }
      void loadStatus().then((snap) => {
        if (snap && snap.verified && snap.verification.allowed && tab() === "auth") {
          tab.set("status");
        }
      });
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
    if (name === LICENSE_EVENTS.PAYMENT_UPDATED) {
      const ev = parsePaymentUpdatedEvent(data);
      if (ev !== null) applyPaymentUpdatedEvent(ev);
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
      error.set(formatLicenseEngineError(err, "Không thể đọc trạng thái bản quyền."));
      return null;
    }
  }

  async function refreshVerification(): Promise<DeviceVerificationResult | null> {
    beginLoad();
    error.set(null);
    try {
      const snap = await client.refresh();
      applySnapshot(snap);
      return snap.configured ? snap.verification : null;
    } catch (err) {
      error.set(formatLicenseEngineError(err, "Không thể kiểm tra trạng thái bản quyền."));
      const failed: DeviceVerificationResult = { allowed: false, reason: "error" };
      applyVerificationOutcome(failed, configured());
      return failed;
    } finally {
      endLoad();
    }
  }

  async function loadPlans(): Promise<SubscriptionPlan[]> {
    try {
      const reply = await client.plans();
      const next = reply.plans.length > 0 ? reply.plans : [...DEFAULT_LICENSE_PLANS];
      plans.set(next);
      if (!next.some((p) => p.id === selectedPlan())) {
        const first = next[0];
        if (first !== undefined) selectedPlan.set(first.id);
      }
      return next;
    } catch {
      const fallback = [...DEFAULT_LICENSE_PLANS];
      plans.set(fallback);
      return fallback;
    }
  }

  async function getPaymentStatus(orderCode?: number): Promise<LicensePaymentStatusReply | null> {
    try {
      const reply = await client.paymentStatus(orderCode);
      const tx = reply.transaction;
      if (tx !== null && (tx.status === "completed" || tx.status === "failed" || tx.status === "canceled")) {
        applyPaymentUpdatedEvent({
          order_code: tx.order_code,
          plan_id: tx.plan_id,
          status: tx.status,
          polling: false,
          ...(tx.qr_code_url !== undefined ? { qr_code_url: tx.qr_code_url } : {}),
          transfer_memo: transferMemoFor(tx.order_code),
        });
      } else if (orderCode === undefined || tx !== null) {
        transaction.set(tx);
        polling.set(reply.polling);
      }
      return reply;
    } catch (err) {
      error.set(formatLicenseEngineError(err, "Không thể kiểm tra trạng thái thanh toán."));
      return null;
    }
  }

  async function runStartupGate(): Promise<void> {
    await activate();
    const snap = await loadStatus();
    if (!snap || !snap.configured) {
      configured.set(false);
      return;
    }
    await loadPlans();
    const res = await refreshVerification();
    if (!res || !res.allowed) {
      preventClose.set(true);
      modalOpen.set(true);
    }
  }

  function openModal(): void {
    error.set(null);
    success.set(null);
    preventClose.set(configured() && !verified());
    modalOpen.set(true);
    void (async () => {
      await activate();
      await loadPlans();
      await refreshVerification();
    })();
  }

  function closeModal(): void {
    if (preventClose()) return;
    void stopPaymentPolling(false);
    if (googleAuthPending()) {
      void cancelGoogleSignIn();
    }
    modalOpen.set(false);
  }

  async function signIn(email: string, password: string): Promise<void> {
    const trimmedEmail = email.trim();
    if (trimmedEmail === "" || password === "") {
      error.set("Vui lòng nhập đầy đủ Email và Mật khẩu.");
      return;
    }
    if (googleAuthPending()) {
      await cancelGoogleSignIn();
    }
    beginLoad();
    error.set(null);
    success.set(null);
    try {
      const snap = await client.signIn(trimmedEmail, password);
      applySnapshot(snap);
      success.set("Đăng nhập thành công!");
      if (snap.verified && snap.verification.allowed) {
        tab.set("status");
      }
    } catch (err) {
      error.set(
        formatLicenseEngineError(err, "Đăng nhập thất bại. Vui lòng kiểm tra lại thông tin."),
      );
    } finally {
      endLoad();
    }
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

  async function register(email: string, password: string): Promise<boolean> {
    const trimmedEmail = email.trim();
    if (trimmedEmail === "" || password === "") {
      error.set("Vui lòng nhập đầy đủ Email và Mật khẩu.");
      return false;
    }
    beginLoad();
    error.set(null);
    success.set(null);
    try {
      const reply = await client.register(trimmedEmail, password);
      if (!reply.ok) {
        error.set("Đăng ký thất bại.");
        return false;
      }
      success.set("Đăng ký thành công! Vui lòng đăng nhập.");
      return true;
    } catch (err) {
      error.set(formatLicenseEngineError(err, "Đăng ký thất bại."));
      return false;
    } finally {
      endLoad();
    }
  }

  async function signOut(): Promise<void> {
    if (googleAuthPending()) {
      await cancelGoogleSignIn();
    }
    const activeOrder = transaction()?.order_code ?? null;
    if (activeOrder !== null) locallyCanceledOrderCode = activeOrder;
    transaction.set(null);
    polling.set(false);
    beginLoad();
    error.set(null);
    success.set(null);
    try {
      const snap = await client.signOut();
      applySnapshot(snap);
      tab.set("auth");
    } catch (err) {
      error.set(formatLicenseEngineError(err, "Không thể đăng xuất tài khoản bản quyền."));
    } finally {
      endLoad();
    }
  }

  async function revokeDevice(deviceId: string): Promise<void> {
    const trimmed = deviceId.trim();
    if (trimmed === "") {
      error.set("Mã thiết bị không hợp lệ.");
      return;
    }
    beginLoad();
    error.set(null);
    success.set(null);
    try {
      const snap = await client.revokeDevice(trimmed);
      applySnapshot(snap);
      success.set("Đã thu hồi thiết bị thành công.");
    } catch (err) {
      error.set(formatLicenseEngineError(err, "Không thể thu hồi thiết bị."));
    } finally {
      endLoad();
    }
  }

  async function stopPaymentPolling(cancelOrder = false): Promise<void> {
    const activeOrder = transaction()?.order_code ?? null;
    if (cancelOrder && activeOrder !== null) {
      locallyCanceledOrderCode = activeOrder;
    }
    polling.set(false);
    if (cancelOrder) {
      transaction.set(null);
    }
    try {
      await client.stopPaymentPolling(cancelOrder);
    } catch {
      // Stopping polling is best-effort for UI state; engine keeps its own epoch safety.
    }
  }

  async function resetPayment(): Promise<void> {
    await stopPaymentPolling(true);
  }

  function selectPlan(planId: string): void {
    selectedPlan.set(planId);
    const tx = transaction();
    if (tx && tx.plan_id !== planId) {
      void resetPayment();
    }
  }

  async function createPayment(planId?: string): Promise<void> {
    const targetPlan = (planId ?? selectedPlan()).trim();
    if (targetPlan === "") {
      error.set("Vui lòng chọn gói bản quyền trước khi thanh toán.");
      return;
    }
    beginLoad();
    error.set(null);
    success.set(null);
    try {
      const reply = await client.createPayment(targetPlan);
      locallyCanceledOrderCode = null;
      transaction.set(reply.transaction);
      polling.set(reply.polling);
    } catch (err) {
      const code = extractLicenseErrorCode(err);
      if (code === "LICENSE_UNAUTHENTICATED") {
        tab.set("auth");
      }
      error.set(formatLicenseEngineError(err, "Không thể tạo đơn thanh toán."));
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
    tab,
    user,
    hwInfo,
    verification,
    devices,
    plans,
    selectedPlan,
    transaction,
    polling,
    googleAuthPending,
    googleAuthUrl,
    activate,
    dispose,
    handleEngineEvent,
    applySnapshot,
    loadStatus,
    refreshVerification,
    loadPlans,
    getPaymentStatus,
    runStartupGate,
    openModal,
    closeModal,
    signIn,
    signInWithGoogle,
    cancelGoogleSignIn,
    register,
    signOut,
    revokeDevice,
    selectPlan,
    createPayment,
    stopPaymentPolling,
    resetPayment,
  };
}
