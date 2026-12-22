// RS #467: the WhatsApp worker's English login / send errors reach the person in Vietnamese.
import { expect, test } from "nsh/test";
import { localizeChannelError, localizeSendError } from "./stores/channelAccountStatus";

const LOGIN = [
  ["logged_out", "Điện thoại đã gỡ thiết bị này khỏi WhatsApp. Bấm Kết nối lại để quét mã QR."],
  ["pairing was rejected", "WhatsApp từ chối ghép đôi. Quét lại mã QR."],
  ["all QR codes expired", "Các mã QR WhatsApp đã hết hạn. Bấm Thêm tài khoản WhatsApp để lấy mã mới."],
  ["connection closed during pairing", "Kết nối bị ngắt khi ghép đôi WhatsApp. Thử lại."],
  ["could not generate device keys", "Không tạo được khóa thiết bị WhatsApp. Thử lại."],
  ["connection to WhatsApp failed", "Không kết nối được tới WhatsApp. Kiểm tra mạng rồi thử lại."],
] as const;

test("WhatsApp login errors are never shown as the generic English-hiding sentence", () => {
  for (const [en, vi] of LOGIN) expect(localizeChannelError(en)).toBe(vi);
});

const SEND = [
  ["group, broadcast and newsletter sending is not supported", "Chưa hỗ trợ gửi tin vào nhóm"],
  ["not_on_whatsapp: recipient phone number is not registered on WhatsApp", "chưa đăng ký WhatsApp"],
  ["invalid recipient phone or jid", "không hợp lệ"],
  ["recipient has no usable prekey bundle", "người nhận chưa sẵn sàng"],
  ["connection lost before the server acknowledged the message", "Tin có thể đã đến"],
  ["connection lost", "Mất kết nối tới WhatsApp"],
  ["message rejected by server", "WhatsApp từ chối"],
  ["authentication failure", "Phiên WhatsApp không còn hợp lệ"],
  ["acknowledgement timeout", "không phản hồi kịp"],
  ["timeout waiting for the server", "không phản hồi kịp"],
  ["attachment too large", "quá lớn"],
  ["attachment is empty", "rỗng"],
  ["cannot read attachment file", "Không đọc được tệp"],
  ["remote attachment URLs are not supported", "Chưa hỗ trợ gửi tệp từ đường dẫn mạng"],
  ["media upload failed", "Tải tệp lên WhatsApp thất bại"],
  ["text too long", "quá dài"],
  ["empty message", "trống"],
  ["Max retries exceeded: message rejected by server", "nhiều lần thử"],
] as const;

test("failed-message tooltips map every WhatsApp send error to Vietnamese", () => {
  for (const [en, part] of SEND) {
    const got = localizeSendError(en);
    expect(got).not.toBe(en);
    expect(got).toContain(part);
  }
});

test("localizeSendError keeps Vietnamese and other channels' text, and drops blanks", () => {
  expect(localizeSendError(null)).toBe(null);
  expect(localizeSendError("  ")).toBe(null);
  expect(localizeSendError("Gửi lỗi mạng")).toBe("Gửi lỗi mạng");
  expect(localizeSendError("Zalo API 114: rate limited")).toBe("Zalo API 114: rate limited");
});
