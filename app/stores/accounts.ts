/**
 * RS #570 (Wave 2: Multi-Account UI/UX): reactive store & pure helpers for unified multi-account management.
 *
 * Connects directly to Wave 1 `rsale-daemon` RPCs (`daemon_pool.wl`):
 * - `accounts.list`, `accounts.updateMeta`, `accounts.setDefault`, `accounts.pause`, `accounts.resume`, `accounts.health`
 * - Realtime push event: `account-status-changed`
 *
 * Strictly semantic theme tokens only (0 raw hex). Pure helpers are exported for unit & headless testing.
 */
import { signal } from "nsh";
import type { BadgeTone } from "../ui/Badge";
import { FILTERABLE_CHANNEL_IDS, channelLabel, normalizeChannel, type FilterableChannelId } from "./channelRegistry";
import { Accounts, Conversations } from "./coreBridge";

/** Exact backend allowlist in `rul-core/daemon/wl/daemon_pool.wl`. */
export const ACCOUNT_COLOR_ALLOWLIST = [
  "slate",
  "blue",
  "emerald",
  "amber",
  "rose",
  "violet",
  "cyan",
  "indigo",
] as const;

export type AccountColorTag = (typeof ACCOUNT_COLOR_ALLOWLIST)[number];

/** 6 primary semantic colors presented in the UI color dot picker (RFC §4.2). */
export const PICKABLE_ACCOUNT_COLORS: readonly AccountColorTag[] = [
  "slate",
  "blue",
  "emerald",
  "amber",
  "rose",
  "violet",
];

export interface AccountColorSpec {
  id: AccountColorTag;
  label: string;
  /** Semantic token fill class for small color dots. */
  dotClass: string;
  /** Semantic token pill border + soft background class. */
  pillClass: string;
  /** Semantic token text color class. */
  textClass: string;
}

export const ACCOUNT_COLOR_SPECS: Readonly<Record<AccountColorTag, AccountColorSpec>> = {
  slate: {
    id: "slate",
    label: "Xám trung tính",
    dotClass: "bg-ink-secondary",
    pillClass: "border-edge bg-ink/8",
    textClass: "text-ink-secondary",
  },
  blue: {
    id: "blue",
    label: "Xanh dương",
    dotClass: "bg-accent",
    pillClass: "border-accent/25 bg-accent/15",
    textClass: "text-accent-text",
  },
  emerald: {
    id: "emerald",
    label: "Xanh lá",
    dotClass: "bg-success",
    pillClass: "border-success/25 bg-success/15",
    textClass: "text-success",
  },
  amber: {
    id: "amber",
    label: "Vàng hổ phách",
    dotClass: "bg-warning",
    pillClass: "border-warning/25 bg-warning/15",
    textClass: "text-warning",
  },
  rose: {
    id: "rose",
    label: "Đỏ hồng",
    dotClass: "bg-danger",
    pillClass: "border-danger/25 bg-danger/15",
    textClass: "text-danger",
  },
  violet: {
    id: "violet",
    label: "Tím",
    dotClass: "bg-messenger",
    pillClass: "border-messenger/25 bg-messenger/15",
    textClass: "text-messenger-text",
  },
  cyan: {
    id: "cyan",
    label: "Xanh ngọc",
    dotClass: "bg-telegram",
    pillClass: "border-telegram/25 bg-telegram/15",
    textClass: "text-telegram-text",
  },
  indigo: {
    id: "indigo",
    label: "Chàm",
    dotClass: "bg-accent",
    pillClass: "border-accent/25 bg-accent/15",
    textClass: "text-accent-text",
  },
};

export interface ManagedAccount {
  id: number;
  channel: string;
  providerAccountKey: string;
  displayName: string;
  label: string | null;
  colorTag: AccountColorTag;
  isDefault: boolean;
  enabled: boolean;
  pausedAt: string | null;
  proxyUrl: string | null;
  ratePolicyJson: string;
  healthJson: string;
  /** RS #572 Wave 4 convenience fields from `accounts.list` / `accounts.health` (backed by `healthJson`). */
  circuitState?: "open" | "closed";
  cooldownUntil?: string | null;
  circuitReasonVi?: string | null;
  connectionStatus: string;
  workerRunning: boolean;
  workerPid: number;
  todayOutbound: number;
  todayColdOutbound: number;
  todayFailed: number;
  status: string;
}

export interface AccountHealthItem extends ManagedAccount {
  channelAccountId: number;
  state: string;
  pid: number;
  restartCount: number;
  backoffUntilMs: number;
  backoffMs: number;
  lastSentAt: string | null;
}

export interface AccountHealthResponse {
  poolMax?: number;
  activeCount?: number;
  ephemeralCount?: number;
  accounts?: AccountHealthItem[];
  activeWorkers?: number;
  ephemeralLogins?: number;
  items?: AccountHealthItem[];
}

export interface AccountStatusChangedEvent {
  channelAccountId: number;
  channel: string;
  status: string;
  workerRunning: boolean;
  workerPid: number;
  pausedAt: string | null;
}

export type RotationStrategy = "round_robin" | "sticky";

export function normalizeRotationStrategy(raw: unknown): RotationStrategy {
  return typeof raw === "string" && raw.trim().toLowerCase() === "sticky" ? "sticky" : "round_robin";
}

export interface AccountCircuitBreakerStatus {
  circuitState: "open" | "closed";
  reasonCode: string | null;
  reasonVi: string | null;
  cooldownUntil: string | null;
  trippedAt: string | null;
  consecutiveFailures: number;
  isCoolingDown: boolean;
  /** Localized `HH:mm` string for `cooldownUntil`, or `null` when unavailable. */
  cooldownUntilTimeLabel: string | null;
}

export interface TestProxyArgs {
  id?: number;
  proxyUrl?: string;
  targetHost?: string;
  targetPort?: number;
}

export interface TestProxyResult {
  ok: boolean;
  latencyMs: number;
  scheme: string;
  maskedProxy: string | null;
  code?: string;
  message: string;
}

export interface RatePolicy {
  dailyCap: number | null;
  coldDailyCap: number | null;
  minDelaySecs: number | null;
  quietHoursStart: string | null;
  quietHoursEnd: string | null;
}

export interface AccountVisualStatus {
  kind: "running" | "connecting" | "paused" | "reauth";
  label: string;
  tone: BadgeTone;
  needsRelogin: boolean;
}

export interface UpdateAccountMetaInput {
  id: number;
  label?: string | null;
  colorTag?: AccountColorTag;
  proxyUrl?: string | null;
  ratePolicyJson?: string;
}

function asRecord(v: unknown): Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

function asInt(v: unknown, fallback = 0): number {
  return typeof v === "number" && Number.isFinite(v) ? Math.trunc(v) : fallback;
}

function asStr(v: unknown, fallback = ""): string {
  return typeof v === "string" ? v : fallback;
}

function asNullableStr(v: unknown): string | null {
  return typeof v === "string" && v.trim() !== "" ? v : null;
}

export function normalizeAccountColor(raw: unknown): AccountColorTag {
  if (typeof raw === "string") {
    const key = raw.trim().toLowerCase() as AccountColorTag;
    if ((ACCOUNT_COLOR_ALLOWLIST as readonly string[]).includes(key)) return key;
  }
  return "slate";
}

export function accountColorSpec(raw: unknown): AccountColorSpec {
  return ACCOUNT_COLOR_SPECS[normalizeAccountColor(raw)];
}

const SYNTHETIC_FULL_CHANNEL_KEY_RE = /^(?:zalo|whatsapp|telegram|email|messenger|facebook|other)_(\d+)$/iu;
const SYNTHETIC_SHORT_CHANNEL_KEY_RE = /^(?:wa|tg)_(\d+)$/iu;

/**
 * RS #591: Identifies internal synthetic fallback keys generated when `providerAccountKey` is missing
 * (e.g. `zalo_2`, `whatsapp_3`, `telegram_5`, `email_6`, `wa_3`, `tg_5`).
 *
 * Real Telegram keys use `tg_<uid>` with a large numeric UID (e.g. `tg_1000000001` on `id = 5`).
 * When `accountId` is supplied, short-prefix `tg_<n>` / `wa_<n>` is only synthetic if `<n> === accountId`;
 * without `accountId`, long suffixes (>= 6 digits) are treated as real provider UIDs/phones.
 */
export function isSyntheticAccountKey(
  key: string | null | undefined,
  accountId?: number | null,
): boolean {
  if (typeof key !== "string") return false;
  const trimmed = key.trim();
  if (trimmed === "") return false;
  if (SYNTHETIC_FULL_CHANNEL_KEY_RE.test(trimmed)) return true;
  const shortMatch = SYNTHETIC_SHORT_CHANNEL_KEY_RE.exec(trimmed);
  if (shortMatch === null) return false;
  const digits = shortMatch[1]!;
  if (typeof accountId === "number" && Number.isFinite(accountId) && accountId > 0) {
    return Number(digits) === Math.trunc(accountId);
  }
  return digits.length <= 5;
}

/** Human-facing short nickname: `label` -> real `displayName` -> real `providerAccountKey` -> `#id`. */
export function accountNickname(
  acc: Pick<ManagedAccount, "id" | "label" | "displayName"> & { providerAccountKey?: string | null },
): string {
  const lbl = (acc.label ?? "").trim();
  if (lbl !== "") return lbl;
  const dn = (acc.displayName ?? "").trim();
  if (dn !== "" && !isSyntheticAccountKey(dn, acc.id)) return dn;
  const key = (acc.providerAccountKey ?? "").trim();
  if (key !== "" && !isSyntheticAccountKey(key, acc.id)) return key;
  return `Tài khoản #${acc.id}`;
}

/** Formats `<Channel> · <Nickname>` consistently across Inbox, Header, Composer and NewChatDialog. */
export function accountFullLabel(
  acc: Pick<ManagedAccount, "id" | "channel" | "label" | "displayName"> & { providerAccountKey?: string | null },
): string {
  return `${channelLabel(acc.channel)} · ${accountNickname(acc)}`;
}

function formatIsoClockHm(iso: string | null): string | null {
  if (iso === null || iso.trim() === "") return null;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

/**
 * RS #572 Wave 4: parses `healthJson` (plus convenience fields on `ManagedAccount`) into a safe
 * Circuit Breaker status object. Never throws on malformed JSON.
 */
export function parseAccountHealth(
  healthJson?: string | null,
  acc?: Partial<Pick<ManagedAccount, "circuitState" | "cooldownUntil" | "circuitReasonVi" | "healthJson">> | null,
  nowMs?: number,
): AccountCircuitBreakerStatus {
  let obj: Record<string, unknown> = {};
  const rawJson = typeof healthJson === "string" && healthJson.trim() !== ""
    ? healthJson
    : typeof acc?.healthJson === "string"
      ? acc.healthJson
      : "";
  if (rawJson.trim() !== "") {
    try {
      obj = asRecord(JSON.parse(rawJson));
    } catch {
      obj = {};
    }
  }
  const stateRaw = asStr(obj.circuit_state ?? obj.circuitState ?? acc?.circuitState, "closed").trim().toLowerCase();
  const circuitState: "open" | "closed" =
    stateRaw === "open" || obj.circuit_open === true || obj.circuitOpen === true ? "open" : "closed";
  const reasonCode = asNullableStr(obj.reason_code ?? obj.reasonCode);
  const reasonVi = asNullableStr(obj.reason_vi ?? obj.reasonVi ?? acc?.circuitReasonVi);
  const cooldownUntil = asNullableStr(obj.cooldown_until ?? obj.cooldownUntil ?? acc?.cooldownUntil);
  const trippedAt = asNullableStr(obj.tripped_at ?? obj.trippedAt);
  const consecutiveFailures = Math.max(0, asInt(obj.consecutive_failures ?? obj.consecutiveFailures, 0));

  let isCoolingDown = false;
  if (circuitState === "open") {
    if (cooldownUntil === null) {
      isCoolingDown = true;
    } else {
      const cdMs = Date.parse(cooldownUntil);
      const refNow = nowMs ?? Date.now();
      isCoolingDown = !Number.isFinite(cdMs) || cdMs > refNow;
    }
  }

  return {
    circuitState,
    reasonCode,
    reasonVi,
    cooldownUntil,
    trippedAt,
    consecutiveFailures,
    isCoolingDown,
    cooldownUntilTimeLabel: formatIsoClockHm(cooldownUntil),
  };
}

/** Safely parses `ratePolicyJson` without throwing (supports camelCase & snake_case aliases). */
export function parseRatePolicy(raw: string | null | undefined): RatePolicy {
  const empty: RatePolicy = {
    dailyCap: null,
    coldDailyCap: null,
    minDelaySecs: null,
    quietHoursStart: null,
    quietHoursEnd: null,
  };
  if (typeof raw !== "string" || raw.trim() === "") return empty;
  try {
    const obj = asRecord(JSON.parse(raw));
    const cap = obj.dailyCap ?? obj.daily_cap ?? obj.daily_limit ?? obj.maxDaily ?? obj.max_daily;
    const cold = obj.coldDailyCap ?? obj.cold_daily_cap ?? obj.cold_daily_limit;
    const minDelay = obj.minDelaySecs ?? obj.min_delay_secs;
    const qStart = obj.quietHoursStart ?? obj.quiet_hours_start;
    const qEnd = obj.quietHoursEnd ?? obj.quiet_hours_end;
    return {
      dailyCap: typeof cap === "number" && Number.isFinite(cap) && cap > 0 ? Math.trunc(cap) : null,
      coldDailyCap: typeof cold === "number" && Number.isFinite(cold) && cold > 0 ? Math.trunc(cold) : null,
      minDelaySecs: typeof minDelay === "number" && Number.isFinite(minDelay) && minDelay >= 0 ? Math.trunc(minDelay) : null,
      quietHoursStart: typeof qStart === "string" && qStart.trim() !== "" ? qStart.trim() : null,
      quietHoursEnd: typeof qEnd === "string" && qEnd.trim() !== "" ? qEnd.trim() : null,
    };
  } catch {
    return empty;
  }
}

/** Updates fields inside an existing `ratePolicyJson` string while preserving unknown keys. */
export function serializeRatePolicy(
  existingJson: string | null | undefined,
  patch: Partial<RatePolicy>,
): string {
  let base: Record<string, unknown> = {};
  if (typeof existingJson === "string" && existingJson.trim() !== "") {
    try {
      base = asRecord(JSON.parse(existingJson));
    } catch {
      base = {};
    }
  }
  const next: Record<string, unknown> = { ...base };
  if ("dailyCap" in patch) {
    if (patch.dailyCap !== null && patch.dailyCap !== undefined && patch.dailyCap > 0) {
      next.dailyCap = Math.trunc(patch.dailyCap);
    } else {
      delete next.dailyCap;
      delete next.daily_cap;
      delete next.daily_limit;
    }
  }
  if ("coldDailyCap" in patch) {
    if (patch.coldDailyCap !== null && patch.coldDailyCap !== undefined && patch.coldDailyCap > 0) {
      next.coldDailyCap = Math.trunc(patch.coldDailyCap);
    } else {
      delete next.coldDailyCap;
      delete next.cold_daily_cap;
      delete next.cold_daily_limit;
    }
  }
  if ("minDelaySecs" in patch) {
    if (patch.minDelaySecs !== null && patch.minDelaySecs !== undefined && patch.minDelaySecs >= 0) {
      next.minDelaySecs = Math.trunc(patch.minDelaySecs);
    } else {
      delete next.minDelaySecs;
      delete next.min_delay_secs;
    }
  }
  if ("quietHoursStart" in patch) {
    if (patch.quietHoursStart && patch.quietHoursStart.trim() !== "") {
      next.quietHoursStart = patch.quietHoursStart.trim();
    } else {
      delete next.quietHoursStart;
      delete next.quiet_hours_start;
    }
  }
  if ("quietHoursEnd" in patch) {
    if (patch.quietHoursEnd && patch.quietHoursEnd.trim() !== "") {
      next.quietHoursEnd = patch.quietHoursEnd.trim();
    } else {
      delete next.quietHoursEnd;
      delete next.quiet_hours_end;
    }
  }
  return JSON.stringify(next);
}

/** Formats concise quota badge (`18/50` or `18 tin`) for MultiAccountSelector & AccountCard. */
export function formatCompactQuota(todayOutbound: number, ratePolicyJson?: string | null): string {
  const sent = Math.max(0, Math.trunc(Number.isFinite(todayOutbound) ? todayOutbound : 0));
  const policy = parseRatePolicy(ratePolicyJson);
  if (policy.dailyCap !== null && policy.dailyCap > 0) {
    return `${sent}/${policy.dailyCap} tin`;
  }
  return `${sent} tin`;
}

/** Formats daily quota copy for AccountCard (RFC §4.2). */
export function formatDailyQuota(todayOutbound: number, ratePolicyJson?: string | null): string {
  const sent = Math.max(0, Math.trunc(Number.isFinite(todayOutbound) ? todayOutbound : 0));
  const policy = parseRatePolicy(ratePolicyJson);
  if (policy.dailyCap !== null && policy.dailyCap > 0) {
    return `Hôm nay: ${sent}/${policy.dailyCap} tin`;
  }
  return `Hôm nay: ${sent} tin`;
}

const PROXY_SCHEME_RE = /^(?:https?|socks5h?):\/\/[^\s/]+/i;

/** Masks any `user:pass@` userinfo segment in a proxy URL before display so credentials are never shown. */
export function maskProxyUrl(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (trimmed === "") return null;
  const schemeIdx = trimmed.indexOf("://");
  if (schemeIdx < 0) return trimmed;
  const afterScheme = trimmed.slice(schemeIdx + 3);
  const slashIdx = afterScheme.indexOf("/");
  const authority = slashIdx >= 0 ? afterScheme.slice(0, slashIdx) : afterScheme;
  const rest = slashIdx >= 0 ? afterScheme.slice(slashIdx) : "";
  const atIdx = authority.lastIndexOf("@");
  if (atIdx < 0) return trimmed;
  const host = authority.slice(atIdx + 1);
  return `${trimmed.slice(0, schemeIdx + 3)}***@${host}${rest}`;
}

/** Validates an optional proxy URL (empty clears proxy; non-empty must use http/https/socks5/socks5h). */
export function validateProxyUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (trimmed === "") return null;
  if (trimmed.length > 512) return "Địa chỉ Proxy quá dài (tối đa 512 ký tự).";
  if (/[\x00-\x1f\x7f\s]/u.test(trimmed)) return "Địa chỉ Proxy không được chứa khoảng trắng hoặc ký tự điều khiển.";
  if (!PROXY_SCHEME_RE.test(trimmed)) {
    return "Proxy phải bắt đầu bằng http://, https://, socks5:// hoặc socks5h://.";
  }
  return null;
}

/**
 * Unambiguous single visual status for an `AccountCard` (RFC §4.2):
 * - `paused` ("Tạm dừng", neutral)
 * - `running` ("Đang chạy", success)
 * - `connecting` ("Đang kết nối", warning)
 * - `reauth` ("Cần đăng nhập lại", danger — promotes QR/Reconnect to primary CTA)
 */
export function deriveAccountVisualStatus(
  acc: Pick<ManagedAccount, "status" | "connectionStatus" | "workerRunning" | "pausedAt" | "channel">,
): AccountVisualStatus {
  const st = (acc.status ?? "").trim().toLowerCase();
  const conn = (acc.connectionStatus ?? "").trim().toLowerCase();
  const ch = normalizeChannel(acc.channel);

  if (acc.pausedAt !== null && acc.pausedAt !== "") {
    return { kind: "paused", label: "Tạm dừng", tone: "neutral", needsRelogin: false };
  }
  if (st === "paused") {
    return { kind: "paused", label: "Tạm dừng", tone: "neutral", needsRelogin: false };
  }
  if (
    conn === "expired" ||
    conn === "logged_out" ||
    conn === "revoked" ||
    conn === "invalid" ||
    conn === "error" ||
    conn === "auth_required"
  ) {
    return { kind: "reauth", label: "Cần đăng nhập lại", tone: "danger", needsRelogin: true };
  }
  if (st === "recovering" || conn === "connecting" || conn === "checking" || conn === "degraded") {
    return { kind: "connecting", label: "Đang kết nối", tone: "warning", needsRelogin: false };
  }
  if (
    st === "running" ||
    acc.workerRunning === true ||
    conn === "connected" ||
    conn === "synced" ||
    conn === "valid" ||
    conn === "active"
  ) {
    return { kind: "running", label: "Đang chạy", tone: "success", needsRelogin: false };
  }
  // Email / Facebook do not keep a persistent per-account worker slot in Wave 1 unless disconnected/invalid.
  if (ch === "email" && st !== "dead" && conn !== "disconnected") {
    return { kind: "running", label: "Đang chạy", tone: "success", needsRelogin: false };
  }
  return { kind: "reauth", label: "Cần đăng nhập lại", tone: "danger", needsRelogin: true };
}

/** Normalizes a raw row from `accounts.list` or `accounts.health` (camelCase or snake_case fallback). */
export function normalizeManagedAccount(raw: unknown): ManagedAccount | null {
  const r = asRecord(raw);
  const id = asInt(r.id ?? r.channelAccountId ?? r.channel_account_id, 0);
  if (id <= 0) return null;
  const channel = normalizeChannel(asStr(r.channel, "other"));
  const rawKey = asNullableStr(r.providerAccountKey ?? r.provider_account_key);
  const providerAccountKey = rawKey ?? `${channel}_${id}`;
  const rawDisplay = asNullableStr(r.displayName ?? r.display_name);
  const displayName = rawDisplay ?? (rawKey !== null && !isSyntheticAccountKey(rawKey, id) ? rawKey : "");
  const pausedAt = asNullableStr(r.pausedAt ?? r.paused_at);
  const connectionStatus = asStr(r.connectionStatus ?? r.connection_status, "disconnected");
  const workerRunning = r.workerRunning === true || r.worker_running === true;
  const status = asStr(
    r.status ?? r.state,
    pausedAt !== null ? "paused" : workerRunning || connectionStatus === "connected" || connectionStatus === "synced" ? "running" : "stopped",
  );
  const healthJson = asStr(r.healthJson ?? r.health_json, "{}");
  const parsedHealth = parseAccountHealth(healthJson, {
    circuitState: asStr(r.circuitState ?? r.circuit_state, "") === "open" ? "open" : undefined,
    cooldownUntil: asNullableStr(r.cooldownUntil ?? r.cooldown_until),
    circuitReasonVi: asNullableStr(r.circuitReasonVi ?? r.circuit_reason_vi),
  });
  return {
    id,
    channel,
    providerAccountKey,
    displayName,
    label: asNullableStr(r.label),
    colorTag: normalizeAccountColor(r.colorTag ?? r.color_tag),
    isDefault: r.isDefault === true || r.is_default === 1 || r.is_default === true,
    enabled: r.enabled === undefined ? true : r.enabled === true || r.enabled === 1,
    pausedAt,
    proxyUrl: asNullableStr(r.proxyUrl ?? r.proxy_url),
    ratePolicyJson: asStr(r.ratePolicyJson ?? r.rate_policy_json, "{}"),
    healthJson,
    circuitState: parsedHealth.circuitState,
    cooldownUntil: parsedHealth.cooldownUntil,
    circuitReasonVi: parsedHealth.reasonVi,
    connectionStatus,
    workerRunning,
    workerPid: asInt(r.workerPid ?? r.worker_pid ?? r.pid, 0),
    todayOutbound: asInt(r.todayOutbound ?? r.today_outbound, 0),
    todayColdOutbound: asInt(r.todayColdOutbound ?? r.today_cold_outbound, 0),
    todayFailed: asInt(r.todayFailed ?? r.today_failed, 0),
    status,
  };
}

export function normalizeHealthItem(raw: unknown): AccountHealthItem | null {
  const base = normalizeManagedAccount(raw);
  if (base === null) return null;
  const r = asRecord(raw);
  const backoffUntilMs = asInt(r.backoffUntilMs ?? r.backoff_until_ms ?? r.backoffMs ?? r.backoff_ms, 0);
  return {
    ...base,
    channelAccountId: asInt(r.channelAccountId ?? r.channel_account_id, base.id),
    state: asStr(r.state ?? r.status, base.status),
    pid: asInt(r.pid ?? r.workerPid ?? r.worker_pid, base.workerPid),
    restartCount: asInt(r.restartCount ?? r.restart_count, 0),
    backoffUntilMs,
    backoffMs: backoffUntilMs,
    lastSentAt: asNullableStr(r.lastSentAt ?? r.last_sent_at),
  };
}

/** Counts enabled accounts per normalized channel id. */
export function channelAccountCounts(accounts: readonly Pick<ManagedAccount, "channel" | "enabled">[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const a of accounts) {
    if (a.enabled === false) continue;
    const ch = normalizeChannel(a.channel);
    out[ch] = (out[ch] ?? 0) + 1;
  }
  return out;
}

/** Progressive Disclosure rule (RFC §4.1): true strictly when a platform has >= 2 enabled accounts. */
export function isMultiAccountChannel(
  channel: string | null | undefined,
  countsOrAccounts: Readonly<Record<string, number>> | readonly Pick<ManagedAccount, "channel" | "enabled">[],
): boolean {
  const ch = normalizeChannel(channel);
  if (Array.isArray(countsOrAccounts)) {
    let n = 0;
    for (const a of countsOrAccounts) {
      if (a.enabled !== false && normalizeChannel(a.channel) === ch) {
        n += 1;
        if (n >= 2) return true;
      }
    }
    return false;
  }
  return ((countsOrAccounts as Readonly<Record<string, number>>)[ch] ?? 0) >= 2;
}

/** Builds a fast `Map<accountId, ManagedAccount>` for O(1) lookups inside `<List>` cells (0 per-row signals). */
export function accountByIdMap(accounts: readonly ManagedAccount[]): ReadonlyMap<number, ManagedAccount> {
  const map = new Map<number, ManagedAccount>();
  for (const a of accounts) map.set(a.id, a);
  return map;
}

/** Sorts accounts in canonical channel order (`FILTERABLE_CHANNEL_IDS`), default first inside each channel. */
export function sortAccountsByChannelGroup<
  T extends Pick<ManagedAccount, "id" | "channel" | "isDefault" | "label" | "displayName">,
>(accounts: readonly T[]): T[] {
  const rank = (ch: string): number => {
    const idx = FILTERABLE_CHANNEL_IDS.indexOf(normalizeChannel(ch) as FilterableChannelId);
    return idx >= 0 ? idx : FILTERABLE_CHANNEL_IDS.length;
  };
  return [...accounts].sort((a, b) => {
    const r = rank(a.channel) - rank(b.channel);
    if (r !== 0) return r;
    if (a.isDefault !== b.isDefault) return a.isDefault ? -1 : 1;
    return accountNickname(a).localeCompare(accountNickname(b), "vi");
  });
}

/**
 * Picks the initial account in `NewChatDialog` (RFC §4.3):
 * 1) `isDefault === true` and online (`running` / `connected` / `synced`, not paused)
 * 2) any online account
 * 3) `isDefault === true` (even if offline)
 * 4) first non-paused account
 * 5) first account
 */
export function pickDefaultDirectAccount<
  T extends {
    id: number;
    channel: string;
    connectionStatus?: string | null;
    isDefault?: boolean;
    pausedAt?: string | null;
    status?: string | null;
    workerRunning?: boolean;
  },
>(accounts: readonly T[]): T | null {
  if (accounts.length === 0) return null;
  const isPaused = (a: T) => (a.pausedAt !== null && a.pausedAt !== undefined && a.pausedAt !== "") || a.status === "paused";
  const isOnline = (a: T) => {
    if (isPaused(a)) return false;
    if (a.workerRunning === true || a.status === "running") return true;
    const c = (a.connectionStatus ?? "").toLowerCase();
    return c === "connected" || c === "synced" || c === "active";
  };
  return (
    accounts.find((a) => a.isDefault === true && isOnline(a)) ??
    accounts.find((a) => isOnline(a)) ??
    accounts.find((a) => a.isDefault === true && !isPaused(a)) ??
    accounts.find((a) => !isPaused(a)) ??
    accounts[0] ??
    null
  );
}

/** Parses an `account-status-changed` push event payload safely. */
export function parseAccountStatusChanged(raw: unknown): AccountStatusChangedEvent | null {
  const r = asRecord(raw);
  const id = asInt(r.channelAccountId ?? r.channel_account_id, 0);
  if (id <= 0) return null;
  return {
    channelAccountId: id,
    channel: normalizeChannel(asStr(r.channel, "other")),
    status: asStr(r.status, "stopped"),
    workerRunning: r.workerRunning === true || r.worker_running === true,
    workerPid: asInt(r.workerPid ?? r.worker_pid, 0),
    pausedAt: asNullableStr(r.pausedAt ?? r.paused_at),
  };
}

/** Pure patch helper for applying an `account-status-changed` event onto an account list. */
export function patchAccountsWithStatusEvent(
  list: readonly ManagedAccount[],
  ev: AccountStatusChangedEvent,
): ManagedAccount[] {
  let touched = false;
  const next = list.map((a) => {
    if (a.id !== ev.channelAccountId) return a;
    touched = true;
    const nextConn =
      ev.status === "paused"
        ? "paused"
        : ev.status === "running" || ev.workerRunning
          ? "connected"
          : ev.status === "recovering"
            ? "connecting"
            : "disconnected";
    return {
      ...a,
      status: ev.status,
      workerRunning: ev.workerRunning,
      workerPid: ev.workerPid,
      pausedAt: ev.pausedAt,
      connectionStatus: nextConn,
    };
  });
  return touched ? next : (list as ManagedAccount[]);
}

// ---- Reactive Store ----

export const managedAccounts = signal<ManagedAccount[]>([]);
export const accountHealthById = signal<Record<number, AccountHealthItem>>({});
export const managedAccountsReady = signal(false);
export const managedAccountsError = signal<string | null>(null);

/** Clears all managed account signals in RAM (called on sign-out / account switch, RS #740). */
export function resetManagedAccounts(): void {
  managedAccounts.set([]);
  accountHealthById.set({});
  managedAccountsReady.set(false);
  managedAccountsError.set(null);
}

function upsertAccountInStore(updated: ManagedAccount): void {
  const cur = managedAccounts();
  const idx = cur.findIndex((a) => a.id === updated.id);
  if (idx >= 0) {
    const next = cur.slice();
    next[idx] = updated;
    managedAccounts.set(next);
  } else {
    managedAccounts.set([...cur, updated]);
  }
}

/** Loads all enabled accounts from `Accounts.list` (+ best-effort `Accounts.health`), falling back cleanly to `directChatAccounts`. */
export async function loadManagedAccounts(opts: { channel?: string; includeDisabled?: boolean } = {}): Promise<ManagedAccount[]> {
  try {
    const raw = await Accounts.list(opts);
    const list = Array.isArray(raw)
      ? raw.map(normalizeManagedAccount).filter((a): a is ManagedAccount => a !== null)
      : [];
    managedAccounts.set(list);
    managedAccountsReady.set(true);
    managedAccountsError.set(null);
    void refreshAccountHealth().catch(() => undefined);
    return list;
  } catch {
    // Graceful fallback when running against an older stub / harness without `Accounts.list`.
    try {
      const direct = await Conversations.directChatAccounts();
      const list = Array.isArray(direct)
        ? direct.map(normalizeManagedAccount).filter((a): a is ManagedAccount => a !== null)
        : [];
      managedAccounts.set(list);
      managedAccountsReady.set(true);
      managedAccountsError.set(null);
      return list;
    } catch (e2) {
      managedAccountsError.set(e2 instanceof Error ? e2.message : String(e2));
      return managedAccounts();
    }
  }
}

/** Refreshes `accounts.health` (all or single account) and merges live quota/worker fields into `managedAccounts`. */
export async function refreshAccountHealth(id?: number): Promise<AccountHealthItem[]> {
  const raw = await Accounts.health(id !== undefined ? { id } : {});
  const obj = asRecord(raw);
  const rawItems = Array.isArray(obj.accounts)
    ? obj.accounts
    : Array.isArray(obj.items)
      ? obj.items
      : Array.isArray(raw)
        ? raw
        : [];
  const items = rawItems.map(normalizeHealthItem).filter((x): x is AccountHealthItem => x !== null);
  const nextMap: Record<number, AccountHealthItem> = { ...accountHealthById() };
  for (const it of items) nextMap[it.id] = it;
  accountHealthById.set(nextMap);
  if (items.length > 0 && managedAccounts().length > 0) {
    const byId = new Map(items.map((x) => [x.id, x]));
    managedAccounts.set(
      managedAccounts().map((a) => {
        const h = byId.get(a.id);
        if (!h) return a;
        return {
          ...a,
          todayOutbound: h.todayOutbound,
          todayColdOutbound: h.todayColdOutbound,
          todayFailed: h.todayFailed,
          healthJson: h.healthJson,
          circuitState: h.circuitState,
          cooldownUntil: h.cooldownUntil,
          circuitReasonVi: h.circuitReasonVi,
          status: h.state || h.status,
          workerRunning: h.workerRunning,
          workerPid: h.pid,
          pausedAt: h.pausedAt,
          connectionStatus: h.connectionStatus,
        };
      }),
    );
  }
  return items;
}

/** Applies an incoming realtime `account-status-changed` event directly to the store. */
export function applyAccountStatusChangedEvent(payload: unknown): boolean {
  const ev = parseAccountStatusChanged(payload);
  if (ev === null) return false;
  const cur = managedAccounts();
  const next = patchAccountsWithStatusEvent(cur, ev);
  if (next !== cur) {
    managedAccounts.set(next);
    return true;
  }
  return false;
}

/** Calls `accounts.updateMeta` and patches the store immediately. */
export async function updateAccountMeta(input: UpdateAccountMetaInput): Promise<ManagedAccount | null> {
  const payload: Record<string, unknown> = { id: input.id };
  if ("label" in input) payload.label = input.label;
  if (input.colorTag !== undefined) payload.colorTag = normalizeAccountColor(input.colorTag);
  if ("proxyUrl" in input) payload.proxyUrl = input.proxyUrl;
  if (input.ratePolicyJson !== undefined) payload.ratePolicyJson = input.ratePolicyJson;
  const raw = await Accounts.updateMeta(payload);
  const updated = normalizeManagedAccount(raw);
  if (updated !== null) upsertAccountInStore(updated);
  return updated;
}

/** Calls `accounts.setDefault` and clears `isDefault` on sibling accounts of the same channel. */
export async function setAccountDefault(id: number): Promise<ManagedAccount | null> {
  const raw = await Accounts.setDefault({ id });
  const updated = normalizeManagedAccount(raw);
  if (updated !== null) {
    const ch = normalizeChannel(updated.channel);
    managedAccounts.set(
      managedAccounts().map((a) =>
        a.id === updated.id
          ? { ...updated, isDefault: true }
          : normalizeChannel(a.channel) === ch
            ? { ...a, isDefault: false }
            : a,
      ),
    );
  }
  return updated;
}

/** Calls `accounts.pause` and updates the store immediately. */
export async function pauseAccount(id: number): Promise<ManagedAccount | null> {
  const raw = await Accounts.pause({ id });
  const updated = normalizeManagedAccount(raw);
  if (updated !== null) upsertAccountInStore(updated);
  return updated;
}

/** Calls `accounts.resume` and updates the store immediately. */
export async function resumeAccount(id: number): Promise<ManagedAccount | null> {
  const raw = await Accounts.resume({ id });
  const updated = normalizeManagedAccount(raw);
  if (updated !== null) upsertAccountInStore(updated);
  return updated;
}

/** Normalizes an `Accounts.testProxy` response safely (always masking proxy credentials). */
export function normalizeTestProxyResult(raw: unknown): TestProxyResult {
  const r = asRecord(raw);
  const ok = r.ok === true;
  const latencyMs = Math.max(0, asInt(r.latencyMs ?? r.latency_ms, 0));
  const scheme = asStr(r.scheme, "");
  const maskedRaw = asNullableStr(r.maskedProxy ?? r.masked_proxy);
  const maskedProxy = maskedRaw !== null ? maskProxyUrl(maskedRaw) : null;
  const code = asNullableStr(r.code) ?? undefined;
  const rawMsg = asStr(r.message, ok ? "Kết nối proxy thành công." : "Không kết nối được tới proxy.");
  // Defense-in-depth: scrub any accidental `scheme://user:pass@` inside error messages.
  const safeMessage = rawMsg.replace(/\b((?:https?|socks5h?):\/\/)[^\s/@:]+:[^\s/@]+@/giu, "$1***@");
  return { ok, latencyMs, scheme, maskedProxy, ...(code !== undefined ? { code } : {}), message: safeMessage };
}

/** RS #572 Wave 4: calls `Accounts.testProxy` to verify proxy reachability & latency. */
export async function testAccountProxy(args: TestProxyArgs): Promise<TestProxyResult> {
  const payload: Record<string, unknown> = {};
  if (typeof args.id === "number" && args.id > 0) payload.id = args.id;
  if (typeof args.proxyUrl === "string" && args.proxyUrl.trim() !== "") payload.proxyUrl = args.proxyUrl.trim();
  if (typeof args.targetHost === "string" && args.targetHost.trim() !== "") payload.targetHost = args.targetHost.trim();
  if (typeof args.targetPort === "number" && args.targetPort > 0) payload.targetPort = Math.trunc(args.targetPort);
  const raw = await Accounts.testProxy(payload);
  return normalizeTestProxyResult(raw);
}

/** Tests only: resets all module-level signals cleanly. */
export function resetAccountsStoreForTests(): void {
  managedAccounts.set([]);
  accountHealthById.set({});
  managedAccountsReady.set(false);
  managedAccountsError.set(null);
}
