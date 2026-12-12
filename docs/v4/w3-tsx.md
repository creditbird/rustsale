# RS-V4 #175 — W3-tsx slice 1: quick reply templates on worker ops

Status: draft. The ops come from W3-rul (#174, PR #257); this slice only adds the TSX side.

## What moved

Five commands, answered by `app/stores/quickWorker.ts` when the worker has the ops:

| Command | Worker op | Answer (as v3) |
|---|---|---|
| `ConversationActions.quickTemplates` | `conversationActions.quickTemplates` | array of templates |
| `ConversationActions.createQuickTemplate` | `…createQuickTemplate` | the template |
| `ConversationActions.updateQuickTemplate` | `…updateQuickTemplate` | the template |
| `ConversationActions.deleteQuickTemplate` | `…deleteQuickTemplate` | `null` (worker: `true`) |
| `ConversationActions.markQuickTemplateUsed` | `…markQuickTemplateUsed` | `null` (worker: `true`) |

`ConversationScreen.tsx` and `QuickTemplatesPanel.tsx` do not change. Error texts are the v3 ones the worker already returns
(`Template not found`, `Shortcut already in use by another template`, ...).

## Argument mapping

- `bodyText` falls back to the `content` alias; a `null` `category` or `isActive` is sent as absent.
- Unknown members are dropped (the worker rejects wrong types with `-100`).

## Paging

The list reply is capped at 1 MB (`WORKER_PROTOCOL.md` §1) and 500 active templates of 4,000 characters are about 2 MB. With no
`limit`/`offset` the handler reads pages of `QUICK_PAGE` (100) rows until a short page (at most 100 pages) and joins them. A
caller that passes `limit` or `offset` gets exactly that one page.

## `searchQuery` is refused

v3 accepts `searchQuery` on the list command, but no screen sends it (the pickers rank in TSX with `rankQuickTemplates`) and the
worker has no search op. A non-blank `searchQuery` throws instead of being dropped silently; a blank one is ignored.

## Routing and the probe

`workerWire.ts` probes `conversationActions.quickTemplates` with `{limit: 1}` (a read, it changes nothing). Only a normal reply
routes the five keys to the worker; `-104` (a binary built before #257) or any other failure leaves them on the native core with the
note "Quick templates left on the native core". The group is independent of the W2 groups, so merge order with #257 does not matter.
`quickTemplates` must stay in `READ_OPS` (`app/worker/pool.ts`) and in `WORKER_PROTOCOL.md` §3; the four writers use the writer lane.
