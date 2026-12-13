/**
 * RS-V4 P2 W3-tsx (#175), slice 2: group members and managed accounts on worker ops.
 *
 * The screens call `ConversationNetwork.groupMembers|whatsappAccounts` and `Zalo.accounts` through `coreBridge.ts`.
 * This file answers them with the three read ops of W3-rul slice 2 (#174, `docs/v4/rul-core-db.md` §14), with the
 * same pattern as `convWorker.ts`: the legacy positional arguments and answers, and a `CrmWorker` injected, so it
 * tests without a core or a worker. The answers keep the v3 key names (snake_case members and WhatsApp accounts,
 * camelCase Zalo accounts), so no screen changes.
 *
 * Not here: everything that needs a live client (send, forward, deep scan, sync, reconnect, QR login, verify, delete)
 * stays on the native core until the engine sidecar (#182) takes it.
 */
import type { CrmHandler, CrmWorker } from "./crmWorker";

/** Group members of one conversation, WhatsApp accounts that are connected, managed Zalo accounts. */
export const NETWORK_KEYS: readonly string[] = [
  "ConversationNetwork.groupMembers",
  "ConversationNetwork.whatsappAccounts",
  "Zalo.accounts",
];

export function networkHandlers(worker: CrmWorker): Readonly<Record<string, CrmHandler>> {
  return {
    // v3 `get_group_members(conversationId)`: one positional id. The worker answers `[]` for a conversation without
    // members or one that does not exist, and `-100` for a negative id (an error the screen already shows).
    "ConversationNetwork.groupMembers": ([conversationId]) => worker.call("conversationNetwork.groupMembers", { conversationId }),
    "ConversationNetwork.whatsappAccounts": () => worker.call("conversationNetwork.whatsappAccounts"),
    "Zalo.accounts": () => worker.call("zalo.accounts"),
  };
}
