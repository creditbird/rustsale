/**
 * RS-V4 P2 W2-tsx (#173): the TSX side of the conversation links, pins and direct-chat accounts on worker ops.
 *
 * The screens call `ConversationActions.*` and `Conversations.*` through `coreBridge.ts`. This file answers the
 * batch A commands of W2-rul (#172, `docs/v4/rul-core-db.md` §9) with the same pattern as `crmWorker.ts` (W1): the
 * legacy positional arguments and answers, and a `CrmWorker` injected, so it tests without a core or a worker.
 *
 * Events: v3 publishes `conversation-invalidated` from its service layer. The worker has no event bus, so its four
 * link writers return the conversation id and the host emits the event here (decision for #173: the TSX host owns
 * it). The event is emitted only after the worker answered, and only when a conversation was touched (id above 0);
 * `linkIdentity` is the exception: v3 publishes it for id 0 too.
 *
 * Inbox (#173 PR 3): `Conversations.inboxPage` reads the raw v3 `list_inbox` rows from the worker
 * (`conversations.inboxPage`, at most 1,500 rows) in slices of `INBOX_SLICE`, halving a slice that answers `-102` (over
 * the 1 MB reply cap) like the quick templates (#267), then filters, sorts and pages them in `inboxPage.ts` as v3 `page_inbox`.
 * The default first screen (no cursor, no filter, newest first) is one `conversations.inboxTop` call instead (#221 B2).
 *
 * Batch B (#172, B1 of #331): the three timelines (`CONV_TIMELINE_KEYS`), `Conversations.markRead` and
 * `ConversationActions.deleteConversation` (`CONV_WRITE_KEYS`). The worker has no event bus, so the host emits
 * `conversation-invalidated` from the first reply (`rul-core-db.md` §10): `metadata` after a read mark that changed
 * something, `link` for every conversation a delete removed. Nothing is left on the native core.
 */
import type { CrmHandler, CrmWorker } from "./crmWorker";
import { emitConversationInvalidated, emitConversationLinked } from "./coreEvents";
import { callMediaWorker } from "./rulSidecars";
import {
  rememberDirectChatAccounts,
  rememberInboxChannels,
  rememberTimelineMessages,
} from "./engineBridge";
import { parseAccountIds, parseChannelSelection, type InboxCounts } from "./inboxFilter";
import { type InboxPage, type InboxPageQuery, type InboxRow, firstInboxPage, inboxCounts, inboxPageSize, isDefaultInboxQuery, pageInbox, parseInboxQuery } from "./inboxPage";
import { rememberInboxRows, setActiveConversationId } from "./shellSettings";

/** What the host does with an event; `emitCoreEvent` in the app, a recorder in tests. */
export type LinkedEmitter = (conversationId: number, leadId: number | null) => void;

function asObject(v: unknown): Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

function compact(o: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const k of Object.keys(o)) if (o[k] !== undefined) out[k] = o[k];
  return out;
}

/** The most message ids one `conversationActions.messageReactions` call takes (the engine refuses more). */
const REACTION_IDS_PER_CALL = 500;

/**
 * The Rul timeline ops now read `message_reactions` themselves (`reactions: [...]` on every message, #401), so a
 * page where every message already carries that array is returned untouched. Fallback for an older worker
 * (messages without `reactions`): the engine answers them for the page and they are put back as `reactions`
 * on each message, so a reopened or refreshed timeline does not wipe them (A5-1). Best effort: when the engine
 * is not there or fails, the page is returned as the worker gave it.
 */
async function withReactions(page: unknown): Promise<unknown> {
  const o = asObject(page);
  const items = o.items;
  if (!Array.isArray(items) || items.length === 0) return page;
  // The Rul worker answers `reactions: [...]` on every message itself: nothing to put back, so no
  // `messageReactions` command and no `rsale-media-worker` spawn just to open a conversation.
  if (items.every((m) => Array.isArray(asObject(m).reactions))) return page;
  const ids: number[] = [];
  for (const m of items) {
    const id = asObject(m).id;
    if (typeof id === "number" && Number.isInteger(id) && id >= 0) ids.push(id);
  }
  if (ids.length === 0) return page;
  const groups: Record<string, unknown> = {};
  try {
    for (let i = 0; i < ids.length; i += REACTION_IDS_PER_CALL) {
      Object.assign(groups, asObject(await callMediaWorker("conversationActions.messageReactions", { messageIds: ids.slice(i, i + REACTION_IDS_PER_CALL) })));
    }
  } catch {
    return page;
  }
  return {
    ...o,
    items: items.map((m) => {
      const found = groups[String(asObject(m).id)];
      return Array.isArray(found) && found.length > 0 ? { ...asObject(m), reactions: found } : m;
    }),
  };
}

/** The conversation id a link writer answered, or 0 when it touched none (or answered something else). */
function conversationIdOf(reply: unknown): number {
  return typeof reply === "number" && Number.isInteger(reply) && reply > 0 ? reply : 0;
}

/** Link writers: `{ ok: conversationId }` from the worker, `null` to the screens (v3 answers nothing). */
export const CONV_LINK_KEYS: readonly string[] = [
  "ConversationActions.linkIdentity",
  "ConversationActions.unlinkIdentity",
  "ConversationActions.unlinkLead",
  "ConversationActions.relinkLead",
];

/** Pins of one conversation. */
export const CONV_PIN_KEYS: readonly string[] = [
  "ConversationActions.pinMessage",
  "ConversationActions.unpinMessage",
  "ConversationActions.pinnedMessages",
];

/** The accounts of the new-chat dialog. */
export const CONV_ACCOUNT_KEYS: readonly string[] = ["Conversations.directChatAccounts"];

/** The three message timelines (`rul-core-db.md` §11), probed by one read of conversation 0. */
export const CONV_TIMELINE_KEYS: readonly string[] = [
  "Conversations.timeline",
  "ConversationActions.contactTimeline",
  "ConversationActions.identityTimeline",
];

/** Read marks and deletes (`rul-core-db.md` §10), probed by `conversations.markRead` with nothing given (0 changed). */
export const CONV_WRITE_KEYS: readonly string[] = ["Conversations.markRead", "ConversationActions.deleteConversation"];

/** The inbox list. */
export const CONV_INBOX_KEYS: readonly string[] = ["Conversations.inboxPage", "Conversations.inboxCounts"];

/** Rows per worker read of the inbox; a slice over the 1 MB reply cap (`-102`) is halved and read again. */
export const INBOX_SLICE = 250;
/** Slices read at most: v3 `list_inbox` has at most 1,500 rows (500 per group), so 6 full slices end it. */
export const INBOX_MAX_SLICES = 12;

/** A worker answer of `-102` (or the client's own `REPLY_TOO_LARGE`): the slice did not fit in one reply. */
function replyTooLarge(e: unknown): boolean {
  const code = e !== null && typeof e === "object" ? (e as { code?: unknown }).code : undefined;
  return code === -102 || code === "REPLY_TOO_LARGE";
}

/** A worker answer of `-104`: the binary has no such op (`WORKER_PROTOCOL.md` §6). */
function unsupportedOp(e: unknown): boolean {
  const code = e !== null && typeof e === "object" ? (e as { code?: unknown }).code : undefined;
  return code === -104;
}

/**
 * After a `-104` (a binary without the op) the host does not ask for that op again for this long, then asks once more:
 * a worker upgraded in place (new binary, same handlers) is used within this time instead of counting the old way until
 * the app restarts (RS #506 N3). On an old binary the price is one cheap `-104` per period.
 */
export const UNSUPPORTED_OP_RETRY_MS = 30_000;

/** The `Conversations.markRead` argument is an inbox key: `lead:N`, `identity:N` or `conversation:N`. */
function markReadTarget(key: unknown): Record<string, number> | null {
  if (typeof key !== "string") return null;
  const m = /^(lead|identity|conversation):(\d+)$/.exec(key);
  if (m === null) return null;
  const id = Number(m[2]);
  if (!Number.isSafeInteger(id) || id <= 0) return null;
  return { [`${m[1]}Id`]: id };
}

/** The positive conversation ids of a worker answer `{ conversationIds: [..] }`. */
function conversationIdsOf(reply: unknown): number[] {
  const ids = asObject(reply).conversationIds;
  return Array.isArray(ids) ? ids.filter((id): id is number => typeof id === "number" && Number.isInteger(id) && id > 0) : [];
}

/** The listed members that are neither `null` nor `undefined` (the worker reads both as "absent"). */
function present(o: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const k of Object.keys(o)) if (o[k] !== undefined && o[k] !== null) out[k] = o[k];
  return out;
}

/** What the host does with an invalidation; `emitConversationInvalidated` in the app, a recorder in tests. */
export type InvalidatedEmitter = (conversationId: number, reason: "metadata" | "link") => void;

export function convHandlers(
  worker: CrmWorker,
  linked: LinkedEmitter = emitConversationLinked,
  invalidated: InvalidatedEmitter = emitConversationInvalidated,
  now: () => number = Date.now,
): Readonly<Record<string, CrmHandler>> {
  /** Op name -> the time before which the op is not asked again (it answered `-104`). */
  const unsupportedUntil = new Map<string, number>();
  const isUnsupported = (op: string): boolean => (unsupportedUntil.get(op) ?? 0) > now();
  const markUnsupported = (op: string): void => {
    unsupportedUntil.set(op, now() + UNSUPPORTED_OP_RETRY_MS);
  };
  const call = (op: string, args?: Record<string, unknown>) => worker.call(op, args === undefined ? undefined : compact(args));
  /** Rows `offset..offset+size` of the inbox; a slice over the reply cap is read as two halves (down to one row). */
  const readSlice = async (offset: number, size: number, archived: boolean): Promise<InboxRow[]> => {
    let reply: unknown;
    try {
      // RS #522: `archived: 1` lists ONLY archived conversations (the "Lưu trữ" tab); absent = the inbox without them.
      reply = await call("conversations.inboxPage", { offset, limit: size, archived: archived ? 1 : undefined });
    } catch (e) {
      if (!replyTooLarge(e) || size <= 1) throw e;
      const half = Math.ceil(size / 2);
      const first = await readSlice(offset, half, archived);
      if (first.length < half) return first;
      return first.concat(await readSlice(offset + half, size - half, archived));
    }
    return Array.isArray(reply) ? (reply as InboxRow[]) : [];
  };
  /** Every inbox row, in v3 group order; a row seen twice (the inbox moved between slices) is kept once. */
  const readInbox = async (archived = false): Promise<InboxRow[]> => {
    const rows: InboxRow[] = [];
    const seen = new Set<string>();
    for (let slice = 0; slice < INBOX_MAX_SLICES; slice += 1) {
      const got = await readSlice(slice * INBOX_SLICE, INBOX_SLICE, archived);
      for (const row of got) {
        if (seen.has(row.key)) continue;
        seen.add(row.key);
        rows.push(row);
      }
      if (got.length < INBOX_SLICE) return rows;
    }
    throw new Error(`inboxPage: the worker answered more than ${INBOX_MAX_SLICES * INBOX_SLICE} inbox rows`);
  };
  /**
   * The default first screen in ONE worker call (#221 B2, `rul-core-db.md` §12 "inboxTop"): the first `limit` rows of the
   * whole list in `pageInbox` order, plus the size of the list, about 25 KB instead of 1,500 rows (~950 KB, 7 calls).
   * `null` means "read the slices": the binary has no such op (`-104`, remembered for `UNSUPPORTED_OP_RETRY_MS`, then
   * asked again), or one reply did not fit (`-102`).
   */
  const readTop = async (q: InboxPageQuery, limit: unknown): Promise<InboxPage | null> => {
    if (isUnsupported("conversations.inboxTop")) return null;
    let reply: unknown;
    try {
      reply = await call("conversations.inboxTop", { limit: inboxPageSize(limit) });
    } catch (e) {
      if (unsupportedOp(e)) markUnsupported("conversations.inboxTop");
      if (unsupportedOp(e) || replyTooLarge(e)) return null;
      throw e;
    }
    const o = asObject(reply);
    if (!Array.isArray(o.items) || typeof o.total !== "number" || !Number.isInteger(o.total) || o.total < 0) {
      throw new Error("conversations.inboxTop: expected {items: [InboxItem], total: integer}");
    }
    rememberInboxRows(o.items as InboxRow[]);
    rememberInboxChannels(o.items as InboxRow[]);
    return firstInboxPage(o.items as InboxRow[], o.total, q, limit);
  };
  /**
   * RS #492: the tab and channel counts in ONE worker call; `null` means "count from the slices" (`-104`, remembered for
   * `UNSUPPORTED_OP_RETRY_MS` and then asked again, or `-102`).
   * RS #517: `only` (the platforms the inbox is narrowed to) goes to the worker, which counts the rows holding a badge for
   * one of them in SQL with no 1,500-row ceiling. A binary without #517 ignores `channels` and answers the unfiltered
   * numbers; it does not say `filtered: 1`, so a filtered request without that mark is treated as unsupported (`null`).
   */
  const readCounts = async (readKey: string | null, only: readonly string[]): Promise<InboxCounts | null> => {
    if (isUnsupported("conversations.inboxCounts")) return null;
    let reply: unknown;
    try {
      const args: Record<string, unknown> = {};
      if (readKey !== null) args.readKey = readKey;
      if (only.length > 0) args.channels = [...only];
      reply = await call("conversations.inboxCounts", only.length === 0 && readKey === null ? undefined : args);
    } catch (e) {
      if (unsupportedOp(e)) markUnsupported("conversations.inboxCounts");
      if (unsupportedOp(e) || replyTooLarge(e)) return null;
      throw e;
    }
    const o = asObject(reply);
    const by = asObject(o.byChannel);
    const okCount = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v >= 0;
    if (!okCount(o.unread) || !okCount(o.waiting) || !Array.isArray(o.present) || !o.present.every((c) => typeof c === "string") || !Object.values(by).every(okCount)) {
      throw new Error("conversations.inboxCounts: expected {unread, waiting, byChannel: {channel: count}, present: [channel]}");
    }
    if (only.length > 0 && o.filtered !== 1) return null;
    return { unread: o.unread, waiting: o.waiting, byChannel: by as Record<string, number>, present: o.present as string[] };
  };
  return {
    "ConversationActions.linkIdentity": async ([req]) => {
      const { identityId, leadId } = asObject(req);
      const reply = await call("conversationActions.linkIdentity", { identityId, leadId });
      // v3 `link_identity` publishes even when no conversation was touched (id 0); the other three writers do not.
      if (typeof reply === "number" && Number.isInteger(reply) && reply >= 0) linked(reply, typeof leadId === "number" ? leadId : null);
      return null;
    },
    "ConversationActions.unlinkIdentity": async ([req]) => {
      const { identityId } = asObject(req);
      const conversationId = conversationIdOf(await call("conversationActions.unlinkIdentity", { identityId }));
      if (conversationId > 0) linked(conversationId, null);
      return null;
    },
    "ConversationActions.unlinkLead": async ([req]) => {
      const { leadId } = asObject(req);
      const conversationId = conversationIdOf(await call("conversationActions.unlinkLead", { leadId }));
      if (conversationId > 0) linked(conversationId, typeof leadId === "number" ? leadId : null);
      return null;
    },
    "ConversationActions.relinkLead": async ([req]) => {
      const { sourceLeadId, targetLeadId } = asObject(req);
      const conversationId = conversationIdOf(await call("conversationActions.relinkLead", { sourceLeadId, targetLeadId }));
      if (conversationId > 0) {
        // v3 publishes one event for the source lead and one for the target when it differs; both name the source's conversation.
        linked(conversationId, typeof sourceLeadId === "number" ? sourceLeadId : null);
        if (typeof targetLeadId === "number" && targetLeadId !== sourceLeadId) linked(conversationId, targetLeadId);
      }
      return null;
    },

    "ConversationActions.pinMessage": ([req]) => {
      const { conversationId, messageId, pinnedBy } = asObject(req);
      return call("conversationActions.pinMessage", { conversationId, messageId, pinnedBy });
    },
    "ConversationActions.unpinMessage": async ([req]) => {
      const { conversationId, messageId } = asObject(req);
      await call("conversationActions.unpinMessage", { conversationId, messageId });
      return null;
    },
    // One conversation, at most 1000 rows (worker cap); the screen merges the lists of a contact's conversations.
    "ConversationActions.pinnedMessages": ([conversationId]) => call("conversationActions.pinnedMessages", { conversationId }),

    // Timelines: newest page first; `before` is the `{occurredAt, messageId}` cursor of the last page (absent for the first).
    "Conversations.timeline": async ([conversationId, before, limit]) => {
      if (typeof conversationId === "number" && Number.isInteger(conversationId) && conversationId > 0) {
        setActiveConversationId(conversationId);
      }
      const page = await withReactions(await call("conversations.timeline", present({ conversationId, before, limit })));
      rememberTimelineMessages(page);
      return page;
    },
    "ConversationActions.contactTimeline": async ([leadId, channels, before, limit]) => {
      const page = await withReactions(await call("conversationActions.contactTimeline", present({ leadId, channels, before, limit })));
      rememberTimelineMessages(page);
      const items = asObject(page).items;
      if (Array.isArray(items) && items.length > 0) {
        const cid = asObject(items[0]).conversationId;
        if (typeof cid === "number" && Number.isInteger(cid) && cid > 0) setActiveConversationId(cid);
      }
      return page;
    },
    "ConversationActions.identityTimeline": async ([identityId, before, limit]) => {
      const page = await withReactions(await call("conversationActions.identityTimeline", present({ identityId, before, limit })));
      rememberTimelineMessages(page);
      const items = asObject(page).items;
      if (Array.isArray(items) && items.length > 0) {
        const cid = asObject(items[0]).conversationId;
        if (typeof cid === "number" && Number.isInteger(cid) && cid > 0) setActiveConversationId(cid);
      }
      return page;
    },

    "Conversations.markRead": async ([key]) => {
      const target = markReadTarget(key);
      if (target === null) return null;
      if (typeof target.conversationId === "number" && target.conversationId > 0) {
        setActiveConversationId(target.conversationId);
      }
      const reply = await call("conversations.markRead", target);
      const ids = conversationIdsOf(reply);
      if (target.conversationId === undefined && ids.length === 1) {
        setActiveConversationId(ids[0]);
      }
      const changed = asObject(reply).changed;
      if (typeof changed === "number" && changed > 0) for (const id of ids) invalidated(id, "metadata");
      return null;
    },
    "ConversationActions.deleteConversation": async ([req]) => {
      const { conversationId, identityId, leadId } = asObject(req);
      const reply = await call("conversationActions.deleteConversation", present({ conversationId, identityId, leadId }));
      for (const id of conversationIdsOf(reply)) invalidated(id, "link");
      return null;
    },

    "Conversations.directChatAccounts": async () => {
      const rows = await call("conversations.directChatAccounts");
      if (Array.isArray(rows)) rememberDirectChatAccounts(rows);
      return rows;
    },

    // RS #488 N3: exact tab / channel counts over the whole inbox (at most 1,500 rows), ONE read for the three numbers
    // the screen shows (unread, waiting, unread per channel), instead of one filtered `inboxPage` per number.
    // RS #492: the worker counts in SQL (`conversations.inboxCounts`, a few hundred bytes, no row crosses the pipe, no
    // 1,500-row ceiling in the host). An older binary answers `-104` (remembered for `UNSUPPORTED_OP_RETRY_MS`, then asked again) and a reply over the cap
    // `-102`; both fall back to the slices and the host-side count, which gives the same numbers.
    // The optional argument is the key of the open conversation the screen holds read (`guardUnread`, QA note N-a): it counts as read.
    // RS #510: an optional second argument, the platforms the inbox is narrowed to (`channels`), counts only the rows
    // that hold a badge for one of them, so the tab badges equal the size of the filtered list.
    // RS #517: the worker takes the platforms too (`channels`), so a platform-filtered count is also one SQL call with no
    // 1,500-row ceiling. A binary from before #517 (no `filtered: 1` in the reply), `-104` and `-102` fall back to the
    // slices and the host-side count (at most 1,500 rows), which give the same numbers under the cap.
    "Conversations.inboxCounts": async ([held, channels, accountIds]) => {
      const readKey = typeof held === "string" && held !== "" ? held : null;
      const only = parseChannelSelection(channels);
      const onlyAccs = parseAccountIds(accountIds);
      if (onlyAccs.length === 0) {
        const fast = await readCounts(readKey, only);
        if (fast !== null) return fast;
      }
      const rows = await readInbox();
      rememberInboxRows(rows);
      rememberInboxChannels(rows);
      return inboxCounts(rows, readKey, only, onlyAccs);
    },

    // v3 order: the query is checked before the read, the cursor after it (`list_conversation_inbox_page`).
    "Conversations.inboxPage": async ([query, cursor, limit]) => {
      const q = parseInboxQuery(query);
      // The first screen (no cursor, no filter, newest first) is one call; every other query reads the slices.
      if ((cursor === undefined || cursor === null) && isDefaultInboxQuery(q)) {
        const top = await readTop(q, limit);
        if (top !== null) return top;
      }
      const rows = await readInbox(q.archived === true);
      rememberInboxRows(rows);
      // The archived list must not add its platforms to the chips of the inbox.
      if (q.archived !== true) rememberInboxChannels(rows);
      return pageInbox(rows, q, typeof cursor === "string" ? cursor : null, limit);
    },
  };
}

/** The keys this file answers; a probe in `workerWire.ts` decides which of them are routed. */
export const W2_KEYS: readonly string[] = Object.keys(convHandlers({ call: () => Promise.resolve(null) })).sort();
