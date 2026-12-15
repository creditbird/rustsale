# Conversations core module (`rul-core/src/conversations.rls`) — RS-V4 #133 part B

Status: **implemented** (pure, `cap NONE`). The database side of #133 (timeline / inbox queries,
message upsert, delta sequence, `rustsale_conv_filter`) is part A and is not in this module.

The module ports the pure conversation logic of `crates/rustsale-core` to Rul v1.2:

| Area | Original (`rustsale-core`) | Here |
|---|---|---|
| VN phone digits, VN mobile check | `commands::normalize_phone_digits`, `is_vn_mobile` | `op: "phone_digits"` |
| E.164 | `conversation::whatsapp::phone::normalize_e164` | `op: "e164"` |
| WhatsApp JID / LID helpers | `whatsapp::phone::{is_direct_jid, is_group_jid, is_lid_jid, jid_to_phone, extract_lid_user, phone_to_direct_jid}` | `op: "jid"` |
| Zalo lead target | `commands::is_valid_zalo_lead_target` | `op: "zalo_target"` |
| MIME fallback, reaction emoji | `ConversationAttachment::resolve_mime_type`, `normalize_reaction_emoji` | `op: "mime_reaction"` |
| Channel parse | `Channel::from_str` | `op: "channel_parse"` |
| Channel-set filter | `.filter(\|c\| channels.contains(..))` on loaded rows | `op: "channel_filter"` |
| WhatsApp timestamp | `WhatsAppNormalizer::normalize_iso_timestamp` | `op: "wa_timestamp"` |
| WhatsApp lead by phone | `WhatsAppNormalizer::resolve_lead_by_phone` | `op: "resolve_lead"` (leads supplied by the caller) |
| Messenger timestamp + attachment type | `FacebookMessengerNormalizer::{normalize_iso_timestamp, detect_attachment_type}` | `op: "fb_timestamp_attachments"` |
| Messenger customer | `FacebookMessengerNormalizer::{find_customer_participant, find_customer_from_messages}` | `op: "fb_customer"` |
| Zalo normalizer | `ZaloNormalizer::normalize` | `channel: "zalo"` |
| WhatsApp normalizer | `WhatsAppNormalizer::normalize` | `channel: "whatsapp"` |
| Messenger batch normalizer | `FacebookMessengerNormalizer::ingest_conversations_batch` (pure part) | `channel: "messenger"` |

## Build and layout

```
rul-core/src/conversations.rls      generated, committed (cap NONE, links with stdlib json_tape)
rul-core/conversations/             crate rustsale-rul-conversations
  src/ir.rs                         structured builder that renders .rls text
  src/gen.rs                        regions + imported json_tape functions
  src/rt.rs                         runtime: output writer, strings, Unicode trim, numbers, RFC 3339, phones
  src/ops.rs                        the two exports and every operation
  src/plugin.rs                     link (json_tape + module) + export signature check + AOT + dlopen;
                                    typed `util` / `normalize` calls (used by the tests)
  src/bin/gen-conversations.rs      writes rul-core/src/conversations.rls
  tests/parity_fixtures.rs          golden fixtures of #139 (25/25)
  tests/behaviour.rs                channel filter, error codes, Zalo / Messenger edge cases
  tests/wrong_types.rs              wrong-typed / null / missing members -> -100, per channel
  tests/rls_sync.rs                 committed .rls == generator output; module is cap NONE and links
```

Regenerate after changing the generator: `cargo run -p rustsale-rul-conversations --bin gen-conversations`.

Merge conflict in a generated `.rls` (`conversations.rls`, `db.rls`, `rustsale_worker.rls`)? Rebase, take either side of the `.rls`, push, then `gh workflow run rls-regen.yml --ref v4/main -f branch=<branch>`: it runs the three generators, commits the result to the branch and starts the gates by hand (see `.github/workflows/rls-regen.yml`; it refuses `v4/main` and `master`).
CLI build (same result as the tests):

```
rul link --shared <stdlib>/json_tape.rls rul-core/src/conversations.rls -o conv.rl   # Cap=0x0, 123 funcs
rul build --shared conv.rl -o libconv.so --header conv.h                              # 2 exports
```

### Why `json_tape` and not `string.rls`

`stdlib/string.rls` imports the regions `std.io.in` / `std.io.out` (its span routines run under a
`RegionLease` on `std.io.in`). No `cap NONE` module exports them, so linking it into this library
fails with `RUL-E074: Module imports region std.io.in, but no linked module exports it`; only the
IO runtime (`cap STDIO`) provides them. The exports here read the caller's `buf_ro` and write
`buf_mut`, so string handling (Unicode `trim`, ASCII lower-case, digit filters, UTF-8-safe
slicing) lives in `rt.rs` and works on `json_tape`'s `json.out` region.

## ABI

Both exports follow the RLFX v1 C-ABI (`params=buf_ro(0),buf_mut(1) ret=i64`):

```c
rul_abi_result_t rustsale_conv_util(const rul_slice_t *req, rul_slice_mut_t *out);
rul_abi_result_t rustsale_conv_normalize(const rul_slice_t *raw, rul_slice_mut_t *out);
```

`status == 0` and `bits >= 0`: `bits` bytes of UTF-8 JSON were written to `out`. `status == 0` and
`bits < 0`: an error code, and `out` holds no document (the bytes written before the error are
zeroed). `status != 0`: ABI slice validation (`-1..-4`) or a trap (`70..76`).

| Code | Name | When |
|---|---|---|
| -100 | `RUSTSALE_E_INVALID_REQUEST` | not JSON, root not an object, input above 512 KiB, missing / wrong-typed required member, Messenger batch above the limits |
| -102 | `RUSTSALE_E_OUT_TOO_SMALL` | result larger than `out` (max `RUSTSALE_BUF_MAX` = 1,000,000 bytes) |
| -104 | `RUSTSALE_E_UNSUPPORTED` | unknown `op` / `channel`, or the request needs more than 4 MiB of `json.out` scratch |

Relation to the Phase 1 reserved contract of #137 (`docs/v4/rul-core-abi.md`, `rustsale_core.h`):
`rustsale_conv_normalize` is implemented here (one raw channel event, or one Messenger batch, to
unified messages). `rustsale_conv_util` is new: the pure helpers above plus the in-memory
channel-set filter. `rustsale_conv_filter` (filter → timeline page) reads the database and stays
reserved for part A. #135 links this module into `librustsale_core` (`scripts/v4/build-rul-core.sh`), so both exports
are in the implemented block of `rustsale_core.h` and reachable from TSX as `RulCore.convUtil` / `RulCore.convNormalize`
(`native/RulConv.test.tsx`). Host rule for the output buffer: see `rul-core-abi.md` ("Out buffers and `OUT_TOO_SMALL`").

Every request is a JSON object. `nowMs` (optional, Unix milliseconds) is the host clock used by
every "fall back to now" rule, so the module needs no clock capability. Without it "now" is
`1970-01-01T00:00:00.000Z`.

### `rustsale_conv_util`: `{"op": <name>, "nowMs"?, "input": {...}}`

| `op` | `input` | Output |
|---|---|---|
| `phone_digits` | `{phones: [str]}` | `{results: [{raw, normalizedDigits, isVnMobile}]}` |
| `e164` | `{cases: [{raw, defaultCountry}]}` | `{results: [{raw, defaultCountry, e164 \| null}]}` |
| `jid` | `{jids: [str], phoneToDirectJidInput: str}` | `{results: [{jid, isDirect, isGroup, isLid, jidToPhone, lidUser}], phoneToDirectJid}` |
| `zalo_target` | `{pairs: [{phone, zaloUid}]}` | `{results: [{phone, zaloUid, isValid}]}` |
| `mime_reaction` | `{mimeInputs: [{mediaType, rawMime}], reactionInputs: [str]}` | `{mimeResults: [{.., resolvedMime}], reactionResults: [{raw, canonicalEmoji}]}` |
| `channel_parse` | `{channels: [str]}` | `{results: [{input, ok, canonical}]}` / `{input, ok: false, error}` |
| `channel_filter` | `{channels: [str], items: [{channel, ..}]}` | `{ok: true, items: [..], count}` or `{ok: false, error: "unknown channel: X"}` |
| `wa_timestamp` | `{deterministic: [str], fallbacks: [str \| null]}` | `{deterministic: [{input, normalized}], fallbacks: [{input, normalized}]}` |
| `resolve_lead` | `{queries: [str]}` + root `leads: [{id, phone}]` | `{results: [{query, resolvedLeadId \| null}]}` |
| `fb_timestamp_attachments` | `{timestamps: [str], attachments: [..]}` | `{timestamps: [{input, normalized}], emptyTimestamp, attachments: [{id, detectedType, mimeType}]}` |
| `fb_customer` | `{pageId, participantsValid, participantsPageOnly, messagesFallback}` | `{foundFromParticipants, foundPageOnly, foundFromMessages, foundEmptyMessages}` |

`channel_filter`: channels are `zalo`, `whatsapp`, `messenger`, `email` (exact, lower case, as
`Channel::from_str`). One unknown name rejects the request; an empty set selects nothing (as the
original). Items without a known `channel` are dropped; kept items are copied byte-for-byte.

### `rustsale_conv_normalize`: `{"channel": ..., "nowMs"?, ...}`

* `zalo`: `{providerAccountKey, accountDisplayName?, selfUid, threadType: 0|1, data: TMessage}`
  → one unified message (`channel, providerAccountKey, accountDisplayName, senderIsParticipant,
  direction, status, externalThreadId, conversationKind, providerMessageId,
  providerClientMessageId, providerTimestamp, ingestedAt, conversationTitle, participant, content,
  contentType, textContent, attachments, reply, mentions`). `content` may be a string, an object
  or a string holding JSON (stickers, links, photos); quote → `reply`; mentions from `data.mentions`
  (groups) or `propertyExt.ext`.
* `whatsapp`: `{providerAccountKey, accountDisplayName?, message: {...}}` → one unified message,
  same shape plus `rawPayload` (the `message` node) and `reply.rawQuote`.
* `messenger`: `{pageId, threads: [Graph thread], knownMessages: [[threadId, messageId]]}` →
  `{channel, threads: [{externalThreadId, conversationKind, title, customer, lastMessageAt,
  messages: [{providerMessageId, isNew, direction, senderIsCustomer, status, contentType,
  textContent, providerTimestamp, attachments, rawPayload}]}], skippedThreads,
  conversationsSynced, messagesInserted, newMessagesCount, ingestedAt}`.
  `isNew` is false for ids in `knownMessages` (rows already stored, supplied by part A) and for
  repeats inside the same thread. The caller stores the batch, assigns delta sequences and emits
  the delta events.

## Bounded execution

All 73 loops carry a `proof=` bound (`LOOP_MAX` = 1,000,000 or a constant); there is no
recursion. Inputs are capped before any loop runs: request ≤ 512 KiB (`json::parse` limit),
output ≤ 1,000,000 bytes, `json.out` scratch ≤ 4 MiB, Messenger ≤ 1,000 messages per batch (all threads)
and ≤ 1,000 `knownMessages` pairs (the de-duplication is quadratic; QA measured the worst case at
the limit at about 80 ms). `rul check --module` reports `Cost=unbounded(CAP_DIVERGE)` for any module with
loops in that mode, the same as `ai_rules.rls` (#134); the linked shared library is `Cap=0x0`.

## Parity

`tests/parity_fixtures.rs` runs the golden fixtures of #139: `message_norm_01..22` and
`channel_filter_01..03` — **25/25 pass**. `channel_filter_04..22` exercise the database queries
(part A).

Values a `cap NONE` module cannot produce are passed in or projected, the same way the fixture
generator projected the original:

* "now": `ingestedAt` and the fallback timestamps are checked for being valid UTC RFC 3339, not
  for a value (fixtures 05–14, 15, 17, 19).
* `rawPayload`, attachment `metadataJson` and `reply.rawQuote` are serde dumps of provider
  structs and are not part of the fixtures.
* Fixture 16 passes the leads the generator inserted; fixture 19 passes `knownMessages: []` (fresh
  database) and projects the batch into the delta events the original wrote.
* The Zalo fixtures carry a reduced input; the harness rebuilds the generator's full `TMessage`.
* Fixture 21 is one query list run through four util ops (`phone_digits`, `e164` with default
  country 84, `jid`, `resolve_lead` with the seeded leads) and assembled per query; fixture 22 is
  three attachment-only messages, each normalized on its own.

## Differences from the original

| Topic | Original | Here |
|---|---|---|
| Lower-casing (MIME, channel compare) | Unicode | ASCII only (all inputs in scope are ASCII) |
| Clock | `Utc::now()` | `nowMs` from the host |
| RFC 3339 parsing | chrono | years 0000–9999, no leap second, strict `%z` layouts |
| Integers | `u64` | values that fit `i64` |
| `TMessage` / `TQuote` | strict serde | the members the module reads are checked (see below); `mentions`, `propertyExt` and `quote` members are read leniently (missing → `""` / 0) |
| Zalo `rawPayload` | serialized `TMessage` | not emitted (the caller keeps the raw event) |
| Messenger `rawPayload` | re-serialized struct | the original JSON node, passed through |
| Messenger `skippedThreads` | list | count |
| Messenger batch | unlimited | ≤ 1,000 messages per batch, ≤ 1,000 known pairs (-100 above) |
| Lead lookup, known messages | SQL | supplied by the caller |

## Type checks (-100)

Each normalizer checks the request against the reference serde types before producing output and
fails the whole request with -100 (like `serde_json::from_value` failing) when a member is present
with the wrong JSON type, is `null` where the reference type is not an `Option`, or a required
member is missing. `Option` members accept absent and `null`.

| Request | Required | Optional (type checked when present) |
|---|---|---|
| all `normalize` | `providerAccountKey` str (Zalo, WhatsApp) | `accountDisplayName` str |
| Zalo | `data.msgId, cliMsgId, msgType, uidFrom, idTo, dName, ts` str | `selfUid` str, `threadType` num, `data.quote` object |
| WhatsApp | `message.id, chat_jid` str, `is_from_me` bool; attachment `media_type`; quote `stanza_id, participant_jid` | `sender_jid, sender_name, text, timestamp` str, `attachments` array of objects, `mentions` array of str, attachment strings / `size_bytes, width, height` num, quote `text, media_type, timestamp` |
| Messenger | thread `id, updated_time`; message `id, created_time`; participant `id` (all str) | `participants, messages, to, attachments` containers (object, `data` array), `from` object, `message, name, email` str, attachment `id, mime_type, name, file_url` str, `size` num, `image_data` / `video_data` members, `knownMessages` array |
| util `phone_digits` / `jid` / `resolve_lead` | each list element str | `phoneToDirectJidInput` str |
