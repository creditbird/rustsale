/**
 * RS #732: typed client of the desktop daemon's `webhooks.*` RPC (Settings -> AI Agents -> Push notifications).
 *
 * Security & privacy invariants:
 * - Raw `url` and `signingSecret` are write-only inputs forwarded straight to `rsale-daemon` and are NEVER logged,
 *   cached, or echoed back. Responses carry only `urlMasked` and `hasSigningSecret`.
 * - On `updateWebhook`, omitting or leaving `url` / `signingSecret` blank omits those keys from the RPC payload so
 *   the daemon preserves existing credentials unless explicitly replaced or cleared (`clearSigningSecret: true`).
 */
import { CoreError } from "./coreError";
import { callDesktopDaemon, type DesktopDaemonCall } from "./daemon";

export type WebhookChannel = "zalo" | "whatsapp" | "telegram" | "email" | "messenger";

export const WEBHOOK_CHANNELS: readonly WebhookChannel[] = [
  "zalo",
  "whatsapp",
  "telegram",
  "email",
  "messenger",
] as const;

export const WEBHOOK_DEFAULT_DEBOUNCE_SEC = 8;
export const WEBHOOK_DEFAULT_MAX_WAIT_SEC = 30;
export const WEBHOOK_MIN_DEBOUNCE_SEC = 0;
export const WEBHOOK_MAX_DEBOUNCE_SEC = 120;
export const WEBHOOK_MIN_MAX_WAIT_SEC = 0;
export const WEBHOOK_MAX_MAX_WAIT_SEC = 180;
export const WEBHOOK_MAX_PROJECT_CODE_LEN = 32;

export interface WebhookRecord {
  id: number;
  name: string;
  clientName: string;
  enabled: boolean;
  urlMasked: string;
  hasSigningSecret: boolean;
  channels: WebhookChannel[];
  accountIds: number[];
  includeGroups: boolean;
  conversationIds: number[];
  senderExternalIds: string[];
  projectCode: string;
  debounceMs: number;
  maxWaitMs: number;
  lastStatus: "ok" | "error" | null;
  lastHttpCode: number | null;
  lastErrorCode: string | null;
  lastDeliveredAt: string | null;
  failureCount: number;
  createdAt: string;
  updatedAt: string;
}

export interface WebhookTestResult {
  ok: boolean;
  id: number;
  status: "ok" | "error" | "pending";
  pending?: boolean;
  httpCode: number | null;
  errorCode: string | null;
  latencyMs: number;
}

export interface WebhookListArgs {
  enabled?: boolean;
  channel?: string;
}

export interface WebhookCreateArgs {
  name: string;
  url: string;
  signingSecret?: string;
  enabled?: boolean;
  channels?: WebhookChannel[];
  accountIds?: number[];
  includeGroups?: boolean;
  conversationIds?: number[];
  senderExternalIds?: string[];
  projectCode?: string;
  debounceMs?: number;
  maxWaitMs?: number;
}

export interface WebhookUpdateArgs {
  id: number;
  name?: string;
  url?: string;
  signingSecret?: string;
  clearSigningSecret?: boolean;
  enabled?: boolean;
  channels?: WebhookChannel[];
  accountIds?: number[];
  includeGroups?: boolean;
  conversationIds?: number[];
  senderExternalIds?: string[];
  projectCode?: string;
  debounceMs?: number;
  maxWaitMs?: number;
}

export interface WebhookDeleteResult {
  deleted: boolean;
  id: number;
}

const TIMEOUT = { timeoutMs: 15_000 };
const TEST_TIMEOUT = { timeoutMs: 25_000 };

let testCaller: DesktopDaemonCall | null = null;

/** Tests only: override the daemon caller used by `webhooksOps.ts` (`null` restores `callDesktopDaemon`). */
export function setWebhooksCallerForTest(fn: DesktopDaemonCall | null): void {
  testCaller = fn;
}

function resolveCaller(daemonCall?: DesktopDaemonCall): DesktopDaemonCall {
  return daemonCall ?? testCaller ?? callDesktopDaemon;
}

type Rec = Record<string, unknown>;

const VALID_CHANNELS: ReadonlySet<string> = new Set<string>(WEBHOOK_CHANNELS);

const rec = (v: unknown): Rec =>
  v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Rec) : {};

const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

const str = (v: unknown): string => (typeof v === "string" ? v : "");

const nullableStr = (v: unknown): string | null =>
  typeof v === "string" && v.trim() !== "" ? v : null;

const int = (v: unknown, fallback = 0): number =>
  typeof v === "number" && Number.isFinite(v) ? Math.trunc(v) : fallback;

const nullableInt = (v: unknown): number | null =>
  typeof v === "number" && Number.isFinite(v) ? Math.trunc(v) : null;

const bool = (v: unknown, fallback = false): boolean =>
  typeof v === "boolean" ? v : typeof v === "number" ? v !== 0 : fallback;

function normalizeChannels(v: unknown): WebhookChannel[] {
  const out: WebhookChannel[] = [];
  const seen = new Set<WebhookChannel>();
  for (const item of arr(v)) {
    if (typeof item !== "string") continue;
    const raw = item.trim().toLowerCase();
    const mapped =
      raw === "wa"
        ? "whatsapp"
        : raw === "tg"
          ? "telegram"
          : raw === "fb" || raw === "facebook"
            ? "messenger"
            : raw === "mail"
              ? "email"
              : raw;
    if (VALID_CHANNELS.has(mapped)) {
      const ch = mapped as WebhookChannel;
      if (!seen.has(ch)) {
        seen.add(ch);
        out.push(ch);
      }
    }
  }
  return out;
}

function normalizePositiveInts(v: unknown): number[] {
  const out: number[] = [];
  const seen = new Set<number>();
  for (const item of arr(v)) {
    const n =
      typeof item === "number"
        ? item
        : typeof item === "string" && /^\d+$/.test(item.trim())
          ? Number(item.trim())
          : NaN;
    if (Number.isInteger(n) && n > 0 && !seen.has(n)) {
      seen.add(n);
      out.push(n);
    }
  }
  return out;
}

function normalizeStrings(v: unknown): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of arr(v)) {
    if (typeof item !== "string") continue;
    const s = item.trim();
    if (s !== "" && !seen.has(s)) {
      seen.add(s);
      out.push(s);
    }
  }
  return out;
}

function normalizeLastStatus(v: unknown): "ok" | "error" | null {
  if (v === "ok" || v === "error") return v;
  return null;
}

/** True when the running daemon predates `webhooks.*` (an older `rsale-daemon` next to a newer app). */
export function isWebhookUnsupportedError(e: unknown): boolean {
  if (e instanceof CoreError && e.code === "unsupported_op") return true;
  const r = rec(e);
  if (r.code === "unsupported_op" || r.code === -104) return true;
  return typeof r.message === "string" && /\b(unsupported op|unknown op|not implemented)\b/iu.test(r.message);
}

/** Defensively normalizes a raw webhook record from `webhooks.list` / `create` / `update`. */
export function normalizeWebhookRecord(raw: unknown): WebhookRecord {
  const outer = rec(raw);
  const r = outer.webhook !== undefined && typeof outer.webhook === "object" ? rec(outer.webhook) : outer;
  const id = int(r.id, 0);
  if (id <= 0) throw new CoreError("internal", "webhooks: invalid record reply");
  return {
    id,
    name: str(r.name),
    clientName: str(r.clientName ?? r.client_name),
    enabled: bool(r.enabled, true),
    urlMasked: str(r.urlMasked ?? r.url_masked),
    hasSigningSecret: bool(r.hasSigningSecret ?? r.has_signing_secret, false),
    channels: normalizeChannels(r.channels),
    accountIds: normalizePositiveInts(r.accountIds ?? r.account_ids),
    includeGroups: bool(r.includeGroups ?? r.include_groups, false),
    conversationIds: normalizePositiveInts(r.conversationIds ?? r.conversation_ids),
    senderExternalIds: normalizeStrings(r.senderExternalIds ?? r.sender_external_ids),
    projectCode: str(r.projectCode ?? r.project_code),
    debounceMs: Math.max(0, int(r.debounceMs ?? r.debounce_ms, WEBHOOK_DEFAULT_DEBOUNCE_SEC * 1000)),
    maxWaitMs: Math.max(0, int(r.maxWaitMs ?? r.max_wait_ms, WEBHOOK_DEFAULT_MAX_WAIT_SEC * 1000)),
    lastStatus: normalizeLastStatus(r.lastStatus ?? r.last_status),
    lastHttpCode: nullableInt(r.lastHttpCode ?? r.last_http_code),
    lastErrorCode: nullableStr(r.lastErrorCode ?? r.last_error_code),
    lastDeliveredAt: nullableStr(r.lastDeliveredAt ?? r.last_delivered_at),
    failureCount: Math.max(0, int(r.failureCount ?? r.failure_count, 0)),
    createdAt: str(r.createdAt ?? r.created_at),
    updatedAt: str(r.updatedAt ?? r.updated_at),
  };
}

export function normalizeWebhookTestResult(raw: unknown, fallbackId = 0): WebhookTestResult {
  const r = rec(raw);
  const id = int(r.id, fallbackId);
  const httpCode = nullableInt(r.httpCode ?? r.http_code);
  const errorCode = nullableStr(r.errorCode ?? r.error_code);
  const latencyMs = Math.max(0, int(r.latencyMs ?? r.latency_ms, 0));
  if (r.status === "pending" || r.pending === true) {
    return {
      ok: true,
      id,
      status: "pending",
      pending: true,
      httpCode,
      errorCode,
      latencyMs,
    };
  }
  const ok = r.ok === true || r.status === "ok";
  const status: "ok" | "error" = r.status === "ok" ? "ok" : r.status === "error" ? "error" : ok ? "ok" : "error";
  return {
    ok,
    id,
    status,
    httpCode,
    errorCode,
    latencyMs,
  };
}

export async function listWebhooks(
  args: WebhookListArgs = {},
  daemonCall?: DesktopDaemonCall,
): Promise<WebhookRecord[]> {
  const payload: Record<string, unknown> = {};
  if (args.enabled !== undefined) payload.enabled = args.enabled;
  if (args.channel !== undefined && args.channel.trim() !== "") payload.channel = args.channel.trim();
  const raw = await resolveCaller(daemonCall)("daemon", "webhooks.list", payload, TIMEOUT);
  const items = Array.isArray(raw)
    ? raw
    : Array.isArray(rec(raw).webhooks)
      ? (rec(raw).webhooks as unknown[])
      : Array.isArray(rec(raw).items)
        ? (rec(raw).items as unknown[])
        : null;
  if (items === null) throw new CoreError("internal", "webhooks.list: invalid reply");
  return items.map((item) => normalizeWebhookRecord(item));
}

export async function createWebhook(
  args: WebhookCreateArgs,
  daemonCall?: DesktopDaemonCall,
): Promise<WebhookRecord> {
  const payload: Record<string, unknown> = {
    name: args.name.trim(),
    url: args.url.trim(),
  };
  const secret = (args.signingSecret ?? "").trim();
  if (secret !== "") payload.signingSecret = secret;
  if (args.enabled !== undefined) payload.enabled = args.enabled;
  if (args.channels !== undefined) payload.channels = args.channels;
  if (args.accountIds !== undefined) payload.accountIds = args.accountIds;
  if (args.includeGroups !== undefined) payload.includeGroups = args.includeGroups;
  if (args.conversationIds !== undefined) payload.conversationIds = args.conversationIds;
  if (args.senderExternalIds !== undefined) payload.senderExternalIds = args.senderExternalIds;
  if (args.projectCode !== undefined) payload.projectCode = args.projectCode.trim();
  if (args.debounceMs !== undefined) payload.debounceMs = Math.max(0, Math.round(args.debounceMs));
  if (args.maxWaitMs !== undefined) payload.maxWaitMs = Math.max(0, Math.round(args.maxWaitMs));

  const raw = await resolveCaller(daemonCall)("daemon", "webhooks.create", payload, TIMEOUT);
  return normalizeWebhookRecord(raw);
}

export async function updateWebhook(
  args: WebhookUpdateArgs,
  daemonCall?: DesktopDaemonCall,
): Promise<WebhookRecord> {
  const payload: Record<string, unknown> = { id: args.id };
  if (args.name !== undefined) payload.name = args.name.trim();
  const url = (args.url ?? "").trim();
  if (url !== "") payload.url = url;
  if (args.clearSigningSecret === true) {
    payload.clearSigningSecret = true;
  } else {
    const secret = (args.signingSecret ?? "").trim();
    if (secret !== "") payload.signingSecret = secret;
  }
  if (args.enabled !== undefined) payload.enabled = args.enabled;
  if (args.channels !== undefined) payload.channels = args.channels;
  if (args.accountIds !== undefined) payload.accountIds = args.accountIds;
  if (args.includeGroups !== undefined) payload.includeGroups = args.includeGroups;
  if (args.conversationIds !== undefined) payload.conversationIds = args.conversationIds;
  if (args.senderExternalIds !== undefined) payload.senderExternalIds = args.senderExternalIds;
  if (args.projectCode !== undefined) payload.projectCode = args.projectCode.trim();
  if (args.debounceMs !== undefined) payload.debounceMs = Math.max(0, Math.round(args.debounceMs));
  if (args.maxWaitMs !== undefined) payload.maxWaitMs = Math.max(0, Math.round(args.maxWaitMs));

  const raw = await resolveCaller(daemonCall)("daemon", "webhooks.update", payload, TIMEOUT);
  return normalizeWebhookRecord(raw);
}

export async function deleteWebhook(
  id: number,
  daemonCall?: DesktopDaemonCall,
): Promise<WebhookDeleteResult> {
  const raw = await resolveCaller(daemonCall)("daemon", "webhooks.delete", { id }, TIMEOUT);
  const r = rec(raw);
  const deleted = r.deleted === true || r.ok === true;
  if (!deleted) throw new CoreError("internal", "webhooks.delete: refused");
  return { deleted: true, id: int(r.id, id) };
}

export async function testWebhook(
  id: number,
  daemonCall?: DesktopDaemonCall,
): Promise<WebhookTestResult> {
  const raw = await resolveCaller(daemonCall)("daemon", "webhooks.test", { id }, TEST_TIMEOUT);
  return normalizeWebhookTestResult(raw, id);
}

// ---- Pure Form Validation & Display Helpers ----

const HTTPS_URL_RE = /^https:\/\/[^\s/]+/i;
const LOOPBACK_HTTP_URL_RE = /^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d{1,5})?(?:[/?#]|$)/i;

export type WebhookUrlError = "required" | "whitespace" | "invalid_scheme";

/**
 * Validates the user-entered destination URL before submitting.
 * Allows empty string when `required === false` (edit mode keeps existing URL).
 * Accepts `https://...` or loopback `http://127.0.0.1|localhost|[::1]`.
 */
export function validateWebhookUrlInput(raw: string, required: boolean): WebhookUrlError | null {
  const trimmed = raw.trim();
  if (trimmed === "") return required ? "required" : null;
  if (/[\x00-\x1f\x7f\s]/u.test(trimmed)) return "whitespace";
  if (HTTPS_URL_RE.test(trimmed) || LOOPBACK_HTTP_URL_RE.test(trimmed)) return null;
  return "invalid_scheme";
}

/** Parses a comma-separated list of positive integer conversation IDs (e.g. `"101, 202"`). */
export function parseConversationIdsCsv(
  raw: string,
): { ok: true; ids: number[] } | { ok: false; invalidToken: string } {
  const trimmed = raw.trim();
  if (trimmed === "") return { ok: true, ids: [] };
  const ids: number[] = [];
  const seen = new Set<number>();
  for (const part of trimmed.split(",")) {
    const tok = part.trim();
    if (tok === "") continue;
    if (!/^\d+$/.test(tok)) return { ok: false, invalidToken: tok };
    const n = Number(tok);
    if (!Number.isSafeInteger(n) || n <= 0) return { ok: false, invalidToken: tok };
    if (!seen.has(n)) {
      seen.add(n);
      ids.push(n);
    }
  }
  return { ok: true, ids };
}

/** Parses a comma-separated list of customer UIDs / phones / emails, trimming whitespace and deduplicating. */
export function parseSenderExternalIdsCsv(raw: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const part of raw.split(",")) {
    const tok = part.trim();
    if (tok === "" || seen.has(tok)) continue;
    seen.add(tok);
    out.push(tok);
  }
  return out;
}

/** Parses a numeric seconds field within `[minSec, maxSec]` into integer milliseconds. */
export function parseSecondsField(
  raw: string,
  minSec: number,
  maxSec: number,
  fallbackSec: number,
): { ok: true; ms: number } | { ok: false } {
  const trimmed = raw.trim();
  if (trimmed === "") return { ok: true, ms: Math.round(fallbackSec * 1000) };
  const val = Number(trimmed);
  if (!Number.isFinite(val) || val < minSec || val > maxSec) return { ok: false };
  return { ok: true, ms: Math.round(val * 1000) };
}

/** Formats milliseconds into concise seconds (`8000` -> `"8"`, `1500` -> `"1.5"`). */
export function formatSecondsFromMs(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "0";
  const sec = ms / 1000;
  return Number.isInteger(sec) ? String(sec) : String(Number(sec.toFixed(1)));
}

/** Formats `lastDeliveredAt` ISO string into a compact local timestamp (`HH:mm DD/MM`) without throwing. */
export function formatWebhookDeliveredAt(iso: string | null): string {
  if (iso === null || iso.trim() === "") return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso.slice(0, 16).replace("T", " ");
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  const mo = String(d.getMonth() + 1).padStart(2, "0");
  return `${hh}:${mm} ${dd}/${mo}`;
}
