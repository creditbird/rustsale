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
  /** #446: the attachment row's own kind (`attachment_type`), when the core sends it besides `mediaType`: `text` / `link` rows are never files. */
  attachmentType?: string | null;
  attachment_type?: string | null;
  /** RS #580: optional metadata JSON (e.g. `{"inlineCid":"logo@acme"}`) for inline email CID attachments. */
  metadataJson?: string | Record<string, unknown> | null;
  metadata_json?: string | Record<string, unknown> | null;
}

export interface ConversationReplyTarget {
  messageId?: number | null;
  senderDisplayName?: string | null;
  /** RS #442: who wrote the quoted message, when the core knows (opens the same member profile card as the group sender). */
  senderIdentityId?: number | null;
  senderExternalId?: string | null;
  senderAvatarUrl?: string | null;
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
  /** The channel's own id of the message (Track 2, #426); a reaction needs it, so a row without it cannot be reacted to. */
  providerMessageId?: string | null;
  /** The provider's raw type (`chat.recommended`, `webchat`...), set by the core next to `contentType`. */
  rawMsgType?: string | null;
}

const pad = (n: number) => String(n).padStart(2, "0");

/** Epoch values below this are seconds (10^11 s is the year 5138; 10^11 ms is 1973), above it milliseconds. */
const EPOCH_SECONDS_LIMIT = 100_000_000_000;

/**
 * A stored time as epoch milliseconds, or `NaN`. Old and new rows hold the time in different shapes, and a plain
 * `Date.parse` drops the ones it does not know (so the bubble lost its clock and the date separator): ISO-8601
 * (`2026-12-17T10:00:00.000Z`), SQLite `datetime()` (`2026-12-17 10:00:00`, UTC), epoch milliseconds
 * (`"1797506209987"`) and epoch seconds (`"1797506209"`), as a string or a number.
 */
export function parseTimestampMs(raw: string | number | null | undefined): number {
  if (raw === null || raw === undefined) return Number.NaN;
  if (typeof raw === "number") {
    if (!Number.isFinite(raw) || raw <= 0) return Number.NaN;
    return raw < EPOCH_SECONDS_LIMIT ? raw * 1000 : raw;
  }
  const text = raw.trim();
  if (text === "") return Number.NaN;
  if (/^\d+(\.\d+)?$/.test(text)) return parseTimestampMs(Number(text));
  // SQLite `YYYY-MM-DD HH:MM:SS[.fff]` has no zone and is UTC: make it ISO so every engine reads it the same way.
  const sqlite = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?)(Z|[+-]\d{2}:?\d{2})?$/.exec(text);
  if (sqlite !== null) {
    const time = sqlite[2].length === 5 ? `${sqlite[2]}:00` : sqlite[2];
    return Date.parse(`${sqlite[1]}T${time}${sqlite[3] ?? "Z"}`);
  }
  return Date.parse(text);
}

/** "HH:MM" in the machine's own time zone (the core stores UTC). */
export function hhmm(iso: string | number | null | undefined): string {
  const ms = parseTimestampMs(iso);
  if (Number.isNaN(ms)) return "";
  const d = new Date(ms);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** `YYYY-MM-DD` of an instant in the machine's own time zone ("" for an unparseable time). */
export function localDateKey(ms: number): string {
  if (!Number.isFinite(ms)) return "";
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** "Hôm nay", "Hôm qua" or "dd/MM/yyyy" for a message time, relative to `nowMs`, in the machine's time zone. */
export function dateSeparatorLabel(iso: string | number | null | undefined, nowMs: number): string {
  const ms = parseTimestampMs(iso);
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

const RECALLED_PLACEHOLDER_TEXTS = new Set([
  "this message was deleted",
  "you deleted this message",
  "tin nhắn đã được thu hồi",
  "tin nhắn đã bị thu hồi",
  "message recalled",
  "message deleted",
]);

/**
 * RS #543: returns the preserved original text of a recalled message when it is genuine content
 * (non-empty and not a legacy deleted placeholder such as `"This message was deleted"` or
 * `"Tin nhắn đã được thu hồi"`), otherwise `""`.
 */
export function recalledOriginalText(m: Pick<TimelineMessage, "textContent">): string {
  const raw = m.textContent ?? "";
  const trimmed = raw.trim();
  if (trimmed === "") return "";
  if (RECALLED_PLACEHOLDER_TEXTS.has(trimmed.toLowerCase())) return "";
  return raw;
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
  const x = parseTimestampMs(a.occurredAt);
  const y = parseTimestampMs(b.occurredAt);
  if (!Number.isNaN(x) && !Number.isNaN(y)) {
    if (x !== y) return x < y ? -1 : 1;
  } else if (a.occurredAt !== b.occurredAt) {
    return a.occurredAt < b.occurredAt ? -1 : 1;
  }
  return a.id - b.id;
}

/**
 * Puts `incoming` into `current` (a message already there is replaced by its newer copy) and returns
 * the whole list oldest first: the newest message ends at the bottom, an older page lands above.
 */
export function mergeMessages<T extends TimelineMessage>(current: T[], incoming: T[]): T[] {
  const seen = new Map<number, T>();
  for (const m of current) seen.set(m.id, m);
  for (const m of incoming) {
    const prev = seen.get(m.id);
    // RS #426: the delivery state of my message only moves forward (sent -> delivered -> read); a late, stale copy never downgrades it.
    seen.set(m.id, prev && statusRegresses(prev, m) ? { ...m, status: prev.status } : m);
  }
  return Array.from(seen.values()).sort(byTime);
}

/** Position of an outbound delivery state, or 0 for the ones that are not on the forward ladder (failed, removed...). */
function deliveryRank(m: Pick<TimelineMessage, "direction" | "status">): number {
  if ((m.direction ?? "").toLowerCase() !== "outbound") return 0;
  switch ((m.status ?? "").trim().toLowerCase()) {
    case "queued": case "pending": case "sending": return 1;
    case "sent": case "received": return 2;
    case "delivered": return 3;
    case "read": case "seen": return 4;
    default: return 0;
  }
}

function statusRegresses(prev: TimelineMessage, next: TimelineMessage): boolean {
  const a = deliveryRank(prev);
  const b = deliveryRank(next);
  return a > 0 && b > 0 && b < a;
}

/**
 * Inbox row clock (RS #442): "HH:MM" for today, "Hôm qua" for yesterday and "dd/MM" for anything older, in the
 * machine's time zone, relative to `nowMs`. An unparseable or empty time gives "".
 */
export function inboxTimeLabel(iso: string | number | null | undefined, nowMs: number): string {
  const ms = parseTimestampMs(iso);
  const key = localDateKey(ms);
  if (key === "") return "";
  if (key === localDateKey(nowMs)) return hhmm(ms);
  const yesterday = new Date(nowMs);
  yesterday.setDate(yesterday.getDate() - 1);
  if (key === localDateKey(yesterday.getTime())) return "Hôm qua";
  const d = new Date(ms);
  return `${pad(d.getDate())}/${pad(d.getMonth() + 1)}`;
}

const INBOX_KIND: [string, string][] = [
  ["sticker", "[Sticker]"],
  ["image", "[Hình ảnh]"],
  ["photo", "[Hình ảnh]"],
  ["gif", "[Hình ảnh]"],
  ["video", "[Video]"],
  ["voice", "[Âm thanh]"],
  ["audio", "[Âm thanh]"],
  ["call", "[Cuộc gọi]"],
  ["file", "[Tệp tin]"],
  ["document", "[Tệp tin]"],
  ["link", "[Liên kết]"],
];

/** Shape the inbox preview is built from: a timeline message, or the pieces a delta event carries. */
export interface InboxPreviewSource {
  textContent?: string | null;
  contentType?: string | null;
  rawMsgType?: string | null;
  content?: Record<string, unknown> | null;
  attachments?: Pick<ConversationAttachment, "mediaType" | "mimeType">[] | null;
  status?: string | null;
  removedAt?: string | null;
  isRecalled?: boolean;
  recalled?: boolean;
}

const ZALO_ECARD_LEGACY_PREVIEW = "hãy gửi lời chúc tốt đẹp!";

function extractEcardTitleFromSource(m: Pick<InboxPreviewSource, "rawMsgType" | "contentType" | "content">): string | null {
  const rawType = (m.rawMsgType ?? "").trim().toLowerCase();
  const contentType = (m.contentType ?? "").trim().toLowerCase();
  const content = m.content && typeof m.content === "object" && !Array.isArray(m.content) ? m.content : null;
  const contentMsgType = typeof content?.msgType === "string" ? content.msgType.trim().toLowerCase() : "";
  const action = typeof content?.action === "string" ? content.action.trim().toLowerCase() : "";
  const isEcard =
    rawType === "chat.ecard" ||
    contentMsgType === "chat.ecard" ||
    contentType === "ecard" ||
    contentType === "chat.ecard" ||
    (action === "show.profile" && typeof content?.href === "string" && /ecard/i.test(content.href));
  if (!isEcard) return null;
  const title = typeof content?.title === "string" ? content.title.trim() : "";
  if (title !== "") return title;
  if (typeof content?.params === "string") {
    try {
      const p = JSON.parse(content.params) as Record<string, unknown>;
      if (typeof p?.previewTxt === "string" && p.previewTxt.trim() !== "") return p.previewTxt.trim();
      if (typeof p?.title === "string" && p.title.trim() !== "") return p.title.trim();
    } catch {
      /* ignore malformed params */
    }
  } else if (content?.params && typeof content.params === "object") {
    const p = content.params as Record<string, unknown>;
    if (typeof p.previewTxt === "string" && p.previewTxt.trim() !== "") return p.previewTxt.trim();
    if (typeof p.title === "string" && p.title.trim() !== "") return p.title.trim();
  }
  return "Thiệp sinh nhật";
}

/**
 * One-line preview for an inbox row, never empty: the text, or "[Hình ảnh]" / "[Tệp tin]" / "[Sticker]" / "[Video]" /
 * "[Âm thanh]" / "[Cuộc gọi]" for a message without text, "🎂 <title>" for a Zalo birthday ecard (RS #543),
 * or "Tin nhắn đã được thu hồi" for a recalled one.
 */
export function formatInboxPreview(m: InboxPreviewSource | null | undefined): string {
  if (!m) return "";
  if (isRecalledMessage({ status: m.status ?? "", removedAt: m.removedAt, isRecalled: m.isRecalled, recalled: m.recalled })) {
    return "Tin nhắn đã được thu hồi";
  }
  const ecardTitle = extractEcardTitleFromSource(m);
  if (ecardTitle !== null) return `🎂 ${ecardTitle}`;
  const text = (m.textContent ?? "").replace(/\s+/g, " ").trim();
  if (text !== "") return text;
  const kinds = [m.contentType ?? "", ...(m.attachments ?? []).flatMap((a) => [a.mediaType ?? "", a.mimeType ?? ""])].map((k) => k.toLowerCase());
  for (const kind of kinds) for (const [needle, label] of INBOX_KIND) if (kind.includes(needle)) return label;
  if ((m.attachments?.length ?? 0) > 0) return "[Tệp tin]";
  return "[Tin nhắn]";
}

/**
 * What an inbox row shows under the title: the stored preview, or a label so the line is never blank.
 * RS #543: falls back to `🎂 <title>` when a legacy row still carries Zalo's raw ecard subtitle
 * (`"Hãy gửi lời chúc tốt đẹp!"`) before backend preview migration.
 */
export function inboxPreviewText(
  preview: string | null | undefined,
  lastMessageAt: string | null | undefined,
  ecardFallbackTitle?: string | null,
): string {
  const text = (preview ?? "").replace(/\s+/g, " ").trim();
  if (text !== "") {
    if (text.toLowerCase() === ZALO_ECARD_LEGACY_PREVIEW) {
      const title = (ecardFallbackTitle ?? "").trim();
      return title !== "" ? `🎂 ${title}` : "🎂 Thiệp sinh nhật";
    }
    return text;
  }
  return lastMessageAt ? "[Tin nhắn]" : "Chưa có tin nhắn";
}
