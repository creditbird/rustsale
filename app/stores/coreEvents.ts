/**
 * RS-V4 P2 W2-tsx (#173): the events the TSX host emits itself, next to the core's own.
 *
 * The native core publishes `conversation-invalidated` from its service layer and `Host.onEvent` delivers it. The
 * worker has no event bus (`docs/v4/rul-core-db.md` §7: its link writers return the conversation id), so after a
 * worker op the host emits the same event here. A screen subscribes to both sources with the same handler,
 * so a screen cannot tell which core did the write.
 *
 * Pure TSX on purpose (no native import): `workerWire.ts` and its tests reach this file and must stay buildable
 * without a Rust core. A screen listens with `Host.onEvent` AND `onLocalEvent` and stops both.
 */
export type CoreEventListener = (name: string, payload: unknown) => void;

const local = new Set<CoreEventListener>();

/** Tells every `onLocalEvent` listener of this process about an event (the native core's own events are not sent twice). */
export function emitCoreEvent(name: string, payload: unknown): void {
  for (const listener of [...local]) {
    try {
      listener(name, payload);
    } catch {
      // One listener's failure must not hide the event from the others.
    }
  }
}

/** Listens to the events the host emits itself; the returned function stops listening. Pair it with `Host.onEvent`. */
export function onLocalEvent(listener: CoreEventListener): () => void {
  local.add(listener);
  return () => {
    local.delete(listener);
  };
}

/**
 * The event v3 publishes after a link change (`ConversationService::{link_identity, unlink_identity, unlink_lead,
 * relink_lead}`): same name, same camelCase payload, reason `link`, channel `zalo` (v3 always names `zalo` here).
 */
export function emitConversationLinked(conversationId: number, leadId: number | null): void {
  emitCoreEvent("conversation-invalidated", { conversationId, leadId, channel: "zalo", reason: "link", messageId: null });
}
