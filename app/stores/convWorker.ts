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
 * Not here (still native until batch B of #172 lands, see `docs/v4/phase2-tsx-migration-plan.md` §2 W2):
 * `Conversations.inboxPage|markRead|timeline`, `ConversationActions.contactTimeline|identityTimeline|deleteConversation`.
 */
import type { CrmHandler, CrmWorker } from "./crmWorker";
import { emitConversationLinked } from "./coreEvents";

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

/**
 * Commands of W2 that have no worker op yet (batch B of #172). They stay on the native core; when an op lands, add
 * its handler and key here, and its probe in `workerWire.ts`.
 */
export const CONV_NATIVE_FALLBACK: readonly string[] = [
  "Conversations.inboxPage",
  "Conversations.markRead",
  "Conversations.timeline",
  "ConversationActions.contactTimeline",
  "ConversationActions.identityTimeline",
  "ConversationActions.deleteConversation",
];

export function convHandlers(
  worker: CrmWorker,
  linked: LinkedEmitter = emitConversationLinked,
): Readonly<Record<string, CrmHandler>> {
  const call = (op: string, args?: Record<string, unknown>) => worker.call(op, args === undefined ? undefined : compact(args));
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

    "Conversations.directChatAccounts": () => call("conversations.directChatAccounts"),
  };
}

/** The keys this file answers; a probe in `workerWire.ts` decides which of them are routed. */
export const W2_KEYS: readonly string[] = Object.keys(convHandlers({ call: () => Promise.resolve(null) })).sort();
