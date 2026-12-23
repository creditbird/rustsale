/** Pure helpers of the inbox filter and the new-chat form: no native calls, so they test without a core. */
import { channelLabel, FILTERABLE_CHANNEL_IDS, inboxChannelOptions, normalizeChannel, type FilterableChannelId } from "./channelRegistry";
import { isValidEmailAddress, validateCcList } from "./emailAccounts";

export type InboxTab = "all" | "unread" | "pinned" | "waiting" | "customer" | "group" | "unknown" | "archived";
export type InboxChannel = "all" | FilterableChannelId;
/** RS #510: the platforms the inbox is narrowed to, in registry order; empty means every platform. */
export type InboxChannels = readonly FilterableChannelId[];

/** RS #488: the tabs of the one-line status row. "Đã ghim" is gone (the collapsible ĐÃ GHIM section already covers it). */
export const PRIMARY_TABS: { id: InboxTab; label: string }[] = [
  { id: "all", label: "Tất cả" },
  { id: "unread", label: "Chưa đọc" },
  { id: "waiting", label: "Chờ trả lời" },
  { id: "group", label: "Nhóm" },
];

/** RS #488: the tabs behind the `⋯` popover; one of them joins the row while it is chosen. */
export const OVERFLOW_TABS: { id: InboxTab; label: string }[] = [
  { id: "customer", label: "Khách" },
  { id: "unknown", label: "Người lạ" },
  /** RS #522: conversations archived on the phone; hidden from every other tab. */
  { id: "archived", label: "Lưu trữ" },
];

export const TABS: { id: InboxTab; label: string }[] = [...PRIMARY_TABS, ...OVERFLOW_TABS];

/**
 * The tabs the row shows: the primary four, plus the chosen overflow tab (temporarily) right after "Tất cả".
 * It goes second, not last, so it always sits inside the 256px scroll frame and the user sees what is filtering.
 */
export function rowTabs(tab: InboxTab): { id: InboxTab; label: string }[] {
  const extra = OVERFLOW_TABS.find((t) => t.id === tab);
  if (!extra) return PRIMARY_TABS;
  const [first, ...rest] = PRIMARY_TABS;
  return [first, extra, ...rest];
}

/** The tab badge: nothing for 0 (so the tab stays quiet), the number up to 99, else "99+". */
export function countBadge(n: number): string | null {
  if (!Number.isFinite(n) || n <= 0) return null;
  return n > 99 ? "99+" : String(Math.floor(n));
}

/**
 * Conversations with unread messages per channel (a conversation counts once for each channel that holds unread
 * messages). Channel keys are normalized (`fb` -> `messenger`); falls back to the reply targets of a row that lists
 * no channel summary.
 */
export function channelUnreadCounts(
  items: readonly { unreadCount: number; channels?: { channel: string; unreadCount: number }[]; replyTargets?: { channel: string }[] }[],
): Record<string, number> {
  const out: Record<string, number> = {};
  for (const r of items) {
    const keys = new Set<string>();
    for (const b of r.channels ?? []) if (b.unreadCount > 0) keys.add(normalizeChannel(b.channel));
    if (keys.size === 0 && r.unreadCount > 0) for (const t of r.replyTargets ?? []) keys.add(normalizeChannel(t.channel));
    for (const k of keys) out[k] = (out[k] ?? 0) + 1;
  }
  return out;
}

/**
 * RS #488 N3: the exact numbers behind the tab badges and the channel menu, counted over the WHOLE inbox (not the first
 * page): conversations with unread messages, conversations waiting for our reply, unread conversations per channel
 * (`byChannel`, keys normalized) and every channel that has at least one conversation (`present`).
 */
export interface InboxCounts {
  unread: number;
  waiting: number;
  byChannel: Record<string, number>;
  present: string[];
}

export const EMPTY_COUNTS: InboxCounts = { unread: 0, waiting: 0, byChannel: {}, present: [] };

/**
 * RS #488: channels the user has set up, whatever their link state: any direct-chat account (Zalo / WhatsApp, even
 * disconnected, it only needs a re-scan), any Facebook page (Messenger) and any SMTP account (Email). A configured
 * channel is never dimmed in the channel menu just because it is not "connected" right now.
 */
export function configuredChannels(input: {
  direct: readonly { channel: string }[];
  facebook: readonly unknown[];
  smtp: readonly unknown[];
}): Set<string> {
  const out = new Set<string>();
  for (const a of input.direct) out.add(normalizeChannel(a.channel));
  if (input.facebook.length > 0) out.add("messenger");
  if (input.smtp.length > 0) out.add("email");
  return out;
}

/** "Mọi kênh" plus every channel of the registry (Zalo, WhatsApp, Messenger, Email, Telegram). */
export const CHANNELS: { id: InboxChannel; label: string }[] = inboxChannelOptions();

/**
 * RS #426: the chips the inbox shows. `telegram` stays in the registry but its chip is hidden until a real Telegram
 * channel (a connected account) or conversation exists, so nobody filters by a channel the app cannot receive from.
 */
export function visibleChannels(present: Iterable<string | null | undefined>): { id: InboxChannel; label: string }[] {
  const seen = new Set<string>();
  for (const c of present) if (typeof c === "string" && c !== "") seen.add(normalizeChannel(c));
  return CHANNELS.filter((c) => c.id !== "telegram" || seen.has("telegram"));
}

/**
 * The `InboxQuery` the inbox reads take (`kind`, `channels`, `unreadOnly` and `search` are its own filters).
 * RS #510: `channels` is a set (`channel IN (...)`): a row matches when it holds a badge for ANY of them.
 */
export interface InboxQuery {
  sort: "recent";
  search?: string;
  kind?: "customer" | "group" | "unknown";
  /** RS #522: only archived conversations (the "Lưu trữ" tab); absent = the inbox without them. */
  archived?: boolean;
  channels?: FilterableChannelId[];
  /** RS #570: specific `channelAccountId`s selected in the 2-level inbox filter. */
  accountIds?: number[];
  unreadOnly?: boolean;
  pinnedOnly?: boolean;
  waitingOnly?: boolean;
}

/** RS #570: positive integer account ids, deduped and ascending. */
export function parseAccountIds(raw: unknown): number[] {
  const list: unknown[] = Array.isArray(raw) ? raw : [];
  const seen = new Set<number>();
  for (const v of list) {
    if (typeof v === "number" && Number.isInteger(v) && v > 0) seen.add(v);
  }
  return [...seen].sort((a, b) => a - b);
}

/** RS #510: the platform ids of a saved or incoming value, valid ones only, deduped, in registry order. */
export function parseChannelSelection(raw: unknown): FilterableChannelId[] {
  const list: unknown[] = Array.isArray(raw) ? raw : [];
  const keys = new Set<string>();
  for (const v of list) if (typeof v === "string") keys.add(normalizeChannel(v));
  return FILTERABLE_CHANNEL_IDS.filter((id) => keys.has(id));
}

/** RS #510: `id` added to the selection when absent, removed when present (registry order kept). */
export function toggleChannel(selected: InboxChannels, id: FilterableChannelId): FilterableChannelId[] {
  return parseChannelSelection(selected.includes(id) ? selected.filter((c) => c !== id) : [...selected, id]);
}

/**
 * RS #570: 2-level platform -> account filter toggle helpers.
 * - `channels` holds whole-platform picks (all accounts of that platform).
 * - `accountIds` holds specific per-account picks for platforms with >= 2 accounts.
 */
export function toggleTwoLevelPlatform(
  channels: InboxChannels,
  accountIds: readonly number[],
  channelId: FilterableChannelId,
  platformAccountIds: readonly number[],
): { channels: FilterableChannelId[]; accountIds: number[] } {
  const pSet = new Set(platformAccountIds);
  const wholeSelected = channels.includes(channelId);
  const allChildrenSelected =
    platformAccountIds.length >= 2 && platformAccountIds.every((id) => accountIds.includes(id));
  if (wholeSelected || allChildrenSelected) {
    return {
      channels: parseChannelSelection(channels.filter((c) => c !== channelId)),
      accountIds: parseAccountIds(accountIds.filter((id) => !pSet.has(id))),
    };
  }
  return {
    channels: parseChannelSelection([...channels, channelId]),
    accountIds: parseAccountIds(accountIds.filter((id) => !pSet.has(id))),
  };
}

export function toggleTwoLevelAccount(
  channels: InboxChannels,
  accountIds: readonly number[],
  channelId: FilterableChannelId,
  accountId: number,
  platformAccountIds: readonly number[],
): { channels: FilterableChannelId[]; accountIds: number[] } {
  const pSet = new Set(platformAccountIds);
  const otherAccounts = accountIds.filter((id) => !pSet.has(id));
  if (channels.includes(channelId)) {
    // Whole platform was checked -> unchecking one account keeps all sibling accounts checked.
    const siblings = platformAccountIds.filter((id) => id !== accountId);
    return {
      channels: parseChannelSelection(channels.filter((c) => c !== channelId)),
      accountIds: parseAccountIds([...otherAccounts, ...siblings]),
    };
  }
  const currentForPlatform = accountIds.filter((id) => pSet.has(id));
  const nextForPlatform = currentForPlatform.includes(accountId)
    ? currentForPlatform.filter((id) => id !== accountId)
    : [...currentForPlatform, accountId];
  if (platformAccountIds.length >= 2 && platformAccountIds.every((id) => nextForPlatform.includes(id))) {
    // All accounts of this platform are now checked -> collapse cleanly into whole-platform pick.
    return {
      channels: parseChannelSelection([...channels, channelId]),
      accountIds: parseAccountIds(otherAccounts),
    };
  }
  return {
    channels: parseChannelSelection(channels),
    accountIds: parseAccountIds([...otherAccounts, ...nextForPlatform]),
  };
}

/** Parent platform checkbox state: `true` (all selected), `"mixed"` (some accounts selected), `false` (none). */
export function platformCheckboxState(
  channels: InboxChannels,
  accountIds: readonly number[],
  channelId: FilterableChannelId,
  platformAccountIds: readonly number[],
): boolean | "mixed" {
  if (channels.includes(channelId)) return true;
  if (platformAccountIds.length < 2) return false;
  let picked = 0;
  for (const id of platformAccountIds) if (accountIds.includes(id)) picked += 1;
  if (picked === 0) return false;
  if (picked === platformAccountIds.length) return true;
  return "mixed";
}

export function inboxQuery(
  tab: InboxTab,
  channels: InboxChannels,
  search: string,
  accountIds?: readonly number[],
): InboxQuery {
  const query: InboxQuery = { sort: "recent" };
  const text = search.trim();
  if (text !== "") query.search = text;
  if (tab === "unread") query.unreadOnly = true;
  else if (tab === "pinned") query.pinnedOnly = true;
  else if (tab === "waiting") query.waitingOnly = true;
  else if (tab === "archived") query.archived = true;
  else if (tab !== "all") query.kind = tab;
  if (channels.length > 0) query.channels = [...channels];
  const accs = parseAccountIds(accountIds);
  if (accs.length > 0) query.accountIds = accs;
  return query;
}

/** Whether any filter narrows the inbox (so an empty list reads "nothing matches", not "inbox is empty"). */
export const isFiltered = (
  tab: InboxTab,
  channels: InboxChannels,
  search: string,
  accountIds?: readonly number[],
): boolean =>
  tab !== "all" || channels.length > 0 || (accountIds !== undefined && accountIds.length > 0) || search.trim() !== "";

/** An account `ConversationNetwork.startDirect` can open a chat from (`Conversations.directChatAccounts` / `Accounts.list`). */
export interface DirectChatAccount {
  id: number;
  channel: string;
  displayName: string | null;
  connectionStatus: string;
  label?: string | null;
  colorTag?: string | null;
  isDefault?: boolean;
  pausedAt?: string | null;
  status?: string | null;
  workerRunning?: boolean;
}

export const accountLabel = (a: DirectChatAccount): string => {
  const nick = (a.label ?? "").trim() || (a.displayName ?? "").trim() || `tài khoản ${a.id}`;
  return `${channelLabel(a.channel)} · ${nick}`;
};

export interface DirectChatRequest {
  channelAccountId: number;
  phoneOrExternalId: string;
  displayName?: string;
  initialMessage: string;
  /** RS #571 (Wave 3 Email): present when `account.channel === "email"`. */
  channel?: string;
  target?: string;
  text?: string;
  subject?: string;
  cc?: string;
}

export interface DirectChatEmailOptions {
  subject?: string;
  cc?: string;
}

export type Parsed<T> = { ok: true; value: T } | { ok: false; error: string };

/** The new-chat form as the core's request, or the sentence that says what to fill in. */
export function parseDirectChat(
  account: DirectChatAccount | null,
  target: string,
  name: string,
  message: string,
  opts?: DirectChatEmailOptions,
): Parsed<DirectChatRequest> {
  if (account === null) return { ok: false, error: "Chọn tài khoản để gửi." };
  const isEmail = normalizeChannel(account.channel) === "email";
  const to = target.trim();
  if (to === "") {
    return {
      ok: false,
      error: isEmail ? "Nhập địa chỉ email người nhận." : "Nhập số điện thoại hoặc mã người nhận.",
    };
  }
  if (isEmail && !isValidEmailAddress(to)) {
    return { ok: false, error: "Địa chỉ email người nhận chưa đúng định dạng." };
  }
  const text = message.trim();
  if (text === "") return { ok: false, error: "Nhập tin nhắn đầu tiên." };
  const label = name.trim();
  if (isEmail) {
    const ccRaw = (opts?.cc ?? "").trim();
    if (ccRaw !== "") {
      const ccErr = validateCcList(ccRaw);
      if (ccErr !== null) return { ok: false, error: ccErr };
    }
    const subj = (opts?.subject ?? "").trim();
    const value: DirectChatRequest = {
      channelAccountId: account.id,
      channel: "email",
      phoneOrExternalId: to,
      target: to,
      initialMessage: text,
      text,
    };
    if (label !== "") value.displayName = label;
    if (subj !== "") value.subject = subj;
    if (ccRaw !== "") value.cc = ccRaw;
    return { ok: true, value };
  }
  const value: DirectChatRequest = { channelAccountId: account.id, phoneOrExternalId: to, initialMessage: text };
  if (label !== "") value.displayName = label;
  return { ok: true, value };
}
