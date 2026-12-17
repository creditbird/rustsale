/** What the conversation and inbox screens need to show a message the way people read it. */

export interface ConversationAttachment {
  id: number;
  mediaType: string;
  mimeType: string;
  fileName?: string | null;
  sizeBytes?: number | null;
  localPath?: string | null;
  remoteUrl?: string | null;
  thumbnailUrl?: string | null;
  width?: number | null;
  height?: number | null;
  durationSeconds?: number | null;
}

export interface ConversationReplyTarget {
  messageId?: number | null;
  senderDisplayName?: string | null;
  contentType: string;
  textContent?: string | null;
  mediaType?: string | null;
  occurredAt?: string | null;
}

export interface ConversationReactionActor {
  identityId?: number | null;
  externalId: string;
  displayName?: string | null;
  avatarUrl?: string | null;
}

export interface ConversationReactionGroup {
  reactionIcon: string;
  count: number;
  includesMe: boolean;
  actors?: ConversationReactionActor[];
}

export interface ConversationMessageActions {
  copy: boolean;
  forward: boolean;
  react: boolean;
  recall: boolean;
  reply: boolean;
}

export interface TimelineMessage {
  id: number;
  conversationId?: number;
  channelAccountId?: number;
  channel?: string;
  accountDisplayName?: string | null;
  direction: string;
  contentType?: string;
  textContent: string | null;
  /** `@mention` ranges (UTF-16 units into `textContent`), set by the core for group messages. */
  mentions?: { pos: number; len: number; targetIdentityId?: number | null; displayName?: string | null; isAll?: boolean }[] | null;
  content?: Record<string, unknown> | null;
  occurredAt: string;
  status: string;
  removedAt?: string | null;
  isRecalled?: boolean;
  recalled?: boolean;
  errorMessage?: string | null;
  senderDisplayName?: string | null;
  /** Avatar of the sender in a group (`.rul` core contract of #402); `null`/empty falls back to initials. */
  senderAvatarUrl?: string | null;
  replyToMessageId?: number | null;
  replyTarget?: ConversationReplyTarget | null;
  replyTo?: ConversationReplyTarget | null;
  attachments?: ConversationAttachment[];
  reactions?: ConversationReactionGroup[];
  actions?: ConversationMessageActions;
}

const pad = (n: number) => String(n).padStart(2, "0");

/** "HH:MM" in the machine's own time zone (the core stores UTC). */
export function hhmm(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? "" : `${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** `YYYY-MM-DD` of an instant in the machine's own time zone ("" for an unparseable time). */
export function localDateKey(ms: number): string {
  if (!Number.isFinite(ms)) return "";
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** "Hôm nay", "Hôm qua" or "dd/MM/yyyy" for a message time, relative to `nowMs`, in the machine's time zone. */
export function dateSeparatorLabel(iso: string, nowMs: number): string {
  const ms = Date.parse(iso);
  const key = localDateKey(ms);
  if (key === "") return "";
  if (key === localDateKey(nowMs)) return "Hôm nay";
  const yesterday = new Date(nowMs);
  yesterday.setDate(yesterday.getDate() - 1);
  if (key === localDateKey(yesterday.getTime())) return "Hôm qua";
  const d = new Date(ms);
  return `${pad(d.getDate())}/${pad(d.getMonth() + 1)}/${d.getFullYear()}`;
}

export function isRecalledMessage(
  m: Partial<Pick<TimelineMessage, "status" | "removedAt" | "isRecalled" | "recalled">>,
): boolean {
  const st = (m.status ?? "").toLowerCase();
  return st === "removed" || st === "recalled" || Boolean(m.removedAt) || Boolean(m.isRecalled) || Boolean(m.recalled);
}

const KIND: [string, string][] = [
  ["sticker", "[Sticker]"],
  ["image", "[Ảnh]"],
  ["photo", "[Ảnh]"],
  ["video", "[Video]"],
  ["voice", "[Tin thoại]"],
  ["audio", "[Tin thoại]"],
  ["file", "[Tệp]"],
  ["link", "[Liên kết]"],
];

/** The text of a bubble: the message text, or a label for a message that has none (sticker, photo...). */
export function bodyOf(
  m: Pick<TimelineMessage, "textContent" | "contentType" | "attachments"> &
    Partial<Pick<TimelineMessage, "status" | "removedAt" | "isRecalled" | "recalled">>,
): string {
  if (isRecalledMessage(m)) return "Tin nhắn đã được thu hồi";
  const text = m.textContent?.trim() ?? "";
  if (text !== "") return m.textContent ?? "";
  const kind = (m.contentType ?? "").toLowerCase();
  for (const [needle, label] of KIND) if (kind.includes(needle)) return label;
  if ((m.attachments?.length ?? 0) > 0) return "[Tệp đính kèm]";
  return kind === "" || kind === "text" ? "[Tin trống]" : "[Tin nhắn]";
}

/** Oldest first; the id breaks a tie so the order never flips between loads. */
export function byTime(a: TimelineMessage, b: TimelineMessage): number {
  if (a.occurredAt !== b.occurredAt) return a.occurredAt < b.occurredAt ? -1 : 1;
  return a.id - b.id;
}

/**
 * Puts `incoming` into `current` (a message already there is replaced by its newer copy) and returns
 * the whole list oldest first: the newest message ends at the bottom, an older page lands above.
 */
export function mergeMessages<T extends TimelineMessage>(current: T[], incoming: T[]): T[] {
  const seen = new Map<number, T>();
  for (const m of current) seen.set(m.id, m);
  for (const m of incoming) seen.set(m.id, m);
  return Array.from(seen.values()).sort(byTime);
}
