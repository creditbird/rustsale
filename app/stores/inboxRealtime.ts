import { type InboxItem, itemConversationIds, normalizeChannelKey } from "./conversationAdv";
import { type InboxPreviewSource, formatInboxPreview, parseTimestampMs } from "./format";

/**
 * Realtime inbox ordering (RS #442), the same for Zalo, WhatsApp, Messenger and Email: a message delta patches its row
 * in place (preview, time, unread badge) and moves it to its sorted place at once, exactly where `page_inbox` puts it
 * (pinned rows first, newest pin first; the rest by last message, newest first), so nothing waits for a reload.
 */

/** The fields of a `conversation-message-delta` message the inbox cares about. */
export interface InboxDelta extends InboxPreviewSource {
  id: number;
  direction?: string | null;
  occurredAt?: string | null;
  channel?: string | null;
}

export interface InboxDeltaOptions {
  /** `true` when this message is already counted (a status upgrade of a message seen before): it never adds an unread. */
  alreadyCounted: boolean;
  /** `true` when the user has this conversation open at its end: the message is read at once, the badge stays 0. */
  holdsRead: boolean;
}

export interface InboxDeltaResult {
  rows: InboxItem[];
  /** The row was not in the loaded list (another page, or filtered out): the caller refreshes the loaded rows. */
  found: boolean;
  /** The message was newer than the row's last message, so the row's preview/time/order changed. */
  advanced: boolean;
  /** The unread count went up by one. */
  unreadAdded: boolean;
}

const timeOf = (iso: string | null | undefined): number => {
  const ms = parseTimestampMs(iso);
  return Number.isNaN(ms) ? Number.NEGATIVE_INFINITY : ms;
};

/** `page_inbox` order: pinned before unpinned, pinned by `pinnedAt` desc, the rest by `lastMessageAt` desc. */
export function compareInboxRows(a: InboxItem, b: InboxItem): number {
  const pa = a.isPinned === true;
  const pb = b.isPinned === true;
  if (pa !== pb) return pa ? -1 : 1;
  const x = pa ? timeOf(a.pinnedAt) : timeOf(a.lastMessageAt);
  const y = pb ? timeOf(b.pinnedAt) : timeOf(b.lastMessageAt);
  if (x === y) return 0;
  return x > y ? -1 : 1;
}

/** Index of the row that holds `conversationId`, or -1. */
export function findInboxRow(rows: readonly InboxItem[], conversationId: number): number {
  return rows.findIndex((r) => itemConversationIds(r).includes(conversationId));
}

const bumpChannelBadge = (row: InboxItem, channel: string | null | undefined): InboxItem["channels"] => {
  if (!row.channels || !channel) return row.channels;
  const key = normalizeChannelKey(channel);
  let done = false;
  return row.channels.map((b) => {
    if (done || normalizeChannelKey(b.channel) !== key) return b;
    done = true;
    return { ...b, unreadCount: b.unreadCount + 1 };
  });
};

/** Applies one message delta to the loaded rows. Pure: returns new rows, never mutates. */
export function applyInboxDelta(
  rows: readonly InboxItem[],
  conversationId: number,
  delta: InboxDelta,
  opts: InboxDeltaOptions,
): InboxDeltaResult {
  const at = findInboxRow(rows, conversationId);
  if (at < 0) return { rows: rows.slice(), found: false, advanced: false, unreadAdded: false };
  const row = rows[at];
  const deltaMs = timeOf(delta.occurredAt);
  const rowMs = timeOf(row.lastMessageAt);
  // An older message (history backfill, a late status copy) never changes the preview, the clock or the place of the row.
  const advanced = deltaMs >= rowMs && deltaMs !== Number.NEGATIVE_INFINITY;
  const inbound = (delta.direction ?? "").toLowerCase() === "inbound";
  const unreadAdded = inbound && !opts.alreadyCounted && !opts.holdsRead;
  if (!advanced && !unreadAdded) return { rows: rows.slice(), found: true, advanced: false, unreadAdded: false };
  let next: InboxItem = row;
  if (advanced) {
    next = { ...next, lastMessageAt: delta.occurredAt ?? next.lastMessageAt, lastMessagePreview: formatInboxPreview(delta) || next.lastMessagePreview };
  }
  if (unreadAdded) {
    next = { ...next, unreadCount: next.unreadCount + 1, channels: bumpChannelBadge(next, delta.channel) };
  }
  const without = rows.filter((_, i) => i !== at);
  let to = without.length;
  if (deltaMs > rowMs) {
    // Strictly newer: the first row that must come after `next` (equal times, such as a status upgrade, keep their place).
    to = without.findIndex((r) => compareInboxRows(next, r) < 0);
    if (to < 0) to = without.length;
  } else {
    to = at;
  }
  const out = without.slice(0, to).concat(next, without.slice(to));
  return { rows: out, found: true, advanced, unreadAdded };
}
