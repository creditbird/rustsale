# Conversations Normalizer & Helpers (Pure Rul)

Status: **implemented** inside [`rul-core/src/rustsale_worker.rul`](../../rul-core/src/rustsale_worker.rul) (Compact `.rul`, `0` Rust).

*(Historical note: the initial Phase 1 generator crate `rul-core/conversations/` and standalone `.rls` library were retired once all domain logic consolidated into hand-maintained Compact `.rul` inside `rustsale-rul-worker`.)*

---

## 1. Supported Operations

The conversation normalizer and utility routines run inside `rustsale-rul-worker` (`conv.normalize`, `conv.apply`, and pure phone/JID/channel helpers over NDJSON per [`WORKER_PROTOCOL.md`](WORKER_PROTOCOL.md)):

| Area | Operation / Behavior |
|---|---|
| Phone & E.164 | Vietnamese mobile check (`normalize_phone_digits`, `is_vn_mobile`), E.164 normalization |
| WhatsApp JID / LID helpers | Direct/group/LID JID classification (`@s.whatsapp.net`, `@g.us`, `@lid`), JID <-> phone extraction |
| Zalo target validation | Validates phone or Zalo UID targets for outbound/direct messaging |
| MIME fallback & reactions | Canonicalizes attachment MIME types and reaction emojis across all 4 channels |
| Channel parsing & filtering | Exact lowercase channel set: `zalo`, `whatsapp`, `messenger`, `email` |
| Zalo normalizer (`channel: "zalo"`) | Normalizes `zca-rl` `TMessage` (text, media, stickers, link cards, quotes, `@mentions`, group metadata) into unified message records |
| WhatsApp normalizer (`channel: "whatsapp"`) | Normalizes `wa-rl` message payloads (direct/group, attachments, quotes, mentions, timestamps) |
| Facebook Messenger normalizer (`channel: "messenger"`) | Normalizes Meta Graph thread batches with `knownMessages` deduplication (`<= 1,000` messages and `<= 1,000` known pairs per batch) |

---

## 2. Wire Contract & Input Caps

- Requests and replies follow [`WORKER_PROTOCOL.md`](WORKER_PROTOCOL.md):
  - Request JSON cap: `524,288 B` (`512 KiB`) -> `-100` (`invalid request`)
  - Reply cap: `1,000,000 B` (`~1 MB`) -> `-102` (`reply larger than 1000000 bytes`)
  - Unknown op/channel or scratch limit -> `-104` / `-103`
- Host clock is injected via optional `nowMs` (Unix milliseconds) for deterministic timestamp fallback; missing `nowMs` defaults to `1970-01-01T00:00:00.000Z`.
- All loops carry static `proof=` bounds with zero recursion.

### `conv.normalize` Input Shapes

- **`zalo`:** `{providerAccountKey, accountDisplayName?, selfUid?, threadType?: 0|1, data: {msgId, cliMsgId, msgType, uidFrom, idTo, dName, ts, quote?, mentions?, propertyExt?}}` -> unified message record (`channel`, `providerAccountKey`, `direction`, `status`, `externalThreadId`, `conversationKind`, `providerMessageId`, `providerTimestamp`, `ingestedAt`, `conversationTitle`, `participant`, `contentType`, `textContent`, `attachments`, `reply`, `mentions`).
- **`whatsapp`:** `{providerAccountKey, accountDisplayName?, message: {id, chat_jid, is_from_me, sender_jid?, sender_name?, text?, timestamp?, attachments?, mentions?, quote?}}` -> unified message record + `rawPayload` + `reply.rawQuote`.
- **`messenger`:** `{pageId, threads: [GraphThread], knownMessages: [[threadId, messageId]]}` -> normalized threads with `isNew` deduplication, `skippedThreads`, `conversationsSynced`, `messagesInserted`, `newMessagesCount`, and `ingestedAt`.

---

## 3. Strict Type Validation (`-100`)

Every normalizer validates required fields and JSON types before emitting output. Missing required fields, wrong JSON types, or `null` in non-optional fields reject the entire request with `-100`:

| Channel | Required Fields | Optional Fields (type-checked when present) |
|---|---|---|
| Zalo | `providerAccountKey`, `data.{msgId, cliMsgId, msgType, uidFrom, idTo, dName, ts}` (strings) | `accountDisplayName`, `selfUid`, `threadType` (num), `data.quote` (object) |
| WhatsApp | `providerAccountKey`, `message.{id, chat_jid}` (str), `message.is_from_me` (bool) | `sender_jid`, `sender_name`, `text`, `timestamp`, `attachments`, `mentions`, `quote` |
| Messenger | `threads[].{id, updated_time}`, `messages[].{id, created_time}`, `participants[].id` (strings) | `participants`, `messages`, `to`, `attachments`, `from`, `knownMessages` |

## 4. Verification

- Conformance & worker tests: `rul-core/worker/conformance/` and `rul-core/worker/client-tests/`
- Historical golden parity fixtures (74 cases across `channel_filter`, `message_norm`, `crm_contacts`, `db_schema`, `crm_ops`): [`rul-core/tests/fixtures/`](../../rul-core/tests/fixtures/) (see [`rul-core/tests/README.md`](../../rul-core/tests/README.md)).
