# Engine outbox ops and the shared core host (RS-V4 #174 slice 3)

Slice 3 of W3 (`docs/v4/w3-tsx.md`) puts the last five conversation functions of `phase2-tsx-migration-plan.md` into
the engine sidecar. They need a live `ConversationState`, so this slice also adds `core_host`, the one place where
the engine starts the conversation core.

## Ops

All five are `Effect` ops in `crates/rustsale-engine/src/outbox_ops/`.

| Op | Lane | Core call | Args | Reply |
|---|---|---|---|---|
| `conversationActions.sendMessage` | Fast | `check_send_target`, then `send_conversation_message` | `{conversationId, channelAccountId, text, replyToMessageId?}` | `ConversationMessage` |
| `conversationActions.sendBatch` | Slow | `send_conversation_batch` (promotes staged files) | `{conversationId, clientBatchId, replyToMessageId?, parts[], messageTag?}` | batch result |
| `conversationNetwork.startDirect` | Slow | `start_direct_conversation` | `{channelAccountId, phoneOrExternalId, displayName?, initialMessage}` | `ConversationMessage` |
| `conversationNetwork.forwardMessage` | Slow | `forward_conversation_message` | `{clientOperationId, sourceMessageId, targetConversationIds[]}` | operation with per-target results |
| `conversationNetwork.importGroupMembers` | Slow | `batch_import_group_members_to_leads` | **snake_case**: `{conversation_id, members[{identity_id, external_id, display_name, avatar_url, phone}], category_ids, new_category_name, group_title, skip_existing}` | `{imported_count, updated_count, skipped_count, assigned_category_ids}` |

The shapes are those of `native/src/conversation_actions.rs` and `conversation_network.rs`. The first four are
`camelCase`; `importGroupMembers` is `snake_case` because the core struct has no rename and `GroupMembersModal.tsx`
sends it that way.

Lanes: `sendMessage` is a single insert plus a wake-up, so it stays `Fast`. `sendBatch` copies staged attachments
from the spool, and the other three can scan or write many rows, so they run `Slow` and never delay `ping`.

Also in this module, as a `Read` / `Fast` op: `conversationActions.messageReactions` `{messageIds[]}` (at most 500) answers
`{"<messageId>": ConversationReactionGroup[]}` read from `message_reactions`; a message with no live reaction is left out.
The Rul timeline ops do not read reactions, so `convWorker.ts` calls it after each timeline page and sets `reactions` on
the messages (RS #335 A5-1).

A transient SQLite lock (`database is locked`, `database table is locked`, `SQLITE_BUSY`) is answered as `-108` (busy)
by `from_core_text` and `from_command_error`, so the app shows **Thử lại** instead of a refused request (A5-6).

`conversationNetwork.stageAttachmentPaths` (`media_spool`) takes an optional `fileNames[]` (one per path): the name the
person picked. It is cut to its last path segment, stripped of control and bidi characters and Windows device names,
and used only when its extension equals the source's; otherwise the spool name stays (A5-2).

Row ids must be in `0..=2^53` (the native `id64` bound). Category ids must be in `0..=i32::MAX`.

## Errors

`{"code":N,"message":"..."}`. `ConversationErrorCode` of the core is `-300 - its position in the enum`
(`outbox_ops/errors.rs`, an exhaustive `match`: a new core code does not compile until it has a number and a row here).

| Code | Core code | | Code | Core code |
|---|---|---|---|---|
| -300 | capability_denied | | -314 | provider_failure |
| -301 | account_disconnected | | -315 | reaction_not_supported |
| -302 | stage_expired | | -316 | reaction_removal_not_verified |
| -303 | stage_already_claimed | | -317 | reaction_delivery_unknown |
| -304 | file_too_large | | -318 | forward_not_supported |
| -305 | unsupported_media | | -319 | forward_source_missing_provider_ids |
| -306 | quote_not_ready | | -320 | forward_target_account_mismatch |
| -307 | provider_auth | | -321 | forward_target_limit_exceeded |
| -308 | provider_rate_limited | | -322 | forward_delivery_unknown |
| -309 | delivery_unknown | | -323 | template_limit_exceeded |
| -310 | recall_not_allowed | | -324 | template_shortcut_conflict |
| -311 | invalid_request | | -325 | invalid_mention_range |
| -312 | not_found | | -326 | mention_participant_not_found |
| -313 | media_metadata_unavailable | | -327 | mention_direct_conversation_unsupported |

Generic codes of the engine: `-100` bad arguments or an id out of range (the serde text is not returned, it can quote
the value), `-109` internal (database error, encode failure, core not running). Details of `-109` go to stderr only.

Failures of the core that carry only a `String` are sorted by their text into `-312` (not found), `-311` (invalid),
`-301` (disconnected); any other text stays a plain `Domain` error, like the native `CoreApiError::from(String)`.
A schema fault (`no such table/column/index`) is always `-109 "database error"`.

`sendMessage` calls `check_send_target` first, so a missing conversation or account is `-312`, an account of another
conversation `-311`, and an account whose status is `disconnected` or `invalid` is `-301`. Nothing is queued then.

## One core per process (`core_host`)

`outbox_ops`, `zalo_ops` and `whatsapp_ops` must share one `ConversationState`. Two instances would run two sets of
channel supervisors, and `notify_outbox` would wake the one that does not deliver the row (split brain).

- `core_host::CoreHost::new(data_dir)` checks the data dir; `provider()` returns
  `CoreProvider = Arc<dyn Fn() -> Result<(AppHandle, tokio::runtime::Handle), String> + Send + Sync>`.
- Every module registers with the same provider: `outbox_ops::register(&mut registry, host.provider())`.
- The core starts on the first provider call (one `tokio` runtime with 4 workers named `rustsale-core`, one
  `Core::start`). A failed start is not cached. The handler enters the runtime handle before it calls the core, because
  core code may `tokio::spawn`.
- Rules ported from `native/src/runtime.rs`: the data dir must not be `com.rustsale.crm*` (only `com.rustsale.crm.v4`
  passes) and must not contain `..`; `RUSTSALE_ZALO_WEBHOOK_URL` must be unset; the local HTTP API stays off.
- Core events go out through the engine event channel after `host.attach_events(ctx.events.clone())` in `on_start`;
  events before that are dropped. Event names are already kebab-case; payloads are single-line JSON.
- SQLite: the core opens every connection with WAL and `busy_timeout` of 5 s, so the engine and `rustsale-rul-worker`
  can write to `rustsale.db` together. The core's `rustsale.instance.lock` is separate from `engine.lock`.
- Shutdown: `main.rs` calls `core_host.shutdown()` after `serve_with_on_start` returns (stdin EOF), next to
  `license_service.shutdown()`. It drops the core, then stops the runtime with a 5 s grace.

`main.rs` wiring (Toa Engine assembles the final file; these lines conflict textually with the other slices):

```rust
let core_host = CoreHost::new(args.data_dir.clone())?;
outbox_ops::register(&mut registry, core_host.provider())?;
// on_start: core_host.attach_events(ctx.events.clone());
// after serve: core_host.shutdown();
```

## Not exposed: `stageAttachment` and `discardStagedAttachment`

They do not need to share `ConversationState`: `ConversationAttachmentStager` holds no memory, only the spool root and
the repository, so any core instance reads the same staged rows. They stay out of this slice because `stage_paths` reads
arbitrary host paths: as an op it would let any caller copy any file the engine can read into the spool. They need a
design for allowed roots (or file bytes from the app) first.

## Tests

`outbox_ops/tests.rs` runs on a temp SQLite file created with `init_db`, with a hand-built `ConversationState` behind
a provider (no background workers): registration and lanes, duplicate names register nothing, argument and id checks,
not found / disconnected / mismatch / empty text, batch tag and part ids, import with `snake_case`, the error tables,
and `core_host` (legacy folders, webhook guard, one start, clean shutdown).
