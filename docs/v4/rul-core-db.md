# RSale v4 — SQLite (WAL) & CRM Ops Reference (`rul-core/src/rsale_worker.rul`)

> **Current implementation:** All database and CRM operations below live directly in hand-maintained **Compact `.rul`** inside [`rul-core/src/rsale_worker.rul`](../../rul-core/src/rsale_worker.rul) (`0` Rust, `0` `.rls`), built via `scripts/v4/build-rul-worker.sh` and served over stdio NDJSON ([`WORKER_PROTOCOL.md`](WORKER_PROTOCOL.md)). Historical Phase 1 C-ABI notes are archived at [`docs/archive/v4-migration/rul-core-abi.md`](../archive/v4-migration/rul-core-abi.md).

## 1. What it is

Pure-Rul SQLite WAL core calling the system `libsqlite3` (`libsqlite3.so.0` on Linux) over Rul FFI inside `rsale-rul-worker` (`scripts/v4/build-rul-worker.sh`). All op schemas, paging rules, and error strings below define the canonical contract:

| Export | Ops |
|---|---|
| `rustsale_db_exec` | `db.open {path, mode?: "rw"\|"ro"}` → `{"ok":{"h":N}}` · `db.close {h}` · `db.info {h}` |
| `rustsale_crm_exec` | `leads.create` · `leads.update` · `leads.updateStatus` · `leads.get {h,id}` · `leads.listAll {h}` · `leads.owners {h}` · `leads.page {h,query,limit,cursor?}` · `leads.validateCurrency` · `util.lower {s}` · `util.likePattern` |

Naming: `<module lowerCamel>.<command>`. Replies are `{"ok":…}` or `{"err":"<legacy message>"}`;
malformed requests return `-100`, an unknown op `-104`, a failure in the middle of a result set
`-105`, a too-small output `-102` (nothing written). Lead JSON is the legacy snake_case `Lead`; the
page is the legacy camelCase `Page` with the opaque cursor tag `leads:<sort>:<asc|desc>`.

## 2. Database behaviour

* `db.open` creates the legacy schema when the file has none (snapshot in
  `rul-core/db/legacy_schema.sql`), sets `journal_mode=WAL`, `synchronous=NORMAL`,
  `foreign_keys=ON` and a busy timeout, then adds the `search_key` columns and backfills rows whose
  `search_key IS NULL` (idempotent, runs on every writer open). Only the `rustsale-v4` database gets
  the extra columns; the v2/v3 files are never opened.
* **`search_key`** (Nakroth ruling): `name_key`, `company_key`, `status_key`, `owner_key`,
  `search_key` are written at write time with a Rul-side Vietnamese lowercase, plus the index
  `idx_leads_name_key(name_key, id)`. Search is `LIKE ? ESCAPE '\'` on `search_key`
  (`util.likePattern` folds the text like the core, #265, and escapes `% _ \`); name sort is `name_key, id`. Rul modules cannot register a
  SQLite callback, so the legacy `unicode_lower()` SQL function does not exist here; the key columns
  replace it.
* **Sort indexes (RS-V4 F1, PERF-1)**: `leads.page` orders by an expression (`COALESCE(name_key,'')`,
  `COALESCE(last_activity,'')`, `COALESCE(value,0.0)`, ...) then `id`. Without an index SQLite scans
  `leads` and sorts it in a TEMP B-TREE for every page (p99 50.0 ms at 10k leads by `lastActivity`,
  20-25 ms by `value`/`status`). One expression index per sort key, `idx_leads_sort_{name,company,
  status,value,owner,last_activity}(<same expression>, id)`, created `IF NOT EXISTS` on every
  read-write `db.open` (so a database opened by an earlier build gets them). The expression must
  equal the `ORDER BY` text of `sql_page`; `tests/db_leads.rs::leads_page_sorts_use_an_index` pins it
  with `EXPLAIN QUERY PLAN` (no `TEMP B-TREE`, `USING INDEX idx_leads_sort_*`, both directions).
  Rul-only like the key columns: the parity schema cases drop `idx_leads_sort_*` from the Rul answer;
  the v3 schema is unchanged. Cost: 6 small indexes, built once on the first open of an existing file.
* **Child-key indexes (#261)**: SQLite has no index on the child side of a foreign key unless the schema
  makes one, and the v3 schema has none for five keys that point at `messages`. With `foreign_keys=ON`,
  every deleted message then scans each child table, so `conversationActions.deleteConversation` cost about
  2 s per 75 messages on 200k rows (`SCAN messages` for `reply_to_message_id`). `db::FK_INDEXES` adds
  `idx_rs4_messages_reply_to`, `idx_rs4_message_attachments_message`, `idx_rs4_pinned_messages_message`,
  `idx_rs4_send_batches_reply_to` and `idx_rs4_wa_campaign_recipients_message` (partial `IS NOT NULL` on
  the nullable columns), created `IF NOT EXISTS` on every read-write open like the sort indexes. Rul-only:
  the parity schema cases drop every `idx_rs4_` index; the v3 schema is unchanged. Measured in section 10.
* **`channel_conversations.kind` accepts `'newsletter'` (issue #478, Tech Lead ruling)**: the CHECK used to allow only
  `direct|group|email_thread`, so a WhatsApp channel could not be stored without lying as `group`. The migration lives
  in `op_db_open` of `rsale_worker.rul` (the worker that owns the schema and always opens the file), not in the WA worker,
  because users without WhatsApp never start that worker. It runs on every read-write open but is a no-op once the table
  text contains `'newsletter'` (`SELECT count(*) FROM sqlite_master ... sql NOT LIKE '%''newsletter''%'` = 0; the 2nd open
  runs no DDL, `PRAGMA schema_version` does not move). When it applies: read the table's index statements
  (`sqlite_master`, so even indexes the repo schema does not know, such as `idx_cc_acc_thread_kind` on live files, survive),
  `PRAGMA foreign_keys=OFF; BEGIN IMMEDIATE;`, create `channel_conversations_rs478` with the new CHECK, copy every row with
  its id, copy the `sqlite_sequence` value (AUTOINCREMENT ids are never reused), `DROP` + `RENAME`, re-run the index
  statements, then compare row count, `pragma_foreign_key_check` count (before = after, so damage that already existed is not
  blamed on the migration) and `pragma_integrity_check` (0 non-ok). Any failure runs `ROLLBACK; PRAGMA foreign_keys=ON;` and
  `db.open` returns the error; the old table stays. Success: `COMMIT; PRAGMA foreign_keys=ON;`. The 7 child tables
  (`conversation_participants`, `messages`, `message_send_batches`, `conversation_staged_attachments`,
  `message_forward_targets`, `conversation_pinned_messages`, `conversation_deltas`) keep pointing at the name
  `channel_conversations` and keep `ON DELETE CASCADE`. The SQL is appended at the END of the data segment (offsets of the
  existing constants are unchanged, so the `inboxCounts` offset lock of #508 holds). A fresh file is created with the old
  embedded schema and migrated in the same open. Writers of the new kind (the WA worker) must tolerate a worker/schema that
  has not migrated yet: an INSERT blocked by the CHECK is skipped and logged, never a crash. Locked by
  `rul-core/worker/tests/channel_conversations_newsletter_rs478.test.ts`.
* **Lowercase** (`util.lower`): the run tables are generated from Rust's Unicode tables at
  generation time, so it equals `str::to_lowercase` per scalar for the BMP; `U+0130` is special-cased.
  Verified in `tests/db_leads.rs` over the whole BMP, and against the legacy goldens.

## 3. Host: `DbLib` and `DbPool` (`native/abi_bridge/src/db.rs`)

* `DbLib::call(route, req)` — typed call of the two exports; retries `OUT_TOO_SMALL` with a 4x
  buffer (64 KiB → `RUSTSALE_BUF_MAX` = 1,000,000). (The #133A decision said 16 MiB; the ABI ceiling
  is the Rul `loop_bound` of 1,000,000, so that is the cap.)
* `DbPool` — one writer + N readers over one WAL file. Writer opens `rw` and migrates first,
  readers open `ro`. The connection table lives in the library image and `dlopen` of the same path
  returns the same image, so **every member loads a private copy of the `.so`** (copied to a `0700`
  temp file, opened, unlinked). Members never share a lock: `read` takes the first idle reader
  (rotating start), the writer is a single `Mutex`. A caller panic poisons only that member and is
  reported as `PoolError::Poisoned`.

## 4. Parity and deviations

`rsv4-parity-fixtures --check-rul` replays the golden fixtures on this module: **`crm_contacts`
18/18 and `db_schema_01/02` 2/2 byte-identical** to the legacy core, no fixture edited
(`--check` still verifies the 74 legacy fixtures unchanged).

Deviations (all documented here, none hidden in a fixture):

1. `db_schema_01/02` are compared after normalisation: the five `*_key` columns of `leads` and the
   index `idx_leads_name_key` are removed from the Rul answer (`indexCount` 69 → 68 on the legacy
   side comparison), `unicodeLowerRegistered/Sample` come from `util.lower`, pragmas from `db.info`.
2. Seeding fixtures on the Rul side goes through rusqlite on the same WAL file, followed by a Rul
   reopen, so the `search_key` backfill is what makes the seeded rows searchable.
3. Lowercase: the final-sigma rule is not applied (always `σ`) and supplementary-plane (4-byte)
   scalars are copied unchanged.
4. `LeadQuery.categoryId` is not supported on the Rul side in A1 (no fixture uses it).
5. `db_schema_03..06` and the conversation/inbox ops belong to **A2** (timeline/inbox/ingest,
   `channel_filter` 20 fixtures, inbox P99 bench). Push events stay deferred; `ConversationNetwork`
   stays on the legacy core.
6. Generator limits that shaped the code (not behaviour): a Rul function has at most 64 locals, so
   large ops are split into helper functions that pass data through `ST` words (all 64 are now used).
7. `rul_test_differential` forbids `CAP_FFI`, so Tier 0 vs AOT could not be run on this module. The
   lowercase is checked against Rust `to_lowercase` on the AOT image instead; `rul check`,
   `rul link --shared` and `rul build --shared` pass (see the PR).

## 5. Known limitation: multi-thread scaling (gate "16 threads not serialised" is NOT met)

Pool members share no lock, no sqlite connection and no library image, yet throughput **falls**
as threads are added. Cause (found with `objdump -d librustsale_db.so`): the Rul landing pad of
every exported call issues raw syscalls `mmap` (≈ 8 MiB, `MAP_PRIVATE|MAP_ANON`), `mprotect`
(guard page) and `munmap`; they take the process-wide `mmap_lock`, so concurrent calls contend even
for pure-compute ops. There is no `rul build` flag to change it (`--shared`, `--header`, `-o`,
`--target` only).

Measured on 8 cores (`scaling_report` in `native/abi_bridge/tests/db_pool.rs`, calls/s):

| op | 1 thread | 16 threads |
|---|---|---|
| `util.lower` (no FFI) | 29,139 | 13,798 |
| `leads.get` | 14,817 | 10,150 |
| `leads.page` (50 rows) | 1,099 | 518 |

What still holds (asserted in `sixteen_threads_keep_p99_and_reads_survive_a_writer`): results are
correct under 16 threads, `leads.page` P99 is 20–33 ms (< 80 ms gate), and readers keep working
while the writer commits (WAL, no `BUSY`). Upstream issue tracked at
[rul-lang/rul#79](https://github.com/rul-lang/rul/issues/79); the host cannot fix it. Accepted as a Phase 1 waiver by the tech lead (P99 and correctness hold);
tracked in [#153](https://github.com/creditbird/rustsale/issues/153). A2's inbox P99 gate must be re-measured with this in mind.

> **Historical note (post-#190 cutover):** Once `#190` removed `native/`, this RLFX per-call `mmap` waiver became historical only (`abi_bridge` moved to `rul-core/abi_bridge` for harness/parity tests). The production runtime invokes `rsale-rul-worker` over stdio with zero per-call `mmap` (upstream tracking: `https://github.com/rul-lang/rul/issues/79`).

## 6. A2 plan (#133 part B, stacked on #152): milestones

Status: **M1a** (`conv.apply` + `conv.count`, fixture `db_schema_03`; replies, mentions, tombstones, Zalo merge/re-key, send-batch duplicates, attachment merge on a duplicate and the inbound read sweep fail closed with `unsupported ... (RS-V4 #133 M1b)` and roll back). Scope comes from the A2 brief; each milestone must land with real parity output, `fmt`/`clippy -D warnings`/`test`/`nsh test` and `check-abi-header` (both directions) before the next one starts.

| Milestone | Content | Fixtures that must pass on Rul |
|---|---|---|
| M1 | `db_schema_03..06`: conversation schema (`conversations`, `messages`, `identities`, `channel_accounts`), `apply_normalized_message` (+ dedupe, `message_count`), `mark_read`, timeline with `(occurred_at, id)` cursor | `db_schema_03`, `04`, `05`, `06` |
| M2 | `list_inbox` + `page_inbox` and the three timelines with exact v3 channel/tenant filtering | `channel_filter_01..22` (22 fixtures exist; the brief said 20) |
| M3 | Ops for deals, categories, templates/folders, campaigns/steps, settings, outreach/email templates | `crm_ops_01..06` |
| M4 | Host: CORE mutex (#151 item 3) next to `DbPool` + inbox bench at 1/4/8/16 readers vs v3 (readers <= cores, waiver #153) | bench table below |

### Constraints found while scoping (design decisions needed in M1)

* All 64 `ST` words are used by A1 (`rul-core/conversations/src/db.rs`, `W_K_*`, `W_F_*`, `W_P_*`). Message/inbox ops need a second state region or a split into more modules. A new export means `rustsale_core.h`, `check-abi-header` and `build-rul-core.sh` must be updated together.
* Generator limits: <= 64 locals per function, <= 4 call args, <= 6 `ffi_call` args. `apply_normalized_message` (v3 `repository.rs:849`, ~500 lines) has to be split into helper functions.
* The inbox rows are aggregated from several queries and paged in Rust in v3 (`paging/inbox.rs`). The Rul side must keep the same total order (sort key, then unique row key).

### Bench (M4, not measured yet)

| Readers | v3 P99 | v4 P99 | Note |
|---|---|---|---|
| 1 / 4 / 8 / 16 | v3 16 threads: 1.68 s, 24 cmd/s (reference from Nakroth) | _not measured_ | after M2 |

### Transaction and handle rules for `conv.*` (QA of PR #155)

* `conv.apply` runs in one `BEGIN IMMEDIATE`. Every step that can fail (account, identity, conversation, participant link, message, attachments, `COMMIT`) returns `0` to the op body, which issues `ROLLBACK` before it returns the error. Never `retk(0)` from the op body between `BEGIN` and `COMMIT`: it would leave the transaction open on the single writer connection and every later write would fail until restart. `tests/db_conv.rs` forces a failure on the participant and attachment inserts and checks that nothing is left behind and that the next `conv.apply` succeeds.
* `conv.apply` and `conv.count` read the raw `h` pointer through `get_db` like the A1 ops, so a forged `h` is not rejected yet. They belong to the scope of #215 (opaque/validated handles); fix them together with #215 before TSX or the worker can send `conv.*`. Today only `DbPool` builds these requests.

## 7. CRM core ops: leads (more), deals, categories, outreach audience (issue #170, W1-rul)

Source: `rul-core/conversations/src/db/crm.rs`; tests: `rul-core/conversations/tests/db_crm.rs`
(every op and wrong-type requests, against a real SQLite file). All ops are `rustsale_crm_exec` ops, so the
worker (`WORKER_PROTOCOL.md` §3) exposes them as commands with no extra wiring. Replies are `{"ok":…}`
or `{"err":"<v3 message>"}`; wrong types are `-100`.

| Op | Request (besides `h`) | `ok` |
|---|---|---|
| `leads.add` (alias of v3 `add_lead`, lenient) | `name`, `company?`, `status?` (New), `value?`, `owner?`, `email?`, `phone?`, `about?`, `address?`, `currency?` | id |
| `leads.details` (alias) / `leads.categories` (alias) | as `leads.get` / `categories.list` | as the target |
| `leadsMore.update` (lenient) | `id`, same fields as `leads.add` | `true` |
| `leadsMore.list` | `afterId?`, `limit?` | `[Lead]` in id order |
| `leadsMore.delete` | `id` | `true`; activities, deals and the lead go in one transaction; missing: `lead N not found` |
| `leadsMore.activities` | `leadId`, `afterId?`, `limit?` | `[Activity]` |
| `leadsMore.recentActivities` | `limit?` (10), `beforeId?` | `[Activity]` newest first |
| `leadsMore.addActivity` | `leadId`, `activityType`, `content`, `performedBy?` | `true`; inserts and moves `leads.last_activity` in one transaction |
| `leadsMore.outreachPage` | `channel?` (zalo\|email\|whatsapp), `segmentation?`, `categoryId?`, `filterTemplateId?`, `search?`, `filterVerifiedZalo?`, `filterUnreached?`, `filterMobileOnly?`, `cursor?`, `limit?` | `{total, items:[Lead], next_cursor}` |
| `leadsMore.outreachIds` | the same filters, `excludedLeadIds?`, `beforeId?`, `limit?` | `[id]` newest first |
| `deals.list` / `deals.create` / `deals.updateStage` / `deals.delete` | `afterId?,limit?` / `leadId,title,value?,stage,currency?` / `id,stage` / `id` | `[Deal]` / `Deal` / `true` / `true` (a missing deal is not an error) |
| `leads.byIds` (#216) | `ids[]` (≤200 non-negative ints) | `{items:[Lead], missing:[id]}`; items and missing follow request order, a repeated id appears once; id `0` is a valid id that never matches, so it goes to `missing` (ids start at 1); a negative or non-number id is `-100`; >200 ids: `leads.byIds: at most 200 ids` |
| `deals.page` (#216) | `leadId?`, `cursor?` (last id seen), `limit?` (50, clamped 1..=200) | `{items:[Deal] by id, nextCursor:id\|null}`; `null` means the last page |
| `dashboard.summary` (#216) | `since?` (ISO time \| `null`; absent or `null` = all rows) | `{leads:{byStatus:[{status,count}],total}, deals:{byStage:[{stage,currency,count,amountSum}],total,byCurrency:[{currency,count,amountSum}]}, openTop:[Deal]}`; see note 8 |
| `categories.list` / `categories.create` / `categories.delete` | `afterId?,limit?` / `name` / `id` | `[{id,name}]` / id / `true` |
| `categories.forLead` / `categories.leads` | `leadId` / `categoryId,afterId?,limit?` | `[{id,name}]` by `lower(name)` / `[Lead]` |
| `categories.addLeads` / `categories.removeLeads` | `leadIds[]`, `categoryId` | `true` (idempotent, one statement) |

Parity: golden fixtures `crm_ops_01` (deals) and `crm_ops_02` (categories) are replayed op by op in
`golden_crm_ops_01_deals` / `golden_crm_ops_02_categories` and match the legacy answers.

Assumptions and deviations (flagged in the PR):

1. **M3 is not merged.** Only the deals and categories ops that W1 needs are here; templates,
   campaigns, settings and outreach templates stay with W4/W5.
2. Plan P2-3 (a cursor on every list): the list ops take `afterId?`/`limit?` (id order; `limit` 0 or absent
   is unbounded). The v3 commands had no paging, so an old caller that sends neither keeps its result.
3. `categories.leads` is ordered by lead id (v3 had no `ORDER BY`).
4. `leadsMore.outreachPage` defaults to 50 and clamps to 1..=200; `next_cursor` is the last item id or `null`.
5. `deals.created_at` is millisecond precision with the `+00:00` suffix (v3 prints nanoseconds); the golden fixtures only check the format.
6. `leads.get` on a missing id keeps its v3 message `Database query error: Query returned no rows`.
7. History-based segmentations (`never_sent`, `last_failed`, `template_success`) read `outreach_history`
   (zalo) and `email_outreach_history` (email); WhatsApp accepts only `all`.

8. Batch reads for the screens (#216, ARCHITECTURE.md §3a: one call per screen or page, never one per
   row). `deals.page` is a new op so `deals.list` keeps its bare-array reply (used by `crmWorker.ts`
   and golden `crm_ops_01`). Each of the three answers from one SQL statement that builds the whole
   reply. `dashboard.summary` (contract: Tech Lead decisions on PR #227, 11/12/2026):
   - **No sum mixes currencies.** `byStage` is split by `(stage, currency)` and `byCurrency` gives
     per-currency `count`/`amountSum` (sorted by currency); the old top-level `deals.amountSum` is
     gone. A `NULL` or empty currency counts as `VND`, a `NULL` status or stage as `""` (the schema
     is `NOT NULL`, so these are defensive). The UI shows money only from `byCurrency` or from
     `byStage` per currency, converted on the TSX side.
   - **`since`.** Both sides go through SQLite `datetime()` (UTC), so `T`/space, `Z`, `+07:00`
     offsets and fractions compare alike; a date alone is midnight UTC. Leads count when
     `last_activity >= since` (a value `datetime()` cannot read, such as `""`, is excluded), deals
     when `created_at >= since`. A `since` that is not a string or `null`, or text SQLite cannot
     read as a time, is `-100`.
   - **`openTop`.** Deals whose stage is neither `Won` nor `Lost`, at most 5 per currency, highest
     `value` first, ties by lower id, in the `deals.page` shape, ordered by currency then rank. The
     TSX side converts and picks the overall top 5.
   - Empty DB: every array is `[]`, every total `0`.

## 9. Conversation links, pins, direct-chat accounts (issue #172, W2-rul batch A)

Source: `rul-core/conversations/src/db/conv.rs`; tests: `tests/db_links.rs`. SQL and error text are the
v3 ones (`conversation::repository` / `service`). Requests carry `h` like every `db` op.

| Op | Request | Reply |
|---|---|---|
| `conversationActions.linkIdentity` | `identityId`, `leadId` | `{"ok":conversationId}`; `identity N not found`, then `lead N not found` |
| `conversationActions.unlinkIdentity` | `identityId` | `{"ok":conversationId}`; an unknown id is `{"ok":0}` (no-op, as in v3) |
| `conversationActions.unlinkLead` | `leadId` | `{"ok":conversationId}`; an unknown id is `{"ok":0}` (no-op, as in v3) |
| `conversationActions.relinkLead` | `sourceLeadId`, `targetLeadId` | `{"ok":conversationId}` (of the source lead) |
| `conversationActions.pinMessage` | `conversationId`, `messageId`, `pinnedBy?` | `{"ok":PinnedMessage}` (camelCase) |
| `conversationActions.unpinMessage` | `conversationId`, `messageId` | `{"ok":true}` (a message that is not pinned is not an error) |
| `conversationActions.pinnedMessages` | `conversationId` | `{"ok":[PinnedMessage]}` newest first, at most 1000; a pin whose message is gone is left out (inner `JOIN`, v3), while `pinMessage` returns it with null message fields |
| `conversations.directChatAccounts` | | `{"ok":[{id,channel,displayName,connectionStatus}]}` enabled Zalo / WhatsApp, by id (ascending) |

Differences from v3, all deliberate:

1. The four link writers return the **conversation id** (`0` = none) instead of `null`. v3 publishes a
   `ConversationInvalidatedEvent` (reason `link`) from the service layer; the worker has no event bus,
   so the host emits it from this id (for `relinkLead`: for the source lead, and the target lead when it
   differs). Decision (Tech Lead, 12/12/2026): the worker op returns the conversation id and the TSX host
   emits `ConversationInvalidatedEvent`; the worker never emits events.
2. Each link writer reads the conversation and writes in one `BEGIN IMMEDIATE` transaction (v3 does the same
   with a connection transaction); a failed existence check rolls back and writes nothing. `IMMEDIATE`
   takes the write lock at `BEGIN`, so a concurrent writer (another worker process) makes the op wait
   up to the 5 s busy timeout instead of failing the read-to-write upgrade with `SQLITE_BUSY`
   (`links_wait_for_a_writer_in_another_process`).
3. Timestamps are SQLite `strftime('%Y-%m-%dT%H:%M:%fZ','now')`, the same shape as v3 `utc_now()`.
4. The pinned list has a hard cap of 1000 rows (bounded reply); v3 has none.
5. Batch B: `markRead` and `deleteConversation` are section 10 (#246); the three timeline ops are section 11;
   `inboxPage` is section 12 (#173 PR 3).

## 10. Mark read and delete conversation (issue #172, W2-rul batch B1)

Source: `rul-core/conversations/src/db/inbox.rs`; tests: `tests/db_inbox.rs`. SQL is the v3 one
(`mark_conversation_read_with_ids`, `delete_conversation_tx`, `delete_single_conv_tx`,
`collect_conversation_files`). Both writers run in one `BEGIN IMMEDIATE` ... `COMMIT` (they read before they
write, so the write lock is taken up front and a second writer makes them wait up to the busy timeout instead of
failing the upgrade with `SQLITE_BUSY_SNAPSHOT`). The reply (ids, paths) is read from the `TEMP` tables before
`COMMIT`, so a failed read rolls back rather than reporting an error for a change that was committed.

| Op | Request | Reply |
|---|---|---|
| `conversations.markRead` | one of `leadId`, `identityId`, `conversationId` (none: nothing to do) | `{"ok":{"changed":N,"conversationIds":[..]}}`: inbound messages that were not `read`, and the conversations that had them (sorted, at most 1000) |
| `conversationActions.deleteConversation` | exactly one of `conversationId`, `identityId`, `leadId`, positive | `{"ok":{"conversationIds":[..],"paths":[..],"pathsTotal":N}}` |

Differences from v3, all deliberate:

1. **Structured keys.** v3 takes the string `lead:N` / `identity:N` / `conversation:N`; the worker takes the
   three members instead (the TSX host builds them from the key). More than one member is `-100`; none is a
   no-op (v3: an unknown prefix changes nothing).
2. **Events and files belong to the host** (same decision as section 9). `markRead` returns the conversations
   whose unread count changed, so the host emits one `ConversationInvalidatedEvent` (reason `metadata`) per id,
   and nothing when `changed` is `0`. `deleteConversation` returns the deleted conversation ids (event reason
   `link`) and the spool files that were behind them (message attachments, staged attachments and their
   thumbnails, blank paths skipped); the worker has no file access, so the host unlinks them after the
   reply, as v3 `cleanup_spool_files` does. At most 200 paths are returned, `pathsTotal` is the real count.
   Every path is also queued in `pending_spool_cleanups` in the same transaction (as in v3), so a sweeper
   can finish a truncated or interrupted cleanup; see "Spool queue" below (#261).
3. **Same targets as v3.** A conversation id deletes that conversation whatever its kind; an identity or lead
   deletes its `direct` / `email_thread` conversations only (groups stay). An identity request also drops
   the identity row when it is unlinked and has no conversation left. Each deleted thread leaves the
   `deleted_conversations` tombstone (upsert), so it does not come back on the next sync.
4. **Validation text.** Zero or several targets, or a non-positive id, answer
   `Database query error: Wrong number of parameters passed to query. Got N, needed 1`. v3 raises the same
   rusqlite `InvalidParameterCount` without that prefix (its Tauri command shows it as
   `ProviderFailure: Wrong number ...`). A wrong member type is `-100`.
5. **Scratch tables.** The conversations and files of one call live in the connection's `TEMP` tables
   `_rs_ids` / `_rs_paths`, emptied at the start and at the end of every call.
6. `deleted_at` / `created_at` use the SQLite `strftime` shape (as in section 9); v3 writes
   `chrono` RFC 3339 with an offset and nanoseconds. The only reader of the tombstone time
   (`message_occurred_after_tombstone`) parses both.

**Spool queue (#261).** Two `db` ops let the host drain `pending_spool_cleanups` (source `db/spool.rs`):

| Op | Kind | Request | Reply |
|---|---|---|---|
| `spool.pending` | read | `limit?` (absent: 200; clamped to `1..=200`; not a non-negative integer: `-100`) | `{"ok":{"paths":[..],"shared":[..],"total":N}}`, oldest first |
| `spool.done` | write | `paths`: array of at most 200 strings (anything else: `-100`) | `{"ok":{"removed":N}}`; one auto-commit `DELETE` per path, so a replay removes 0 |

`shared` holds the queued paths that an attachment still names (`message_attachments.local_path`,
`conversation_staged_attachments.local_path` / `thumbnail_path`, compared trimmed): the host drops their rows
without unlinking the file, as v3 `cleanup_spool_files` skips them. `paths` are the ones to unlink. The host
side is `app/stores/spoolSweeper.ts` (`sweepSpool`, tests `app/SpoolSweeper.test.ts`): it unlinks each path
that is absolute, has no `..` and lies inside the spool root (a path outside it only loses its row, as in v3),
counts a missing file as removed, keeps the row of a file it could not unlink, sends one `spool.done` per batch
and stops after 200 rounds; it never throws.

**The sweeper is not wired into the app yet, on purpose.** (1) The v3 native core that the v4 app still starts
already drains the same table on every start (`Host.start` → `recover_outbox_startup` →
`cleanup_spool_files`), and `deleteConversation` still goes through that core, so nothing is left on disk
that v3 would not clean. (2) Wiring it means granting the app `fs.write` on `${dataDir}/attachments-spool`,
which `scripts/v4/nsh-capabilities/check-capabilities.ts` (#185) forbids today. It is wired, with that grant
and a capability-test change for security review, when `deleteConversation` moves to the worker or the
native core goes away. The `idx_rs4_` child-key indexes (section 2) are what makes the delete itself fast:

| `deleteConversation`, 200k messages, `foreign_keys=ON` | before (no index) | after |
|---|---|---|
| one conversation of 75 messages | 2,026 ms / 1,989 ms | 1.03 ms / 0.87 ms |
| the conversation of 50,000 messages | (not run: minutes) | 371 ms |

`EXPLAIN QUERY PLAN` of the child lookups a deleted message makes: before, `SCAN messages`,
`SCAN message_attachments`, `SCAN conversation_pinned_messages`, `SCAN message_send_batches`,
`SCAN whatsapp_campaign_recipients`; after, `SEARCH <table> USING COVERING INDEX idx_rs4_* (<col>=?)` for all
five (pinned by `tests/db_w2_followups.rs::fk_child_indexes_exist_after_open_and_serve_the_fk_lookups`).

**v3 goldens.** `rul-core/tests/fixtures/conv_inbox_*.json` (generator `rsv4-parity-fixtures`, module
`conv_inbox`) record v3 replies and table states for mark-read by conversation / identity / lead,
delete by conversation / identity / lead and the delete validation; `tests/golden_ops.rs` replays them on
the worker. The golden delete reply is read off the v3 database (conversations removed, files queued).

**Idempotency (P2-6, #168).** Both ops are replay-safe by construction, so they carry no key: a second
`markRead` finds no unread message (`changed` 0), and a second `deleteConversation` finds no conversation
(empty `conversationIds`, one tombstone, `INSERT OR IGNORE` queue). A call rejected with `WORKER_EXITED` can be
sent again; the replay reply is the empty one, so the host must emit events from the **first** reply it
receives and treat the empty replay as success. The generic key mechanism of #168 is separate and not part of
this change.

## 11. Message timelines (issue #172, W2-rul batch B, PR 1)

Source: `rul-core/conversations/src/db/timeline.rs`; tests: `tests/db_timeline.rs`; v3 goldens:
`rul-core/tests/fixtures/timeline_01..06` (generator `rul-core/tests/parity/src/timeline.rs`). Each op is one
SQL statement that answers the whole page as JSON. Requests carry `h` like every `db` op.

| Op | Request | Reply |
|---|---|---|
| `conversations.timeline` | `conversationId`, `before?`, `limit?` | `{"ok":TimelinePage}` |
| `conversationActions.identityTimeline` | `identityId`, `before?`, `limit?` | `{"ok":TimelinePage}` (direct and e-mail conversations of the identity) |
| `conversationActions.contactTimeline` | `leadId`, `channels?`, `before?`, `limit?` | `{"ok":TimelinePage}` (direct and e-mail conversations of the lead, filtered by channel) |

What matches v3 (`get_*_timeline` + `collect_timeline_page` + the table reads of `hydrate_messages`):

* Order and paging: newest first by `COALESCE(provider_timestamp, ingested_at) DESC, id DESC`; `before` is
  `{occurredAt, messageId}` (keyset, ties broken by id); `nextCursor` is the oldest row of a full page; the
  items are returned oldest first.
* `limit` like the native layer: absent, `null` or `<= 0` is 0, a fraction is truncated, then clamped to
  `1..=100`.
* `channels` absent, `null` or `[]` is the empty page with `snapshotSequence` 0; an unknown channel, a
  non-array, a negative id or a malformed cursor is the invalid-request error (`-100`).
* Rows v3 cannot read (unknown channel / direction / status, a `batch_index` outside `u32`) are skipped but
  still count for the page size and the cursor.
* Message fields of `map_conversation_message` (sender name rules from the raw payload and the identity,
  the account-name rule, broken `content_json` read as `{}`), attachments (MIME fallback by type,
  `width`/`height`/`durationSeconds` from `metadata_json`, no `localPath`), the reply target by id (a missing
  target keeps the placeholder), the send batch summary, mentions (`isAll`), `snapshotSequence`.

**Reply size.** A page holds up to 100 messages and `textContent` / `content` have no size limit (e-mail
bodies, long `content_json`), while a worker reply is capped at 1 MB (`WORKER_PROTOCOL.md`). A page whose JSON
is larger fails with `-102` (reply too large) and the worker stays up; v3 has no cap. Every op that answers one
JSON text from SQL (the timelines, `deals.page`, `leads.get`, `deals.create`, `pinMessage`, `dashboard.summary`,
`db.info`) checks the text's byte length against the rest of the reply buffer before copying it (`ok_col0`), and
the output writers refuse a string longer than the buffer or than one bounded loop (one million bytes), so an
oversized value is `-102`, never a runtime trap (QA B1 of PR #247: the worker used to exit with code 70;
tests `oversized_pages_are_102_and_the_next_call_answers` and the conformance case `BigPage`).

**Byte budget (#261).** A timeline page stops once its items reach `PAGE_BYTE_BUDGET` (700,000 bytes of item
JSON, a running `sum() OVER` in the statement): the newest row is always kept, `nextCursor` is the oldest row
kept, and the next page carries on from there. 20 messages of 100 KB now come as four pages of 602,988 /
602,986 / 602,982 / 201,010 bytes instead of one 2,009,660-byte page that was `-102`. Only one message larger
than the cap on its own is still `-102` (test `timeline_pages_stop_at_the_byte_budget` walks 60 × 20 KB
pages to the end: no duplicate, newest first, each reply under 1 MB).

**Query plan on a large database (#261).** The three ops are `read` ops (WORKER_PROTOCOL §3) and are in the
pool's `READ_OPS`. The identity and contact timelines used to be one filter over all messages: on 2,000
conversations / 200,000 messages SQLite either scanned `messages` through `idx_messages_inbox_recent` (no
`sqlite_stat1`, which the app never writes) or searched every conversation and sorted all of their rows in a
TEMP B-TREE. They now read in three steps: the conversations (`SEARCH cp USING COVERING INDEX
idx_participants_identity`), for each one its newest `limit` ids after the cursor (`CORRELATED LIST SUBQUERY:
SEARCH m2 USING COVERING INDEX idx_messages_conv_occurred`), then the full rows of the newest `limit` of those
by rowid; the TEMP B-TREE sorts at most `limit` × conversations ids. The page is the same (195 pages compared
byte for byte with the old statement).

| sqlite 3.54, 200k messages, identity 1 in 301 conversations | before | after |
|---|---|---|
| `conversations.timeline`, conversation of 50,000 (plan unchanged) | — | 0.84 ms |
| `identityTimeline`, identity in 301 conversations | 120 ms (message part) | 7.9 ms |
| `identityTimeline`, identity in 1 conversation | 88 ms (message part) | 0.70 ms |
| `contactTimeline`, lead in 301 conversations (4 channels) | — | 9.2 ms |
| `contactTimeline`, lead in 2 conversations | — | 0.62 ms |
| walk every page to the end: identity / contact / conversation | 3,113 / 1,104 / 25 ms | 103 / 137 / 42 ms |

`tests/db_w2_followups.rs::large_database_plans_and_timings` seeds the same shape through the worker, asserts
the plans (`idx_messages_conv_occurred`, no `SCAN` of `messages`) and prints p50 / p99 of the three timelines,
`markRead` and `deleteConversation` (`--nocapture`).

NOT PORTED YET — PR 2 of #172. Until it lands the three ops stay out of `RUL_PARITY` and have no
`RUL_HANDLERS` entry; the TSX host keeps answering them from the legacy core.

1. Reaction groups: items carry no `reactions` key (the goldens have them, sorted by icon because v3 groups
   in a `HashMap`).
2. Per-message `actions` (account capabilities, connection state, recall window on the wall clock): no
   `actions` key. The goldens only use August 2026 messages, so the recall window is closed whatever the
   clock.
3. The quote parsed from `raw_payload_json` when a message has no `reply_to_message_id`.
4. The sticker rewrite (`contentType = "sticker"`, sticker URL as attachment).
5. The WhatsApp sender resolution (`sender_jid`, LID to phone, name / avatar lookup).
6. The `invalid_utf8` error message for rows with broken UTF-8.

`tests/db_timeline.rs` removes exactly these parts from both sides before comparing, and also replays the
original `channel_filter_04..17` and `21` summaries.

## 12. Inbox rows (issue #173, W2-tsx PR 3)

Source: `rul-core/conversations/src/db/inbox_page.rs`; tests: `tests/db_inbox_page.rs` (compares every row with
v3 `ConversationRepository::list_inbox` on the same database); host: `app/stores/convWorker.ts` +
`app/stores/inboxPage.ts`.

| Op | Request | Reply |
|---|---|---|
| `conversations.inboxPage` | `offset?`, `limit?` | `{"ok":[InboxItem]}`: rows `offset..offset+limit` of the v3 inbox list |

v3 builds the inbox in Rust from three queries (customers `lead:N`, unknown identities `identity:N`, groups
`conversation:N`, `LIMIT 500` each) and then filters, sorts and pages the whole list (`paging::inbox::page_inbox`).
The worker keeps that split:

* The op answers the raw `InboxItem` rows, in a fixed order: customers, then unknowns, then groups, each in its v3
  group order. `limit` absent is 250, otherwise clamped to `1..=1500`; `offset` absent is 0. A negative value or a
  non-number is `-100`. The list has at most 1,500 rows, so a slice past the end is `[]`.
* Only the rows of the slice are built (title rules, avatar, reply targets, last message, per-channel badges,
  unread counts, group participants), in one statement that answers one JSON text.
* The host (`Conversations.inboxPage`) reads slices of 250 until a short one, keeps the first copy of a key it sees
  twice (the inbox moved between two reads), then runs the TSX port of `page_inbox`: the same filters (`kind`,
  `unreadOnly`, `channel`, `search` trimmed with Rust's whitespace set, lowercased, in the title or the preview), the
  same sorts and directions, the same order (sort key, then the row `key` by code point), page size 0 → 50, at
  most 200, and the same cursor JSON and tag check, so a cursor made by the native core works on the worker and back.
  `invalid_request` for a query v3 would not deserialize (checked before the read), `invalid_cursor` after it.

**Reply size.** A slice whose JSON is over the 1 MB reply cap is `-102` (`ok_col0`, section 11); the host halves it
and reads again, down to one row (the pattern of the quick templates, #267). One row over 1 MB on its own (a single
preview of about a megabyte) still fails the inbox with `-102`; v3 has no cap. Test:
`slice_over_the_reply_cap_is_102`.

**Cost.** Each slice runs the three group queries again to rank the keys, so a full inbox read is up to 6 statements
(1,500 rows). The op is a `read` op (WORKER_PROTOCOL §3, pool `READ_OPS`). Its plan on a large database is not
measured yet.

Differences from v3 (accepted, tested where noted):

1. Ties inside a group (same `last_message_at`) are broken by id; v3 leaves them in SQLite's order. The host sorts
   the whole list again, so the page order is the same.
2. `TRIM` of names uses the Unicode whitespace set of Rust `str::trim` (`WS`); SQLite's default trims only spaces.
3. A `dName` in `raw_payload_json` that is not a non-blank text is skipped (v3 fails the whole inbox on a non-string).
4. A preview or title with broken UTF-8 (or a BLOB) is passed as SQLite reads it; v3 repairs it with
   `String::from_utf8_lossy`.
5. A JSON parse failure of a cursor is `invalid_cursor` with the host's own message (v3 quotes serde's).

### `conversations.inboxTop`: the default first page in one call (issue #221, B2 of PERF-1)

**Why.** QA (Alice, #221 comment 2.2) measured that the host reads the whole list (7 calls, ~950 KB, one `inboxPage`
statement per slice) to show 50 rows. Even with the SQL of B1 fixed that is 7 × the CTE cost plus ~950 KB to parse, over
`p99 < 50 ms` and against `ARCHITECTURE.md` §3a (one worker call per screen load). The default screen needs one call of
about 25 KB.

| Op | Request | Reply |
|---|---|---|
| `conversations.inboxTop` (read) | `limit` (1..=200; the host sends the page size after v3 clamping: 0 is 50, over 200 is 200) | `{"ok":{"items":[InboxItem],"total":N}}` |

* `items` are the **first `limit` rows of the whole inbox list in the order `pageInbox` gives for the default query**
  (`sort` recent, no `search`/`kind`/`channel`/`unreadOnly`, not reversed): `lastMessageAt` descending (a missing one is
  `""`), then the row `key` descending (code-point order, which is SQLite's BINARY order). Each row is the same
  `InboxItem` that `inboxPage` answers.
* `total` is the size of the whole list (at most 1,500: 500 per group), as `pageInbox` reports it for the default query.
* Suggested plan: take the first `limit` keys of each of `L`, `U`, `G` by their rank (at most 3 × `limit` candidates),
  build only those rows, sort them as above and cut `limit`; `total` is `min(500, n)` per group. A candidate beyond
  the first `limit` of its own group cannot be in the first `limit` of the list, provided the rank key and the shown
  `lastMessageAt` agree; if they can differ (the group rank uses `COALESCE(last_message_at, created_at)`, the row shows the
  last message time), rank the candidates by the shown value, or take a safety margin and say so here.
* Parity test (same as `inboxPage`): on the same database `inboxTop(limit)` equals the first `limit` rows and the size
  of the host's full read, for several `limit` values and for ties of `lastMessageAt`.

### `conversations.inboxCounts`: the tab and channel counts of the whole inbox in one call (issue #492, follow-up of #488 N3)

| Op | Request | Reply |
|----|---------|-------|
| `conversations.inboxCounts` (read) | `h`, optional `readKey` (text): the key of the open conversation the screen holds read; optional `channels` (RS #517, below) | `{"ok":{"unread":N,"waiting":N,"byChannel":{"zalo":N,...},"present":["email","zalo",...]}}` (a few hundred bytes; `-102` never) |

* `unread`: rows with `unreadCount > 0`. `waiting`: rows waiting for our reply: `unreadCount > 0`, or `replyTargets[0].lastInboundAt`
  is not empty and (`lastMessageAt` is empty or `lastInboundAt >= lastMessageAt`), as `isWaitingReply` in `inboxPage.ts`.
  `present`: every channel that has a badge or a reply target in some row, sorted.
* **`byChannel[X]` is the size of the filter "Chưa đọc + kênh X"** (QA note N-b of PR #491): rows with unread messages that
  hold a badge for channel X. A conversation on two channels counts once on each, so the per-channel numbers can add up to
  more than `unread`. (#488 counted the channels that hold the unread messages, which gave 223 against 248 for Zalo on a
  fake 1500-row set.) The host's `inboxCounts()` uses the same rule.
* `readKey` (QA note N-a): that row counts as having no unread message, as `guardUnread` does for the list, so the badge
  does not come back for the 400 ms before its `markRead` lands. A key that is not in the inbox changes nothing. A
  `readKey` that is not text (a number, object, array or bool) answers `-100`; `null`, absent and an empty string all mean "no key".
* How: ONE statement that builds no row. The row set is the same as `inboxPage`'s: its three ranked CTEs (`L`, `U`, `G`,
  at most 500 each, 1500 in all) are reused byte for byte, so the counts cannot drift from the list. From there SQLite
  works on plain columns, never on JSON text: `RC` (row key, conversation) pairs, `CV` one line per conversation (mapped
  channel, newest message time, "has an unread inbound message after the last outbound, or a manual unread mark"), `RX`
  the conversations of a row ranked as `replyTargets` are (first = `replyTargets[0]`), `RW` one line per row (unread flag,
  newest message time, first target). `lastInboundAt` is read for the first target of a row only, and only when the row has no
  unread (an unread row is waiting anyway). Then `COUNT` / `SUM` / `GROUP BY channel` answer the totals. Nothing is capped in the
  host and nothing crosses the pipe. #492 wrapped the `inboxPage` SQL in `json_each` and counted its JSON (P50 92 ms, P99 98 ms
  at 1,500 rows); this statement answers the same numbers in P50 21 ms, P99 24 ms (RS #506 N2, see the PR).
* Rules kept exactly as `inboxPage` writes them: a conversation counts for a row only with its channel account (the badges and
  targets join `channel_accounts`), a channel other than the five known is `zalo`, manual unread is `COALESCE(is_manual_unread, 0) > 0`
  for a direct or email conversation and `is_manual_unread = 1` for a group, a conversation shared by two rows counts for both, and
  `lastMessageAt` of a row is the newest message time, else the `last_message_at` of its first target.
* Known differences from the host's `isWaitingReply` (tested on seven timestamp formats, all equal there): an offset
  without a colon (`+0700`) is read by JS and not by SQLite `julianday`; a number-like text is recognized by a GLOB, not
  by `Number()`; instants are compared in whole milliseconds. Unparseable stamps are "not waiting" in both.
* Tests: `rul-core/worker/tests/inbox_counts_rs492.test.ts` (real binary, a temp DB of 2,400+ conversations with
  multi-channel customers, unknowns and groups; parity with the host over the 1500 rows, N-a, N-b, the waiting rule per
  timestamp format, an empty inbox, `-104` for an older binary, a before/after timing).

* **The unread rule on a big DB (issue #509, follow-up of #506 N1).** The rule (inbound, `status != 'read'`, `ingested_at` after
  the newest outbound of the conversation) is written ONE way in both `inboxPage` and `inboxCounts`. On a DB with 313k messages
  the old text recomputed `MAX(outbound)` for every candidate inbound message and `status != 'read'` cannot seek the covering
  index `idx_messages_inbox_calc`; that was about 75% of the time. Now: (a) `status != 'read'` is written
  `(m.status < 'read' OR m.status > 'read')` (same rows, two index seeks); (b) `MAX(outbound ingested_at)` is computed once per
  conversation in a top-level `MO AS MATERIALIZED` CTE joined by conversation id (a subquery would be flattened back into the
  per-message loop); (c) `inboxPage` counts messages and unread per conversation (`mc`, `uc`), no longer by joining every
  message; the group arm reads its four counts and `messageCount` from `GX`. NO schema change, NO new index.
  **Offsets:** the SQL is a slice of the seg: `Call 41(785913, 30842)` is the new `inboxPage` SQL and `Call 41(816755, 4237)`
  the new tail of `inboxCounts`; its head is still `Call 41(746396, 2446)` (the unchanged `L`, `U`, `G` CTEs of the old
  `inboxPage` text, byte for byte). The old `inboxPage` text (746396, 31148) and old tail (779745, 4080) stay in the seg as
  dead bytes (about 35 KB) so no other offset moves; remove them only together with a re-cut of every later offset.
  Result equality: 40 DBs, 18,218 `readKey`s, base vs new binary, 0 differences; the PR has the P50/P99 before and after.
* Tests: `rul-core/worker/tests/inbox_unread_rs509.test.ts` pins the page badges and the counts to the rule written as plain
  SQL (`!=`, correlated `MAX`) on adversarial data (stale unread before the last outbound, statuses `READ`, `Read`, `''`,
  `'read '`, a conversation shared by two identities, manual unread 0/1/2/-1, epoch and empty stamps).

* **`channels` (RS #517, follow-up of #510 / PR #514 N1):** optional array of `zalo|whatsapp|messenger|email|telegram`
  (`null`, absent and `[]` mean "not given"; a non-array, a non-string or any other name is `-100`; duplicates are fine).
  With at least one platform the worker counts, in SQL, only the rows that hold a badge for ANY of them (same rule as the
  host's `inboxCounts(rows, readKey, channels)`: `unread`, `waiting`, `byChannel` and `present` are over the kept rows; an
  unknown account channel counts as `zalo`; a row with no account has no badge) and has **no 1,500-row ceiling** (the
  `LIMIT 500` per arm and the ranking are gone from that SQL: ids are `SELECT DISTINCT`). The reply then carries
  `"filtered":1`, so a host talking to an older binary (which ignores `channels` and answers the unfiltered numbers) can tell
  and falls back to the slices. WITHOUT platforms the call, its SQL and its answer are byte-identical to before (the old
  `Call 41(746396, 2446)` + `Call 41(816755, 4237)`; fuzz: 12 DBs, 324 counts, 12 first pages, master binary vs this one, 0 differences).
  **Offsets (appended at the END of the seg, 820992 -> 823153 bytes; no old offset moved):**
  `H2` (L/U/G CTEs, no ranking, no limit) `(820992, 676)`, `P2` (old `RC` renamed `RC0` + `CH`, the platform of each
  conversation as a `sel` flag from binds `?4..?8` + the new `RC` keeping the rids with `MAX(sel)=1`) `(821668, 1113)`,
  the old remainder `(817326, 3317)` (from `, MO AS MATERIALIZED`, shared), `F2` (final `SELECT`, adds `'filtered', 1`)
  `(822781, 364)`, `"telegram"` `(823145, 8)`. The filtered SQL is `Call 41` of `H2`, `P2`, `(817326, 3317)`, `F2`; binds:
  `?3` readKey (as before), `?4` zalo (also the unknown channel), `?5` whatsapp, `?6` messenger, `?7` email, `?8` telegram
  (int 0/1). `region_decl` count of `rsale_worker` is unchanged.
  Cost (this machine, P99 of 30 calls): 1,500 rows `(500+500+500)`: unfiltered 25.3 ms (master 24.6), 2 platforms 17.7 ms;
  6,000 rows (7,996 conversations): unfiltered 44.1 ms (master 43.1), 2 platforms 67.3 ms, 5 platforms 86.5 ms.
  Tests: `rul-core/worker/tests/inbox_counts_channels_rs517.test.ts` (all 31 subsets x with/without `readKey` against the
  host twin, a two-shard DB over every cap, the contract above, P50/P99). The master-vs-PR fuzz is the on-demand
  script `scripts/v4/fuzz-inbox-counts-vs-master.ts` (needs `RUSTSALE_BASE_WORKER_BIN` + `RUSTSALE_WORKER_BIN`; kept out of
  `rul-core/worker/tests/` because the CI gate there fails on any skipped test).

* **Archived + newsletter (RS #479 PR B, Refs #478; Alice #519 N1, B1 of #518):** the inbox SQL of `inboxTop`, `inboxPage`
  and `inboxCounts` (normal and `channels` path) now knows `channel_conversations.status` and the `newsletter` kind.
  * **Archived:** every `kind IN ('direct', 'email_thread')` reference of a conversation (rows, reply targets, badges,
    unread, pin / mute, preview, `present`) adds `AND cc.status IS NOT 'archived'`; the group / newsletter arm filters its
    candidate CTE the same way. A customer or identity whose conversations are ALL archived has no row; a mixed customer
    keeps its active ones, and archived unread counts nowhere. Search and filters are host-side on rows: no change. A
    "Lưu trữ" tab / row is NOT in this PR (follow-up issue; no UI here).
  * **Newsletter:** has no identities / participants (#519), so it goes through the group arm `G` (shares its `LIMIT 500`):
    `kind: 'newsletter'`, `replyTargets: []`, a channel badge and an unread count like a group. It counts in `unread` and
    `byChannel` but NOT in `waiting` (it cannot be replied to); the host twin does the same (`isWaitingReply` is false for
    `kind === 'newsletter'`; `InboxKind` += `newsletter`). The open row has no reply target, so `ConversationScreen` reads its timeline (and marks it read) by the row's own
    `conversationId` (`newsletterConversationId`); the composer stays inert ("chưa có kênh để trả lời"). Fully styled newsletter UI
    (avatar, `isGroupConversation`, a tab) is the follow-up issue.
  * **Campaign:** `rul-core/campaigns/campaign_sched.rul` accepts `cc.status IN ('active', 'archived')` for the routing
    conversation (seg 8478 -> 9071 bytes; new SQL `(8478, 593)`; the old `(3394, 578)` stays as dead bytes).
  * **Dependency:** the CRM write of A1 (#518: archive / unarchive from the app-state sync) stays disabled until this PR is
    merged; with it merged, an archived conversation disappears from the inbox as above instead of staying visible.
  * **Offsets (appended at the END of the seg, 823153 -> 889244 bytes; no old offset moved or changed, old SQL stays as dead bytes):**

    | Piece | Offset | Length | Used by |
    |---|---|---|---|
    | `TOP` | 823153 | 24973 | `inboxTop` (was `(679175, 24169)`) |
    | `PAGE` | 848126 | 31646 | `inboxPage` (was `(785913, 30842)`) |
    | `HEAD` | 879772 | 2556 | `inboxCounts` normal path (was `(746396, 2446)`) |
    | `RC` | 882328 | 635 | `inboxCounts` normal path, rid part (was the first 571 bytes of `(816755, 4237)`) |
    | `REST` | 882963 | 3334 | normal and filtered path (was `(817326, 3317)`) |
    | `FIN` | 886297 | 483 | `inboxCounts` normal path, final `SELECT` (was the last 349 bytes of `(816755, 4237)`) |
    | `H3` | 886780 | 789 | `inboxCounts` `channels` path (was `H2` `(820992, 676)`) |
    | `P3` | 887569 | 1177 | `inboxCounts` `channels` path (was `P2` `(821668, 1113)`) |
    | `F3` | 888746 | 498 | `inboxCounts` `channels` path (was `F2` `(822781, 364)`) |

    `"telegram"` stays `(823145, 8)`. `region_decl` count of `rsale_worker` unchanged.
  * **No-change proof:** `scripts/v4/fuzz-inbox-counts-vs-master.ts` (master @ 81f265c vs this PR, DBs without archived /
    newsletter rows): 324 counts identical, 0 differences. Cost (P99 of 30 calls, this machine, 1,500 / 6,000 rows, master vs PR):
    `inboxPage` limit 50 25-26 / 51 ms vs 25-26 / 51 ms, `inboxCounts` 25 / 57 ms vs 25 / 56 ms; within noise.
  * **Tests:** `rul-core/worker/tests/inbox_archived_newsletter_rs479.test.ts` (archived out of page / top / counts / filtered
    counts, mixed customer, newsletter row + unread + not waiting, host-twin parity), and
    `rul-core/campaigns/tests/campaign_scheduler.test.ts` (archived routing conversation).

* **Archived tab, newsletter limit, case-insensitive status (RS #522, follow-up of #521):**
  * **`archived` arg of `inboxPage`:** optional number, default 0 (`{h, offset?, limit?, archived?}`; a non-number answers
    `-100`). With `archived: 1` the same SQL lists ONLY the archived conversations (`(x.status IS 'archived' COLLATE NOCASE) =
    COALESCE(?3, 0)`), so the rows keep their normal shape (badges, unread, reply targets). The host (`Conversations.inboxPage`,
    query `archived: true`, tab "Lưu trữ" in the `⋯` popover) reads them through the same slices; `inboxTop` and the counts are
    never asked for it (an archived read is not a default query and does not feed the channel list).
  * **Case-insensitive:** every `status IS NOT 'archived'` is now `IS NOT 'archived' COLLATE NOCASE` (the app-state sync may
    write `Archived`): `Archived` / `ARCHIVED` never leaks into the inbox, the top page or any count. The campaign scheduler
    `status IN ('active','archived')` is unchanged.
  * **Newsletter limit:** in the group arm `G` the candidates are ranked `PARTITION BY (kind = 'newsletter')` and cut with
    `g.rk <= 500`, so 500 newer groups no longer hide a newsletter: groups and newsletters have 500 each.
  * **Offsets (appended at the END of the seg, 889244 -> 952231 bytes; no old offset moved, the #521 pieces stay as dead bytes):**

    | Piece | Offset | Length | Used by |
    |---|---|---|---|
    | `TOP` | 889244 | 25317 | `inboxTop` (was `(823153, 24973)`) |
    | `PAGE` | 914561 | 32326 | `inboxPage` (was `(848126, 31646)`) |
    | `HEAD` | 946887 | 2630 | `inboxCounts` normal path (was `(879772, 2556)`) |
    | `RC` | 949517 | 665 | `inboxCounts` normal path (was `(882328, 635)`) |
    | `H3` | 950182 | 834 | `inboxCounts` `channels` path (was `(886780, 789)`) |
    | `P3` | 951016 | 1207 | `inboxCounts` `channels` path (was `(887569, 1177)`) |
    | `"archived"` | 952223 | 8 | the arg name read by `inboxPage` |

    `REST` (882963, 3334), `FIN` (886297, 483), `F3` (888746, 498) and `"telegram"` (823145, 8) are unchanged.
  * **"Chọn tất cả" (host only):** the platform filter keeps a mode (`rs.ui.inboxChannelsAll`), not today's list, so a platform
    that appears later (Telegram) stays counted; any other choice turns the mode off.
  * **Newsletter UI (host only):** avatar and `isGroupConversation` treat `kind: 'newsletter'` as a group-like chat (subline
    "Kênh", no "Thành viên nhóm").
  * **Tests:** `rul-core/worker/tests/inbox_archived_tab_rs522.test.ts` (5: `archived` / `Archived` / `ARCHIVED` out of the
    inbox, top and counts and in the `archived: 1` list, a wrong arg type, 500 groups + 3 newsletters), `app/MolIssue510PlatformFilter`,
    `MolIssue488InboxFilterCompact`, `MolIssue479NewsletterRow`, `ConvWorker`. No-change proof: `fuzz-inbox-counts-vs-master.ts`
    (#521 head 69320e7 vs this PR, DBs without archived / newsletter rows): 324 counts identical, 0 differences.

**Host** (`app/stores/convWorker.ts`, `inboxPage.ts`): `Conversations.inboxPage` calls `inboxTop` only when it has no
cursor and the query is the default one; the page it returns is `{items, total, nextCursor}` with the cursor `pageInbox`
would write for the last row, so the second page, a filter, a search and any other sort keep reading the slices of
`inboxPage` (they need the whole list). A `-104` (a binary without the op) is remembered for `UNSUPPORTED_OP_RETRY_MS` (30 s), then the
op is asked again, so a worker upgraded in place is used without restarting the app (RS #506 N3); until then the slices are read; a `-102` falls back for that call only; any other error reaches the screen.
`Conversations.inboxCounts` works the same way with `conversations.inboxCounts`: one call (RS #517: also with platforms, which
go in `channels`); on `-104` (remembered), `-102`, or a platform-filtered reply without `filtered: 1` (a binary from before
#517) the host reads the slices and counts with `inboxCounts(rows, readKey, channels)`, which gives the same numbers
(the slices hold at most 1,500 rows; the worker's filtered count has no such ceiling). A reply of the wrong
shape reaches the screen as an error. The fallback also fills the row and channel caches (`rememberInboxRows`); the fast
path does not, because no row is read (`inboxTop` and the page reads fill them).

## 13. Quick templates: `conversationActions.*QuickTemplate*` (issue #174, W3-rul, first slice)

Source: `rul-core/conversations/src/db/quick.rs`; tests: `rul-core/conversations/tests/db_quick.rs` (every op, every
v3 error text, wrong-type requests, against a real SQLite file). They are `rustsale_crm_exec` ops on the table
`conversation_quick_templates`. Replies are `{"ok":…}` or `{"err":"<v3 message>"}` (the worker returns the string as an
app error); a wrong-type request is `-100`. A `QuickTemplate` is the camelCase JSON of v3 `ConversationQuickTemplate`:
`{id, shortcut, title, bodyText, category|null, isActive (bool), usageCount, lastUsedAt|null, createdAt, updatedAt}`.

Limits (v3, plus one v4 cap): shortcut 1..=32 characters, title 1..=100, body 1..=4000, **category at most 200** (v4 only, #257 review N1: v3 had no cap, so two ~500 KB categories made every page of the list far too large; error `Category length must be at most 200 characters`), at most 500 active templates.

| Op (group) | Request (besides `h`) | `ok` |
|---|---|---|
| `conversationActions.quickTemplates` (read) | `includeInactive?` (false), `category?` (case-insensitive match), `limit?` (0 or absent = all), `offset?` | `[QuickTemplate]` ordered by `shortcut`, then `id` |
| `conversationActions.createQuickTemplate` (effect) | `shortcut`, `title`, `bodyText` (alias `content`), `category?` | the new `QuickTemplate` |
| `conversationActions.updateQuickTemplate` (effect) | `id`, `shortcut`, `title`, `bodyText` (alias `content`), `category?`, `isActive?` (true) | the updated `QuickTemplate` |
| `conversationActions.deleteQuickTemplate` (effect) | `id` | `true` |
| `conversationActions.markQuickTemplateUsed` (effect) | `id` | `true`; `usageCount + 1`, `lastUsedAt` and `updatedAt` set; an inactive template is not found |

Rules (v3 `conversation::quick_templates`): `shortcut` is trimmed, stripped of leading `/`, trimmed and lower-cased;
`title` and `bodyText` are trimmed; an empty or blank `category` is stored as `NULL`. Lengths (in characters): shortcut
1..=32, title 1..=100, body 1..=4000. At most 500 active templates. An active shortcut is unique; an inactive template
that owns the shortcut is deleted and replaced. Error texts (all `err` strings): `Shortcut length must be between 1 and 32
characters`, `Title length must be between 1 and 100 characters`, `Body length must be between 1 and 4000 characters`,
`Template limit of 500 active templates reached` (create, or update that re-activates), `Template with this shortcut
already exists` (create), `Shortcut already in use by another template` (update), `Template not found` (update, delete,
markUsed). The checks run in that order.

Deviations (flagged in the PR):

1. No `searchQuery`: the TSX ranks client-side (`QuickTemplatesPanel.tsx`), so the list takes `includeInactive`,
   `category`, `limit` and `offset` only. Paging by `limit`/`offset` because the order is `shortcut`, not id, and the
   1 MB reply cap (-102) could be hit with about 250 maximal templates.
2. The shortcut is lower-cased with the module's `ulow` (BMP-only, as for the lead keys), not full Unicode
   `to_lowercase`; SQLite `length()` counts characters up to the first NUL.
3. Every write runs in one `BEGIN IMMEDIATE` transaction, so the limit and the uniqueness check cannot interleave with
   another writer; v3 ran them as separate statements.
4. `bodyText` is the v4 name; `content` (the v3 request name) is accepted as an alias when `bodyText` is absent.

## Templates, folders, email templates, SMTP accounts: `templates.*` (issue #176, W4-rul, first slice)

Source: `rul-core/conversations/src/db/templates.rs` (ops) and `db/tx.rs` (transaction helpers);
tests: `rul-core/conversations/tests/db_templates.rs` (every op, wrong-type requests, a rusqlite
second connection for the stored data, and a comparison with the v3 reader `get_templates`). All ops
are `crm` entry ops. Replies are `{"ok":…}` or `{"err":"<v3 message>"}`; wrong types are `-100`.
Records keep the v3 snake_case field names. The v4 DB is single-tenant, so there is no `tenant_id`.
Every write runs in one `BEGIN IMMEDIATE` transaction; a rejected write changes nothing.

| Op | Request (besides `h`) | `ok` |
|---|---|---|
| `templates.list` (read) | `channel?`, `folder_id?`, `unfiled?`, `stage?`, `search_query?`, `tag?`, `limit?`, `offset?` | `[Template]`, newest `updated_at` first, then id desc |
| `templates.folders` (read) | `limit?`, `offset?` | `[{id,name,color,created_at,updated_at}]` by name, id |
| `templates.emailTemplates` (read) | `limit?`, `offset?` | `[{id,name,subject,content,created_at}]` by id |
| `templates.smtpAccounts` (read) | `limit?`, `offset?` | `[{id,name,host,port,username,from_email,from_name,security}]` by id; **never the password** |
| `templates.createTemplate` | `folder_id?`, `name`, `channel`, `stage?`, `subject?`, `content`, `media_url?`, `ai_prompt?`, `tags_json?` | new id |
| `templates.updateTemplate` | `id` and the members of `createTemplate` (every column is rewritten, an absent optional one becomes `null`) | `true`; missing: `template N not found` |
| `templates.deleteTemplate` | `id` | `true`; missing: `template N not found` |
| `templates.incrementUsage` | `id` | `true`; bumps `usage_count`, `last_used_at`, `updated_at`; a missing id is not an error (v3) |
| `templates.createFolder` / `templates.deleteFolder` | `name`, `color?` / `id` | new id / `true`; delete first unfiles its templates; missing: `template folder N not found` |
| `templates.createEmailTemplate` / `updateEmailTemplate` / `deleteEmailTemplate` | `name`, `subject`, `content` / `id` and the same / `id` | new id / `true` / `true`; missing: `email template N not found` |
| `templates.saveSmtpServer` | `id?` (update when > 0), `name`, `host`, `port`, `from_email`, `username?`, `password?`, `from_name?`, `security?`, `created_at?` | the id; blank `password` on an update keeps the stored one; `port is out of range` (not 1..=65535) comes before `SMTP server N not found` |
| `templates.deleteSmtpServer` | `id` | `true`; missing: `SMTP server N not found` |

`createTemplate` / `updateTemplate` check the channel in the transaction (`zalo`, `whatsapp`,
`messenger`, `facebook`, `email`, as stored; v3 text `invalid template channel: expected one of …`).
`templates.list` filters follow v3 `get_templates`: `channel` and `stage` ignore blank and `all`
(`channel` is case-insensitive), `folder_id` > 0 is an equality and `-1` is "no folder" (`0` does not
filter), `unfiled` true/false is "no folder"/"has a folder", `search_query` is a `LIKE` over name,
content and subject, `tag` a `LIKE` over `tags_json`. They are flat members next to `h`.

All four lists take `limit` / `offset` so a long table is read in pages under the 1 MB reply cap (no
`limit`, or `0`, answers every row).

Deviations (flagged in the PR):

1. A database failure other than "not found" (for example a `folder_id` that does not exist) answers
   the Rul text `Database query error: …`, not the v3 `Database error: …`.
2. Negative ids are not range-checked: a `delete` or `update` of one is "not found"; `folder_id` on a
   write must be a non-negative integer (anything else is `-100`).
3. `templates.template` (one template by id) is not ported: nothing calls it.
4. `tx.rs` repeats the transaction helpers of #174's `quick.rs`; they are to be merged into one module
   once #174 lands.
5. The campaigns and outreach-template ops of #176 (`campaigns.*`) are the second slice.

## 14. Group members and managed accounts (issue #174, W3-rul, slice 2)

Source: `rul-core/conversations/src/db/network.rs`; tests: `tests/db_network.rs` (compares every answer with the v3
functions on the same database). All three ops are `read` ops (WORKER_PROTOCOL §3, pool `READ_OPS`) and answer one JSON
array built by one statement. Nothing here talks to a network; whatever needs a live client (`deepScan`, `sync`,
send, disconnect) stays in the engine sidecar.

| Op | Request | Answer | v3 |
| --- | --- | --- | --- |
| `conversationNetwork.groupMembers` | `{h, conversationId}` | `[{identity_id, external_id, display_name, avatar_url, participant_role, lead_id, lead_name, categories:[{id, name}]}]` | `commands::get_group_members_unrestricted` (`fetch_group_members_impl`) |
| `conversationNetwork.whatsappAccounts` | `{h}` | `[{id, provider_account_key, display_name, phone_number}]` | `WhatsAppSupervisor::get_connected_accounts` |
| `zalo.accounts` | `{h}` | `[{accountKey, displayName, avatar, authStatus, authCheckedAt, authError, runtimeStatus, lastConnectedAt, lastError}]` | `commands::get_managed_zalo_accounts_internal` |

The key names are the ones the v3 structs serialize (`GroupMemberDetail` and `ConnectedWhatsAppAccount` have no
`rename_all`, so they are snake_case; `ManagedZaloAccount` is camelCase), so the TSX callers do not change.

**Group members.** The UIDs are the ones v3 `collect_group_member_local_evidence` finds in the conversation:
participants who have not left, message senders, mentions (identity UID, else the mention's own `external_id`), live
reactions and quote owners. A UID is trimmed and dropped when empty or `0`, `-1`, `null`, `undefined` in any ASCII
case. Each UID is resolved to one identity of the conversation's channel (default `zalo` when the conversation is
unknown) with the v3 ranking, its role is the best participant row (not left first, admin, deputy, other), and the
list is ordered admin, deputy, other, then by display name. A conversation with no UID, or one that does not exist,
is `[]`. A negative `conversationId` is `-100`.

**WhatsApp accounts.** Enabled `whatsapp` channel accounts whose `connection_status` is `connected` or `synced`, by
id, with the phone number of their session (a missing session is `null`).

Differences from v3 (accepted, tested where noted):

1. `TRIM` of a UID uses the Unicode whitespace set of Rust `str::trim` (`WS`), like `inbox_page.rs`.
2. Members that tie on role and name are ordered by external id; the categories of a lead are ordered by category
   id. v3 leaves both in SQLite's order (the primary key order of `lead_categories`, which is the same).
3. A UID stored as a non-text value is compared as stored; v3 fails the whole call when it cannot read a UID as text.

## Campaigns: `campaigns.*` (issue #176, W4-rul, second slice, stacked on #264)

Batch 1: Zalo outreach templates (`outreach_templates`), built from the same generic helpers as
`templates.*` (`db/campaigns.rs` reuses `define_list` / `define_create` / `define_update` /
`define_by_id`). Records keep the v3 names; the v3 text is `outreach template N not found`.

| Op | Request | Reply |
|----|---------|-------|
| `campaigns.outreachTemplates` (read) | `limit?`, `offset?` | `[{id, name, content, image_url, created_at}]` by `id` |
| `campaigns.createOutreachTemplate` | `name`, `content`, `image_url?` | new id |
| `campaigns.updateOutreachTemplate` | `id`, `name`, `content`, `image_url?` | `true`; missing: `outreach template N not found` |
| `campaigns.deleteOutreachTemplate` | `id` | `true`; missing: same text |

The v3 list has no `ORDER BY`; Rul orders by `id` so pages are stable.

Batch 2: WhatsApp campaign reads and state changes (`whatsapp_outreach_campaigns`,
`whatsapp_campaign_recipients`), from v3 `conversation::whatsapp::campaign`.

| Op | Request | Reply |
|----|---------|-------|
| `campaigns.whatsappCampaign` (read) | `id` | the campaign; missing: `Database query error: Query returned no rows` (the `leads.get` text) |
| `campaigns.whatsappCampaigns` (read) | `limit?`, `offset?` | campaigns, newest first |
| `campaigns.whatsappCampaignRecipients` (read) | `campaign_id`, `limit?`, `offset?` | recipients by `id` (default 100, at most 1000) |
| `campaigns.createWhatsappCampaign` | `name`, `assigned_account_ids`, optional delays / burst / quiet hours / `timezone` / `template_id` | the new id (`draft`); errors are the v3 ones: `Invalid campaign: name must not be empty`, `Invalid campaign: at least one WhatsApp account is required; ...`, `Invalid rate limit delays: ...`. A negative account id, burst limit or pause is a bad request (`-100`) here; v3 stored it |
| `campaigns.populateWhatsappCampaignRecipients` | `campaign_id`, `recipients:[{lead_id?, recipient_phone_raw, template?, lead_vars?:{k:string}}]`, `template?` | rows inserted (`INSERT OR IGNORE`, one `BEGIN IMMEDIATE` transaction) and campaign counters refreshed (a `running`/`queued` campaign with no active recipient left and previous `total_recipients > 0` transitions to `completed`). Each recipient is normalized to E.164 (default country `84`) + direct JID, checked against `contact_suppression_list` (`channel = 'whatsapp'`), and rendered in-worker by `rt::render_tpl` (`[key]` case-insensitive trimmed substitution, then nested `{a|b}` spintax using a deterministic LCG seeded from `(campaign_id, lead_id ?? index)` so retries produce the same message). Coded errors (all roll back): `template_too_deep` (> 8 nested `{..}` after substitution) and `template_too_long` (> 8192 bytes); non-string `lead_vars` values or malformed entries answer `-100` |
| `campaigns.pauseWhatsappCampaign` | `id` | `true`; only `running`/`queued`/`draft` change, a missing id is still `true` (as v3) |
| `campaigns.resumeWhatsappCampaign` | `id` | `true`; missing: `Database query error: Query returned no rows` (the `leads.get` text); no valid account: `Invalid campaign: at least one valid WhatsApp account is required to start the campaign`; only `paused`/`draft` become `queued` |
| `campaigns.cancelWhatsappCampaign` | `id` | `true`; status `cancelled`, `pending` recipients `skipped` (`campaign_cancelled`), counters refreshed |

`assigned_account_ids` is a JSON array (v3 reads a malformed list as `[]`), `quiet_hours_enabled` a
boolean. Timestamps written by these ops are `YYYY-MM-DDTHH:MM:SS.mmm+00:00` (v3 `chrono` RFC 3339
has nanoseconds). `start_whatsapp_campaign` starts the network worker and stays out of Rul.

Batch 3: unified (multi-step) campaigns (`campaigns`, `campaign_steps`, `campaign_executions`),
from v3 `campaign::commands`; source `db/unified.rs`. Timestamps are the v3 `YYYY-MM-DDTHH:MM:SSZ`.

| Op | Request | Reply |
|----|---------|-------|
| `campaigns.unifiedCampaigns` (read) | `limit?`, `offset?` | campaigns, newest first (v3 has no paging) |
| `campaigns.unifiedCampaignSteps` (read) | `campaign_id` | live (not retired) steps by `step_order`, then `id`; unknown campaign: `Campaign N not found`, never an empty list |
| `campaigns.startUnifiedCampaign` | `id` | `true`, status `ACTIVE`; missing: `Campaign N not found` |
| `campaigns.pauseUnifiedCampaign` | `id` | `true`, status `PAUSED`; missing: `Campaign N not found` |
| `campaigns.deleteUnifiedCampaign` | `id` | `true`; steps and executions cascade (`ON DELETE CASCADE`); missing: `campaign N not found` (lower case, as v3 `db_write_error`) |
| `campaigns.enrollLeadsIntoCampaign` | `campaign_id`, `lead_ids` | number of leads enrolled: one `PENDING` execution per lead at the first live step (due after its `delay_minutes`, `target_phone` from the lead), journey stage `ENROLLED`; empty list: `0`; no live step: `Campaign N has no steps defined. Cannot enroll leads.`. Deviation from v3: one transaction, so an unknown lead rolls everything back (v3 keeps the earlier leads) |
| `campaigns.unifiedCampaignSaveImpact` (read) | `campaign_id`, `steps` | live steps the submitted list drops that still have `PENDING` customers: `[{step_id, step_order, channel, pending_leads}]`; plan errors as v3 (`Invalid step id N: it is not a step of campaign C`, `Invalid steps: step id N appears twice`); unknown campaign: `Campaign N not found` |
| `campaigns.unifiedCampaignAnalytics` (read) | `campaign_id` | v3 `CampaignAnalytics` in one query: `total_enrolled` (distinct leads), `total_steps` (live), `total_executions`, `pending/sent/delivered/replied/failed/skipped_count`, `converted_count` (leads with a deal at WON, CLOSED_WON or QUALIFIED), `response_rate` (replied over sent+delivered+replied, percent), `conversion_rate` (converted over enrolled, percent), `step_breakdown`; unknown campaign: `Campaign N not found`. Deviation: rates are printed by SQLite with 15 significant digits (v3 prints 17) |
| `campaigns.saveUnifiedCampaign` | `campaign`, `steps`, `confirm_remove_pending?` | the campaign id. One transaction (v3 `save_unified_campaign_internal`): campaign insert/update (`updated_at` now), removed live steps: `PENDING` executions `CANCELLED` with `Step removed while editing the campaign`, step kept as retired when it has executions, deleted otherwise; submitted steps with an id of the campaign are updated, the others inserted. Errors: `Campaign N not found`, the two plan errors of `unifiedCampaignSaveImpact`, `Confirmation required: ...` (v3 text). Deviation: a step update is scoped to the campaign (v3 updates by step id only), and a new campaign ignores submitted step ids as in v3 |

## Settings and AI proposals: `settings.*`, `ai.*` (issue #179, W5-rul)

Source: `rul-core/conversations/src/db/settings.rs` and `db/ai.rs` (ops), `db/tx.rs` (transaction
helpers); tests: `rul-core/conversations/tests/db_settings.rs` and `db_ai.rs` (every op, wrong-type
requests, a rusqlite second connection for the stored data, and comparisons with the v3 functions of
`rustsale-core`). All ops are `crm` entry ops. Replies are `{"ok":…}` or `{"err":"<v3 message>"}`;
wrong types are `-100`. Records keep the v3 snake_case field names. Every write runs in one
`BEGIN IMMEDIATE` transaction; a rejected write changes nothing.

| Op | Request (besides `h`) | `ok` |
|---|---|---|
| `settings.currency` (read) | none | `{base_currency, exchange_rate}`; `VND` and `25400` when nothing valid is stored |
| `settings.updateCurrency` | `base_currency`, `exchange_rate` (JSON number) | the new `{base_currency, exchange_rate}`; `Invalid currency '<x>': RSale CRM currently only supports 'VND' and 'USD'`, `Exchange rate must be a positive number` |
| `settings.notifications` (read) | none | `{enabled, sound_enabled, privacy_mode, mute_groups}`; `true,true,false,false` when nothing valid is stored |
| `settings.updateNotifications` | `enabled`, `sound_enabled`, `privacy_mode`, `mute_groups` (all booleans, all required) | `true` |
| `settings.tray` (read) | none | `{close_to_tray, dnd_enabled}`; `true,false` when nothing valid is stored |
| `settings.setCloseToTray` / `settings.setDoNotDisturb` | `enabled` | `true`; keeps the other stored flag |
| `settings.language` (read) | none | `{language}`: `en` or `vi` (a missing or unknown stored value reads `vi`) |
| `settings.setLanguage` | `language` (trimmed; `''`, `vi`, `en` in any case) | the new `{language}`; `Invalid language '<x>': RSale CRM supports 'vi' and 'en'` |
| `ai.proposals` (read) | `status?` (`ALL`, blank, or one of `APPROVED`/`REJECTED`/`APPLIED`/`PENDING`, any case), `limit?`, `offset?` | `[AiActionProposal]`, newest id first; `Invalid status '<x>'. Must be ALL or one of: ["APPROVED", "REJECTED", "APPLIED", "PENDING"]` |
| `ai.editProposal` | `proposal_id`, `content` (trimmed, 1..=8000 characters) | `true`; only a `PENDING` proposal: `AI proposal N not found`, `AI proposal N is already <S>; only a pending proposal can be edited` |
| `ai.reviewProposal` | `proposal_id`, `status`, `reviewer` (trimmed) | `true`; sets `status`, `reviewed_by`, `reviewed_at`; v3 flow `PENDING→APPROVED|REJECTED`, `APPROVED→APPLIED|REJECTED|PENDING`, `REJECTED→PENDING`, `APPLIED` final, else `AI proposal N is already <S>; its status cannot change to <T>[ (allowed: …)]` |
| `ai.leadEvidenceContext` (read) | `lead_id` | the v3 `LeadEvidenceContext` (lead, latest deal, journey, last 15 non-empty messages oldest first, `known_products`, `categories`, `verified_channels`); missing lead: `Lead with ID N not found` |

`AiActionProposal` is `{id, lead_id, conversation_id, platform, proposed_content, reasoning, status,
reviewed_by, reviewed_at, created_at}`. `ai.proposals` takes `limit` / `offset` (a v4 extra: v3 has
no paging) so a long table is read in pages under the 1 MB reply cap (no `limit`, or `0`, answers
every row).

Deviations (flagged in the PR):

1. **The tray and notification settings of v3 live in memory** (`TrayState`, `NotificationManager`),
   loaded from `app_metadata` keys `tray_config` / `notification_settings` at startup; the native
   shell reads them from there (close-to-tray, do-not-disturb, notification sounds). These ops only
   read and write the stored rows, so a shell that keeps its own copy sees a change after a restart
   or a refresh only. v3 also emits the `tray-dnd-changed` event, which a worker cannot. Route the
   five tray / notification ops to the worker only together with a native sync hook.
2. `settings.updateCurrency` stores the rate as the number text of the request (`25400.0` stays
   `25400.0`; v3 stores `25400`); a stored rate of more than 15 digits is read back exactly, not
   rounded. A stored rate is read like v3 reads any `f64` text (zero and negative values included),
   except text that is not a JSON number (`+3`, `.5`, `5.`, `inf`) or not finite, which reads as the
   default `25400` here (v3 parses the first three).
3. `ai.reviewProposal` and `ai.editProposal` answer `AI proposal N has an unknown status; …` when the
   stored status is none of the four (v3 echoes the stored text).
4. `ai.leadEvidenceContext` lists `categories` by category id and `verified_channels` by name
   (v3 has no `ORDER BY`; its plans give the same order). Text trimming of message text and
   `content` is ASCII-whitespace for the SQL parts and `rt.trim` for the request strings.
5. `autostart`, `setAutostart` and `Ai.pendingProposals` stay native.

## 15. Facebook: `facebook.*` (issue #180, W6-rul)

Source: `rul-core/conversations/src/db/facebook.rs`; tests: `tests/db_facebook.rs` (compares every answer with the
v3 functions of `rustsale-core` on the same database). The contract is the one of `docs/v4/w6-tsx-facebook.md`
(PR #297): twelve ops, every one takes `h`, members are snake_case, a member that is `null` is not sent. The page
access token (`access_token_encrypted`) is never selected, so no answer can carry it.

| Op | Group | Request | Answer | v3 |
| --- | --- | --- | --- | --- |
| `facebook.accounts` | read | `{h, limit?, offset?}` | `[{channel_account_id, page_id, page_name, avatar_url, token_status, granted_scopes, runtime_status, last_connected_at, last_error, updated_at}]` by `lower(page_name)`, `page_id`; the TSX probe is `{limit: 1}` | `commands::get_managed_facebook_accounts_internal` (camelCase there) |
| `facebook.deleteAccount` | effect | `{h, page_id}` | `true` | `commands::delete_facebook_account_internal` |
| `facebook.schedulePost` | effect | `{h, draft_group_id?, channel_account_id, page_id, post_type, message, link_url?, media_paths?, scheduled_publish_time?}` | new id | `schedule_facebook_post_impl` |
| `facebook.publishPostNow` | effect | `{h, id}` | `bool` (a row changed) | `publish_facebook_post_now_impl` |
| `facebook.scheduledPosts` | read | `{h, page_id?, limit?, offset?}` | `[{id, draft_group_id, channel_account_id, page_id, post_type, message, link_url, media_paths, scheduling_mode, scheduled_publish_time, remote_post_id, status, error_code, error_message, created_at, updated_at}]`, newest first | `list_facebook_scheduled_posts_impl` |
| `facebook.cancelScheduledPost` | effect | `{h, id}` | `bool` | `cancel_facebook_scheduled_post_impl` |
| `facebook.createCommentAutomation` | effect | `{h, channel_account_id, page_id, rule_name, post_ids?, keywords?, match_mode?, auto_like?, public_reply_template?, private_reply_template?, is_enabled?}` | new id | `create_comment_automation_impl` |
| `facebook.commentAutomations` | read | `{h, page_id?, limit?, offset?}` | `[{id, channel_account_id, page_id, rule_name, post_ids, keywords, match_mode, auto_like, public_reply_template, private_reply_template, is_enabled, created_at, updated_at}]`, newest id first | `list_comment_automations_impl` |
| `facebook.updateCommentAutomation` | effect | `{h, id, rule_name, post_ids?, keywords?, match_mode?, auto_like?, public_reply_template?, private_reply_template?, is_enabled?}` | `bool` (`false` is not an error) | `update_comment_automation_impl` |
| `facebook.deleteCommentAutomation` | effect | `{h, id}` | `bool` | `delete_comment_automation_impl` |
| `facebook.commentLogs` | read | `{h, page_id?, limit?, offset?}` | `[{id, comment_id, page_id, post_id, sender_psid, sender_name, comment_text, automation_id, like_status, public_reply_status, private_reply_status, skip_reason, error_message, created_at, updated_at}]`, newest id first | `list_comment_logs_impl` |
| `facebook.pageHealth` | read | `{h, page_id}` | `{page_id, token_status, granted_scopes, active_scheduled_count, active_automations_count, updated_at}`; unknown page: `{err:"Page token not found: Query returned no rows"}` | `get_facebook_page_health_impl` |

**Not Rul worker ops (#288).** `saveAccount` (Graph API token exchange and encryption), `discoverPages` (Graph API),
`syncConversations` (network sync) and `ingestWebhookEvents` (the webhook path, not an app call) need the network
or the engine and stay native. They are not defined here; a request for one is `-104`.

**Rules kept from v3.**

- `schedulePost`: the draft group and the idempotency key are new UUID v4 values unless a draft group is given;
  `media_paths` is stored as compact JSON. With a time, the seconds from now (truncated) decide the mode and status:
  more than 30 days is `local_queued` / `queued`, 10 minutes up to 30 days is `meta` / `queued`, less than 10
  minutes ahead is `local_queued` / `queued`, in the past is `local_queued` / `overdue_prompt`; no time is `meta` /
  `draft`. The time is checked before the channel account (the v3 order). The account is the requested one when it is
  a `messenger` / `facebook` account of the page, else the page's account; none is
  `No linked Facebook channel account found for page_id '<id>'. Please connect your Fanpage in Settings first.`
  A failed call writes nothing.
- `publishPostNow` moves a `draft`, `failed`, `queued` or `overdue_prompt` post to `queued` for Meta now (clears the
  time, owner, claim and retry); `cancelScheduledPost` deletes a `draft`, `queued` or `overdue_prompt` post.
- `scheduledPosts` reads the newest 100 posts (v3 `LIMIT 100`) and a page is cut from them, so the cap holds across
  pages. A `media_paths_json` that is not a JSON array of strings is `[]`.
- Automations: `post_ids` and `keywords` default to `[]`, `match_mode` to `contains`, `auto_like` and `is_enabled`
  to `true`. An update changes only the rule members (not the page or the channel account).
  A stored `post_ids_json` / `keywords_json` that is not an array of strings is `[]`.
- `commentLogs`: `limit` defaults to 50 and is clamped to 1..200.
- `accounts`: `granted_scopes_json` that is not a JSON array of strings is `["invalid_scope_metadata"]`;
  `page_name` is the channel account's display name, else the page id.
- `deleteAccount` runs the six v3 statements in one transaction: it drops the token row, marks the channel account
  `disconnected`, fails the open upload sessions and the open scheduled posts (with the v3 messages for
  `scheduled_on_meta` and `delivery_unknown`).

**Differences from v3** (accepted):

1. A database CHECK failure (an unknown `post_type` or `match_mode`) answers `{err}` with the Rul database text, not
   the rusqlite text.
2. `scheduled_publish_time` must be an RFC 3339 date-time with a `T`, a `Z` or `±HH:MM` offset and a value SQLite
   can read; that is a little stricter than chrono (which also accepts a space or lower-case `t`).
3. Ties on `created_at` in `scheduledPosts` are broken by id (newest first); v3 leaves them in SQLite's order.
4. A negative `limit` or `offset` is `-100` (v3 clamps `commentLogs`); `page_id: ""` means every page (v3 would
   match nothing).
5. `scheduledPosts`, `commentAutomations`, `commentLogs` and `accounts` take `offset` (paging under the 1 MB reply
   cap, `-102`); v3 returns one list.
6. The host falls back to the native Facebook path on `-104` (an image without these ops), so the TSX probe
   `facebook.accounts {limit:1}` decides per app start whether Facebook runs on the Rul worker.

## 16. Scraper jobs and administrative catalog (issue #181, W7-rul)

Eight of the 10 ops in `docs/v4/w7-tsx-scraper.md` (PR #302); `googleMaps.resultsPage` and
`googleMapsMore.planGrid` (float trigonometry, Unicode folding and the 25-column keyset cursor) are
served by `rsale-engine` (#182 slice C), so the worker's two keys go back to `SCRAPER_ENGINE_FALLBACK`.
Records keep the v3 snake_case names and error text (`google_maps_jobs::repository`,
`administrative_catalog::repository`). The TSX probes are all-or-nothing per group, so this PR stays
behind the engine slice for the same two groups.

**Two database files.** `google_maps_scrape_*` lives in `rsale.db` (per-user `users/<user_id>/rsale.db` on desktop across Linux/macOS/Windows); `administrative_catalog_*` lives in
`administrative-catalog/catalog.db` (as in v3). The ops do not `ATTACH`: the caller opens each file with
`db.open` and passes the matching handle as `h` (`googleMaps.*` the `rsale.db` handle,
`googleMapsMore.*` the `catalog.db` handle). `workerWire.ts` needs a second `DbRef` for the catalog.

| Op | Request (besides `h`) | `ok` |
|---|---|---|
| `googleMaps.listJobs` (read) | `limit?`, `offset?` | `[ScrapeJob]`, `created_at` desc then id desc; no `limit`, or `0`, answers every row |
| `googleMaps.getJob` (read) | `job_id` | `ScrapeJob` (`bbox` the stored array, `headless` and `coverage_truncated` booleans); missing: `scrape job <id> was not found` |
| `googleMaps.deleteJob` (effect) | `job_id` | `true`; one `BEGIN IMMEDIATE` transaction; missing: `scrape job <id> was not found`; status not in `partial, completed, failed, cancelled`: `only terminal jobs can be deleted` |
| `googleMapsMore.countryStatus` (read) | `country_code` | `AdministrativeCountryStatus`; no row is `state:"not_loaded"`; bad code: `country code must be a two-letter ISO code` |
| `googleMapsMore.areas` (read) | `country_code`, `parent_id?`, `limit?`, `offset?` | `[AdministrativeAreaSummary]` children of `parent_id` (the roots when absent), v3 order; `limit` absent or `0` is 500, above 500: `administrative catalog result limit must be between 1 and 500` |
| `googleMapsMore.presetProvinces` (read) | none (no handle) | `{<name>:{minLat,maxLat,minLng,maxLng}}` of the 63 provinces, the v3 `get_preset_provinces` literal (keys in `serde_json` order) |
| `googleMapsMore.countries` (read) | none (no handle) | `[AdministrativeCountry]` of the bundled GeoNames list (`bundled_countries`: ~250 rows, name then code, in one reply of about 36 KB) |
| `googleMapsMore.searchAreas` (read) | `country_code`, `query`, `limit?`, `offset?` | `[AdministrativeAreaSummary]`; empty query `[]`; over 200 characters: `administrative catalog query exceeds 200 characters` |

Differences from v3: `lower()` of SQLite folds ASCII only, v3 folds all Unicode, so a query with an upper-case
non-ASCII letter can miss until it is lower-cased by the caller; the terminal status list follows v3
(`partial`), not the `partial_completed` wording of the TSX doc.

Not here (engine, #182 slice C): `googleMaps.resultsPage`, `googleMapsMore.planGrid`, `resolveBounds`,
`geocodeBbox`. The two static ops embed their data in `src/db/scraper_data.rs` (copied from
`commands::get_preset_provinces` and `resources/geonames-country-info.txt`); update both together.
