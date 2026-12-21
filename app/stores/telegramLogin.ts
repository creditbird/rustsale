/**
 * RS #499 (M4): pure validation, payload parsing, countdown formatting and security helpers for the
 * Telegram login modal (QR, Phone + OTP, mandatory 2FA password, FloodWait, api_id/api_hash guidance).
 *
 * Pure module (zero UI / worker / fs imports): unit-tested directly and shared by `TelegramAccounts.tsx`.
 * Security invariant: no function here ever echoes, logs, or embeds a 2FA password or `api_hash` in any
 * returned message or diagnostic string.
 */
import { TELEGRAM_WORKER_MISSING_VI, isMissingTelegramWorkerText } from "../telegram/locate";
import { localizeChannelError } from "./channelAccountStatus";

export type TelegramLoginMode = "qr" | "phone";

export type TelegramLoginPhase =
  | "idle"
  | "connecting"
  | "qr"
  | "phone-input"
  | "code"
  | "password"
  | "verifying"
  | "error";

export interface TelegramQrCodeEvent {
  attemptId: string;
  url: string;
  expiresInSec: number;
  sequence: number;
}

export interface TelegramCodeSentEvent {
  attemptId: string;
  phone: string;
}

export interface TelegramPasswordNeededEvent {
  attemptId: string;
  hint: string;
  hasRecovery: boolean;
  emailPattern: string;
}

export interface TelegramLoginSuccessEvent {
  attemptId: string;
  accountId: number;
  userId: number;
  phoneNumber: string;
  sessionFile: string;
}

export interface TelegramLoginErrorEvent {
  attemptId: string;
  error: string;
  reason: string;
  fatal: boolean;
}

export interface TelegramFloodWaitEvent {
  attemptId: string;
  seconds: number;
  until: number;
  scope: string;
  fatal: boolean;
}

/** Generates a worker-valid attemptId (`[A-Za-z0-9._:-]{1,128}`, no `..`). */
export function makeTelegramAttemptId(mode: TelegramLoginMode): string {
  const ts = Date.now().toString(36);
  const rand = Math.random().toString(36).slice(2, 8);
  return `tg-${mode}-${ts}-${rand}`;
}

/**
 * Matches `tgw_ops.wl`'s `phone_norm`: optional leading `+`, digits 5..15, separators ` `, `-`, `(`, `)`, `.` ignored.
 * Always normalizes to `+<digits>`.
 */
export function validateTelegramPhone(
  raw: string,
): { ok: true; normalized: string } | { ok: false; error: string } {
  const trimmed = raw.trim();
  if (trimmed === "") {
    return { ok: false, error: "Nhập số điện thoại kèm mã quốc gia, ví dụ +84901234567." };
  }
  let digits = "";
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i];
    if (ch >= "0" && ch <= "9") {
      digits += ch;
      if (digits.length > 15) {
        return { ok: false, error: "Số điện thoại không hợp lệ (tối đa 15 chữ số)." };
      }
    } else if (ch === "+" && i === 0) {
      // leading '+' allowed
    } else if (ch === " " || ch === "-" || ch === "(" || ch === ")" || ch === ".") {
      // allowed separators
    } else {
      return { ok: false, error: "Số điện thoại không hợp lệ. Nhập kèm mã quốc gia, ví dụ +84901234567." };
    }
  }
  if (digits.length < 5) {
    return { ok: false, error: "Số điện thoại quá ngắn. Nhập kèm mã quốc gia, ví dụ +84901234567." };
  }
  return { ok: true, normalized: `+${digits}` };
}

/** Matches `tgw_ops.wl`'s `code_norm`: 1..10 digits (spaces and dashes stripped). */
export function validateTelegramCode(
  raw: string,
): { ok: true; normalized: string } | { ok: false; error: string } {
  const trimmed = raw.trim();
  if (trimmed === "") {
    return { ok: false, error: "Nhập mã xác nhận từ ứng dụng Telegram." };
  }
  let digits = "";
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i];
    if (ch >= "0" && ch <= "9") {
      digits += ch;
      if (digits.length > 10) return { ok: false, error: "Mã xác nhận không hợp lệ (tối đa 10 chữ số)." };
    } else if (ch !== " " && ch !== "-") {
      return { ok: false, error: "Mã xác nhận chỉ gồm chữ số." };
    }
  }
  if (digits.length < 1) return { ok: false, error: "Nhập mã xác nhận từ ứng dụng Telegram." };
  return { ok: true, normalized: digits };
}

function utf8ByteLength(s: string): number {
  let bytes = 0;
  for (let i = 0; i < s.length; i += 1) {
    const code = s.charCodeAt(i);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff && i + 1 < s.length) {
      i += 1;
      bytes += 4;
    } else bytes += 3;
  }
  return bytes;
}

/** Matches `tgw_ops.wl`'s `op_submit_password`: 1..256 UTF-8 bytes. Never quotes the password. */
export function validateTelegramPassword(raw: string): { ok: true } | { ok: false; error: string } {
  const bytes = utf8ByteLength(raw);
  if (bytes < 1) return { ok: false, error: "Nhập mật khẩu xác thực 2 lớp (2FA)." };
  if (bytes > 256) return { ok: false, error: "Mật khẩu quá dài (tối đa 256 byte)." };
  return { ok: true };
}

const HEX_32 = /^[0-9a-fA-F]{32}$/u;

/**
 * Validates `api_id` (positive 32-bit int) and `api_hash` (32 hex chars) matching `tgw_ops.wl`'s `cfg_load`.
 * Security: never returns or mentions `api_hash` in the output or error message.
 */
export function validateTelegramApiConfig(
  apiIdRaw: string,
  apiHashRaw: string,
): { ok: true; apiId: number } | { ok: false; error: string } {
  const idText = apiIdRaw.trim();
  if (idText === "" || !/^\d+$/u.test(idText)) {
    return { ok: false, error: "api_id phải là số nguyên dương (1–2147483647)." };
  }
  const apiId = Number(idText);
  if (!Number.isSafeInteger(apiId) || apiId < 1 || apiId > 2147483647) {
    return { ok: false, error: "api_id phải là số nguyên dương (1–2147483647)." };
  }
  const hashText = apiHashRaw.trim();
  if (!HEX_32.test(hashText)) {
    return { ok: false, error: "api_hash phải gồm đúng 32 ký tự thập lục phân (0-9, a-f)." };
  }
  return { ok: true, apiId };
}

/** Formats a positive number of seconds into natural Vietnamese countdown text. */
export function formatTelegramCountdown(seconds: number): string {
  const s = Math.max(0, Math.ceil(Number.isFinite(seconds) ? seconds : 0));
  if (s < 60) return `${s} giây`;
  const m = Math.floor(s / 60);
  const rem = s % 60;
  return rem === 0 ? `${m} phút` : `${m} phút ${rem} giây`;
}

/** Path where `rsale-tg-worker` looks for `telegram-api.json`. */
export function telegramApiConfigPath(dataDir: string | null): string {
  const base = dataDir !== null && dataDir.trim() !== "" ? dataDir.trim().replace(/\/+$/u, "") : "~/.local/share/rsale";
  return `${base}/telegram-api.json`;
}

function asObj(v: unknown): Record<string, unknown> | null {
  return v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

function strOf(v: unknown): string {
  return typeof v === "string" ? v : "";
}

function numOf(v: unknown, fallback = 0): number {
  return typeof v === "number" && Number.isFinite(v) ? v : fallback;
}

export function parseTelegramQrEvent(payload: unknown): TelegramQrCodeEvent | null {
  const o = asObj(payload);
  if (!o) return null;
  const attemptId = strOf(o.attemptId ?? o.attempt_id);
  const url = strOf(o.url);
  if (!attemptId || !url) return null;
  return {
    attemptId,
    url,
    expiresInSec: Math.max(1, Math.floor(numOf(o.expiresInSec ?? o.expires_in_sec, 30))),
    sequence: Math.max(1, Math.floor(numOf(o.sequence, 1))),
  };
}

export function parseTelegramCodeSentEvent(payload: unknown): TelegramCodeSentEvent | null {
  const o = asObj(payload);
  if (!o) return null;
  const attemptId = strOf(o.attemptId ?? o.attempt_id);
  const phone = strOf(o.phone);
  if (!attemptId) return null;
  return { attemptId, phone };
}

export function parseTelegramPasswordNeededEvent(payload: unknown): TelegramPasswordNeededEvent | null {
  const o = asObj(payload);
  if (!o) return null;
  const attemptId = strOf(o.attemptId ?? o.attempt_id);
  if (!attemptId) return null;
  return {
    attemptId,
    hint: strOf(o.hint).trim(),
    hasRecovery: o.hasRecovery === true || o.has_recovery === true,
    emailPattern: strOf(o.emailPattern ?? o.email_pattern).trim(),
  };
}

export function parseTelegramLoginSuccessEvent(payload: unknown): TelegramLoginSuccessEvent | null {
  const o = asObj(payload);
  if (!o) return null;
  const attemptId = strOf(o.attemptId ?? o.attempt_id);
  if (!attemptId) return null;
  return {
    attemptId,
    accountId: numOf(o.accountId ?? o.account_id, 0),
    userId: numOf(o.userId ?? o.user_id, 0),
    phoneNumber: strOf(o.phoneNumber ?? o.phone_number).trim(),
    sessionFile: strOf(o.sessionFile ?? o.session_file).trim(),
  };
}

export function parseTelegramLoginErrorEvent(payload: unknown): TelegramLoginErrorEvent | null {
  const o = asObj(payload);
  if (!o) return null;
  const attemptId = strOf(o.attemptId ?? o.attempt_id);
  if (!attemptId) return null;
  const rawError = strOf(o.error).trim();
  const reason = strOf(o.reason).trim() || "rejected";
  const fatal = o.fatal !== false;
  return {
    attemptId,
    error: safeTelegramErrorMessage(rawError, "Đăng nhập Telegram thất bại. Vui lòng thử lại."),
    reason,
    fatal,
  };
}

export function parseTelegramFloodWaitEvent(payload: unknown): TelegramFloodWaitEvent | null {
  const o = asObj(payload);
  if (!o) return null;
  const attemptId = strOf(o.attemptId ?? o.attempt_id);
  if (!attemptId) return null;
  const seconds = Math.max(1, Math.min(86400, Math.ceil(numOf(o.seconds, 1))));
  return {
    attemptId,
    seconds,
    until: numOf(o.until, 0),
    scope: strOf(o.scope).trim() || "start",
    fatal: o.fatal === true,
  };
}

/** Converts an error message or thrown error into a safe Vietnamese sentence (never raw English stack/secret). */
export function safeTelegramErrorMessage(raw: unknown, fallback: string): string {
  const text =
    typeof raw === "string"
      ? raw
      : raw instanceof Error
        ? raw.message
        : typeof (raw as { message?: unknown } | null)?.message === "string"
          ? ((raw as { message: string }).message)
          : "";
  const clean = text.replace(/\s+/g, " ").trim();
  if (clean === "") return fallback;
  if (isMissingTelegramWorkerText(clean)) return TELEGRAM_WORKER_MISSING_VI;
  return localizeChannelError(clean) ?? fallback;
}
