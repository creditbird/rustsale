/** Pure helpers of the inbox filter and the new-chat form: no native calls, so they test without a core. */
import { channelLabel, inboxChannelOptions, normalizeChannel, type FilterableChannelId } from "./channelRegistry";

export type InboxTab = "all" | "unread" | "pinned" | "waiting" | "customer" | "group" | "unknown";
export type InboxChannel = "all" | FilterableChannelId;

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

/** The `InboxQuery` the core takes (`kind`, `channel`, `unreadOnly` and `search` are its own filters). */
export interface InboxQuery {
  sort: "recent";
  search?: string;
  kind?: "customer" | "group" | "unknown";
  channel?: Exclude<InboxChannel, "all">;
  unreadOnly?: boolean;
  pinnedOnly?: boolean;
  waitingOnly?: boolean;
}

export function inboxQuery(tab: InboxTab, channel: InboxChannel, search: string): InboxQuery {
  const query: InboxQuery = { sort: "recent" };
  const text = search.trim();
  if (text !== "") query.search = text;
  if (tab === "unread") query.unreadOnly = true;
  else if (tab === "pinned") query.pinnedOnly = true;
  else if (tab === "waiting") query.waitingOnly = true;
  else if (tab !== "all") query.kind = tab;
  if (channel !== "all") query.channel = channel;
  return query;
}

/** Whether any filter narrows the inbox (so an empty list reads "nothing matches", not "inbox is empty"). */
export const isFiltered = (tab: InboxTab, channel: InboxChannel, search: string): boolean =>
  tab !== "all" || channel !== "all" || search.trim() !== "";

/** An account `ConversationNetwork.startDirect` can open a chat from (`Conversations.directChatAccounts`). */
export interface DirectChatAccount {
  id: number;
  channel: string;
  displayName: string | null;
  connectionStatus: string;
}

export const accountLabel = (a: DirectChatAccount): string =>
  `${channelLabel(a.channel)} · ${a.displayName ?? `tài khoản ${a.id}`}`;

export interface DirectChatRequest {
  channelAccountId: number;
  phoneOrExternalId: string;
  displayName?: string;
  initialMessage: string;
}

export type Parsed<T> = { ok: true; value: T } | { ok: false; error: string };

/** The new-chat form as the core's request, or the sentence that says what to fill in. */
export function parseDirectChat(
  account: DirectChatAccount | null,
  target: string,
  name: string,
  message: string,
): Parsed<DirectChatRequest> {
  if (account === null) return { ok: false, error: "Chọn tài khoản để gửi." };
  const to = target.trim();
  if (to === "") return { ok: false, error: "Nhập số điện thoại hoặc mã người nhận." };
  const text = message.trim();
  if (text === "") return { ok: false, error: "Nhập tin nhắn đầu tiên." };
  const value: DirectChatRequest = { channelAccountId: account.id, phoneOrExternalId: to, initialMessage: text };
  const label = name.trim();
  if (label !== "") value.displayName = label;
  return { ok: true, value };
}
