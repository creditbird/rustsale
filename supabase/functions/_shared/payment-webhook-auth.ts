// Pure Web Crypto authentication and payload validation helpers for payment webhooks.
// Compatible with both Deno (Supabase Edge Functions) and Bun test runners.

const HEX_64_RE = /^[0-9a-fA-F]{64}$/;
const SEPAY_AUTH_RE = /^apikey\s+(\S+)$/i;
const ORDER_CODE_WORD_RE = /\b(\d{6,12})\b/;
const ORDER_CODE_FALLBACK_RE = /(?<!\d)(\d{6,12})(?!\d)/;

export type SepayParseResult =
  | { status: "valid"; orderCode: number; amount: number }
  | { status: "ignored_outgoing" }
  | {
      status: "invalid";
      reason:
        | "invalid_payload"
        | "invalid_transfer_type"
        | "invalid_transfer_amount"
        | "missing_order_code";
    };

/**
 * Constant-time byte slice equality check without early return on length mismatch.
 */
export function constantTimeEqualBytes(a: Uint8Array, b: Uint8Array): boolean {
  const maxLen = Math.max(a.length, b.length);
  let diff = a.length ^ b.length;
  for (let i = 0; i < maxLen; i++) {
    const av = i < a.length ? a[i] : 0;
    const bv = i < b.length ? b[i] : 0;
    diff |= av ^ bv;
  }
  return diff === 0;
}

/**
 * Constant-time string comparison using an ephemeral per-call HMAC-SHA256 key
 * so neither byte contents nor secret length leak via comparison timing.
 */
export async function constantTimeEqualStrings(a: string, b: string): Promise<boolean> {
  const encoder = new TextEncoder();
  const ephemeralKeyBytes = crypto.getRandomValues(new Uint8Array(32));
  const hmacKey = await crypto.subtle.importKey(
    "raw",
    ephemeralKeyBytes,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const [macA, macB] = await Promise.all([
    crypto.subtle.sign("HMAC", hmacKey, encoder.encode(a)),
    crypto.subtle.sign("HMAC", hmacKey, encoder.encode(b)),
  ]);
  return constantTimeEqualBytes(new Uint8Array(macA), new Uint8Array(macB));
}

function hexToBytes(hex: string): Uint8Array | null {
  if (hex.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(hex)) {
    return null;
  }
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/**
 * Verifies SePay `Authorization: Apikey <SEPAY_WEBHOOK_API_KEY>` header.
 * Scheme prefix matching is case-insensitive per RFC 9110; token comparison is
 * case-sensitive and constant-time.
 */
export async function verifySepayApiKey(
  authHeader: string | null,
  expectedApiKey: string,
): Promise<boolean> {
  if (!expectedApiKey || expectedApiKey.trim().length === 0) {
    return false;
  }
  if (!authHeader) {
    return false;
  }
  const match = authHeader.trim().match(SEPAY_AUTH_RE);
  if (!match) {
    return false;
  }
  const providedKey = match[1];
  return await constantTimeEqualStrings(providedKey, expectedApiKey);
}

/**
 * Extracts a 6-12 digit positive orderCode from SePay `code`, `content`, or `description`.
 * Rejects numbers shorter than 6 digits or longer than 12 digits.
 */
export function extractSepayOrderCode(payload: {
  code?: unknown;
  content?: unknown;
  description?: unknown;
}): number | null {
  const fields = [payload.code, payload.content, payload.description]
    .filter((v): v is string => typeof v === "string" && v.length > 0);

  for (const field of fields) {
    const match = field.match(ORDER_CODE_WORD_RE) ?? field.match(ORDER_CODE_FALLBACK_RE);
    if (!match) {
      continue;
    }
    const orderCode = Number(match[1]);
    if (Number.isSafeInteger(orderCode) && orderCode > 0) {
      return orderCode;
    }
  }
  return null;
}

/**
 * Parses and validates a SePay webhook payload.
 * Only incoming transfers (`transferType === 'in'`) with a finite positive
 * `transferAmount` and a valid 6-12 digit `orderCode` are accepted.
 */
export function parseSepayWebhookPayload(payload: unknown): SepayParseResult {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return { status: "invalid", reason: "invalid_payload" };
  }

  const record = payload as Record<string, unknown>;

  if (record.transferType === "out") {
    return { status: "ignored_outgoing" };
  }
  if (record.transferType !== "in") {
    return { status: "invalid", reason: "invalid_transfer_type" };
  }

  const rawAmount = record.transferAmount;
  const amount =
    typeof rawAmount === "number"
      ? rawAmount
      : typeof rawAmount === "string" && rawAmount.trim().length > 0
        ? Number(rawAmount.trim())
        : Number.NaN;

  if (!Number.isFinite(amount) || amount <= 0) {
    return { status: "invalid", reason: "invalid_transfer_amount" };
  }

  const orderCode = extractSepayOrderCode(record);
  if (orderCode === null) {
    return { status: "invalid", reason: "missing_order_code" };
  }

  return { status: "valid", orderCode, amount };
}

/**
 * Recursively sorts object keys in ascending order for deterministic JSON serialization.
 */
export function sortObjectKeysDeep(value: unknown): unknown {
  if (value === null || value === undefined || typeof value !== "object") {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => sortObjectKeysDeep(item));
  }
  const input = value as Record<string, unknown>;
  const sorted: Record<string, unknown> = {};
  for (const key of Object.keys(input).sort()) {
    sorted[key] = sortObjectKeysDeep(input[key]);
  }
  return sorted;
}

function formatPayosValue(value: unknown): string {
  if (value === null || value === undefined) {
    return "";
  }
  if (typeof value === "string") {
    if (value === "null" || value === "undefined") {
      return "";
    }
    return value;
  }
  if (Array.isArray(value)) {
    return JSON.stringify(value.map((item) => sortObjectKeysDeep(item)));
  }
  if (typeof value === "object") {
    return JSON.stringify(sortObjectKeysDeep(value));
  }
  return String(value);
}

/**
 * Builds the canonical PayOS `k=v&...` query string over sorted top-level keys of `payload.data`.
 * Null/undefined/"null"/"undefined" normalize to "", and objects/arrays serialize as sorted JSON.
 */
export function buildPayosCanonicalQuery(data: Record<string, unknown>): string {
  return Object.keys(data)
    .sort()
    .map((key) => `${key}=${formatPayosValue(data[key])}`)
    .join("&");
}

/**
 * Computes the 64-character lowercase hex HMAC-SHA256 signature for PayOS `payload.data`.
 */
export async function computePayosSignature(
  data: Record<string, unknown>,
  checksumKey: string,
): Promise<string> {
  const canonical = buildPayosCanonicalQuery(data);
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(checksumKey),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = await crypto.subtle.sign("HMAC", key, encoder.encode(canonical));
  return bytesToHex(new Uint8Array(mac));
}

/**
 * Verifies a PayOS webhook payload's `signature` against HMAC-SHA256 of canonical `payload.data`.
 * Enforces strict 64-character hex formatting and constant-time comparison.
 */
export async function verifyPayosSignature(
  payload: unknown,
  checksumKey: string,
): Promise<boolean> {
  if (!checksumKey || checksumKey.trim().length === 0) {
    return false;
  }
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return false;
  }
  const record = payload as Record<string, unknown>;
  if (!record.data || typeof record.data !== "object" || Array.isArray(record.data)) {
    return false;
  }
  if (typeof record.signature !== "string" || !HEX_64_RE.test(record.signature)) {
    return false;
  }

  const expectedHex = await computePayosSignature(
    record.data as Record<string, unknown>,
    checksumKey,
  );
  const expectedBytes = hexToBytes(expectedHex);
  const providedBytes = hexToBytes(record.signature.toLowerCase());
  if (!expectedBytes || !providedBytes) {
    return false;
  }
  return constantTimeEqualBytes(expectedBytes, providedBytes);
}
