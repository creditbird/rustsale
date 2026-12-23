/**
 * RS-V4 #190a + #370 (M4-UI): pure-TSX bridge from the 40 domain commands of Engine Train 1 (#322) +
 * Zalo Rul Cutover (#370) to `callEngine` (`rsale-wa-worker`) and `callZaloWorker` (`rsale-zalo-worker`).
 *
 * Pure TSX with zero native-module import:
 * - All 14 `ZALO_WORKER_KEYS` (the 11 legacy Zalo ops + `sendZaloFriendRequest` + `Zalo.syncGroupHistory` + `enrichZaloMember`) route to
 *   `rsale-zalo-worker` (`callZaloWorker`).
 * - The 4 network outbox ops (`sendMessage`, `sendBatch`, `startDirect`, `forwardMessage`) route to
 *   `rsale-zalo-worker` when the target conversation/account is Zalo, and to `rsale-wa-worker` for
 *   WhatsApp, Facebook Messenger, and Email.
 * - `ConversationNetwork.importGroupMembers` writes SQLite CRM only (no Zalo network) and stays on `rsale-wa-worker`.
 * - Legacy tests that only install `useEngineCaller(fake)` without `useZaloWorkerCaller` / `useZaloWorkerFactory`
 *   transparently fall back to `callEngine` so zero existing tests break.
 *
 * Engine/worker numeric error codes (`-300..-329` `ConversationErrorCode`, `-100..-109` protocol codes) and
 * `WorkerError` transport failures are normalized to `CoreError` with the exact string codes screens expect.
 */
import { WorkerError } from "../worker/errors";
import { CoreError, asCoreError, isStateConflict, isTransientLock } from "./coreError";
import { callDesktopDaemon, hasDesktopDaemonCallerOverride, hasDesktopDaemonFactoryOverride } from "./daemon";
import { type EngineCall, callEngine, hasEngineCallerOverride } from "./engineOps";
import {
  type RulSidecarCall,
  callMediaWorker,
  callScraperWorker,
  callUtilWorker,
  hasRulSidecarOverride,
} from "./rulSidecars";
import { type ZaloWorkerCall, callZaloWorker, hasZaloWorkerCallerOverride } from "./zaloOps";
import { hasZaloWorkerFactoryOverride } from "./zaloWorker";
import {
  type TelegramWorkerCall,
  callTelegramWorker,
  hasTelegramWorkerCallerOverride,
  mapTelegramError,
} from "./telegramOps";
import { hasTelegramWorkerFactoryOverride } from "./telegramWorker";
import { EMAIL_WORKER_MISSING_VI, isMissingEmailWorkerText } from "../email/locate";

/** One bridged handler: legacy positional arguments in, worker/engine reply out. */
export type EngineHandler = (args: unknown[]) => Promise<unknown>;

/** Request payload for `ConversationNetwork.sendZaloFriendRequest` (pure-Rul #370). */
export interface SendZaloFriendRequest {
  channelAccountId?: number | null;
  conversationId?: number | null;
  targetUid: string;
  message?: string;
}

/** Reply payload for `ConversationNetwork.sendZaloFriendRequest` (pure-Rul #370). */
export interface SendZaloFriendRequestResult {
  sent: boolean;
  targetUid: string;
  channelAccountId: number;
}

/** Request payload for `ConversationNetwork.enrichZaloMember` (RS #442): fills a Zalo member's name/avatar/phone from its UID. */
export interface EnrichZaloMemberRequest {
  conversationId?: number | null;
  channelAccountId?: number | null;
  externalId: string;
}

/** Reply payload for `ConversationNetwork.enrichZaloMember` (RS #442). */
export interface EnrichZaloMemberResult {
  identityId: number | null;
  externalId: string;
  displayName: string | null;
  avatarUrl: string | null;
  phone: string | null;
  updated: boolean;
}

/** Reply of `zalo.sync_group_history` (RS #422): rows added to SQLite + the server cursor for the next older page. */
export interface ZaloGroupHistorySyncResult {
  added: number;
  ingested?: number;
  nextCursor: string | null;
  hasMore: boolean;
  /** RS #432: `true` when the next page must be asked with `isOld: true` (server `getoldv2` paging); absent/false otherwise. */
  isOld?: boolean;
}

/** Per-channel conversation/message counts of a backup (RS #422). */
export interface BackupChannelCount {
  conversations: number;
  messages: number;
}

export interface BackupChannelsSummary {
  zalo: BackupChannelCount;
  whatsapp: BackupChannelCount;
  messenger: BackupChannelCount;
  email: BackupChannelCount;
}

export interface BackupDataSummary {
  leads: number;
  categories: number;
  templates: number;
  totalConversations: number;
  totalMessages: number;
  channels: BackupChannelsSummary;
}

/** Reply of `backup.create`. */
export interface BackupCreateResult {
  outputPath: string;
  fileName: string;
  sizeBytes: number;
  sha256: string;
  createdAt: string;
  sanitized: boolean;
  summary: BackupDataSummary;
}

/** Reply of `backup.inspect` (read-only peek at a `.rsbak` or SQLite file). */
export interface BackupInspectResult {
  inputPath: string;
  format: "rsbak" | "sqlite";
  valid: boolean;
  createdAt: string | null;
  sha256: string | null;
  sizeBytes: number;
  summary: BackupDataSummary;
}

/** Reply of `backup.restore` (current data is backed up first, then merged idempotently). */
export interface BackupRestoreResult {
  inputPath: string;
  format: "rsbak" | "sqlite";
  backupPath: string;
  importedLeads: number;
  importedCategories: number;
  importedTemplates: number;
  matchedAccounts: number;
  importedAccounts: number;
  importedIdentities: number;
  importedConversations: number;
  importedMessages: number;
  skippedMessages: number;
  importedAttachments: number;
  importedReactions: number;
  channels: BackupChannelsSummary;
}

export interface BackupStageBeginResult { stageId: string; stagePath: string }
export interface BackupStageChunkResult { writtenBytes: number }
export interface BackupStageFinishResult { stagePath: string; sizeBytes: number }
export interface BackupStageDiscardResult { discarded: boolean }

/** Lookup context used to decide whether an outbox op targets Zalo (`rsale-zalo-worker`) or another channel (`rsale-wa-worker`). */
export interface OutboxChannelLookup {
  conversationId?: number | null;
  channelAccountId?: number | null;
  sourceMessageId?: number | null;
  targetConversationIds?: readonly number[];
  explicitChannel?: string | null;
  hasStickerPart?: boolean;
  hasMessageTag?: boolean;
}

/** Optional async channel fallback when the in-memory channel cache misses (wired via Rul SQLite worker in `workerWire.ts`). */
export type OutboxChannelResolver = (lookup: OutboxChannelLookup) => Promise<string | null>;

export interface EngineBridgeOptions {
  /** Override the Zalo worker caller (defaults to `callZaloWorker`, with legacy `useEngineCaller` test fallback). */
  zaloCall?: ZaloWorkerCall;
  /** Override the pure-Rul Telegram worker caller (`rsale-tg-worker`, RS #499). */
  telegramCall?: TelegramWorkerCall;
  /** Override the pure-Rul util worker caller (`util.hardwareId`, `importLeads.*`, SMTP/email outreach). */
  utilCall?: RulSidecarCall;
  /** Override the pure-Rul scraper worker caller (`googleMaps.*`, `googleMapsMore.*`). */
  scraperCall?: RulSidecarCall;
  /** Override the pure-Rul media/outbox worker caller (non-Zalo outbox + `importGroupMembers`). */
  mediaCall?: RulSidecarCall;
  /** Override the `rsale-daemon` direct RPC caller (`accounts.*`, RS #570). */
  daemonCall?: EngineCall;
  /** Override the `rsale-daemon` Email RPC caller (`email.*`, RS #571). */
  emailCall?: EngineCall;
  /** Async fallback lookup for outbox channel resolution on cache miss. */
  resolveOutboxChannel?: OutboxChannelResolver;
  /**
   * RS #443: reads the synced members of a conversation from the core SQLite worker (`conversationNetwork.groupMembers`).
   * The non-Zalo "deep scan" answers from this source of truth and never reaches the Zalo worker; without it the
   * injected `call` is asked instead.
   */
  groupMembersCall?: (conversationId: number) => Promise<unknown>;
}

/** Generous timeout for slow network/browser/import ops (10 minutes). */
export const ENGINE_LONG_OP_TIMEOUT_MS = 10 * 60 * 1000;

/** Outbox & group member import ops (#174 / #175, `outbox_ops/mod.rs`). */
export const ENGINE_OUTBOX_KEYS: readonly string[] = [
  "ConversationActions.sendMessage",
  "ConversationActions.sendBatch",
  "ConversationNetwork.startDirect",
  "ConversationNetwork.forwardMessage",
  "ConversationNetwork.importGroupMembers",
];

/** The 4 network outbox ops whose Zalo branch routes to `rsale-zalo-worker` (non-Zalo stays on `rsale-wa-worker`). */
export const ZALO_OUTBOX_KEYS: readonly string[] = [
  "ConversationActions.sendMessage",
  "ConversationActions.sendBatch",
  "ConversationNetwork.startDirect",
  "ConversationNetwork.forwardMessage",
];

/** All 14 Zalo ops routed to the pure-Rul `rsale-zalo-worker` sidecar (#370: 11 legacy + `sendZaloFriendRequest`, RS #442: `enrichZaloMember`, + `Zalo.syncGroupHistory`). */
export const ZALO_WORKER_KEYS: readonly string[] = [
  "Campaigns.startZaloOutreach",
  "ConversationNetwork.searchStickers",
  "ConversationNetwork.stickerDetail",
  "ConversationNetwork.recallMessage",
  "ConversationNetwork.setReaction",
  "ConversationNetwork.deepScanGroupMembers",
  "ConversationNetwork.syncZaloGroupHistory",
  "ConversationNetwork.sendZaloFriendRequest",
  "ConversationNetwork.enrichZaloMember",
  "Zalo.startQrLogin",
  "Zalo.deleteSession",
  "Zalo.verifySession",
  "Zalo.reconnect",
  "Zalo.syncGroupHistory",
];

/** Legacy alias for `ZALO_WORKER_KEYS` kept for backwards compatibility with existing imports. */
export const ENGINE_ZALO_KEYS: readonly string[] = ZALO_WORKER_KEYS;

/** WhatsApp campaign start, QR login & disconnect (#182 B1, `whatsapp_ops/`). */
export const ENGINE_WHATSAPP_KEYS: readonly string[] = [
  "Campaigns.startWhatsappCampaign",
  "ConversationNetwork.startWhatsappQr",
  "ConversationNetwork.cancelWhatsappQr",
  "ConversationNetwork.whatsappQrImage",
  "ConversationNetwork.disconnectWhatsappAccount",
];

/** Telegram login (QR, phone+OTP, mandatory 2FA, cancel) & DB migration routed to `rsale-tg-worker` (RS #499 M4). */
export const TELEGRAM_WORKER_KEYS: readonly string[] = [
  "ConversationNetwork.startTelegramQr",
  "ConversationNetwork.startTelegramPhone",
  "ConversationNetwork.submitTelegramCode",
  "ConversationNetwork.submitTelegramPassword",
  "ConversationNetwork.cancelTelegramLogin",
  "ConversationNetwork.migrateTelegramDb",
];

/** Google Maps scraper lifecycle, grid planning, results page & Nominatim bounds (#182 C, `scraper_ops/`). */
export const ENGINE_SCRAPER_KEYS: readonly string[] = [
  "GoogleMaps.runtimeStatus",
  "GoogleMaps.createJob",
  "GoogleMaps.pauseJob",
  "GoogleMaps.resumeJob",
  "GoogleMaps.cancelJob",
  "GoogleMaps.resultsPage",
  "GoogleMapsMore.prepareRuntime",
  "GoogleMapsMore.retryFailedUnits",
  "GoogleMapsMore.retryEmailEnrichment",
  "GoogleMapsMore.planGrid",
  "GoogleMapsMore.resolveBounds",
  "GoogleMapsMore.geocodeBbox",
];

/** SMTP test & email outreach (#182 A, `util_smtp_xlsx/smtp.rs`). */
export const ENGINE_SMTP_KEYS: readonly string[] = [
  "Templates.testSmtpConnection",
  "Campaigns.sendEmailOutreach",
];

/** Lead CSV/Excel inspect, execute & staged file discard (#182 A, `util_smtp_xlsx/import.rs`). */
export const ENGINE_IMPORT_KEYS: readonly string[] = [
  "ImportLeads.inspectFile",
  "ImportLeads.execute",
  "ImportLeads.discardFile",
];

/** Hardware fingerprint utility (#182 A, `util_smtp_xlsx/hardware.rs`). */
export const ENGINE_UTIL_KEYS: readonly string[] = [
  "Util.hardwareId",
  "Settings.createBackup",
  "Settings.inspectBackup",
  "Settings.restoreBackup",
  "Settings.stageBackupBegin",
  "Settings.stageBackupChunk",
  "Settings.stageBackupFinish",
  "Settings.stageBackupDiscard",
];

/** RS #570 (Wave 2) + RS #572 (Wave 4): unified multi-account management & proxy test RPCs on `rsale-daemon`. */
export const ACCOUNTS_BRIDGE_KEYS: readonly string[] = [
  "Accounts.list",
  "Accounts.updateMeta",
  "Accounts.setDefault",
  "Accounts.pause",
  "Accounts.resume",
  "Accounts.health",
  "Accounts.testProxy",
];

/** RS #571 (Wave 3) + RS #572 (Wave 4): 2-way multi-account Email & OAuth2 RPCs on `rsale-daemon`. */
export const EMAIL_BRIDGE_KEYS: readonly string[] = [
  "Email.list",
  "Email.save",
  "Email.delete",
  "Email.testConnection",
  "Email.syncNow",
  "Email.startOAuth",
  "Email.cancelOAuth",
];

/** All engine + zalo-worker + telegram-worker + daemon accounts + email bridged `Module.command` keys (#322 + #370 + #499 + #570 + #571). */
export const ENGINE_BRIDGE_KEYS: readonly string[] = [
  ...ENGINE_OUTBOX_KEYS,
  ...ZALO_WORKER_KEYS,
  ...ENGINE_WHATSAPP_KEYS,
  ...TELEGRAM_WORKER_KEYS,
  ...ENGINE_SCRAPER_KEYS,
  ...ENGINE_SMTP_KEYS,
  ...ENGINE_IMPORT_KEYS,
  ...ENGINE_UTIL_KEYS,
  ...ACCOUNTS_BRIDGE_KEYS,
  ...EMAIL_BRIDGE_KEYS,
];

/** Map from `Module.command` to the exact NDJSON op name on `rsale-wa-worker` / `rsale-zalo-worker`. */
export const ENGINE_BRIDGE_OPS: Readonly<Record<string, string>> = {
  // Outbox (5; 4 network ops split by channel, importGroupMembers stays on engine)
  "ConversationActions.sendMessage": "conversationActions.sendMessage",
  "ConversationActions.sendBatch": "conversationActions.sendBatch",
  "ConversationNetwork.startDirect": "conversationNetwork.startDirect",
  "ConversationNetwork.forwardMessage": "conversationNetwork.forwardMessage",
  "ConversationNetwork.importGroupMembers": "conversationNetwork.importGroupMembers",
  // Zalo Worker (12)
  "Campaigns.startZaloOutreach": "campaigns.startZaloOutreach",
  "ConversationNetwork.searchStickers": "conversationNetwork.searchStickers",
  "ConversationNetwork.stickerDetail": "conversationNetwork.stickerDetail",
  "ConversationNetwork.recallMessage": "conversationNetwork.recallMessage",
  "ConversationNetwork.setReaction": "conversationNetwork.setReaction",
  "ConversationNetwork.deepScanGroupMembers": "conversationNetwork.deepScanGroupMembers",
  "ConversationNetwork.syncZaloGroupHistory": "conversationNetwork.syncZaloGroupHistory",
  "ConversationNetwork.sendZaloFriendRequest": "conversationNetwork.sendZaloFriendRequest",
  "ConversationNetwork.enrichZaloMember": "conversationNetwork.enrichZaloMember",
  "Zalo.startQrLogin": "zalo.startQrLogin",
  "Zalo.deleteSession": "zalo.deleteSession",
  "Zalo.verifySession": "zalo.verifySession",
  "Zalo.reconnect": "zalo.reconnect",
  "Zalo.syncGroupHistory": "zalo.sync_group_history",
  // WhatsApp (5)
  "Campaigns.startWhatsappCampaign": "campaigns.startWhatsappCampaign",
  "ConversationNetwork.startWhatsappQr": "conversationNetwork.startWhatsappQr",
  "ConversationNetwork.cancelWhatsappQr": "conversationNetwork.cancelWhatsappQr",
  "ConversationNetwork.whatsappQrImage": "conversationNetwork.whatsappQrImage",
  "ConversationNetwork.disconnectWhatsappAccount": "conversationNetwork.disconnectWhatsappAccount",
  // Telegram Worker (6, RS #499 M4)
  "ConversationNetwork.startTelegramQr": "conversationNetwork.startTelegramQr",
  "ConversationNetwork.startTelegramPhone": "conversationNetwork.startTelegramPhone",
  "ConversationNetwork.submitTelegramCode": "conversationNetwork.submitTelegramCode",
  "ConversationNetwork.submitTelegramPassword": "conversationNetwork.submitTelegramPassword",
  "ConversationNetwork.cancelTelegramLogin": "conversationNetwork.cancelTelegramLogin",
  "ConversationNetwork.migrateTelegramDb": "telegram.migrateDb",
  // Scraper (12)
  "GoogleMaps.runtimeStatus": "googleMaps.runtimeStatus",
  "GoogleMaps.createJob": "googleMaps.createJob",
  "GoogleMaps.pauseJob": "googleMaps.pauseJob",
  "GoogleMaps.resumeJob": "googleMaps.resumeJob",
  "GoogleMaps.cancelJob": "googleMaps.cancelJob",
  "GoogleMaps.resultsPage": "googleMaps.resultsPage",
  "GoogleMapsMore.prepareRuntime": "googleMapsMore.prepareRuntime",
  "GoogleMapsMore.retryFailedUnits": "googleMapsMore.retryFailedUnits",
  "GoogleMapsMore.retryEmailEnrichment": "googleMapsMore.retryEmailEnrichment",
  "GoogleMapsMore.planGrid": "googleMapsMore.planGrid",
  "GoogleMapsMore.resolveBounds": "googleMapsMore.resolveBounds",
  "GoogleMapsMore.geocodeBbox": "googleMapsMore.geocodeBbox",
  // SMTP (2)
  "Templates.testSmtpConnection": "templates.testSmtpConnection",
  "Campaigns.sendEmailOutreach": "campaigns.sendEmailOutreach",
  // Import (3)
  "ImportLeads.inspectFile": "importLeads.inspectFile",
  "ImportLeads.execute": "importLeads.execute",
  "ImportLeads.discardFile": "importLeads.discardFile",
  // Util (1)
  "Util.hardwareId": "util.hardwareId",
  // RS #422: single-file backup & restore (`.rsbak`) on rsale-util-worker
  "Settings.createBackup": "backup.create",
  "Settings.inspectBackup": "backup.inspect",
  "Settings.restoreBackup": "backup.restore",
  "Settings.stageBackupBegin": "backup.stageBegin",
  "Settings.stageBackupChunk": "backup.stageChunk",
  "Settings.stageBackupFinish": "backup.stageFinish",
  "Settings.stageBackupDiscard": "backup.stageDiscard",
  // RS #570 + #572: multi-account management & proxy test RPCs on rsale-daemon
  "Accounts.list": "accounts.list",
  "Accounts.updateMeta": "accounts.updateMeta",
  "Accounts.setDefault": "accounts.setDefault",
  "Accounts.pause": "accounts.pause",
  "Accounts.resume": "accounts.resume",
  "Accounts.health": "accounts.health",
  "Accounts.testProxy": "accounts.testProxy",
  // RS #571 + #572: 2-way multi-account Email & OAuth2 RPCs on rsale-daemon
  "Email.list": "email.list",
  "Email.save": "email.save",
  "Email.delete": "email.delete",
  "Email.testConnection": "email.testConnection",
  "Email.syncNow": "email.syncNow",
  "Email.startOAuth": "email.startOAuth",
  "Email.cancelOAuth": "email.cancelOAuth",
};

/** Exact NDJSON op names handled by `rsale-zalo-worker` (12 dedicated Zalo ops + 4 Zalo-channel outbox ops). */
export const ZALO_WORKER_OPS: Readonly<Record<string, string>> = {
  "ConversationActions.sendMessage": "conversationActions.sendMessage",
  "ConversationActions.sendBatch": "conversationActions.sendBatch",
  "ConversationNetwork.startDirect": "conversationNetwork.startDirect",
  "ConversationNetwork.forwardMessage": "conversationNetwork.forwardMessage",
  "Campaigns.startZaloOutreach": "campaigns.startZaloOutreach",
  "ConversationNetwork.searchStickers": "conversationNetwork.searchStickers",
  "ConversationNetwork.stickerDetail": "conversationNetwork.stickerDetail",
  "ConversationNetwork.recallMessage": "conversationNetwork.recallMessage",
  "ConversationNetwork.setReaction": "conversationNetwork.setReaction",
  "ConversationNetwork.deepScanGroupMembers": "conversationNetwork.deepScanGroupMembers",
  "ConversationNetwork.syncZaloGroupHistory": "conversationNetwork.syncZaloGroupHistory",
  "ConversationNetwork.sendZaloFriendRequest": "conversationNetwork.sendZaloFriendRequest",
  "ConversationNetwork.enrichZaloMember": "conversationNetwork.enrichZaloMember",
  "Zalo.startQrLogin": "zalo.startQrLogin",
  "Zalo.deleteSession": "zalo.deleteSession",
  "Zalo.verifySession": "zalo.verifySession",
  "Zalo.reconnect": "zalo.reconnect",
  "Zalo.syncGroupHistory": "zalo.sync_group_history",
};

/** Exact NDJSON op names handled by `rsale-tg-worker` (RS #499 M4). */
export const TELEGRAM_WORKER_OPS: Readonly<Record<string, string>> = {
  "ConversationNetwork.startTelegramQr": "conversationNetwork.startTelegramQr",
  "ConversationNetwork.startTelegramPhone": "conversationNetwork.startTelegramPhone",
  "ConversationNetwork.submitTelegramCode": "conversationNetwork.submitTelegramCode",
  "ConversationNetwork.submitTelegramPassword": "conversationNetwork.submitTelegramPassword",
  "ConversationNetwork.cancelTelegramLogin": "conversationNetwork.cancelTelegramLogin",
  "ConversationNetwork.migrateTelegramDb": "telegram.migrateDb",
};

// ---- Bounded channel routing cache for outbox split (Zalo vs WA/Messenger/Email) ----

const MAX_CHANNEL_CACHE = 4096;
const conversationChannelCache = new Map<number, string>();
const accountChannelCache = new Map<number, string>();
const messageChannelCache = new Map<number, string>();

function normalizeRouteChannel(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const s = raw.trim().toLowerCase();
  if (s === "") return null;
  if (s === "zalo") return "zalo";
  if (s === "whatsapp" || s === "wa") return "whatsapp";
  if (s === "messenger" || s === "facebook" || s === "fb") return "messenger";
  if (s === "email" || s === "mail") return "email";
  if (s === "telegram" || s === "tg") return "telegram";
  return s;
}

function positiveInt(v: unknown): number | null {
  return typeof v === "number" && Number.isInteger(v) && v > 0 ? v : null;
}

function cachePut(map: Map<number, string>, id: number, channel: string): void {
  if (!Number.isInteger(id) || id <= 0) return;
  if (map.has(id)) {
    map.delete(id);
  } else if (map.size >= MAX_CHANNEL_CACHE) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(id, channel);
}

/** Records the channel (`zalo`, `whatsapp`, `messenger`, `email`) for a conversation and optionally its account. */
export function rememberConversationChannel(
  conversationId: number,
  channel: string,
  channelAccountId?: number | null,
): void {
  const ch = normalizeRouteChannel(channel);
  if (ch === null) return;
  cachePut(conversationChannelCache, conversationId, ch);
  if (typeof channelAccountId === "number" && Number.isInteger(channelAccountId) && channelAccountId > 0) {
    cachePut(accountChannelCache, channelAccountId, ch);
  }
}

/** Records the channel for a `channelAccountId`. */
export function rememberAccountChannel(channelAccountId: number, channel: string): void {
  const ch = normalizeRouteChannel(channel);
  if (ch === null) return;
  cachePut(accountChannelCache, channelAccountId, ch);
}

/** Records the channel for a `messageId` and optionally its `conversationId`. */
export function rememberMessageChannel(
  messageId: number,
  channel: string,
  conversationId?: number | null,
): void {
  const ch = normalizeRouteChannel(channel);
  if (ch === null) return;
  cachePut(messageChannelCache, messageId, ch);
  if (typeof conversationId === "number" && Number.isInteger(conversationId) && conversationId > 0) {
    cachePut(conversationChannelCache, conversationId, ch);
  }
}

/** Extracts conversation and account channels from inbox rows (`Conversations.inboxPage` / `inboxTop`). */
export function rememberInboxChannels(rows: readonly unknown[]): void {
  for (const raw of rows) {
    const r = asRecord(raw);
    const targets = Array.isArray(r.replyTargets)
      ? r.replyTargets
      : (Array.isArray(r.reply_targets) ? r.reply_targets : []);
    for (const rawTarget of targets) {
      const t = asRecord(rawTarget);
      const ch = normalizeRouteChannel(t.channel);
      if (ch === null) continue;
      const cid = positiveInt(t.conversationId) ?? positiveInt(t.conversation_id);
      const aid = positiveInt(t.channelAccountId) ?? positiveInt(t.channel_account_id);
      if (cid !== null) rememberConversationChannel(cid, ch, aid);
      else if (aid !== null) rememberAccountChannel(aid, ch);
    }
    const directCid = positiveInt(r.conversationId) ?? positiveInt(r.conversation_id);
    if (directCid !== null && Array.isArray(r.channels) && r.channels.length === 1) {
      const only = asRecord(r.channels[0]);
      const ch = normalizeRouteChannel(only.channel);
      if (ch !== null) rememberConversationChannel(directCid, ch);
    }
  }
}

/** Extracts account channels from `Conversations.directChatAccounts` rows. */
export function rememberDirectChatAccounts(rows: readonly unknown[]): void {
  for (const raw of rows) {
    const r = asRecord(raw);
    const id = positiveInt(r.id) ?? positiveInt(r.channelAccountId) ?? positiveInt(r.channel_account_id);
    const ch = normalizeRouteChannel(r.channel);
    if (id !== null && ch !== null) rememberAccountChannel(id, ch);
  }
}

/** Extracts message & conversation channels from a timeline page (`Conversations.timeline`, etc.). */
export function rememberTimelineMessages(page: unknown): void {
  const items = asRecord(page).items;
  if (!Array.isArray(items)) return;
  for (const raw of items) {
    const m = asRecord(raw);
    const ch = normalizeRouteChannel(m.channel);
    if (ch === null) continue;
    const mid = positiveInt(m.id);
    const cid = positiveInt(m.conversationId) ?? positiveInt(m.conversation_id);
    const aid = positiveInt(m.channelAccountId) ?? positiveInt(m.channel_account_id);
    if (mid !== null) rememberMessageChannel(mid, ch, cid);
    else if (cid !== null) rememberConversationChannel(cid, ch, aid);
    if (aid !== null) rememberAccountChannel(aid, ch);
  }
}

const SCAN_CHANNEL_NAME: Record<string, string> = {
  whatsapp: "WhatsApp",
  messenger: "Messenger",
  email: "Email",
  telegram: "Telegram",
};

/**
 * RS #443: the answer of a "deep scan" on a channel without a live member scan: the members RSale has synced from the
 * conversation history (a complete `GroupMemberScanResult`, never fewer than what is already known).
 */
function syncedMembersScanResult(rows: unknown, channel: string): Record<string, unknown> {
  const members = Array.isArray(rows) ? rows : [];
  const name = SCAN_CHANNEL_NAME[channel] ?? "kênh này";
  const hydrated = members.filter((m) => {
    const n = (m as { display_name?: unknown } | null)?.display_name;
    return typeof n === "string" && n.trim() !== "";
  }).length;
  return {
    members,
    discovered_count: members.length,
    profile_hydrated_count: hydrated,
    membership_complete: false,
    warning:
      `${name} chưa hỗ trợ quét trực tiếp danh sách thành viên từ máy chủ. ` +
      `RSale đang hiển thị các thành viên đã đồng bộ từ lịch sử hội thoại nên có thể chưa đủ người trong nhóm.`,
  };
}

/** Clears all cached channel routing mappings (tests and `disconnectWorker`). */
export function clearChannelRoutingCache(): void {
  conversationChannelCache.clear();
  accountChannelCache.clear();
  messageChannelCache.clear();
}

/** Looks up the cached channel for a given outbox request, or `null` on a cache miss. */
export function cachedChannelForOutbox(lookup: OutboxChannelLookup): string | null {
  const explicit = normalizeRouteChannel(lookup.explicitChannel);
  if (explicit !== null) return explicit;
  if (lookup.hasStickerPart === true) return "zalo";
  if (lookup.hasMessageTag === true) return "messenger";
  const aid = positiveInt(lookup.channelAccountId);
  if (aid !== null) {
    const hit = accountChannelCache.get(aid);
    if (hit !== undefined) return hit;
  }
  const cid = positiveInt(lookup.conversationId);
  if (cid !== null) {
    const hit = conversationChannelCache.get(cid);
    if (hit !== undefined) return hit;
  }
  const mid = positiveInt(lookup.sourceMessageId);
  if (mid !== null) {
    const hit = messageChannelCache.get(mid);
    if (hit !== undefined) return hit;
  }
  if (Array.isArray(lookup.targetConversationIds)) {
    for (const rawId of lookup.targetConversationIds) {
      const tid = positiveInt(rawId);
      if (tid !== null) {
        const hit = conversationChannelCache.get(tid);
        if (hit !== undefined) return hit;
      }
    }
  }
  return null;
}

/**
 * Resolves the normalized channel name (`zalo`, `whatsapp`, `messenger`, `email`, `telegram`) for an outbox
 * request from explicit hints, structural clues, in-memory cache, and optional async fallback resolver.
 */
export async function resolveOutboxChannelName(
  lookup: OutboxChannelLookup,
  resolver?: OutboxChannelResolver,
): Promise<string | null> {
  const cached = cachedChannelForOutbox(lookup);
  if (cached !== null) return cached;
  if (resolver !== undefined) {
    try {
      const resolved = normalizeRouteChannel(await resolver(lookup));
      if (resolved !== null) {
        const aid = positiveInt(lookup.channelAccountId);
        const cid = positiveInt(lookup.conversationId);
        const mid = positiveInt(lookup.sourceMessageId);
        if (aid !== null) rememberAccountChannel(aid, resolved);
        if (cid !== null) rememberConversationChannel(cid, resolved, aid);
        if (mid !== null) rememberMessageChannel(mid, resolved, cid);
        return resolved;
      }
    } catch {
      /* fallback lookup failure must not break outbox dispatch */
    }
  }
  return null;
}

/**
 * Resolves whether an outbox request targets Zalo (`true` -> `rsale-zalo-worker`) or another channel
 * (`false` -> `rsale-wa-worker` / `rsale-media-worker` / `rsale-email-worker`).
 */
export async function isZaloOutboxRequest(
  lookup: OutboxChannelLookup,
  resolver?: OutboxChannelResolver,
): Promise<boolean> {
  return (await resolveOutboxChannelName(lookup, resolver)) === "zalo";
}

/** RS #571: true when an outbox request targets Email (`rsale-email-worker` via `rsale-daemon`). */
export async function isEmailOutboxRequest(
  lookup: OutboxChannelLookup,
  resolver?: OutboxChannelResolver,
): Promise<boolean> {
  return (await resolveOutboxChannelName(lookup, resolver)) === "email";
}

/**
 * Engine/Zalo worker numeric `ConversationErrorCode` mapping (`outbox_ops/errors.rs`: `-300 - enum_index`)
 * back to the stable v3 snake_case code strings that screens check in `report(e, { say })`.
 */
const CONVERSATION_ERROR_CODES: Readonly<Record<number, string>> = {
  [-300]: "capability_denied",
  [-301]: "account_disconnected",
  [-302]: "stage_expired",
  [-303]: "stage_already_claimed",
  [-304]: "file_too_large",
  [-305]: "unsupported_media",
  [-306]: "quote_not_ready",
  [-307]: "provider_auth",
  [-308]: "provider_rate_limited",
  [-309]: "delivery_unknown",
  [-310]: "recall_not_allowed",
  [-311]: "invalid_request",
  [-312]: "not_found",
  [-313]: "media_metadata_unavailable",
  [-314]: "provider_failure",
  [-315]: "reaction_not_supported",
  [-316]: "reaction_removal_not_verified",
  [-317]: "reaction_delivery_unknown",
  [-318]: "forward_not_supported",
  [-319]: "forward_source_missing_provider_ids",
  [-320]: "forward_target_account_mismatch",
  [-321]: "forward_target_limit_exceeded",
  [-322]: "forward_delivery_unknown",
  [-323]: "template_limit_exceeded",
  [-324]: "template_shortcut_conflict",
  [-325]: "invalid_mention_range",
  [-326]: "mention_participant_not_found",
  [-327]: "mention_direct_conversation_unsupported",
  // RS #525: only text is forwarded by the channel op; media goes through `stageFromAttachment` + `sendBatch`.
  [-328]: "forward_source_unsupported",
  [-329]: "forward_media_unavailable",
};

/** The string codes `ConversationErrorCode::as_str()` can put before the message of an engine/worker domain error. */
const KNOWN_CONVERSATION_CODES: ReadonlySet<string> = new Set(Object.values(CONVERSATION_ERROR_CODES));

/** `<known_snake_case_code>: <message>`, the text of an engine/worker domain error (`zalo_ops/handlers.rs` `map_conv_error`). */
const CODE_PREFIX = /^([a-z][a-z0-9_]*): ([\s\S]*)$/u;

/**
 * Maps a `WorkerError` from `rsale-wa-worker` or `rsale-zalo-worker` to a `CoreError` with the native string code.
 * Numeric codes (`-300..-327`, `-100..-109`) map by table. A domain error carries its code as a text prefix
 * (`account_disconnected: ...`): when the prefix is a known conversation code it becomes `CoreError.code`, so the
 * screen offers the right retry instead of a generic failure. An unknown prefix is left in the message.
 */
export function mapEngineError(e: unknown): unknown {
  if (e instanceof CoreError) return e;
  if (!(e instanceof WorkerError)) return e;
  if (isTransientLock(e.message)) return new CoreError("unavailable", e.message);
  if (typeof e.code === "number") {
    const convCode = CONVERSATION_ERROR_CODES[e.code];
    if (convCode !== undefined) return new CoreError(convCode, e.message);
    // #354: a state-machine refusal ("invalid transition from ...") is a conflict even under -100, never "Dữ liệu chưa hợp lệ".
    if (e.code === -100) return new CoreError(isStateConflict(e.message) ? "conflict" : "invalid_request", e.message);
    if (e.code === -108) return new CoreError("unavailable", e.message);
    if (e.code === -109 || e.code === -104) return new CoreError("internal", e.message);
  }
  const prefixed = CODE_PREFIX.exec(e.message);
  const prefix = prefixed?.[1];
  if (prefix !== undefined && KNOWN_CONVERSATION_CODES.has(prefix)) return new CoreError(prefix, prefixed?.[2] ?? "");
  return asCoreError(e);
}

/**
 * RS #422: the numeric codes `backup.*` ops of `rsale-util-worker` (`rul-core/util/backup_restore.rul`) answer with.
 * They share the number line with the shared table above (-102/-103/-108/-109 mean other things there), so only the
 * 7 `backup.*` handlers use this table, through `invokeBackup`.
 */
const BACKUP_ERROR_CODES: Readonly<Record<number, string>> = {
  [-100]: "invalid_request", // invalid path or arguments
  [-101]: "not_found", // input file not found or unreadable
  [-102]: "invalid_request", // unrecognized file format (expected .rsbak or SQLite database)
  [-103]: "conflict", // input and target database resolve to the same file
  [-104]: "internal", // cannot snapshot the database
  [-105]: "internal", // cannot create the pre-restore backup of the target database
  [-106]: "internal", // database or SQL operation failed
  [-107]: "invalid_request", // backup archive is invalid or corrupt
  [-108]: "invalid_request", // backup archive contains an unsafe entry
  [-109]: "file_too_large", // backup archive exceeds the size or compression limits
  [-110]: "invalid_request", // backup integrity check failed (checksum mismatch)
  [-111]: "invalid_request", // invalid staging request
  [-112]: "internal", // file read or write failed
  [-113]: "not_found", // target database not found
};

/**
 * Maps a `WorkerError` of a `backup.*` op to a `CoreError`. A numeric `-100..-113` is the op's own code
 * (`BACKUP_ERROR_CODES`); a transient SQLite lock and every transport failure (`WORKER_DEAD`, `WORKER_EXITED`, `TIMEOUT`,
 * `SPAWN_FAILED`, ...) go to `mapEngineError`, so they stay `unavailable` and the person can retry. Other ops are not touched.
 */
export function mapBackupError(e: unknown): unknown {
  if (e instanceof CoreError) return e;
  if (e instanceof WorkerError && typeof e.code === "number" && !isTransientLock(e.message)) {
    const code = BACKUP_ERROR_CODES[e.code];
    if (code !== undefined) return new CoreError(code, e.message);
  }
  return mapEngineError(e);
}

function asRecord(v: unknown): Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

function compact(o: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(o)) {
    if (o[key] !== undefined) out[key] = o[key];
  }
  return out;
}

/**
 * Normalizes `importGroupMembers` request to the `snake_case` shape of `BatchImportGroupMembersRequest`
 * (`outbox_ops/mod.rs`). Accepts callers that already pass `snake_case` as well as `camelCase` aliases.
 */
function normalizeImportGroupMembers(raw: unknown): Record<string, unknown> {
  const r = asRecord(raw);
  const out: Record<string, unknown> = { ...r };
  if (out.conversation_id === undefined && r.conversationId !== undefined) {
    out.conversation_id = r.conversationId;
    delete out.conversationId;
  }
  if (out.category_ids === undefined && r.categoryIds !== undefined) {
    out.category_ids = r.categoryIds;
    delete out.categoryIds;
  }
  if (out.new_category_name === undefined && r.newCategoryName !== undefined) {
    out.new_category_name = r.newCategoryName;
    delete out.newCategoryName;
  }
  if (out.group_title === undefined && r.groupTitle !== undefined) {
    out.group_title = r.groupTitle;
    delete out.groupTitle;
  }
  if (out.skip_existing === undefined && r.skipExisting !== undefined) {
    out.skip_existing = r.skipExisting;
    delete out.skipExisting;
  }
  return out;
}

/**
 * Normalizes `sendZaloFriendRequest` to canonical camelCase for `rsale-zalo-worker`, omitting null/undefined optionals.
 */
function normalizeSendZaloFriendRequest(raw: unknown): Record<string, unknown> {
  const r = asRecord(raw);
  const channelAccountId = r.channelAccountId !== undefined ? r.channelAccountId : r.channel_account_id;
  const conversationId = r.conversationId !== undefined ? r.conversationId : r.conversation_id;
  const targetUid = r.targetUid !== undefined ? r.targetUid : r.target_uid;
  const message = r.message;
  return compact({
    channelAccountId: channelAccountId == null ? undefined : channelAccountId,
    conversationId: conversationId == null ? undefined : conversationId,
    targetUid,
    message: message == null ? undefined : message,
  });
}

/** Normalizes `enrichZaloMember` to canonical camelCase for `rsale-zalo-worker`, omitting null/undefined optionals. */
function normalizeEnrichZaloMember(raw: unknown): Record<string, unknown> {
  const r = asRecord(raw);
  const channelAccountId = r.channelAccountId !== undefined ? r.channelAccountId : r.channel_account_id;
  const conversationId = r.conversationId !== undefined ? r.conversationId : r.conversation_id;
  const externalId = r.externalId !== undefined ? r.externalId : r.external_id;
  return compact({
    channelAccountId: channelAccountId == null ? undefined : channelAccountId,
    conversationId: conversationId == null ? undefined : conversationId,
    externalId,
  });
}

/**
 * Picks only the fields accepted by `CreateJobArgs` (`scraper_ops/args.rs`, `#[serde(deny_unknown_fields)]`).
 */
function normalizeCreateJob(raw: unknown): Record<string, unknown> {
  const r = asRecord(raw);
  return compact({
    mode: r.mode,
    keyword: r.keyword,
    location: r.location,
    bbox: r.bbox,
    step_km: r.step_km !== undefined ? r.step_km : r.stepKm,
    districts: r.districts,
    headless: r.headless,
  });
}

function hasStickerPart(parts: unknown): boolean {
  if (!Array.isArray(parts)) return false;
  return parts.some((p) => asRecord(p).type === "sticker");
}

function numericIdArray(raw: unknown): number[] {
  if (!Array.isArray(raw)) return [];
  const out: number[] = [];
  for (const item of raw) {
    const id = positiveInt(item);
    if (id !== null) out.push(id);
  }
  return out;
}

/**
 * Selects the live Zalo caller for default production calls (`callZaloWorker`), while preserving backwards
 * compatibility with legacy tests that only mocked `useEngineCaller(fake)` without configuring a Zalo mock.
 */
function defaultZaloCaller(): ZaloWorkerCall {
  if (hasZaloWorkerCallerOverride() || hasZaloWorkerFactoryOverride()) return callZaloWorker;
  if (hasEngineCallerOverride()) return callEngine;
  return callZaloWorker;
}

function defaultTelegramCaller(): TelegramWorkerCall {
  if (hasTelegramWorkerCallerOverride() || hasTelegramWorkerFactoryOverride()) return callTelegramWorker;
  if (hasEngineCallerOverride()) return callEngine;
  return callTelegramWorker;
}

async function invoke(
  call: EngineCall,
  op: string,
  args?: Record<string, unknown>,
  opts?: { timeoutMs?: number },
): Promise<unknown> {
  try {
    return await call(op, args, opts);
  } catch (e) {
    throw mapEngineError(e);
  }
}

/**
 * All bridged handlers keyed by `Module.command`, matching the legacy positional signatures so
 * `workerWire.ts` can wire them directly onto `coreRoute` without any native fallback.
 *
 * - All 13 `ZALO_WORKER_KEYS` call `zaloCall` (`rsale-zalo-worker`).
 * - The 4 network outbox ops (`sendMessage`, `sendBatch`, `startDirect`, `forwardMessage`) route to
 *   `zaloCall` when the target conversation/account is Zalo, and to `call` (`rsale-wa-worker`) otherwise.
 * - All remaining ops (`importGroupMembers`, WhatsApp, Scraper, SMTP, ImportLeads, Util) call `call` (`rsale-wa-worker`).
 */
function defaultSidecarCaller(kind: "util" | "scraper" | "media", live: RulSidecarCall): RulSidecarCall {
  if (hasRulSidecarOverride(kind)) return live;
  if (hasEngineCallerOverride()) return callEngine;
  return live;
}

const liveDaemonAccountsCaller: EngineCall = (op, args, o) => callDesktopDaemon("daemon", op, args, o);
const liveDaemonEmailCaller: EngineCall = (op, args, o) => callDesktopDaemon("email", op, args, o);

function defaultDaemonAccountsCaller(): EngineCall {
  if (hasDesktopDaemonCallerOverride() || hasDesktopDaemonFactoryOverride()) return liveDaemonAccountsCaller;
  if (hasEngineCallerOverride()) return callEngine;
  return liveDaemonAccountsCaller;
}

function defaultDaemonEmailCaller(): EngineCall {
  if (hasDesktopDaemonCallerOverride() || hasDesktopDaemonFactoryOverride()) return liveDaemonEmailCaller;
  if (hasEngineCallerOverride()) return callEngine;
  return liveDaemonEmailCaller;
}

export function engineHandlers(
  call: EngineCall = callEngine,
  options: EngineBridgeOptions = {},
): Record<string, EngineHandler> {
  const long = { timeoutMs: ENGINE_LONG_OP_TIMEOUT_MS };
  const resolveZalo = (): ZaloWorkerCall => {
    if (options.zaloCall !== undefined) return options.zaloCall;
    // If a caller injected a custom `call` directly without `options.zaloCall`, honor it for legacy tests.
    if (call !== callEngine) return call;
    return defaultZaloCaller();
  };
  const resolveTelegram = (): TelegramWorkerCall => {
    if (options.telegramCall !== undefined) return options.telegramCall;
    if (call !== callEngine) return call;
    return defaultTelegramCaller();
  };
  const resolveUtil = (): RulSidecarCall => {
    if (options.utilCall !== undefined) return options.utilCall;
    if (call !== callEngine) return call;
    return defaultSidecarCaller("util", callUtilWorker);
  };
  const resolveScraper = (): RulSidecarCall => {
    if (options.scraperCall !== undefined) return options.scraperCall;
    if (call !== callEngine) return call;
    return defaultSidecarCaller("scraper", callScraperWorker);
  };
  const resolveMedia = (): RulSidecarCall => {
    if (options.mediaCall !== undefined) return options.mediaCall;
    if (call !== callEngine) return call;
    return defaultSidecarCaller("media", callMediaWorker);
  };
  const resolveDaemonAccounts = (): EngineCall => {
    if (options.daemonCall !== undefined) return options.daemonCall;
    if (call !== callEngine) return call;
    return defaultDaemonAccountsCaller();
  };
  const resolveDaemonEmail = (): EngineCall => {
    if (options.emailCall !== undefined) return options.emailCall;
    if (options.daemonCall !== undefined) return options.daemonCall;
    if (call !== callEngine) return call;
    return defaultDaemonEmailCaller();
  };
  const invokeDaemonAccounts = (op: string, args?: Record<string, unknown>, opts?: { timeoutMs?: number }) =>
    invoke(resolveDaemonAccounts(), op, args, opts);
  const invokeDaemonEmail = async (op: string, args?: Record<string, unknown>, opts?: { timeoutMs?: number }) => {
    try {
      return await resolveDaemonEmail()(op, args, opts);
    } catch (e) {
      if (e instanceof WorkerError) {
        if (String(e.code).toUpperCase() === "OAUTH_NOT_CONFIGURED" || e.message.toUpperCase().includes("OAUTH_NOT_CONFIGURED")) {
          const clean = e.message.replace(/^OAUTH_NOT_CONFIGURED\s*:?\s*/iu, "").trim();
          throw new CoreError("OAUTH_NOT_CONFIGURED", clean || e.message);
        }
        if ((e.code === "SPAWN_FAILED" || e.code === -105) && isMissingEmailWorkerText(e.message)) {
          throw new CoreError("unavailable", EMAIL_WORKER_MISSING_VI);
        }
      }
      throw mapEngineError(e);
    }
  };
  const invokeZalo = (op: string, args?: Record<string, unknown>, opts?: { timeoutMs?: number }) =>
    invoke(resolveZalo(), op, args, opts);
  const invokeTelegram = async (op: string, args?: Record<string, unknown>, opts?: { timeoutMs?: number }) => {
    try {
      return await resolveTelegram()(op, args, opts);
    } catch (e) {
      throw mapTelegramError(e);
    }
  };
  const invokeUtil = (op: string, args?: Record<string, unknown>, opts?: { timeoutMs?: number }) =>
    invoke(resolveUtil(), op, args, opts);
  const invokeBackup = async (op: string, args?: Record<string, unknown>, opts?: { timeoutMs?: number }) => {
    try {
      return await resolveUtil()(op, args, opts);
    } catch (e) {
      throw mapBackupError(e);
    }
  };
  const invokeScraper = (op: string, args?: Record<string, unknown>, opts?: { timeoutMs?: number }) =>
    invoke(resolveScraper(), op, args, opts);
  const invokeMedia = (op: string, args?: Record<string, unknown>, opts?: { timeoutMs?: number }) =>
    invoke(resolveMedia(), op, args, opts);
  const invokeOutbox = async (
    op: string,
    payload: Record<string, unknown>,
    lookup: OutboxChannelLookup,
  ): Promise<unknown> => {
    const channel = await resolveOutboxChannelName(lookup, options.resolveOutboxChannel);
    if (channel === "zalo") return invoke(resolveZalo(), op, payload);
    if (
      channel === "email" &&
      op !== "conversationNetwork.forwardMessage" &&
      (options.emailCall !== undefined || options.daemonCall !== undefined || options.mediaCall === undefined)
    ) {
      return invokeDaemonEmail(op, payload);
    }
    return invoke(resolveMedia(), op, payload);
  };

  return {
    // ---- Outbox (5 ops, #174 / #175 + #370 Zalo split) ----
    "ConversationActions.sendMessage": ([request]) => {
      const r = asRecord(request);
      return invokeOutbox("conversationActions.sendMessage", r, {
        conversationId: positiveInt(r.conversationId) ?? positiveInt(r.conversation_id),
        channelAccountId: positiveInt(r.channelAccountId) ?? positiveInt(r.channel_account_id),
        explicitChannel: typeof r.channel === "string" ? r.channel : null,
      });
    },
    "ConversationActions.sendBatch": ([request]) => {
      const r = asRecord(request);
      return invokeOutbox("conversationActions.sendBatch", r, {
        conversationId: positiveInt(r.conversationId) ?? positiveInt(r.conversation_id),
        channelAccountId: positiveInt(r.channelAccountId) ?? positiveInt(r.channel_account_id),
        explicitChannel: typeof r.channel === "string" ? r.channel : null,
        hasStickerPart: hasStickerPart(r.parts),
        hasMessageTag: typeof r.messageTag === "string" && r.messageTag.trim() !== "",
      });
    },
    "ConversationNetwork.startDirect": ([request]) => {
      const r = asRecord(request);
      return invokeOutbox("conversationNetwork.startDirect", r, {
        channelAccountId: positiveInt(r.channelAccountId) ?? positiveInt(r.channel_account_id),
        explicitChannel: typeof r.channel === "string" ? r.channel : null,
      });
    },
    "ConversationNetwork.forwardMessage": ([request]) => {
      const r = asRecord(request);
      return invokeOutbox("conversationNetwork.forwardMessage", r, {
        sourceMessageId: positiveInt(r.sourceMessageId) ?? positiveInt(r.source_message_id),
        targetConversationIds: numericIdArray(r.targetConversationIds ?? r.target_conversation_ids),
        explicitChannel: typeof r.channel === "string" ? r.channel : null,
      });
    },
    // CRM SQLite-only import -> pure-Rul rsale-media-worker (#380 M4).
    "ConversationNetwork.importGroupMembers": ([request]) =>
      invokeMedia("conversationNetwork.importGroupMembers", normalizeImportGroupMembers(request)),

    // ---- Zalo Worker (12 ops, #182 B2 + #370 pure-Rul cutover + #572 multi-account rotation) ----
    "Campaigns.startZaloOutreach": ([
      imeis,
      templateId,
      leadIds,
      enableBurstLimit,
      burstMaxMessages,
      burstDelaySeconds,
      interMessageDelaySeconds,
      accountIds,
      strategy,
    ]) =>
      invokeZalo(
        "campaigns.startZaloOutreach",
        compact({
          imeis,
          templateId,
          leadIds,
          enableBurstLimit,
          burstMaxMessages,
          burstDelaySeconds,
          interMessageDelaySeconds,
          ...(Array.isArray(accountIds) && accountIds.length > 0 ? { accountIds } : {}),
          ...(typeof strategy === "string" && strategy !== "" ? { strategy } : {}),
        }),
        long,
      ),
    "ConversationNetwork.searchStickers": ([conversationId, query, limit]) =>
      invokeZalo(
        "conversationNetwork.searchStickers",
        compact({ conversationId, query, limit: limit === null ? undefined : limit }),
      ),
    "ConversationNetwork.stickerDetail": ([conversationId, stickerId]) =>
      invokeZalo("conversationNetwork.stickerDetail", { conversationId, stickerId }),
    "ConversationNetwork.recallMessage": ([request]) =>
      invokeZalo("conversationNetwork.recallMessage", asRecord(request)),
    "ConversationNetwork.setReaction": async ([request]) => {
      // RS #432 R3: route by channel. A merged timeline mixes Zalo + WhatsApp + Messenger rows, so the message's own
      // channel wins; an unknown channel (older callers/tests) keeps the legacy Zalo path.
      const { channel: rawChannel, ...payload } = asRecord(request);
      const lookup: OutboxChannelLookup = {
        conversationId: positiveInt(payload.conversationId) ?? positiveInt(payload.conversation_id),
        sourceMessageId: positiveInt(payload.messageId) ?? positiveInt(payload.message_id),
        explicitChannel: typeof rawChannel === "string" ? rawChannel : null,
      };
      let channel = cachedChannelForOutbox(lookup);
      if (channel === null && options.resolveOutboxChannel !== undefined) {
        try {
          channel = normalizeRouteChannel(await options.resolveOutboxChannel(lookup));
        } catch {
          channel = null; // a failed lookup must not block a reaction: fall back to the legacy Zalo route
        }
      }
      if (channel === null || channel === "zalo") return invokeZalo("conversationNetwork.setReaction", payload);
      if (channel === "whatsapp") return invoke(call, "conversationNetwork.setReaction", payload);
      throw new CoreError("invalid_request", "Kênh này chưa hỗ trợ thả cảm xúc từ RSale.");
    },
    "ConversationNetwork.deepScanGroupMembers": async ([conversationId, explicitChannel]) => {
      // RS #443: route by channel (callers with one argument keep working). Only Zalo has a live member scan; every other
      // channel answers from the members RSale already synced, flagged `membership_complete: false` with a plain warning,
      // and never reaches `rsale-zalo-worker`.
      const lookup: OutboxChannelLookup = {
        conversationId: positiveInt(conversationId),
        explicitChannel: typeof explicitChannel === "string" ? explicitChannel : null,
      };
      let channel = cachedChannelForOutbox(lookup);
      if (channel === null && options.resolveOutboxChannel !== undefined) {
        try {
          channel = normalizeRouteChannel(await options.resolveOutboxChannel(lookup));
        } catch {
          channel = null; // a failed lookup must not block a scan: fall back to the legacy Zalo route
        }
      }
      if (channel === null || channel === "zalo") {
        return invokeZalo("conversationNetwork.deepScanGroupMembers", { conversationId }, long);
      }
      const rows =
        options.groupMembersCall !== undefined
          ? await options.groupMembersCall(positiveInt(conversationId) ?? 0).catch((e: unknown) => {
              throw mapEngineError(e);
            })
          : await invoke(call, "conversationNetwork.groupMembers", { conversationId });
      return syncedMembersScanResult(rows, channel);
    },
    "ConversationNetwork.syncZaloGroupHistory": ([conversationId]) =>
      invokeZalo("conversationNetwork.syncZaloGroupHistory", { conversationId }, long),
    "ConversationNetwork.sendZaloFriendRequest": ([request]) =>
      invokeZalo("conversationNetwork.sendZaloFriendRequest", normalizeSendZaloFriendRequest(request)),
    "ConversationNetwork.enrichZaloMember": ([request]) =>
      invokeZalo("conversationNetwork.enrichZaloMember", normalizeEnrichZaloMember(request)),
    "Zalo.startQrLogin": () => invokeZalo("zalo.startQrLogin", {}, long),
    "Zalo.deleteSession": ([imei]) => invokeZalo("zalo.deleteSession", { imei }),
    "Zalo.verifySession": ([imei]) => invokeZalo("zalo.verifySession", { imei }),
    "Zalo.reconnect": ([accountKey]) => invokeZalo("zalo.reconnect", { accountKey }),
    // RS #422: cursor-paged Zalo group history (server side); `cursor`/`count` omitted when undefined.
    "Zalo.syncGroupHistory": ([conversationId, cursor, count, isOld]) =>
      invokeZalo(
        "zalo.sync_group_history",
        compact({
          conversationId,
          cursor: cursor == null ? undefined : cursor,
          count: count == null ? undefined : count,
          // RS #432: only ever sent as `true`; `false`/`undefined` stay off the wire (older workers, older tests).
          isOld: isOld === true ? true : undefined,
        }),
        long,
      ),

    // ---- WhatsApp (5 ops, #182 B1) ----
    "Campaigns.startWhatsappCampaign": ([campaignId]) =>
      invoke(call, "campaigns.startWhatsappCampaign", { campaign_id: campaignId }),
    "ConversationNetwork.startWhatsappQr": ([attemptId]) =>
      invoke(call, "conversationNetwork.startWhatsappQr", { attempt_id: attemptId }, long),
    "ConversationNetwork.cancelWhatsappQr": ([attemptId]) =>
      invoke(call, "conversationNetwork.cancelWhatsappQr", { attempt_id: attemptId }),
    "ConversationNetwork.whatsappQrImage": ([qrRaw]) =>
      invoke(call, "conversationNetwork.whatsappQrImage", { qr_raw: qrRaw }),
    "ConversationNetwork.disconnectWhatsappAccount": ([channelAccountId]) =>
      invoke(call, "conversationNetwork.disconnectWhatsappAccount", { channel_account_id: channelAccountId }),

    // ---- Telegram Worker (6 ops, RS #499 M4 -> pure-Rul rsale-tg-worker) ----
    "ConversationNetwork.startTelegramQr": ([attemptId]) =>
      invokeTelegram("conversationNetwork.startTelegramQr", { attemptId }, long),
    "ConversationNetwork.startTelegramPhone": ([attemptId, phone]) =>
      invokeTelegram("conversationNetwork.startTelegramPhone", { attemptId, phone }, long),
    "ConversationNetwork.submitTelegramCode": ([attemptId, code]) =>
      invokeTelegram("conversationNetwork.submitTelegramCode", { attemptId, code }, long),
    "ConversationNetwork.submitTelegramPassword": ([attemptId, password]) =>
      invokeTelegram("conversationNetwork.submitTelegramPassword", { attemptId, password }, long),
    "ConversationNetwork.cancelTelegramLogin": ([attemptId]) =>
      invokeTelegram("conversationNetwork.cancelTelegramLogin", { attemptId }),
    "ConversationNetwork.migrateTelegramDb": () =>
      invokeTelegram("telegram.migrateDb", {}, long),

    // ---- Scraper (12 ops, #182 C -> pure-Rul rsale-scraper-worker #380 M4) ----
    "GoogleMaps.runtimeStatus": () => invokeScraper("googleMaps.runtimeStatus", {}),
    "GoogleMaps.createJob": ([request]) => invokeScraper("googleMaps.createJob", normalizeCreateJob(request)),
    "GoogleMaps.pauseJob": ([jobId]) => invokeScraper("googleMaps.pauseJob", { job_id: jobId }),
    "GoogleMaps.resumeJob": ([jobId]) => invokeScraper("googleMaps.resumeJob", { job_id: jobId }),
    "GoogleMaps.cancelJob": ([jobId]) => invokeScraper("googleMaps.cancelJob", { job_id: jobId }),
    "GoogleMaps.resultsPage": ([jobId, query, cursor, limit]) =>
      invokeScraper(
        "googleMaps.resultsPage",
        compact({
          job_id: jobId,
          query: query == null ? undefined : query,
          cursor: cursor == null ? undefined : cursor,
          limit: limit == null ? undefined : limit,
        }),
      ),
    "GoogleMapsMore.prepareRuntime": () => invokeScraper("googleMapsMore.prepareRuntime", {}, long),
    "GoogleMapsMore.retryFailedUnits": ([jobId]) =>
      invokeScraper("googleMapsMore.retryFailedUnits", { job_id: jobId }),
    "GoogleMapsMore.retryEmailEnrichment": ([jobId]) =>
      invokeScraper("googleMapsMore.retryEmailEnrichment", { job_id: jobId }),
    "GoogleMapsMore.planGrid": ([bbox, stepKm]) =>
      invokeScraper("googleMapsMore.planGrid", { bbox, step_km: stepKm }),
    "GoogleMapsMore.resolveBounds": ([geonameId]) =>
      invokeScraper("googleMapsMore.resolveBounds", { geoname_id: geonameId }),
    "GoogleMapsMore.geocodeBbox": ([query, countryCode]) =>
      invokeScraper(
        "googleMapsMore.geocodeBbox",
        compact({ query, country_code: countryCode == null ? undefined : countryCode }),
      ),

    // ---- SMTP (2 ops, #182 A -> pure-Rul rsale-util-worker #380 M4 + #572 multi-account rotation) ----
    "Templates.testSmtpConnection": ([host, port]) =>
      invokeUtil("templates.testSmtpConnection", { host, port }),
    "Campaigns.sendEmailOutreach": ([smtpId, templateId, leadIds, accountIds, strategy]) =>
      invokeUtil(
        "campaigns.sendEmailOutreach",
        compact({
          smtp_id: smtpId,
          template_id: templateId,
          lead_ids: leadIds,
          ...(Array.isArray(accountIds) && accountIds.length > 0 ? { accountIds } : {}),
          ...(typeof strategy === "string" && strategy !== "" ? { strategy } : {}),
        }),
        long,
      ),

    // ---- ImportLeads (3 ops, #182 A -> pure-Rul rsale-util-worker #380 M4) ----
    "ImportLeads.inspectFile": ([filePath, sheetName]) =>
      invokeUtil(
        "importLeads.inspectFile",
        compact({ file_path: filePath, sheet_name: sheetName == null ? undefined : sheetName }),
      ),
    "ImportLeads.execute": ([options]) =>
      invokeUtil("importLeads.execute", { options }, long),
    "ImportLeads.discardFile": ([filePath]) =>
      invokeUtil("importLeads.discardFile", { file_path: filePath }),

    // ---- Util (1 op, #182 A -> pure-Rul rsale-util-worker #380 M4) ----
    "Util.hardwareId": () => invokeUtil("util.hardwareId", {}),

    // ---- RS #422: Backup & Restore (pure-Rul rsale-util-worker `backup.*`) ----
    "Settings.createBackup": ([outputPath]) =>
      invokeBackup("backup.create", typeof outputPath === "string" && outputPath !== "" ? { outputPath } : {}, {
        timeoutMs: 300_000,
      }),
    "Settings.inspectBackup": ([inputPath]) =>
      invokeBackup("backup.inspect", { inputPath }, { timeoutMs: 120_000 }),
    "Settings.restoreBackup": ([inputPath]) =>
      invokeBackup("backup.restore", { inputPath }, { timeoutMs: 300_000 }),
    "Settings.stageBackupBegin": ([fileName, totalBytes]) =>
      invokeBackup("backup.stageBegin", compact({ fileName, totalBytes: totalBytes == null ? undefined : totalBytes })),
    "Settings.stageBackupChunk": ([stageId, dataBase64]) =>
      invokeBackup("backup.stageChunk", { stageId, dataBase64 }),
    "Settings.stageBackupFinish": ([stageId]) => invokeBackup("backup.stageFinish", { stageId }),
    "Settings.stageBackupDiscard": ([opts]) => invokeBackup("backup.stageDiscard", asRecord(opts)),

    // ---- RS #570: Multi-account management RPCs on `rsale-daemon` (`daemon_pool.wl`) ----
    "Accounts.list": ([opts]) => invokeDaemonAccounts("accounts.list", compact(asRecord(opts))),
    "Accounts.updateMeta": ([opts]) => invokeDaemonAccounts("accounts.updateMeta", compact(asRecord(opts))),
    "Accounts.setDefault": ([opts]) => {
      const args = typeof opts === "number" ? { id: opts } : compact(asRecord(opts));
      return invokeDaemonAccounts("accounts.setDefault", args);
    },
    "Accounts.pause": ([opts]) => {
      const args = typeof opts === "number" ? { id: opts } : compact(asRecord(opts));
      return invokeDaemonAccounts("accounts.pause", args);
    },
    "Accounts.resume": ([opts]) => {
      const args = typeof opts === "number" ? { id: opts } : compact(asRecord(opts));
      return invokeDaemonAccounts("accounts.resume", args);
    },
    "Accounts.health": ([opts]) => {
      const args = typeof opts === "number" ? { id: opts } : compact(asRecord(opts));
      return invokeDaemonAccounts("accounts.health", args);
    },
    "Accounts.testProxy": ([opts]) =>
      invokeDaemonAccounts("accounts.testProxy", compact(asRecord(opts)), { timeoutMs: 30_000 }),

    // ---- RS #571 + #572: 2-way multi-account Email & OAuth2 RPCs on `rsale-daemon` (`email.*`) ----
    "Email.list": ([opts]) => invokeDaemonEmail("email.list", compact(asRecord(opts))),
    "Email.save": ([opts]) => invokeDaemonEmail("email.save", compact(asRecord(opts))),
    "Email.delete": ([opts]) => {
      const args = typeof opts === "number" ? { id: opts } : compact(asRecord(opts));
      return invokeDaemonEmail("email.delete", args);
    },
    "Email.testConnection": ([opts]) =>
      invokeDaemonEmail("email.testConnection", compact(asRecord(opts)), { timeoutMs: 60_000 }),
    "Email.syncNow": ([opts]) => {
      if (typeof opts === "number") {
        return invokeDaemonEmail("email.syncNow", { channelAccountId: opts }, { timeoutMs: 60_000 });
      }
      const r = asRecord(opts);
      const args = compact({
        accountId: r.accountId,
        channelAccountId: r.channelAccountId,
        backfillHtml: r.backfillHtml,
        backfillLimit: r.backfillLimit,
      });
      return invokeDaemonEmail("email.syncNow", args, {
        timeoutMs: r.backfillHtml === true ? 180_000 : 60_000,
      });
    },
    "Email.startOAuth": ([opts]) =>
      invokeDaemonEmail("email.startOAuth", compact(asRecord(opts)), { timeoutMs: 30_000 }),
    "Email.cancelOAuth": ([opts]) => {
      const args = typeof opts === "string" ? { attemptId: opts } : compact(asRecord(opts));
      return invokeDaemonEmail("email.cancelOAuth", args);
    },
  };
}

/** Convenience pure-TSX facades backed by `callEngine` & `callZaloWorker` (respects test overrides). */
const dispatch = (key: string, args: unknown[]): Promise<unknown> => {
  const h = engineHandlers(callEngine)[key];
  if (h === undefined) return Promise.reject(new CoreError("internal", `${key} has no engine handler`));
  return h(args);
};

export const EngineConversationActions = {
  sendMessage: (request: Record<string, unknown>) => dispatch("ConversationActions.sendMessage", [request]),
  sendBatch: (request: Record<string, unknown>) => dispatch("ConversationActions.sendBatch", [request]),
};

export const EngineConversationNetwork = {
  startDirect: (request: Record<string, unknown>) => dispatch("ConversationNetwork.startDirect", [request]),
  forwardMessage: (request: Record<string, unknown>) => dispatch("ConversationNetwork.forwardMessage", [request]),
  importGroupMembers: (request: Record<string, unknown>) => dispatch("ConversationNetwork.importGroupMembers", [request]),
  searchStickers: (conversationId: number, query: string, limit?: number | null) =>
    dispatch("ConversationNetwork.searchStickers", [conversationId, query, limit]),
  stickerDetail: (conversationId: number, stickerId: number) =>
    dispatch("ConversationNetwork.stickerDetail", [conversationId, stickerId]),
  recallMessage: (request: Record<string, unknown>) => dispatch("ConversationNetwork.recallMessage", [request]),
  setReaction: (request: Record<string, unknown>) => dispatch("ConversationNetwork.setReaction", [request]),
  deepScanGroupMembers: (conversationId: number, channel?: string | null) =>
    dispatch(
      "ConversationNetwork.deepScanGroupMembers",
      channel === undefined || channel === null ? [conversationId] : [conversationId, channel],
    ),
  syncZaloGroupHistory: (conversationId: number) =>
    dispatch("ConversationNetwork.syncZaloGroupHistory", [conversationId]),
  sendZaloFriendRequest: (request: SendZaloFriendRequest) =>
    dispatch("ConversationNetwork.sendZaloFriendRequest", [request]) as Promise<SendZaloFriendRequestResult>,
  enrichZaloMember: (request: EnrichZaloMemberRequest) =>
    dispatch("ConversationNetwork.enrichZaloMember", [request]) as Promise<EnrichZaloMemberResult>,
  startWhatsappQr: (attemptId: string) => dispatch("ConversationNetwork.startWhatsappQr", [attemptId]),
  cancelWhatsappQr: (attemptId: string) => dispatch("ConversationNetwork.cancelWhatsappQr", [attemptId]),
  whatsappQrImage: (qrRaw: string) => dispatch("ConversationNetwork.whatsappQrImage", [qrRaw]),
  disconnectWhatsappAccount: (channelAccountId: number) =>
    dispatch("ConversationNetwork.disconnectWhatsappAccount", [channelAccountId]),
  startTelegramQr: (attemptId: string) => dispatch("ConversationNetwork.startTelegramQr", [attemptId]),
  startTelegramPhone: (attemptId: string, phone: string) =>
    dispatch("ConversationNetwork.startTelegramPhone", [attemptId, phone]),
  submitTelegramCode: (attemptId: string, code: string) =>
    dispatch("ConversationNetwork.submitTelegramCode", [attemptId, code]),
  submitTelegramPassword: (attemptId: string, password: string) =>
    dispatch("ConversationNetwork.submitTelegramPassword", [attemptId, password]),
  cancelTelegramLogin: (attemptId: string) => dispatch("ConversationNetwork.cancelTelegramLogin", [attemptId]),
  migrateTelegramDb: () => dispatch("ConversationNetwork.migrateTelegramDb", []),
};

export const EngineCampaigns = {
  startZaloOutreach: (
    imeis: string[],
    templateId: number,
    leadIds: number[],
    enableBurstLimit?: boolean,
    burstMaxMessages?: number,
    burstDelaySeconds?: number,
    interMessageDelaySeconds?: number,
    accountIds?: number[],
    strategy?: string,
  ) =>
    dispatch("Campaigns.startZaloOutreach", [
      imeis,
      templateId,
      leadIds,
      enableBurstLimit,
      burstMaxMessages,
      burstDelaySeconds,
      interMessageDelaySeconds,
      accountIds,
      strategy,
    ]),
  startWhatsappCampaign: (campaignId: number) => dispatch("Campaigns.startWhatsappCampaign", [campaignId]),
  sendEmailOutreach: (
    smtpId: number,
    templateId: number,
    leadIds: number[],
    accountIds?: number[],
    strategy?: string,
  ) => dispatch("Campaigns.sendEmailOutreach", [smtpId, templateId, leadIds, accountIds, strategy]),
};

export const EngineZalo = {
  startQrLogin: () => dispatch("Zalo.startQrLogin", []),
  deleteSession: (imei: string) => dispatch("Zalo.deleteSession", [imei]),
  verifySession: (imei: string) => dispatch("Zalo.verifySession", [imei]),
  reconnect: (accountKey: string) => dispatch("Zalo.reconnect", [accountKey]),
  syncGroupHistory: (conversationId: number, cursor?: string | null, count?: number | null, isOld?: boolean) =>
    dispatch("Zalo.syncGroupHistory", isOld === true ? [conversationId, cursor, count, true] : [conversationId, cursor, count]) as Promise<ZaloGroupHistorySyncResult>,
};

export const EngineGoogleMaps = {
  runtimeStatus: () => dispatch("GoogleMaps.runtimeStatus", []),
  createJob: (request: Record<string, unknown>) => dispatch("GoogleMaps.createJob", [request]),
  pauseJob: (jobId: string) => dispatch("GoogleMaps.pauseJob", [jobId]),
  resumeJob: (jobId: string) => dispatch("GoogleMaps.resumeJob", [jobId]),
  cancelJob: (jobId: string) => dispatch("GoogleMaps.cancelJob", [jobId]),
  resultsPage: (jobId: string, query?: Record<string, unknown> | null, cursor?: string | null, limit?: number | null) =>
    dispatch("GoogleMaps.resultsPage", [jobId, query, cursor, limit]),
};

export const EngineGoogleMapsMore = {
  prepareRuntime: () => dispatch("GoogleMapsMore.prepareRuntime", []),
  retryFailedUnits: (jobId: string) => dispatch("GoogleMapsMore.retryFailedUnits", [jobId]),
  retryEmailEnrichment: (jobId: string) => dispatch("GoogleMapsMore.retryEmailEnrichment", [jobId]),
  planGrid: (bbox: number[], stepKm: number) => dispatch("GoogleMapsMore.planGrid", [bbox, stepKm]),
  resolveBounds: (geonameId: number) => dispatch("GoogleMapsMore.resolveBounds", [geonameId]),
  geocodeBbox: (query: string, countryCode?: string | null) =>
    dispatch("GoogleMapsMore.geocodeBbox", [query, countryCode]),
};

export const EngineTemplates = {
  testSmtpConnection: (host: string, port: number) => dispatch("Templates.testSmtpConnection", [host, port]),
};

export const EngineImportLeads = {
  inspectFile: (filePath: string, sheetName?: string | null) =>
    dispatch("ImportLeads.inspectFile", [filePath, sheetName]),
  execute: (options: Record<string, unknown>) => dispatch("ImportLeads.execute", [options]),
  discardFile: (filePath: string) => dispatch("ImportLeads.discardFile", [filePath]),
};

export const EngineUtil = {
  hardwareId: () => dispatch("Util.hardwareId", []),
};

export const EngineEmailAccounts = {
  list: (opts?: Record<string, unknown>) => dispatch("Email.list", [opts ?? {}]),
  save: (opts: Record<string, unknown>) => dispatch("Email.save", [opts]),
  delete: (opts: number | { id: number }) => dispatch("Email.delete", [typeof opts === "number" ? { id: opts } : opts]),
  testConnection: (opts: Record<string, unknown>) => dispatch("Email.testConnection", [opts]),
  syncNow: (
    opts?: number | { accountId?: number; channelAccountId?: number; backfillHtml?: boolean; backfillLimit?: number },
  ) =>
    dispatch("Email.syncNow", [typeof opts === "number" ? { channelAccountId: opts } : (opts ?? {})]),
  startOAuth: (opts: Record<string, unknown>) => dispatch("Email.startOAuth", [opts]),
  cancelOAuth: (opts: string | { attemptId: string }) =>
    dispatch("Email.cancelOAuth", [typeof opts === "string" ? { attemptId: opts } : opts]),
};
