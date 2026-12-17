/** Pure helpers of the inbox filter and the new-chat form: no native calls, so they test without a core. */
import { channelLabel, inboxChannelOptions, normalizeChannel, type FilterableChannelId } from "./channelRegistry";

export type InboxTab = "all" | "unread" | "pinned" | "waiting" | "customer" | "group" | "unknown";
export type InboxChannel = "all" | FilterableChannelId;

export const TABS: { id: InboxTab; label: string }[] = [
  { id: "all", label: "Tất cả" },
  { id: "unread", label: "Chưa đọc" },
  { id: "pinned", label: "Đã ghim" },
  { id: "waiting", label: "Chờ trả lời" },
  { id: "customer", label: "Khách" },
  { id: "group", label: "Nhóm" },
  { id: "unknown", label: "Người lạ" },
];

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
