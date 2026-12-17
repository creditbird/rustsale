/**
 * RS #426 (Track 3): the TSX side of the conversation-list ops of Track 2 — pin and mute of a conversation, manual
 * "mark unread", the three batch writers (delete, mark read, pin) and the shared-media read of the info drawer.
 *
 * Same pattern as `convWorker.ts`: legacy positional arguments, a `CrmWorker` injected (tests need no core), and the
 * host emits `conversation-invalidated` from the worker's first answer (the worker has no event bus). A write that
 * changed nothing emits nothing. This group has its own key list and its own probe in `workerWire.ts`, so a binary
 * without these ops still serves every other conversation command (`-104` leaves the group unrouted and the screens
 * fall back, see `convListClient.ts`).
 *
 * Answers (contract locked with Track 2):
 * - `setConversationPinned`  -> `{ conversationIds, isPinned, pinnedAt }`
 * - `setConversationMuted`   -> `{ conversationIds, isMuted, mutedUntil }`
 * - `markUnread`             -> `{ changed, conversationIds }`
 * - `batchDeleteConversations` -> `{ deletedCount, conversationIds, paths, pathsTotal }`
 * - `batchMarkRead`          -> `{ changed, conversationIds }`
 * - `batchSetPinned`         -> `{ updatedCount, conversationIds, isPinned, pinnedAt }`
 * - `sharedMedia`            -> `{ kind, items, total, hasMore, nextOffset }`
 */
import type { CrmHandler, CrmWorker } from "./crmWorker";
import { emitConversationInvalidated } from "./coreEvents";
import type { InvalidatedEmitter } from "./convWorker";

/** The keys of this group; one probe in `workerWire.ts` decides whether they are routed. */
export const CONV_LIST_KEYS: readonly string[] = [
  "ConversationActions.setConversationPinned",
  "ConversationActions.setConversationMuted",
  "Conversations.markUnread",
  "ConversationActions.batchDeleteConversations",
  "ConversationActions.batchMarkRead",
  "ConversationActions.batchSetPinned",
  "ConversationActions.sharedMedia",
];

/** The most targets one batch call takes (matches rustsale-rul-worker cap). */
export const BATCH_TARGET_LIMIT = 200;

function asObject(v: unknown): Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

function present(o: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const k of Object.keys(o)) if (o[k] !== undefined && o[k] !== null) out[k] = o[k];
  return out;
}

function positive(v: unknown): number | undefined {
  return typeof v === "number" && Number.isSafeInteger(v) && v > 0 ? v : undefined;
}

/** One conversation target: `{ conversationId? , identityId? , leadId? }`, only positive integers kept. */
export function listTarget(v: unknown): Record<string, number> | null {
  const o = asObject(v);
  const out: Record<string, number> = {};
  const c = positive(o.conversationId);
  const i = positive(o.identityId);
  const l = positive(o.leadId);
  if (c !== undefined) out.conversationId = c;
  if (i !== undefined) out.identityId = i;
  if (l !== undefined) out.leadId = l;
  return Object.keys(out).length > 0 ? out : null;
}

/** The inbox key `lead:N`, `identity:N` or `conversation:N` as a target. */
export function keyTarget(key: unknown): Record<string, number> | null {
  if (typeof key !== "string") return null;
  const m = /^(lead|identity|conversation):(\d+)$/.exec(key);
  if (m === null) return null;
  return listTarget({ [`${m[1]}Id`]: Number(m[2]) });
}

function targetsOf(v: unknown): Record<string, number>[] {
  if (!Array.isArray(v)) return [];
  const out: Record<string, number>[] = [];
  for (const t of v) {
    const one = typeof t === "string" ? keyTarget(t) : listTarget(t);
    if (one !== null) out.push(one);
    if (out.length >= BATCH_TARGET_LIMIT) break;
  }
  return out;
}

function idsOf(reply: unknown): number[] {
  const ids = asObject(reply).conversationIds;
  return Array.isArray(ids) ? ids.filter((id): id is number => typeof id === "number" && Number.isInteger(id) && id > 0) : [];
}

function count(reply: unknown, field: string): number {
  const n = asObject(reply)[field];
  return typeof n === "number" && Number.isFinite(n) ? n : 0;
}

export function convListHandlers(
  worker: CrmWorker,
  invalidated: InvalidatedEmitter = emitConversationInvalidated,
): Readonly<Record<string, CrmHandler>> {
  const call = (op: string, args: Record<string, unknown>) => worker.call(op, args);
  const touch = (reply: unknown, reason: "metadata" | "link") => {
    for (const id of idsOf(reply)) invalidated(id, reason);
  };
  return {
    "ConversationActions.setConversationPinned": async ([req]) => {
      const o = asObject(req);
      const target = listTarget(o);
      if (target === null) return { conversationIds: [], isPinned: o.pinned === true, pinnedAt: null };
      const reply = await call("conversationActions.setConversationPinned", { ...target, pinned: o.pinned === true });
      touch(reply, "metadata");
      return reply;
    },
    "ConversationActions.setConversationMuted": async ([req]) => {
      const o = asObject(req);
      const target = listTarget(o);
      const muted = o.muted === true;
      if (target === null) return { conversationIds: [], isMuted: muted, mutedUntil: null };
      const reply = await call(
        "conversationActions.setConversationMuted",
        present({ ...target, muted, mutedUntil: typeof o.mutedUntil === "string" ? o.mutedUntil : undefined }),
      );
      touch(reply, "metadata");
      return reply;
    },
    "Conversations.markUnread": async ([key]) => {
      const target = typeof key === "string" ? keyTarget(key) : listTarget(key);
      if (target === null) return { changed: 0, conversationIds: [] };
      const reply = await call("conversations.markUnread", target);
      if (count(reply, "changed") > 0) touch(reply, "metadata");
      return reply;
    },
    "ConversationActions.batchDeleteConversations": async ([targets]) => {
      const list = targetsOf(targets);
      if (list.length === 0) return { deletedCount: 0, conversationIds: [], paths: [], pathsTotal: 0 };
      const reply = await call("conversationActions.batchDeleteConversations", { targets: list });
      touch(reply, "link");
      return reply;
    },
    "ConversationActions.batchMarkRead": async ([targets]) => {
      const list = targetsOf(targets);
      if (list.length === 0) return { changed: 0, conversationIds: [] };
      const reply = await call("conversationActions.batchMarkRead", { targets: list });
      if (count(reply, "changed") > 0) touch(reply, "metadata");
      return reply;
    },
    "ConversationActions.batchSetPinned": async ([targets, pinned]) => {
      const list = targetsOf(targets);
      if (list.length === 0) return { updatedCount: 0, conversationIds: [], isPinned: pinned === true, pinnedAt: null };
      const reply = await call("conversationActions.batchSetPinned", { targets: list, pinned: pinned === true });
      touch(reply, "metadata");
      return reply;
    },
    "ConversationActions.sharedMedia": ([req]) => {
      const o = asObject(req);
      const kind = o.kind === "file" || o.kind === "link" ? o.kind : "media";
      const limit = typeof o.limit === "number" && o.limit > 0 ? Math.min(Math.floor(o.limit), 200) : 60;
      const offset = typeof o.offset === "number" && o.offset > 0 ? Math.floor(o.offset) : 0;
      const ids = Array.isArray(o.conversationIds) ? o.conversationIds.filter((id) => positive(id) !== undefined) : undefined;
      return call("conversationActions.sharedMedia", present({ conversationId: positive(o.conversationId), conversationIds: ids, kind, limit, offset }));
    },
  };
}
