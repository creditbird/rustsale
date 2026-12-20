# RS #474 — Zalo 1-1 / group catch-up after RSale was closed (msgId cursor) + diagnostic log

## Root cause (proved from the real DB + `zalo-worker.log` of 0.1.0-33, and the original library)
- Original `zca-js` (`src/apis/listen.ts`): `requestOldMessages(threadType, lastMsgId = null)` sends `{cmd: 510|511, subCmd: 1, data: {first: true, lastId, preIds: []}}` (`listen.ts:506-515`, reactions 610/611 at `:521-529`); the reply is handled at `:391-403` and only emitted as `old_messages`. zca-js keeps no cursor, never reads `more` / `lastActionId`.
- `zca-rl` mirrors this 1:1 (`zca-rl/src/zca_ws.rul`: `request_old_messages` func 63 at `:201` = `_since(…, lastId=null)`, `request_old_messages_since` func 68 at `:204`, reply classification `cmd 510/511 && subCmd 1 -> ev_kind 4` at `:1981-1987`). No port bug there; the bug is in how rul-core used the ids.
- A 510/511 reply numbers its messages by **msgId** (13 digits, `actionId == msgId` in the stored raw payloads). A **live** push (cmd 501/521) carries an `actionId` in another, larger numbering (14 digits, e.g. `14913774329712`) while its `msgId` stays 13 digits.
- `zalo_db_vault.rul` func 63 advanced the `user_msg` / `group_msg` checkpoint from `actionId` for **every** element, live ones included; the upsert is max-only, so after one live push the checkpoint sat beyond every msgId for good. Every later `510 lastId=<checkpoint>` was answered `n=0` (the server echoes the sent lastId) → the offline window was never fetched.
- 510/511 page **forward** (ascending) from `lastId`; `lastId=null` returns the **oldest** retained page (real log: 50 messages dated 17/12, `more=1`). The #475 fallback (re-ask with null, stop at id <= checkpoint) therefore only re-read old messages.
- Groups looked complete because the offline window of groups is filled by the HTTP group-history backfill (`zdom::sync_group_history_conv` in `zalo_domain_ops.rul`), not by 511. There is no such backfill for 1-1, so 510 is the only path.

## Fix (`.rul` only, 0 new Rust)
- Stream 0/1 cursors are stored under new names `user_msgid` / `group_msgid` (vault func 66, strings appended to the data segment). The poisoned `user_msg` / `group_msg` rows are ignored (left in place).
- Only an `old_messages` page (cmd 510/511) advances the cursor, by the **msgId of each element**, max-only (vault func 63). Live 501/521 pushes and undo events never move it. The page-level `lastActionId` no longer touches it.
- No cursor row → `lastId = null` → the retained history is paged forward from the oldest page; ingest is idempotent (`ON CONFLICT(conversation_id, provider_message_id)`), so overlaps are harmless.
- Paging (worker func 73): continue while the page is non-empty and its last id is greater than the id sent. Stops: `empty`, `same_last` (no progress / older page), `max_pages`. The `le_checkpoint` stop and the `lastId = null` fallback of #475 are removed.
- Page cap per stream per connect: `RUSTSALE_ZALO_CATCHUP_MAX_PAGES` (default **60**, clamped 1..200). The cursor stays on the last page read, so the next start resumes there.
- First launch after an upgrade: an account without a stored msgId cursor (`lastId = null`) is paged forward from the oldest retained page, up to the page cap (60 pages, about 3000 messages) per stream per connect. That is fine for the current volume (~350 messages per account); later launches resume from the stored cursor.
- Reactions (610/611) are untouched: their `actionId` numbering is consistent (13 digits) and their checkpoints work.

## Log `<data-dir>/logs/zalo-worker.log`
Same pattern as `wa-worker.log` (see `rul-core/wa/README.md`): `t=<epoch ms> ev=<stage> key=value ...`, mode 0600, directory 0700.
- Stages: `log_start`, `ws` (one line per WebSocket frame: the first 300 frames per run of any cmd, e.g. cmd 1 / 501 / 521, plus every catch-up frame 510/511/610/611 beyond that limit), `cu_req`, `cu_resp`, `cu_stop` (`cu_fallback` is no longer written).
- `cu_req`: stream, page, masked `last` (`***` + last 4 chars, or `none`) and its length.
- `cu_resp`: `n` (elements in the batch), then on message streams s=0/1 only (reaction streams s=2/3 omit them) `msgs`, `gmsgs`, `more`, `next`, `hasla`, `dn` (node size); always `lalen`, masked `la` (id of the last element for 510/511), `la_cmp` / `last_cmp` (compare vs the id sent), `page`, `fb`.
- `cu_stop`: `why` = `empty | same_last | max_pages`.
- Never logged: message text, names, full ids, keys, cookies.
- Size: `RUSTSALE_ZALO_LOG_MAX` bytes per file (default 2 MiB, clamped 4 KiB..8 MiB); at the limit the file is renamed to `zalo-worker.log.1`. A failed write is dropped and counted (`dropped=`).

## Tests
`tests/zalo_catchup_rs474.test.ts` (real Rul binary, loopback mock Zalo with forward paging, throwaway DB): the real-incident scenario (stored 14-digit live-actionId checkpoint, 13-digit msgId pages) is red on 0.1.0-33 (0/3) and green after the fix; plus the page cap + resume, never-backwards, and the log size limit. The older suites (`zalo_group_p0_rs432`, `zalo_session_ws`) were updated to the msgId cursor.
