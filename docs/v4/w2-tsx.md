# RS-V4 #173 — W2-tsx: conversation screens on worker ops

Status: draft. Plan: `phase2-tsx-migration-plan.md` §2 W2. Same pattern as W1 (`crmWorker.ts` / `workerWire.ts`, #171).

## What moved

`app/stores/convWorker.ts` answers eight commands with the batch A ops of W2-rul (#172, `rul-core-db.md` §9), in the
legacy argument and answer shapes, so the four W2 screens do not change their calls (they go through `coreBridge.ts`):

| Command | Worker op | Used by |
|---|---|---|
| `ConversationActions.linkIdentity` / `unlinkIdentity` / `unlinkLead` / `relinkLead` | `conversationActions.*` | `LeadLinkDialogs.tsx` |
| `ConversationActions.pinMessage` / `unpinMessage` / `pinnedMessages` | `conversationActions.*` | `ConversationScreen.tsx` |
| `Conversations.directChatAccounts` | `conversations.directChatAccounts` | `NewChatDialog.tsx` |

`workerWire.ts` probes four groups at start (accounts, inbox, pins, links) with ops that change nothing: the link probe
asks for `identity 0`, which fails its existence check before any write. Only the `APP_ERROR` whose message is exactly
`identity 0 not found` counts as "the op exists"; every other error (`-104 unsupported op`, `database is locked`,
`no such table`, a dead worker) sends the group back to the native core and is written in the connect notes. A group is routed only when its
probe passes, so a binary with only some ops still serves those.

## Still on the native core (no worker op yet — batch B of #172)

`Conversations.markRead`, `Conversations.timeline`, `ConversationActions.contactTimeline`,
`ConversationActions.identityTimeline`, `ConversationActions.deleteConversation` (`DeleteConversationModal.tsx` is
fully on native until `deleteConversation` lands). The list is `CONV_NATIVE_FALLBACK` in `convWorker.ts`; when an op
lands, add its handler, key and probe, and move the entry out of that list.

## Inbox (#173 PR 3)

`Conversations.inboxPage(query, cursor, limit)` is on the worker when its probe (`conversations.inboxPage` with
`limit: 1`) answers. The worker op hands out the raw v3 inbox rows a slice at a time; `convWorker.ts` reads them all
(slices of 250, a `-102` slice halved) and `inboxPage.ts` filters, sorts and pages them like v3 `page_inbox`. The
screen keeps its call and its `{ items, total, nextCursor }` answer. Details and differences: `rul-core-db.md` §12.

## Events (decision: the TSX host emits)

v3 publishes `conversation-invalidated` (reason `link`) from the service layer. The worker has no event bus, so the
link writers return the conversation id and `convWorker.ts` emits the event after the worker answered
(`coreEvents.ts`, `emitConversationLinked`): same name and camelCase payload as v3 (`conversationId`, `leadId`,
`channel: "zalo"`, `reason: "link"`, `messageId: null`). `relinkLead` emits for the source lead and, when it
differs, for the target lead. When the id is 0 (no conversation touched) nothing is emitted, except for `linkIdentity`: v3
`link_identity` publishes unconditionally, so the event is emitted with `conversationId: 0` too (the screen only reloads the
inbox for it). Nothing is emitted when the call failed or answered something other than a non-negative integer. `ConversationScreen.tsx`
listens to `Host.onEvent` and to `onLocalEvent` with one handler.

Limit: the event reaches TSX listeners only. A Rust-side subscriber of the native publisher would not see a link
change made through the worker (none is known in `native/`; to confirm in QA).

## Performance notes

No new awaits in render paths: the screens still call these commands from event handlers or `load()` as before, and
pins load in the existing `loadPins` (not awaited by the timeline). A worker call that hangs keeps the existing
30 s behaviour (N1 of #240); nothing here adds a wait.
