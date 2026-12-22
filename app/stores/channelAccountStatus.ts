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

/** End-user Vietnamese message when a dev/unbaked build lacks baked Telegram API credentials. */
export const TELEGRAM_NOT_CONFIGURED_VI =
  "Ứng dụng chưa có cấu hình kết nối Telegram. Vui lòng cập nhật bản RSale chính thức mới nhất hoặc liên hệ hỗ trợ.";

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
  // RS #467: strings the WhatsApp worker emits in English (login errors and failed sends); each gets its Vietnamese sentence.
  ["max retries exceeded", "Gửi lỗi sau nhiều lần thử. Kiểm tra kết nối WhatsApp rồi gửi lại."],
  ["logged_out", "Điện thoại đã gỡ thiết bị này khỏi WhatsApp. Bấm Kết nối lại để quét mã QR."],
  ["pairing was rejected", "WhatsApp từ chối ghép đôi. Quét lại mã QR."],
  ["all qr codes expired", "Các mã QR WhatsApp đã hết hạn. Bấm Thêm tài khoản WhatsApp để lấy mã mới."],
  ["connection closed during pairing", "Kết nối bị ngắt khi ghép đôi WhatsApp. Thử lại."],
  ["could not generate device keys", "Không tạo được khóa thiết bị WhatsApp. Thử lại."],
  ["connection to whatsapp failed", "Không kết nối được tới WhatsApp. Kiểm tra mạng rồi thử lại."],
  ["group, broadcast and newsletter sending is not supported", "Chưa hỗ trợ gửi tin vào nhóm, danh sách phát hoặc kênh WhatsApp. Hãy gửi từ điện thoại."],
  ["not_on_whatsapp", "Số điện thoại này chưa đăng ký WhatsApp."],
  ["invalid recipient phone or jid", "Số điện thoại hoặc định danh người nhận WhatsApp không hợp lệ."],
  ["recipient has no usable prekey bundle", "Không gửi được: người nhận chưa sẵn sàng nhận tin mã hóa. Thử lại sau."],
  ["connection lost before the server acknowledged the message", "Mất kết nối trước khi WhatsApp xác nhận. Tin có thể đã đến, hãy kiểm tra trên điện thoại trước khi gửi lại."],
  ["message rejected by server", "WhatsApp từ chối tin nhắn này."],
  ["authentication failure", "Phiên WhatsApp không còn hợp lệ. Kết nối lại tài khoản trong Cài đặt."],
  ["acknowledgement timeout", "WhatsApp không phản hồi kịp. Thử gửi lại."],
  ["timeout waiting for the server", "WhatsApp không phản hồi kịp. Thử gửi lại."],
  ["connection lost", "Mất kết nối tới WhatsApp. Tin sẽ được gửi lại khi có mạng."],
  ["attachment too large", "Tệp đính kèm quá lớn (tối đa 15 MiB)."],
  ["attachment is empty", "Tệp đính kèm rỗng."],
  ["cannot read attachment file", "Không đọc được tệp đính kèm."],
  ["attachment path missing", "Thiếu đường dẫn tệp đính kèm."],
  ["remote attachment urls are not supported", "Chưa hỗ trợ gửi tệp từ đường dẫn mạng. Hãy tải tệp về máy rồi gửi."],
  ["media upload failed", "Tải tệp lên WhatsApp thất bại. Thử lại."],
  ["invalid upload response", "WhatsApp trả về phản hồi tải lên không hợp lệ. Thử lại."],
  ["media encryption failed", "Mã hóa tệp đính kèm thất bại."],
  ["media_conn request failed", "Không lấy được máy chủ tải tệp WhatsApp. Thử lại."],
  ["cdn endpoint unsupported", "Máy chủ tải tệp WhatsApp không được hỗ trợ."],
  ["text too long", "Tin nhắn quá dài."],
  ["empty message", "Tin nhắn trống."],
  ["conversation has no recipient", "Hội thoại không có người nhận."],
  // RS #499: Telegram worker / MTProto diagnostics.
  ["rsale-tg-worker is missing", "Chưa cài thành phần Telegram (rsale-tg-worker) trên máy này. Hãy cập nhật hoặc cài lại gói RSale rồi thử lại."],
  ["session_revoked", "Phiên Telegram đã bị thu hồi. Hãy đăng nhập lại."],
  ["auth_key_duplicated", "Phiên Telegram này đang được dùng ở nơi khác. RSale đã dừng kết nối và không xóa phiên."],
  ["phone_number_banned", "Số điện thoại này bị Telegram chặn."],
  ["telegram_not_configured", TELEGRAM_NOT_CONFIGURED_VI],
  ["telegram_api_invalid", TELEGRAM_NOT_CONFIGURED_VI],
  ["api_id_invalid", TELEGRAM_NOT_CONFIGURED_VI],
  ["api_id/api_hash", TELEGRAM_NOT_CONFIGURED_VI],
  ["telegram-api.json", TELEGRAM_NOT_CONFIGURED_VI],
  ["my.telegram.org", TELEGRAM_NOT_CONFIGURED_VI],
  ["rustsale_tg_api_", TELEGRAM_NOT_CONFIGURED_VI],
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

/**
 * RS #467: the text a failed message's tooltip shows: a known WhatsApp worker string in Vietnamese, anything else (Vietnamese or another channel's text) unchanged.
 * Unlike `localizeChannelError`, an unknown English string is kept so Zalo/Facebook diagnostics are not hidden behind a generic sentence.
 */
export function localizeSendError(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  const text = raw.replace(/\s+/g, " ").trim();
  if (text === "") return null;
  const lower = text.toLowerCase();
  for (const [needle, sentence] of ERROR_SENTENCES) {
    if (lower.includes(needle)) return sentence;
  }
  return text;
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
