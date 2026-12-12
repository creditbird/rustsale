# RS-V4 #173 — W2-tsx: conversation screens on worker ops

Status: draft. Plan: `phase2-tsx-migration-plan.md` §2 W2. Same pattern as W1 (`crmWorker.ts` / `workerWire.ts`, #171).

## What moved

`app/stores/convWorker.ts` answers eight commands with the batch A ops of W2-rul (#172, `rul-core-db.md` §7), in the
legacy argument and answer shapes, so the four W2 screens do not change their calls (they go through `coreBridge.ts`):

| Command | Worker op | Used by |
|---|---|---|
| `ConversationActions.linkIdentity` / `unlinkIdentity` / `unlinkLead` / `relinkLead` | `conversationActions.*` | `LeadLinkDialogs.tsx` |
| `ConversationActions.pinMessage` / `unpinMessage` / `pinnedMessages` | `conversationActions.*` | `ConversationScreen.tsx` |
| `Conversations.directChatAccounts` | `conversations.directChatAccounts` | `NewChatDialog.tsx` |

`workerWire.ts` probes three groups at start (accounts, pins, links) with ops that change nothing: the link probe
asks for `identity 0`, which fails its existence check (`APP_ERROR`) before any write, and that error counts as
"the op exists"; `-104 unsupported op` sends the group back to the native core. A group is routed only when its
probe passes, so a binary with only some ops still serves those.

## Still on the native core (no worker op yet — batch B of #172)

`Conversations.inboxPage`, `Conversations.markRead`, `Conversations.timeline`, `ConversationActions.contactTimeline`,
`ConversationActions.identityTimeline`, `ConversationActions.deleteConversation` (`DeleteConversationModal.tsx` is
fully on native until `deleteConversation` lands). The list is `CONV_NATIVE_FALLBACK` in `convWorker.ts`; when an op
lands, add its handler, key and probe, and move the entry out of that list.

## Events (decision: the TSX host emits)

v3 publishes `conversation-invalidated` (reason `link`) from the service layer. The worker has no event bus, so the
link writers return the conversation id and `convWorker.ts` emits the event after the worker answered
(`coreEvents.ts`, `emitConversationLinked`): same name and camelCase payload as v3 (`conversationId`, `leadId`,
`channel: "zalo"`, `reason: "link"`, `messageId: null`). `relinkLead` emits for the source lead and, when it
differs, for the target lead. Nothing is emitted when the id is 0 or the call failed. `ConversationScreen.tsx`
listens to `Host.onEvent` and to `onLocalEvent` with one handler.

Limit: the event reaches TSX listeners only. A Rust-side subscriber of the native publisher would not see a link
change made through the worker (none is known in `native/`; to confirm in QA).

## Performance notes

No new awaits in render paths: the screens still call these commands from event handlers or `load()` as before, and
pins load in the existing `loadPins` (not awaited by the timeline). A worker call that hangs keeps the existing
30 s behaviour (N1 of #240); nothing here adds a wait.
