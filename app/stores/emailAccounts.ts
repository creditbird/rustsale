/**
 * RS #571 (Wave 3: 2-Way Multi-Account Email UI/UX): types, provider presets, validation,
 * RFC 5322 Subject/CC helpers, `content_json` metadata parser, and safe fallback loader.
 *
 * Pure TSX, 0 Rust, 0 raw hex, 0 per-row signals.
 */
import { Email, Templates } from "./coreBridge";
import { subscribeCoreEvents } from "./coreEventSource";
import { isSyntheticAccountKey, normalizeAccountColor, type AccountColorTag, type ManagedAccount } from "./accounts";
import { normalizeChannel } from "./channelRegistry";
import type { DirectChatAccount } from "./inboxFilter";
import type { TimelineMessage } from "./format";

export const EMAIL_SECURITIES = ["STARTTLS", "TLS", "NONE"] as const;
export type EmailSecurity = (typeof EMAIL_SECURITIES)[number];

export type EmailAuthType = "app_password" | "oauth2_google" | "oauth2_microsoft";

/** Fixed Wave 3 RPC item contract (`email.list` / `email.save`). */
export interface EmailAccountItem {
  id: number;
  channelAccountId: number;
  legacySmtpServerId: number | null;
  name: string;
  label: string | null;
  colorTag: AccountColorTag;
  isDefault: boolean;
  enabled: boolean;
  pausedAt: string | null;
  authType: EmailAuthType;
  fromEmail: string;
  fromName: string;
  smtpHost: string;
  smtpPort: number;
  smtpSecurity: EmailSecurity;
  smtpUsername: string;
  imapEnabled: boolean;
  imapHost: string;
  imapPort: number;
  imapSecurity: EmailSecurity;
  imapUsername: string;
  syncFolders: string[];
  signatureText: string;
  hasPassword: boolean;
  connectionStatus: string;
  lastError: string | null;
  lastUidValidity: number | null;
  lastUid: number;
}

export interface EmailSaveArgs {
  id?: number;
  name?: string;
  label?: string;
  colorTag?: AccountColorTag;
  authType?: EmailAuthType;
  fromEmail: string;
  fromName?: string;
  smtpHost: string;
  smtpPort?: number;
  smtpSecurity?: EmailSecurity;
  smtpUsername?: string;
  password?: string;
  imapEnabled?: boolean;
  imapHost?: string;
  imapPort?: number;
  imapSecurity?: EmailSecurity;
  imapUsername?: string;
  syncFolders?: string[];
  signatureText?: string;
}

export interface EmailDeleteResult {
  ok: boolean;
  id: number;
  historyPreserved: boolean;
}

export interface EmailTestConnectionArgs {
  id?: number;
  smtpHost?: string;
  smtpPort?: number;
  smtpSecurity?: EmailSecurity;
  smtpUsername?: string;
  password?: string;
  fromEmail?: string;
  imapEnabled?: boolean;
  imapHost?: string;
  imapPort?: number;
  imapSecurity?: EmailSecurity;
  imapUsername?: string;
}

export interface EmailTestSubResult {
  ok: boolean;
  skipped?: boolean;
  replyCode?: number | string | null;
  mailboxCount?: number | null;
  message: string;
}

export interface EmailTestConnectionResult {
  ok: boolean;
  smtp: EmailTestSubResult;
  imap: EmailTestSubResult;
  message: string;
}

export interface EmailSyncNowArgs {
  accountId?: number;
  channelAccountId?: number;
  backfillHtml?: boolean;
  backfillLimit?: number;
}

export interface EmailSyncNowResult {
  ok: boolean;
  syncedAccounts: number;
  fetchedMessages: number;
  backfilledMessages?: number;
}

export type EmailOAuthProvider = "google" | "microsoft";

export interface EmailStartOAuthArgs {
  provider: EmailOAuthProvider;
  label?: string;
  colorTag?: AccountColorTag;
  proxyUrl?: string;
}

export interface EmailStartOAuthResult {
  attemptId: string;
  provider: "oauth2_google" | "oauth2_microsoft";
  authUrl: string;
  redirectUri: string;
  expiresInSecs: number;
}

export interface EmailCancelOAuthResult {
  cancelled: boolean;
}

export type EmailOAuthStatusKind = "pending" | "success" | "error" | "cancelled" | "timeout";

export interface EmailOAuthStatusEvent {
  attemptId: string;
  provider: string;
  status: EmailOAuthStatusKind;
  channelAccountId?: number;
  email?: string;
  errorCode?: string;
  message: string;
}

export interface EmailOAuthNotConfiguredInfo {
  provider: EmailOAuthProvider;
  envVar: "RSALE_GOOGLE_OAUTH_CLIENT_ID" | "RSALE_MS_OAUTH_CLIENT_ID";
  message: string;
}

export type EmailProviderPresetId = "gmail" | "outlook" | "zoho" | "custom";

export interface EmailProviderPreset {
  id: EmailProviderPresetId;
  label: string;
  shortLabel: string;
  smtpHost: string;
  smtpPort: number;
  smtpSecurity: EmailSecurity;
  imapEnabled: boolean;
  imapHost: string;
  imapPort: number;
  imapSecurity: EmailSecurity;
  hint: string | null;
}

/** 1-tap provider presets for Unified Accounts Hub (RFC §4.2 + Wave 3 spec). */
export const EMAIL_PROVIDER_PRESETS: readonly EmailProviderPreset[] = [
  {
    id: "gmail",
    label: "Gmail / Google Workspace",
    shortLabel: "Gmail",
    smtpHost: "smtp.gmail.com",
    smtpPort: 587,
    smtpSecurity: "STARTTLS",
    imapEnabled: true,
    imapHost: "imap.gmail.com",
    imapPort: 993,
    imapSecurity: "TLS",
    hint: "Dùng Mật khẩu ứng dụng (App Password) 16 ký tự.",
  },
  {
    id: "outlook",
    label: "Outlook / Microsoft 365",
    shortLabel: "Outlook / M365",
    smtpHost: "smtp.office365.com",
    smtpPort: 587,
    smtpSecurity: "STARTTLS",
    imapEnabled: true,
    imapHost: "outlook.office365.com",
    imapPort: 993,
    imapSecurity: "TLS",
    hint: null,
  },
  {
    id: "zoho",
    label: "Zoho Mail",
    shortLabel: "Zoho Mail",
    smtpHost: "smtp.zoho.com",
    smtpPort: 465,
    smtpSecurity: "TLS",
    imapEnabled: true,
    imapHost: "imap.zoho.com",
    imapPort: 993,
    imapSecurity: "TLS",
    hint: null,
  },
  {
    id: "custom",
    label: "Custom SMTP/IMAP",
    shortLabel: "Custom SMTP/IMAP",
    smtpHost: "",
    smtpPort: 587,
    smtpSecurity: "STARTTLS",
    imapEnabled: false,
    imapHost: "",
    imapPort: 993,
    imapSecurity: "TLS",
    hint: null,
  },
] as const;

export function presetById(id: EmailProviderPresetId): EmailProviderPreset {
  return EMAIL_PROVIDER_PRESETS.find((p) => p.id === id) ?? EMAIL_PROVIDER_PRESETS[3]!;
}

/** Infers which preset matches an existing account's SMTP/IMAP hosts. */
export function detectEmailPreset(smtpHost: string, imapHost?: string | null): EmailProviderPresetId {
  const s = smtpHost.trim().toLowerCase();
  const i = (imapHost ?? "").trim().toLowerCase();
  if (s === "smtp.gmail.com" || i === "imap.gmail.com") return "gmail";
  if (s === "smtp.office365.com" || i === "outlook.office365.com") return "outlook";
  if (s === "smtp.zoho.com" || i === "imap.zoho.com" || s.endsWith(".zoho.com")) return "zoho";
  return "custom";
}

export function normalizeEmailSecurity(raw: unknown, fallback: EmailSecurity = "STARTTLS"): EmailSecurity {
  if (typeof raw !== "string") return fallback;
  const s = raw.trim().toUpperCase();
  if (s === "TLS" || s === "SSL" || s === "SMTPS" || s === "IMAPS") return "TLS";
  if (s === "STARTTLS") return "STARTTLS";
  if (s === "NONE" || s === "PLAIN") return "NONE";
  return fallback;
}

function asRecord(v: unknown): Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

function asStr(v: unknown, fallback = ""): string {
  return typeof v === "string" ? v : fallback;
}

function asNullableStr(v: unknown): string | null {
  return typeof v === "string" && v.trim() !== "" ? v : null;
}

function asInt(v: unknown, fallback = 0): number {
  return typeof v === "number" && Number.isFinite(v) ? Math.trunc(v) : fallback;
}

function asBool(v: unknown, fallback = false): boolean {
  if (typeof v === "boolean") return v;
  if (typeof v === "number") return v !== 0;
  return fallback;
}

function normalizeSyncFolders(raw: unknown): string[] {
  if (Array.isArray(raw)) {
    const out = raw.map((x) => (typeof x === "string" ? x.trim() : "")).filter(Boolean);
    return out.length > 0 ? out : ["INBOX"];
  }
  if (typeof raw === "string" && raw.trim() !== "") {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) return normalizeSyncFolders(parsed);
    } catch {
      const split = raw.split(",").map((s) => s.trim()).filter(Boolean);
      if (split.length > 0) return split;
    }
  }
  return ["INBOX"];
}

/** Normalizes an `Email.list` / `Email.save` item defensively (camelCase + snake_case). */
export function normalizeEmailAccountItem(raw: unknown): EmailAccountItem | null {
  const r = asRecord(raw);
  const channelAccountId = asInt(r.channelAccountId ?? r.channel_account_id ?? r.id, 0);
  const id = asInt(r.id ?? r.channelAccountId ?? r.channel_account_id, 0);
  if (id <= 0 && channelAccountId <= 0) return null;
  const resolvedId = id > 0 ? id : channelAccountId;
  const resolvedChannelId = channelAccountId > 0 ? channelAccountId : resolvedId;
  const fromEmail = asStr(r.fromEmail ?? r.from_email, "").trim();
  const name = asStr(r.name, "").trim() || asStr(r.label, "").trim() || fromEmail || `Email #${resolvedId}`;
  const authRaw = asStr(r.authType ?? r.auth_type, "app_password");
  const authType: EmailAuthType =
    authRaw === "oauth2_google" || authRaw === "oauth2_microsoft" ? authRaw : "app_password";
  const legacyIdRaw = r.legacySmtpServerId ?? r.legacy_smtp_server_id;
  const legacySmtpServerId =
    typeof legacyIdRaw === "number" && Number.isInteger(legacyIdRaw) && legacyIdRaw > 0 ? legacyIdRaw : null;
  const uidValRaw = r.lastUidValidity ?? r.last_uidvalidity;
  const lastUidValidity =
    typeof uidValRaw === "number" && Number.isFinite(uidValRaw) ? Math.trunc(uidValRaw) : null;

  return {
    id: resolvedId,
    channelAccountId: resolvedChannelId,
    legacySmtpServerId,
    name,
    label: asNullableStr(r.label),
    colorTag: normalizeAccountColor(r.colorTag ?? r.color_tag),
    isDefault: asBool(r.isDefault ?? r.is_default, false),
    enabled: r.enabled === undefined ? true : asBool(r.enabled, true),
    pausedAt: asNullableStr(r.pausedAt ?? r.paused_at),
    authType,
    fromEmail,
    fromName: asStr(r.fromName ?? r.from_name, ""),
    smtpHost: asStr(r.smtpHost ?? r.smtp_host ?? r.host, ""),
    smtpPort: asInt(r.smtpPort ?? r.smtp_port ?? r.port, 587) || 587,
    smtpSecurity: normalizeEmailSecurity(r.smtpSecurity ?? r.smtp_security ?? r.security, "STARTTLS"),
    smtpUsername: asStr(r.smtpUsername ?? r.smtp_username ?? r.username, ""),
    imapEnabled: asBool(r.imapEnabled ?? r.imap_enabled, false),
    imapHost: asStr(r.imapHost ?? r.imap_host, ""),
    imapPort: asInt(r.imapPort ?? r.imap_port, 993) || 993,
    imapSecurity: normalizeEmailSecurity(r.imapSecurity ?? r.imap_security, "TLS"),
    imapUsername: asStr(r.imapUsername ?? r.imap_username, ""),
    syncFolders: normalizeSyncFolders(r.syncFolders ?? r.sync_folders ?? r.sync_folders_json),
    signatureText: asStr(r.signatureText ?? r.signature_text, ""),
    hasPassword: asBool(r.hasPassword ?? r.has_password, true),
    connectionStatus: asStr(r.connectionStatus ?? r.connection_status, "connected"),
    lastError: asNullableStr(r.lastError ?? r.last_error),
    lastUidValidity,
    lastUid: asInt(r.lastUid ?? r.last_uid, 0),
  };
}

/** Normalizes a legacy `Templates.smtpAccounts()` row into an `EmailAccountItem` fallback. */
export function legacySmtpToEmailAccount(raw: unknown): EmailAccountItem | null {
  const r = asRecord(raw);
  const id = asInt(r.id, 0);
  if (id <= 0) return null;
  const fromEmail = asStr(r.from_email ?? r.fromEmail, "").trim();
  const name = asStr(r.name, "").trim() || fromEmail || `SMTP #${id}`;
  return {
    id,
    channelAccountId: 0,
    legacySmtpServerId: id,
    name,
    label: null,
    colorTag: "slate",
    isDefault: false,
    enabled: true,
    pausedAt: null,
    authType: "app_password",
    fromEmail,
    fromName: asStr(r.from_name ?? r.fromName, ""),
    smtpHost: asStr(r.host ?? r.smtpHost, ""),
    smtpPort: asInt(r.port ?? r.smtpPort, 587) || 587,
    smtpSecurity: normalizeEmailSecurity(r.security ?? r.smtpSecurity, "STARTTLS"),
    smtpUsername: asStr(r.username ?? r.smtpUsername, ""),
    imapEnabled: false,
    imapHost: "",
    imapPort: 993,
    imapSecurity: "TLS",
    imapUsername: "",
    syncFolders: ["INBOX"],
    signatureText: "",
    hasPassword: true,
    connectionStatus: "connected",
    lastError: null,
    lastUidValidity: null,
    lastUid: 0,
  };
}

/** Converts an `EmailAccountItem` into a `ManagedAccount` view object for `AccountCard`. */
export function emailAccountToManaged(
  item: EmailAccountItem,
  existing?: ManagedAccount,
): ManagedAccount {
  const paused = item.pausedAt !== null && item.pausedAt !== "";
  const conn = (item.connectionStatus || "connected").toLowerCase();
  const status = paused
    ? "paused"
    : conn === "error" || conn === "expired" || conn === "auth_required" || conn === "invalid"
      ? "stopped"
      : conn === "connecting" || conn === "checking"
        ? "recovering"
        : "running";
  const resolvedId = existing?.id ?? item.channelAccountId;
  const existingKey = existing?.providerAccountKey?.trim() ?? "";
  const emailKey = item.fromEmail.trim() !== "" ? `email:${item.fromEmail.trim().toLowerCase()}` : "";
  const providerAccountKey =
    existingKey !== "" && !isSyntheticAccountKey(existingKey, resolvedId)
      ? existingKey
      : emailKey || existingKey;
  return {
    id: resolvedId,
    channel: "email",
    providerAccountKey,
    displayName: item.name || item.fromEmail,
    label: existing?.label ?? item.label,
    colorTag: existing?.colorTag ?? item.colorTag,
    isDefault: existing?.isDefault ?? item.isDefault,
    enabled: item.enabled,
    pausedAt: existing?.pausedAt ?? item.pausedAt,
    proxyUrl: existing?.proxyUrl ?? null,
    ratePolicyJson: existing?.ratePolicyJson ?? "{}",
    healthJson: existing?.healthJson ?? "{}",
    circuitState: existing?.circuitState,
    cooldownUntil: existing?.cooldownUntil,
    circuitReasonVi: existing?.circuitReasonVi,
    connectionStatus: paused ? "paused" : item.connectionStatus || "connected",
    workerRunning: !paused && status === "running",
    workerPid: existing?.workerPid ?? 0,
    todayOutbound: existing?.todayOutbound ?? 0,
    todayColdOutbound: existing?.todayColdOutbound ?? 0,
    todayFailed: existing?.todayFailed ?? 0,
    status: existing?.status ?? status,
  };
}

export interface EmailAccountBindings {
  byItem: ReadonlyMap<EmailAccountItem, ManagedAccount>;
  matchedManagedIds: ReadonlySet<number>;
  extraManaged: ManagedAccount[];
}

function normEmailText(raw: string | null | undefined): string {
  return (raw ?? "").trim().toLowerCase();
}

function stripEmailKeyPrefix(raw: string): string {
  const lower = normEmailText(raw);
  return lower.startsWith("email:") ? lower.slice(6).trim() : lower;
}

function managedRealEmailAddr(m: ManagedAccount): string {
  if (isSyntheticAccountKey(m.providerAccountKey, m.id)) return "";
  const stripped = stripEmailKeyPrefix(m.providerAccountKey);
  return stripped.includes("@") ? stripped : "";
}

function emailRowNameCandidates(e: Pick<EmailAccountItem, "name" | "fromName" | "label">): string[] {
  const out: string[] = [];
  for (const raw of [e.name, e.fromName, e.label]) {
    const n = normEmailText(raw);
    if (n !== "" && !out.includes(n)) out.push(n);
  }
  return out;
}

/**
 * RS #591: Bidirectional 1-to-1 binding between `emailRows` (including legacy `channelAccountId === 0`
 * rows from `Templates.smtpAccounts()`) and `managedAccounts()` (including synthetic `email_<id>` rows).
 *
 * Matching order:
 * 1. Exact `channelAccountId === m.id` (when `channelAccountId > 0`).
 * 2. Normalized `fromEmail` against `m.providerAccountKey` (`email:<addr>` or `<addr>`) or `m.displayName` / `m.label`.
 * 3. Normalized `name` / `fromName` / `label` against `m.displayName` / `m.label` (only when `m` has no
 *    conflicting real email address key, preventing over-deduplication of distinct accounts).
 *
 * Every matched `m.id`, plus seen `channelAccountId`s and seen `fromEmail` addresses (`email:<addr>` and `<addr>`),
 * is excluded from `extraManaged`.
 */
export function resolveEmailAccountBindings(
  emailRows: readonly EmailAccountItem[],
  managedList: readonly ManagedAccount[],
): EmailAccountBindings {
  const emailManaged = managedList.filter(
    (a) => normalizeChannel(a.channel) === "email" && a.enabled !== false,
  );
  const byItem = new Map<EmailAccountItem, ManagedAccount>();
  const matchedManagedIds = new Set<number>();

  // Pass 1: exact channelAccountId
  for (const e of emailRows) {
    if (e.channelAccountId <= 0) continue;
    const hit = emailManaged.find((m) => !matchedManagedIds.has(m.id) && m.id === e.channelAccountId);
    if (hit) {
      byItem.set(e, hit);
      matchedManagedIds.add(hit.id);
    }
  }

  // Pass 2: normalized fromEmail
  for (const e of emailRows) {
    if (byItem.has(e)) continue;
    const eAddr = normEmailText(e.fromEmail);
    if (eAddr === "") continue;
    const hit = emailManaged.find((m) => {
      if (matchedManagedIds.has(m.id)) return false;
      const mKeyAddr = isSyntheticAccountKey(m.providerAccountKey, m.id)
        ? ""
        : stripEmailKeyPrefix(m.providerAccountKey);
      if (mKeyAddr !== "" && mKeyAddr === eAddr) return true;
      if (normEmailText(m.displayName) === eAddr) return true;
      if (normEmailText(m.label) === eAddr) return true;
      return false;
    });
    if (hit) {
      byItem.set(e, hit);
      matchedManagedIds.add(hit.id);
    }
  }

  // Pass 3: normalized name / fromName / label
  for (const e of emailRows) {
    if (byItem.has(e)) continue;
    const eAddr = normEmailText(e.fromEmail);
    const names = emailRowNameCandidates(e);
    if (names.length === 0) continue;
    const hit = emailManaged.find((m) => {
      if (matchedManagedIds.has(m.id)) return false;
      const mRealAddr = managedRealEmailAddr(m);
      if (mRealAddr !== "" && eAddr !== "" && mRealAddr !== eAddr) return false;
      const mDisplay = normEmailText(m.displayName);
      const mLabel = normEmailText(m.label);
      const displayMatches =
        mDisplay !== "" && !isSyntheticAccountKey(m.displayName, m.id) && names.includes(mDisplay);
      const labelMatches = mLabel !== "" && names.includes(mLabel);
      return displayMatches || labelMatches;
    });
    if (hit) {
      byItem.set(e, hit);
      matchedManagedIds.add(hit.id);
    }
  }

  const seenIds = new Set<number>(matchedManagedIds);
  const seenEmails = new Set<string>();
  for (const e of emailRows) {
    if (e.channelAccountId > 0) seenIds.add(e.channelAccountId);
    const addr = normEmailText(e.fromEmail);
    if (addr !== "") {
      seenEmails.add(addr);
      seenEmails.add(`email:${addr}`);
    }
  }

  const extraManaged = emailManaged.filter((a) => {
    if (seenIds.has(a.id)) return false;
    const keyLower = normEmailText(a.providerAccountKey);
    const keyStripped = isSyntheticAccountKey(a.providerAccountKey, a.id) ? "" : stripEmailKeyPrefix(keyLower);
    if (seenEmails.has(keyLower) || (keyStripped !== "" && seenEmails.has(keyStripped))) return false;
    const displayLower = normEmailText(a.displayName);
    if (displayLower !== "" && seenEmails.has(displayLower)) return false;
    return true;
  });

  return { byItem, matchedManagedIds, extraManaged };
}

/**
 * RS #591: Resolves and converts a single `EmailAccountItem` against `managedList`
 * (including legacy `channelAccountId === 0` fallback rows).
 */
export function emailManagedOf(
  item: EmailAccountItem,
  managedList: readonly ManagedAccount[],
): ManagedAccount {
  const { byItem } = resolveEmailAccountBindings([item], managedList);
  return emailAccountToManaged(item, byItem.get(item));
}

/** Converts an enabled `EmailAccountItem` into a `DirectChatAccount` entry for `NewChatDialog`. */
export function emailAccountToDirectChat(item: EmailAccountItem): DirectChatAccount | null {
  if (!item.enabled || item.channelAccountId <= 0) return null;
  const paused = item.pausedAt !== null && item.pausedAt !== "";
  return {
    id: item.channelAccountId,
    channel: "email",
    displayName: item.fromEmail || item.name,
    label: item.label ?? (item.name && item.name !== item.fromEmail ? item.name : null),
    colorTag: item.colorTag,
    isDefault: item.isDefault,
    pausedAt: item.pausedAt,
    connectionStatus: paused ? "paused" : item.connectionStatus || "connected",
    status: paused ? "paused" : item.connectionStatus === "error" ? "stopped" : "running",
    workerRunning: !paused && item.connectionStatus !== "error" && item.connectionStatus !== "disconnected",
  };
}

/** Basic RFC-safe email format validation for UI forms & NewChatDialog (no spaces, single `@`, dotted domain). */
const BASIC_EMAIL_RE = /^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]{2,}$/u;
const EMAIL_HEADER_CONTROL_RE = /[\r\n\0]/u;

export function isValidEmailAddress(raw: string): boolean {
  if (EMAIL_HEADER_CONTROL_RE.test(raw)) return false;
  const trimmed = raw.trim();
  if (trimmed === "" || trimmed.length > 254) return false;
  return BASIC_EMAIL_RE.test(trimmed);
}

/** Extracts an optional `<addr@domain>` from `Display Name <addr@domain>` or bare `addr@domain`. */
function extractEmailAddr(token: string): string {
  const m = /<([^<>]+)>/u.exec(token);
  return (m ? m[1]! : token).trim();
}

/** Parses a comma/semicolon-separated CC string into trimmed unique addresses. */
export function parseCcList(raw: string | null | undefined): string[] {
  if (typeof raw !== "string" || raw.trim() === "") return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of raw.split(/[,;]/u)) {
    const cleaned = part.trim();
    if (cleaned === "") continue;
    const key = extractEmailAddr(cleaned).toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      out.push(cleaned);
    }
  }
  return out;
}

/** Validates an optional comma-separated CC string; returns error message or `null`. */
export function validateCcList(raw: string | null | undefined): string | null {
  if (typeof raw === "string" && EMAIL_HEADER_CONTROL_RE.test(raw)) {
    return "Địa chỉ email CC không được chứa ký tự xuống dòng hoặc ký tự điều khiển.";
  }
  const list = parseCcList(raw);
  for (const entry of list) {
    if (EMAIL_HEADER_CONTROL_RE.test(entry) || !isValidEmailAddress(extractEmailAddr(entry))) {
      return `Địa chỉ email CC không hợp lệ: “${entry}”.`;
    }
  }
  return null;
}

export interface EmailFormValues {
  name: string;
  smtpHost: string;
  smtpPort: string;
  fromEmail: string;
  imapEnabled: boolean;
  imapHost: string;
  imapPort: string;
}

/** Validates the upgraded AccountsHub Email modal (both SMTP and optional IMAP). */
export function validateEmailAccountForm(v: EmailFormValues): string | null {
  if (v.name.trim() === "") return "Cần nhập tên tài khoản.";
  if (v.smtpHost.trim() === "") return "Cần nhập SMTP host.";
  const smtpPort = Number(v.smtpPort);
  if (!Number.isInteger(smtpPort) || smtpPort < 1 || smtpPort > 65535) {
    return "Cổng SMTP phải trong khoảng 1–65535.";
  }
  if (v.fromEmail.trim() === "") return "Cần nhập email người gửi.";
  if (!isValidEmailAddress(v.fromEmail)) return "Email người gửi chưa đúng định dạng.";
  if (v.imapEnabled) {
    if (v.imapHost.trim() === "") return "Cần nhập IMAP host khi bật nhận email.";
    const imapPort = Number(v.imapPort);
    if (!Number.isInteger(imapPort) || imapPort < 1 || imapPort > 65535) {
      return "Cổng IMAP phải trong khoảng 1–65535.";
    }
  }
  return null;
}

/** Normalizes an `Email.testConnection` reply defensively. */
export function normalizeEmailTestResult(raw: unknown): EmailTestConnectionResult {
  const r = asRecord(raw);
  const smtpRaw = asRecord(r.smtp);
  const imapRaw = asRecord(r.imap);
  const hasStructured = "smtp" in r || "imap" in r;
  const overallOk = r.ok === true;
  if (!hasStructured) {
    const msg = asStr(r.message, overallOk ? "Kết nối thành công." : "Không kết nối được máy chủ email.");
    return {
      ok: overallOk,
      smtp: { ok: overallOk, message: msg },
      imap: { ok: true, skipped: true, message: "Chưa bật IMAP" },
      message: msg,
    };
  }
  const smtpOk = smtpRaw.ok === true;
  const imapSkipped = imapRaw.skipped === true;
  const imapOk = imapRaw.ok === true || imapSkipped;
  return {
    ok: overallOk || (smtpOk && imapOk),
    smtp: {
      ok: smtpOk,
      replyCode:
        typeof smtpRaw.replyCode === "number" || typeof smtpRaw.replyCode === "string"
          ? smtpRaw.replyCode
          : null,
      message: asStr(smtpRaw.message, smtpOk ? "SMTP kết nối thành công" : "SMTP kết nối thất bại"),
    },
    imap: {
      ok: imapOk,
      skipped: imapSkipped,
      mailboxCount: typeof imapRaw.mailboxCount === "number" ? Math.trunc(imapRaw.mailboxCount) : null,
      message: asStr(
        imapRaw.message,
        imapSkipped ? "IMAP chưa bật (bỏ qua)" : imapOk ? "IMAP kết nối thành công" : "IMAP kết nối thất bại",
      ),
    },
    message: asStr(r.message, smtpOk && imapOk ? "SMTP & IMAP kết nối thành công." : "Kiểm tra kết nối thất bại."),
  };
}

/** Parses `Email.list` with safe fallback to `Templates.smtpAccounts()` for backward compatibility / older mocks. */
export async function loadEmailAccountsWithFallback(opts: { includeDisabled?: boolean } = {}): Promise<{
  items: EmailAccountItem[];
  usedFallback: boolean;
}> {
  try {
    const raw = await Email.list({ includeDisabled: opts.includeDisabled === true });
    if (Array.isArray(raw)) {
      const items = raw
        .map(normalizeEmailAccountItem)
        .filter((x): x is EmailAccountItem => x !== null);
      if (items.length > 0) return { items, usedFallback: false };
      // If `Email.list` returned empty, also check legacy `Templates.smtpAccounts()` in case legacy tests seeded only smtp_servers.
      const legacyRaw = await (Templates.smtpAccounts() as Promise<unknown[]>).catch(() => [] as unknown[]);
      if (Array.isArray(legacyRaw) && legacyRaw.length > 0) {
        const legacyItems = legacyRaw
          .map(legacySmtpToEmailAccount)
          .filter((x): x is EmailAccountItem => x !== null);
        if (legacyItems.length > 0) return { items: legacyItems, usedFallback: true };
      }
      return { items: [], usedFallback: false };
    }
  } catch {
    /* fall back to legacy Templates.smtpAccounts below */
  }
  const legacyRaw = await (Templates.smtpAccounts() as Promise<unknown[]>).catch(() => [] as unknown[]);
  const items = Array.isArray(legacyRaw)
    ? legacyRaw.map(legacySmtpToEmailAccount).filter((x): x is EmailAccountItem => x !== null)
    : [];
  return { items, usedFallback: true };
}

// =============================================================================
// Email Thread Metadata (`messages.content_json`) & Subject `Re:` Dedup Helpers
// =============================================================================

export interface EmailMessageMeta {
  subject: string | null;
  cc: string | null;
  from: string | null;
  to: string | null;
  replyTo: string | null;
  messageId: string | null;
  inReplyTo: string | null;
  references: string | null;
  /** RS #580: Enterprise Email Reader extended metadata (optional for legacy messages). */
  fromName?: string | null;
  dateHeader?: string | null;
  htmlSpoolPath?: string | null;
  hasHtml?: boolean;
  isRichHtml?: boolean;
  hasRemoteImages?: boolean;
  cidMap?: Record<string, string>;
  listUnsubscribe?: string | null;
  authSummary?: string | null;
  htmlVersion?: number;
}

function normalizeCidMap(raw: unknown): Record<string, string> | undefined {
  let obj: Record<string, unknown> | null = null;
  if (typeof raw === "string" && raw.trim().startsWith("{")) {
    try {
      const parsed = JSON.parse(raw);
      if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
        obj = parsed as Record<string, unknown>;
      }
    } catch {
      return undefined;
    }
  } else if (raw !== null && typeof raw === "object" && !Array.isArray(raw)) {
    obj = raw as Record<string, unknown>;
  }
  if (!obj) return undefined;
  const out: Record<string, string> = {};
  let count = 0;
  for (const [k, v] of Object.entries(obj)) {
    if (typeof v !== "string" || v.trim() === "") continue;
    const normKey = k.trim().replace(/^<|>$/gu, "").toLowerCase();
    if (normKey !== "") {
      out[normKey] = v.trim();
      count += 1;
    }
  }
  return count > 0 ? out : undefined;
}

/**
 * Recycle-safe, zero-signal parser for email metadata in `messages.content` / `messages.content_json`.
 * Never throws on malformed JSON; returns `null` when no email header fields are present.
 */
export function parseEmailMessageMeta(
  msg: Pick<TimelineMessage, "content"> & { content_json?: string | Record<string, unknown> | null; contentJson?: string | Record<string, unknown> | null },
): EmailMessageMeta | null {
  const raw = msg.content ?? msg.contentJson ?? msg.content_json ?? null;
  let obj: Record<string, unknown> | null = null;
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (trimmed.startsWith("{")) {
      try {
        const parsed = JSON.parse(trimmed);
        if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
          obj = parsed as Record<string, unknown>;
        }
      } catch {
        return null;
      }
    }
  } else if (raw !== null && typeof raw === "object" && !Array.isArray(raw)) {
    obj = raw as Record<string, unknown>;
  }
  if (obj === null) return null;

  const pickStr = (...keys: string[]): string | null => {
    for (const k of keys) {
      const v = obj![k];
      if (typeof v === "string" && v.trim() !== "") return v.trim();
      if (Array.isArray(v)) {
        const joined = v.filter((x): x is string => typeof x === "string" && x.trim() !== "").map((x) => x.trim()).join(", ");
        if (joined !== "") return joined;
      }
    }
    return null;
  };
  const pickOptBool = (...keys: string[]): boolean | undefined => {
    for (const k of keys) {
      const v = obj![k];
      if (typeof v === "boolean") return v;
      if (typeof v === "number") return v !== 0;
    }
    return undefined;
  };
  const pickOptInt = (...keys: string[]): number | undefined => {
    for (const k of keys) {
      const v = obj![k];
      if (typeof v === "number" && Number.isFinite(v)) return Math.trunc(v);
    }
    return undefined;
  };

  const subject = pickStr("subject", "Subject");
  const cc = pickStr("cc", "CC", "Cc");
  const from = pickStr("from", "From", "sender");
  const to = pickStr("to", "To", "recipient");
  const replyTo = pickStr("replyTo", "reply_to", "Reply-To");
  const messageId = pickStr("messageId", "message_id", "Message-ID");
  const inReplyTo = pickStr("inReplyTo", "in_reply_to", "In-Reply-To");
  const references = pickStr("references", "References");

  const fromName = pickStr("fromName", "from_name");
  const dateHeader = pickStr("dateHeader", "date_header", "Date");
  const htmlSpoolPath = pickStr("htmlSpoolPath", "html_spool_path");
  const hasHtml = pickOptBool("hasHtml", "has_html");
  const isRichHtml = pickOptBool("isRichHtml", "is_rich_html");
  const hasRemoteImages = pickOptBool("hasRemoteImages", "has_remote_images");
  const cidMap = normalizeCidMap(obj.cidMap ?? obj.cid_map);
  const listUnsubscribe = pickStr("listUnsubscribe", "list_unsubscribe", "List-Unsubscribe");
  const authSummary = pickStr("authSummary", "auth_summary");
  const htmlVersion = pickOptInt("htmlVersion", "html_version");

  const hasExtended =
    fromName !== null ||
    dateHeader !== null ||
    htmlSpoolPath !== null ||
    hasHtml !== undefined ||
    isRichHtml !== undefined ||
    hasRemoteImages !== undefined ||
    cidMap !== undefined ||
    listUnsubscribe !== null ||
    authSummary !== null ||
    htmlVersion !== undefined;

  if (!subject && !cc && !from && !to && !replyTo && !messageId && !inReplyTo && !references && !hasExtended) {
    return null;
  }
  return {
    subject,
    cc,
    from,
    to,
    replyTo,
    messageId,
    inReplyTo,
    references,
    ...(fromName !== null ? { fromName } : {}),
    ...(dateHeader !== null ? { dateHeader } : {}),
    ...(htmlSpoolPath !== null ? { htmlSpoolPath } : {}),
    ...(hasHtml !== undefined ? { hasHtml } : {}),
    ...(isRichHtml !== undefined ? { isRichHtml } : {}),
    ...(hasRemoteImages !== undefined ? { hasRemoteImages } : {}),
    ...(cidMap !== undefined ? { cidMap } : {}),
    ...(listUnsubscribe !== null ? { listUnsubscribe } : {}),
    ...(authSummary !== null ? { authSummary } : {}),
    ...(htmlVersion !== undefined ? { htmlVersion } : {}),
  };
}

/**
 * RS #580 B1: `true` only for a *real* enterprise email row — one whose stored metadata carries an email header
 * (`subject` / `from` / `fromName` / `to` / `messageId` / `dateHeader`) or the pure-Rul MIME v2 marker (`htmlVersion >= 2`,
 * `htmlSpoolPath`). Rows tagged `channel === "email"` without that metadata (legacy / stub rows) keep the regular
 * `MessageBubble` so video bubbles, collage, link cards, reactions, @mentions and reply quotes keep working.
 */
export function hasEnterpriseEmailMeta(meta: EmailMessageMeta | null | undefined): boolean {
  if (!meta) return false;
  if (typeof meta.htmlVersion === "number" && meta.htmlVersion >= 2) return true;
  return (
    meta.subject !== null ||
    meta.from !== null ||
    meta.to !== null ||
    meta.messageId !== null ||
    meta.fromName !== undefined ||
    meta.dateHeader !== undefined ||
    meta.htmlSpoolPath !== undefined
  );
}

const RE_PREFIX_RE = /^(?:re(?:\[\d+\])?:\s*)+/iu;

/**
 * Formats an email reply subject with single `Re: ` prefix, deduplicating any repeated `Re:` / `RE:` / `Re[2]:`.
 * Returns `""` when input subject is empty.
 */
export function formatReplySubject(subject: string | null | undefined): string {
  const clean = (subject ?? "").replace(/\s+/gu, " ").trim();
  if (clean === "") return "";
  const stripped = clean.replace(RE_PREFIX_RE, "").trim();
  if (stripped === "") return "";
  return `Re: ${stripped}`;
}

/**
 * Finds the most recent non-empty email Subject from the thread's messages (newest first).
 * Falls back to `fallbackTitle` only when it doesn't look like a bare email address.
 */
export function extractThreadEmailSubject(
  messages: readonly (TimelineMessage & { content_json?: string | Record<string, unknown> | null; contentJson?: string | Record<string, unknown> | null })[],
  fallbackTitle?: string | null,
): string {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const meta = parseEmailMessageMeta(messages[i]!);
    if (meta?.subject) return meta.subject;
  }
  const title = (fallbackTitle ?? "").trim();
  if (title !== "" && !isValidEmailAddress(title)) return title;
  return "";
}

// =============================================================================
// RS #572 (Wave 4): Email OAuth2 PKCE/XOAUTH2 RPC & Event Helpers
// =============================================================================

export function emailAuthTypeLabel(authType: EmailAuthType): string {
  if (authType === "oauth2_google") return "OAuth2 Google";
  if (authType === "oauth2_microsoft") return "OAuth2 Microsoft 365";
  return "App Password";
}

/**
 * Detects an `OAUTH_NOT_CONFIGURED` error (thrown or returned in body) and produces a clear Vietnamese
 * setup notice naming `RSALE_GOOGLE_OAUTH_CLIENT_ID` / `RSALE_MS_OAUTH_CLIENT_ID` & `email-oauth.json`.
 */
export function extractOAuthNotConfigured(
  errOrRes: unknown,
  provider: EmailOAuthProvider = "google",
): EmailOAuthNotConfiguredInfo | null {
  const envVar = provider === "microsoft" ? "RSALE_MS_OAUTH_CLIENT_ID" : "RSALE_GOOGLE_OAUTH_CLIENT_ID";
  const providerName = provider === "microsoft" ? "Microsoft 365" : "Google";
  const defaultMsg =
    `Chưa cấu hình OAuth2 cho ${providerName}. Hãy đặt biến môi trường ${envVar} hoặc tệp email-oauth.json, ` +
    `hoặc chuyển xuống dùng Mật khẩu ứng dụng (App Password) ngay bên dưới.`;

  if (errOrRes !== null && typeof errOrRes === "object") {
    const r = errOrRes as Record<string, unknown>;
    const code = typeof r.code === "string" ? r.code.trim().toUpperCase() : "";
    const errCode = typeof r.errorCode === "string" ? r.errorCode.trim().toUpperCase() : "";
    const msg = typeof r.message === "string" ? r.message.trim() : "";
    if (
      code === "OAUTH_NOT_CONFIGURED" ||
      errCode === "OAUTH_NOT_CONFIGURED" ||
      msg.toUpperCase().includes("OAUTH_NOT_CONFIGURED")
    ) {
      const cleaned = msg.replace(/^OAUTH_NOT_CONFIGURED\s*:?\s*/iu, "").trim();
      return {
        provider,
        envVar,
        message: cleaned !== "" ? cleaned : defaultMsg,
      };
    }
  } else if (typeof errOrRes === "string" && errOrRes.toUpperCase().includes("OAUTH_NOT_CONFIGURED")) {
    const cleaned = errOrRes.replace(/^OAUTH_NOT_CONFIGURED\s*:?\s*/iu, "").trim();
    return { provider, envVar, message: cleaned !== "" ? cleaned : defaultMsg };
  }
  return null;
}

/** Parses an `email-oauth-status` push event safely. */
export function parseEmailOAuthStatusEvent(raw: unknown): EmailOAuthStatusEvent | null {
  const r = asRecord(raw);
  const attemptId = asStr(r.attemptId ?? r.attempt_id, "").trim();
  const statusRaw = asStr(r.status, "").trim().toLowerCase();
  if (attemptId === "") return null;
  const status: EmailOAuthStatusKind =
    statusRaw === "success" ||
    statusRaw === "error" ||
    statusRaw === "cancelled" ||
    statusRaw === "timeout"
      ? statusRaw
      : "pending";
  const channelAccountId = asInt(r.channelAccountId ?? r.channel_account_id, 0);
  const email = asNullableStr(r.email) ?? undefined;
  const errorCode = asNullableStr(r.errorCode ?? r.error_code) ?? undefined;
  return {
    attemptId,
    provider: asStr(r.provider, ""),
    status,
    ...(channelAccountId > 0 ? { channelAccountId } : {}),
    ...(email !== undefined ? { email } : {}),
    ...(errorCode !== undefined ? { errorCode } : {}),
    message: asStr(r.message, ""),
  };
}

/** Starts an Email OAuth2 PKCE login flow via `Email.startOAuth`. Throws with `code = "OAUTH_NOT_CONFIGURED"` if unconfigured. */
export async function startEmailOAuth(args: EmailStartOAuthArgs): Promise<EmailStartOAuthResult> {
  const payload: Record<string, unknown> = { provider: args.provider };
  if (typeof args.label === "string" && args.label.trim() !== "") payload.label = args.label.trim();
  if (args.colorTag !== undefined) payload.colorTag = normalizeAccountColor(args.colorTag);
  if (typeof args.proxyUrl === "string" && args.proxyUrl.trim() !== "") payload.proxyUrl = args.proxyUrl.trim();
  const raw = await Email.startOAuth(payload);
  const notCfg = extractOAuthNotConfigured(raw, args.provider);
  if (notCfg !== null) {
    const err = new Error(notCfg.message) as Error & { code: string };
    err.code = "OAUTH_NOT_CONFIGURED";
    throw err;
  }
  const r = asRecord(raw);
  const providerRaw = asStr(r.provider, args.provider === "microsoft" ? "oauth2_microsoft" : "oauth2_google");
  const provider: "oauth2_google" | "oauth2_microsoft" =
    providerRaw === "oauth2_microsoft" || args.provider === "microsoft" ? "oauth2_microsoft" : "oauth2_google";
  return {
    attemptId: asStr(r.attemptId ?? r.attempt_id, ""),
    provider,
    authUrl: asStr(r.authUrl ?? r.auth_url, ""),
    redirectUri: asStr(r.redirectUri ?? r.redirect_uri, ""),
    expiresInSecs: asInt(r.expiresInSecs ?? r.expires_in_secs, 180) || 180,
  };
}

/** Cancels an active Email OAuth2 login attempt via `Email.cancelOAuth`. */
export async function cancelEmailOAuth(attemptId: string): Promise<EmailCancelOAuthResult> {
  const raw = await Email.cancelOAuth({ attemptId });
  const r = asRecord(raw);
  return { cancelled: r.cancelled !== false };
}

/** Subscribes to `email-oauth-status` events from the core event bus. */
export function subscribeEmailOAuthStatus(listener: (ev: EmailOAuthStatusEvent) => void): () => void {
  return subscribeCoreEvents((name, payload) => {
    if (name !== "email-oauth-status") return;
    const ev = parseEmailOAuthStatusEvent(payload);
    if (ev !== null) listener(ev);
  });
}
