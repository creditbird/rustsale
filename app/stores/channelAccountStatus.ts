// Pure helpers for the channel account cards in Settings (RS #415): which badges to show and how to say a channel's error in Vietnamese.

/** Auth/token states that already say the account cannot work: a second "running" badge would contradict them. */
const BROKEN_AUTH: ReadonlySet<string> = new Set(["expired", "error", "invalid", "revoked"]);

/**
 * Whether a card shows its runtime badge ("Đang chạy", ...) next to the auth or token badge.
 * A broken login/token is the only truth shown: an old database row may still say `connected` for the runtime.
 */
export function shouldShowRuntimeBadge(authOrTokenStatus: string): boolean {
  return !BROKEN_AUTH.has(authOrTokenStatus);
}

const VIETNAMESE = /[àáạảãâầấậẩẫăằắặẳẵèéẹẻẽêềếệểễìíịỉĩòóọỏõôồốộổỗơờớợởỡùúụủũưừứựửữỳýỵỷỹđ]/iu;

/** Known English strings (the engine, the Zalo worker, Meta and WhatsApp) and the sentence for each. The first match wins, so specific ones come first. */
const ERROR_SENTENCES: ReadonlyArray<readonly [string, string]> = [
  ["page disconnected by user; remote schedule retained on meta", "Trang đã được ngắt kết nối (lịch đăng trên Meta vẫn được giữ nguyên)."],
  ["page disconnected by user before delivery confirmation", "Trang đã ngắt kết nối trước khi xác nhận gửi."],
  ["page disconnected by user", "Trang Facebook đã được ngắt kết nối."],
  ["session expired or invalid", "Phiên Zalo đã hết hạn. Bấm Kết nối lại để quét mã QR."],
  ["failed to reconnect zalo session", "Không thể kết nối lại phiên Zalo. Vui lòng thử lại hoặc quét mã QR."],
  ["duplicate connection", "Phiên Zalo bị ngắt do đăng nhập trùng ở thiết bị hoặc cửa sổ khác."],
  ["zalo session not found", "Không tìm thấy phiên Zalo trên máy này."],
  ["error validating access token", "Token Facebook đã hết hạn hoặc không hợp lệ. Dán lại access token mới."],
  ["invalid oauth access token", "Token Facebook đã hết hạn hoặc không hợp lệ. Dán lại access token mới."],
  ["session has expired", "Token Facebook đã hết hạn. Dán lại access token mới."],
  ["pairing failed", "Ghép đôi WhatsApp thất bại. Quét lại mã QR."],
];

const GENERIC = "Kênh báo lỗi. Thử lại sau ít phút; nếu vẫn lỗi, hãy kết nối lại tài khoản.";

/**
 * The sentence to show for a channel's stored or live error: null for none, Vietnamese kept as it is,
 * a known English string mapped (case-insensitive, exact or contained), any other English one replaced by a generic sentence.
 */
export function localizeChannelError(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  const text = raw.replace(/\s+/g, " ").trim();
  if (text === "") return null;
  const lower = text.toLowerCase();
  for (const [needle, sentence] of ERROR_SENTENCES) {
    if (lower.includes(needle)) return sentence;
  }
  if (VIETNAMESE.test(text)) return text;
  return GENERIC;
}

/** The sentence the Zalo QR dialog shows when the worker gives no usable diagnostic (or one that fails the allowlist below). */
export const ZALO_QR_ERROR_FALLBACK = "Đăng nhập Zalo thất bại. Thử lại.";

/**
 * RS #420: the only shapes of `zalo-qr-error`'s `message` the dialog may show, as the Rul worker writes them:
 * `Đăng nhập Zalo thất bại (mã -9 / HTTP 200 / API 18022). Thử lại.` (HTTP and API parts optional, in that order).
 * Everything else (English, a URL, a token, a cookie, free text) is dropped by the allowlist, not by a blocklist.
 */
const ZALO_QR_ERROR_SHAPE = /^(?:Đăng nhập Zalo thất bại|Không đăng nhập được Zalo) \(mã -?\d{1,6}(?: \/ HTTP \d{3})?(?: \/ API -?\d{1,9})?\)\. Thử lại\.$/u;
const ZALO_QR_ERROR_MAX = 140;

/** The diagnostic sentence from a `zalo-qr-error` payload when it is safe to show, otherwise `ZALO_QR_ERROR_FALLBACK`. */
export function zaloQrErrorMessage(payload: unknown): string {
  if (typeof payload !== "object" || payload === null) return ZALO_QR_ERROR_FALLBACK;
  const raw = (payload as { message?: unknown }).message;
  if (typeof raw !== "string" || raw.length > ZALO_QR_ERROR_MAX) return ZALO_QR_ERROR_FALLBACK;
  return ZALO_QR_ERROR_SHAPE.test(raw) ? raw : ZALO_QR_ERROR_FALLBACK;
}

/** True when `Zalo.startQrLogin()` failed only because the QR code expired (worker `-311` / `invalid_request` carrying `qr_expired`): the dialog asks for a new code instead of showing an error. */
export function isZaloQrExpiredError(e: unknown): boolean {
  if (typeof e !== "object" || e === null) return false;
  const { code, message } = e as { code?: unknown; message?: unknown };
  const text = typeof message === "string" ? message.toLowerCase() : "";
  if (text.includes("qr_expired") || text.includes("qr expired")) return true;
  const isInvalidRequest = code === "invalid_request" || code === -311 || code === "-311" || text.includes("-311");
  return isInvalidRequest && (text.includes("expired") || text.includes("hết hạn"));
}

/** True when a thrown error means the Zalo login is gone (`provider_auth`, the worker's `-307`, or a message saying so): the person must scan the QR again. */
export function isZaloAuthExpiredError(e: unknown): boolean {
  if (typeof e !== "object" || e === null) return false;
  const { code, message } = e as { code?: unknown; message?: unknown };
  if (code === "provider_auth" || code === -307 || code === "-307") return true;
  const text = typeof message === "string" ? message.toLowerCase() : "";
  return text.includes("-307") || text.includes("session expired") || text.includes("hết hạn");
}
