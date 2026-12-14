# RustSale v4 — `rustsale-rul-worker` stdio protocol (v1, #157)

Status: **v1** from the #157 spike (PR #161), the Phase 2 boundary between the pure-TSX NSH app and the
Rul core. Source: `rul-core/src/rustsale_worker.rls` → `scripts/v4/build-rul-worker.sh`. The module began as
output of the Rust generator `rul-core/conversations/src/worker.rs`; since RS-V4 #354 the generator is retired and
the `.rls` is **hand-maintained pure Rul** (no `gen-worker` sync check; CI builds and verifies it for all four
targets with `package-rul-worker.sh` + `verify-rul-worker.sh`). New ops are added to the `.rls` directly (a new
function must be inserted *before* `w_main`, which stays the last function, i.e. the entry point). Reference client:
[`rul-core/worker/conformance/worker.ts`](../../rul-core/worker/conformance/worker.ts) (conformance tests in the same
folder; the app's pooled client is P2-1, #166). Measurements:
[`spike-157-results.md`](spike-157-results.md).

## 1. Process and transport

- The app spawns one worker per pool slot, **by the absolute path of the worker that ships in the
  package** (#241). Example:
  `process.spawn("/opt/rustsale-v4/rustsale-rul-worker", [], { lines: true, stdin: "pipe" })`.
  The path is `WORKER_PROGRAM` in `app/worker/locate.ts` (the Linux package installs the worker next
  to the runner, `packaging/linux/common.sh`). The app never looks the worker up in `PATH`, so a
  same-named program earlier in `PATH` (for example in `~/.local/bin`) cannot run in its place.
  A bare or relative `PoolOptions.command` is refused with `SPAWN_FAILED`; tests and development
  builds pass the absolute path of the worker they built. A missing file ends in `SPAWN_FAILED`
  with a message that names the path and says to reinstall.
  `nsh.json` has **no `"rust"` field**. It grants
  `capabilities.process.execute: ["/opt/rustsale-v4/rustsale-rul-worker"]` (exact match of the
  command string; `scripts/v4/nsh-capabilities` fails if the code and the grant differ, or if the
  worker is named without a path).
- Transport: **NDJSON over stdin/stdout**, UTF-8, one JSON object per line ending in `\n`. A
  trailing `\r` is stripped, so CRLF senders work. There is no network port and no shared memory.
- stderr is not part of the protocol.
- The worker's working directory is the one the host gives it (NSH: the app's data dir), and it is
  the **data dir** of the worker: `db.open` only accepts paths inside it. A path must be
  **relative** (no leading `/` or `\`, no drive letter or other `x:` prefix), must not start with
  `file:` (any case), must have no `..` segment (`/` and `\` both separate segments), and must not
  contain a NUL byte. Anything else is refused before SQLite sees it (§4). The file is opened with
  `SQLITE_OPEN_NOFOLLOW`, so the database file itself must not be a symlink. Sub-folders are fine
  (`db/main.db`); the worker does not create them.

## 2. Messages

Request (app → worker):

```json
{"id": 7, "op": "leads.page", "args": {"h": 1, "query": {"sort": "name"}, "limit": 50}}
```

| Field | Rule |
|---|---|
| `id` | A number, string or `null`. It is copied back **verbatim** (raw JSON text, at most 128 bytes). Any other type, or a longer value, gets `-107`. |
| `op` | A string, required. Routing is described in §3. |
| `args` | An object, or absent (treated as `{}`). `"args": null` is not an object and gets `-100`. |

Response (worker → app), always one line per request line:

```json
{"id": 7, "ok": {"items": [...], "total": 400, "nextCursor": "..."}}
{"id": 7, "err": {"code": -104, "message": "unsupported op"}}
{"id": 7, "err": "Database query error: Query returned no rows"}
```

- `ok`: the op's result.
- `err` as an **object** `{code, message}`: a protocol or worker error (§4). `code` is negative.
- `err` as a **string**: an application (domain) error from the op. It is the legacy v3 message,
  the same text the RLFX `{"err":"…"}` path returns (`rul-core-db.md` §1).
- When the request has no `id`, or the line could not be read far enough to recover it (invalid
  JSON, an invalid `id`, a line over the parser limit or the line buffer), the reply carries
  `"id": null`. Because replies come strictly in request order (below), the reference client
  rejects its **oldest pending call** with that error; with no call pending the line is reported to
  `onStray`. A client must never leave a call waiting for an `id:null` reply.
- Empty lines get no reply. A last line without `\n` when stdin closes is dropped unanswered.

### Ordering and multiplexing

The worker is **single-threaded** and handles lines strictly in order, so replies come back in
request order. Clients still match replies **by `id`** and must not rely on the order.
Pipelining is allowed: many requests may be written before any reply is read. To serve requests
concurrently, run a **pool** of workers (§6).

## 3. Ops (spike set)

Every op has a **`group`** (ARCHITECTURE §3b rule 5), so a transport or an agent can be granted read
access without effect access:

- **`read`**: no effect on stored data or the outside world. Safe to retry, safe on a read-only
  worker, and the only group a read-only grant may call.
- **`effect`**: anything that changes stored data (insert, update, delete, a schema change) or acts
  on the outside world (send a message, post, delete on a channel, start a campaign, pay). An op
  whose group is not listed here is `effect`, never `read` (deny by default).

`group` is part of the op's definition, not a per-call field: the client does not send it and the worker
does not accept it from a request. A new op must add its row here with a group in the same PR; review
rejects an op without one. The worker pool's read/write lane (`READ_OPS` in `app/worker/pool.ts`, #166)
must list exactly the `read` ops of this table (the pool handles `db.open` and `db.close` itself), and nothing else.
`READ_OPS` lists the `read` crm ops of #170 (`leadsMore.list` and the rest), the conversation reads of #172 and `spool.pending` (#261), and
`Pool.test.ts` pins both lists (reads on a reader, effects on the writer).

| `op` | `group` | Routed to | `args` | `ok` |
|---|---|---|---|---|
| `ping` | `read` | answered by the read loop | — | `"pong"` |
| `conv.normalize` | `read` | `rustsale_conv_normalize` body (dispatches on `args.channel`) | normalizer request (`CONVERSATIONS.md`) | normalized object |
| `db.info` | `read` | `db` entry (`rustsale_db_exec` body) | `{h}` | as in `rul-core-db.md` |
| `db.open` | `read` when `mode:"ro"`, `effect` otherwise | `db` entry (`rustsale_db_exec` body) | `{path, mode?: "rw"\|"ro"}` | `{"h": N}` |
| `db.close` | `read` | `db` entry (`rustsale_db_exec` body) | `{h}` | … |
| crm reads: `leads.page`, `leads.get`, `leads.owners`, `leads.validateCurrency`, `util.lower`, `util.likePattern`, `leadsMore.list`, `leadsMore.activities`, `leadsMore.recentActivities`, `leadsMore.outreachPage`, `leadsMore.outreachIds`, `deals.list`, `categories.list`, `categories.leads`, `categories.forLead`, aliases `leads.details`, `leads.categories` | `read` | `crm` entry (`rustsale_crm_exec` body) | as in `rul-core-db.md` §1 | as in `rul-core-db.md` |
| crm writes: `leads.create`, `leads.update`, `leads.updateStatus`, `leads.add`, `leadsMore.update`, `leadsMore.delete`, `leadsMore.addActivity`, `deals.create`, `deals.updateStage`, `deals.delete`, `categories.create`, `categories.delete`, `categories.addLeads`, `categories.removeLeads` | `effect` | `crm` entry (`rustsale_crm_exec` body) | as in `rul-core-db.md` §1 | as in `rul-core-db.md` |
| `leads.listAll` | `read` | `crm` entry | as in `rul-core-db.md` | as in `rul-core-db.md` |
| conversation reads (#172): `conversationActions.pinnedMessages`, `conversations.directChatAccounts` | `read` | `crm` entry (`rustsale_crm_exec` body) | as in `rul-core-db.md` §9 | as in `rul-core-db.md` §9 |
| message timelines (#172): `conversations.timeline`, `conversationActions.identityTimeline`, `conversationActions.contactTimeline` | `read` | `crm` entry (`rustsale_crm_exec` body) | as in `rul-core-db.md` §11 | as in `rul-core-db.md` §11; a page stops at `PAGE_BYTE_BUDGET` (700,000 bytes of items) with a `nextCursor`; only one message over the 1 MB reply cap on its own is `-102` (#261) |
| inbox rows (#173, #221 B2): `conversations.inboxPage`, `conversations.inboxTop` | `read` | `crm` entry (`rustsale_crm_exec` body) | as in `rul-core-db.md` §12 | as in `rul-core-db.md` §12; a reply over the 1 MB cap is `-102` (host halves `inboxPage` slices or falls back from `inboxTop`) |
| group members and managed accounts (#174): `conversationNetwork.groupMembers`, `conversationNetwork.whatsappAccounts`, `zalo.accounts` | `read` | `crm` entry (`rustsale_crm_exec` body) | `{h, conversationId}` for `groupMembers`, `{h}` for the other two (`rul-core-db.md` §14) | `[GroupMemberDetail]` (snake_case keys), `[{id, provider_account_key, display_name, phone_number}]`, `[ManagedZaloAccount]` (camelCase keys) |
| conversation writes (#172): `conversationActions.linkIdentity`, `conversationActions.unlinkIdentity`, `conversationActions.unlinkLead`, `conversationActions.relinkLead`, `conversationActions.pinMessage`, `conversationActions.unpinMessage` | `effect` | `crm` entry (`rustsale_crm_exec` body) | as in `rul-core-db.md` §9 | as in `rul-core-db.md` §9 |
| `conversationActions.quickTemplates` | `read` | `crm` entry | `{h, includeInactive?, category?, limit?, offset?}` (`rul-core-db.md` "Quick templates") | `[QuickTemplate]` |
| `conversationActions.createQuickTemplate`, `conversationActions.updateQuickTemplate`, `conversationActions.deleteQuickTemplate`, `conversationActions.markQuickTemplateUsed` | `effect` | `crm` entry | as in `rul-core-db.md` "Quick templates" | `QuickTemplate` / `QuickTemplate` / `true` / `true` |
| `templates.list`, `templates.folders`, `templates.emailTemplates`, `templates.smtpAccounts` | `read` | `crm` entry | `{h, limit?, offset?}`; `templates.list` also `channel?`, `folder_id?`, `unfiled?`, `stage?`, `search_query?`, `tag?` (`rul-core-db.md` "Templates, folders, email templates, SMTP accounts") | `[Template]` / `[TemplateFolder]` / `[EmailTemplate]` / `[SmtpAccount]` (no password) |
| `templates.createTemplate`, `templates.updateTemplate`, `templates.deleteTemplate`, `templates.incrementUsage`, `templates.createFolder`, `templates.deleteFolder`, `templates.createEmailTemplate`, `templates.updateEmailTemplate`, `templates.deleteEmailTemplate`, `templates.saveSmtpServer`, `templates.deleteSmtpServer` | `effect` | `crm` entry | as in `rul-core-db.md` "Templates, folders, email templates, SMTP accounts" | new id (create, `saveSmtpServer`) or `true` |
| mark read, delete, and apply (#172): `conversations.markRead`, `conversationActions.deleteConversation`, `conv.apply` | `effect` | `crm` entry (`rustsale_crm_exec` body) | as in `rul-core-db.md` §10 | as in `rul-core-db.md` §10 |
| spool queue (#261): `spool.pending` | `read` | `crm` entry (`rustsale_crm_exec` body) | `{limit?}` (`rul-core-db.md` §10) | `{paths, shared, total}` |
| spool queue (#261): `spool.done` | `effect` | `crm` entry (`rustsale_crm_exec` body) | `{paths}` (at most 200) | `{removed}` |
| `campaigns.outreachTemplates`, `campaigns.whatsappCampaign`, `campaigns.whatsappCampaigns`, `campaigns.whatsappCampaignRecipients`, `campaigns.unifiedCampaigns`, `campaigns.unifiedCampaignSteps`, `campaigns.unifiedCampaignSaveImpact`, `campaigns.unifiedCampaignAnalytics` | `read` | `crm` entry | `{h, limit?, offset?}`; outreach templates by `id`. `whatsappCampaign` is `{h, id}`; `whatsappCampaigns` is newest first; `whatsappCampaignRecipients` is `{h, campaign_id, limit?, offset?}` (default 100, at most 1000). `unifiedCampaigns` is newest first (`{h, limit?, offset?}`); `unifiedCampaignSteps` is `{h, campaign_id}`, live steps in `step_order` then `id`, an unknown campaign is `Campaign N not found`. `unifiedCampaignAnalytics` is `{h, campaign_id}` and answers the v3 `CampaignAnalytics` record (counts per status, `response_rate` and `conversion_rate` in percent, `step_breakdown` with the live steps then the retired ones that still have executions); unknown campaign: `Campaign N not found`. `unifiedCampaignSaveImpact` is `{h, campaign_id, steps:[{id?, ..}]}`: the live steps the submitted list leaves out that still have `PENDING` customers, `[{step_id, step_order, channel, pending_leads}]` in step order; v3 plan errors `Invalid step id N: it is not a step of campaign C` / `Invalid steps: step id N appears twice`. |
| `campaigns.createOutreachTemplate`, `campaigns.updateOutreachTemplate`, `campaigns.deleteOutreachTemplate`, `campaigns.createWhatsappCampaign`, `campaigns.populateWhatsappCampaignRecipients`, `campaigns.pauseWhatsappCampaign`, `campaigns.resumeWhatsappCampaign`, `campaigns.cancelWhatsappCampaign`, `campaigns.startUnifiedCampaign`, `campaigns.pauseUnifiedCampaign`, `campaigns.deleteUnifiedCampaign`, `campaigns.enrollLeadsIntoCampaign`, `campaigns.saveUnifiedCampaign` | `effect` | `crm` entry | `{h, name, content, image_url?}` (update adds `id`; delete is `{h, id}`); `BEGIN IMMEDIATE`; missing id: `outreach template N not found`. The WhatsApp state ops take `{h, id}`; `createWhatsappCampaign` takes `{h, name, template_id?, assigned_account_ids:[id], rate_limit_min_delay_secs?, rate_limit_max_delay_secs?, burst_limit_per_batch?, burst_pause_secs?, quiet_hours_enabled?, quiet_hours_start?, quiet_hours_end?, timezone?}` and answers the new id (a `draft`; v3 defaults 8 / 20 s, 25 per burst, 60 s pause, quiet hours on 22:00-07:30 `Asia/Ho_Chi_Minh`); `populateWhatsappCampaignRecipients` takes `{h, campaign_id, recipients:[{lead_id?, recipient_phone_raw, template?, lead_vars?:{k:string}}], template?}` and answers rows inserted (normalizes E.164/JID, checks `contact_suppression_list`, renders `[key]` and nested `{a|b}` spintax in-worker via `render_tpl` with deterministic seed `(campaign_id, lead_id ?? index)`, refreshes counters; errors `template_too_deep` > 8 levels, `template_too_long` > 8192 bytes). `startUnifiedCampaign` / `pauseUnifiedCampaign` are `{h, id}` and set status `ACTIVE` / `PAUSED` (missing: `Campaign N not found`); `enrollLeadsIntoCampaign` is `{h, campaign_id, lead_ids:[int]}` and answers the number enrolled (all-or-nothing in one transaction; no live step: `Campaign N has no steps defined. Cannot enroll leads.`). `deleteUnifiedCampaign` is `{h, id}`, its steps and executions cascade (missing: `campaign N not found`). `saveUnifiedCampaign` is `{h, campaign:{id?, name, description?, channel_type, status, audience_filter_json?, schedule_config_json?}, steps:[{id?, step_order, channel, delay_minutes, condition_type, template_content, ai_prompt_override?, template_id?}], confirm_remove_pending?}` and answers the campaign id: one `BEGIN IMMEDIATE` transaction that inserts the campaign (a positive `id` updates it instead; step ids of a new campaign are ignored), cancels the `PENDING` sends of the steps the list leaves out (`Step removed while editing the campaign`), retires the removed steps that have executions and deletes the others, then updates or inserts the submitted steps. Edit errors are the `unifiedCampaignSaveImpact` ones plus `Campaign N not found` and `Confirmation required: removing step(s) with pending leads (step O (id I): N pending lead(s), ...); set confirm_remove_pending=true to proceed`; any error rolls everything back. |
| `settings.currency`, `settings.notifications`, `settings.tray`, `settings.language`, `ai.proposals`, `ai.leadEvidenceContext` | `read` | `crm` entry | `{h}`; `ai.proposals` also `status?`, `limit?`, `offset?`; `ai.leadEvidenceContext` `{h, lead_id}` (`rul-core-db.md` "Settings and AI proposals") | `{base_currency,exchange_rate}` / `{enabled,sound_enabled,privacy_mode,mute_groups}` / `{close_to_tray,dnd_enabled}` / `{language}` / `[AiActionProposal]` newest first / `LeadEvidenceContext` |
| `settings.updateCurrency`, `settings.updateNotifications`, `settings.setCloseToTray`, `settings.setDoNotDisturb`, `settings.setLanguage`, `ai.editProposal`, `ai.reviewProposal` | `effect` | `crm` entry | as in `rul-core-db.md` "Settings and AI proposals" | `{base_currency,exchange_rate}` (`updateCurrency`), `{language}` (`setLanguage`), otherwise `true` |
| Facebook reads (#180): `facebook.accounts`, `facebook.scheduledPosts`, `facebook.commentAutomations`, `facebook.commentLogs`, `facebook.pageHealth` | `read` | `crm` entry (`rustsale_crm_exec` body) | `{h, limit?, offset?}`; `scheduledPosts`, `commentAutomations`, `commentLogs` also `page_id?`; `pageHealth` `{h, page_id}` (`rul-core-db.md` §15) | `[ManagedFacebookAccount]` (no token), `[ScheduledPost]`, `[CommentAutomation]`, `[CommentLog]`, `PageHealth` (all snake_case keys) |
| Facebook writes (#180): `facebook.deleteAccount`, `facebook.schedulePost`, `facebook.publishPostNow`, `facebook.cancelScheduledPost`, `facebook.createCommentAutomation`, `facebook.updateCommentAutomation`, `facebook.deleteCommentAutomation` | `effect` | `crm` entry | as in `rul-core-db.md` §15 | `true`, new id, or `bool` (changed a row) |
| `googleMaps.listJobs`, `googleMaps.getJob`, `googleMapsMore.countryStatus`, `googleMapsMore.areas`, `googleMapsMore.searchAreas` | `read` | `crm` entry | `{h, ...}` (`rul-core-db.md` "Scraper jobs and administrative catalog"); the three `googleMapsMore.*` ops take the handle of `administrative-catalog/catalog.db` | `[ScrapeJob]` / `ScrapeJob` / `AdministrativeCountryStatus` / `[AdministrativeAreaSummary]` |
| `googleMapsMore.presetProvinces`, `googleMapsMore.countries` | `read` | `crm` entry | `{}` (no handle: answered from compiled-in v3 data, `rul-core-db.md` "Scraper jobs and administrative catalog") | `{<province>:{minLat,maxLat,minLng,maxLng}}` (63 entries) / `[AdministrativeCountry]` (bundled GeoNames list, name then code) |
| `googleMaps.deleteJob` | `effect` | `crm` entry | `{h, job_id}` | `true` |

Notes on the table:

- `db.open` in the default `rw` mode creates the database file and the legacy schema when the file has none
  (`rul-core-db.md`), so it is `effect`; with `mode:"ro"` it changes nothing stored and is `read`. `db.close` only
  drops a handle this worker process holds, so it is `read`. The pool opens `rw` on the writer and `ro` on the
  readers itself, so these two ops are not in its `READ_OPS` lane list.
- **`leads.listAll` is a legacy v3 parity op and goes against ARCHITECTURE §3a rule 4** (lists use cursors, the
  client never asks for "all rows"). It stays only so the v3 parity fixtures keep passing. Do not call it from new
  TSX: use `leads.page` or `leadsMore.list`. It is removed when the v3 parity fixtures are retired.
- Message sending, posting, campaigns, payments and channel-side deletes are not in this table yet. Each is an `effect`
  op by definition and is added with its row here before its code lands (#170 adds none).

For `db.*` and crm ops the worker builds `{"op":"<op>", …args members}` and hands it to the same
generated entry code as the C-ABI export, so results are byte-identical to the RLFX path. The C
exports themselves are not built into the worker. Phase 2 adds ops by adding entries in
`worker.rs`, not by changing the framing.

Database handles (`h`) are **opaque tokens** that belong to one worker process, not pointers. Treat
them as integers to pass back, nothing more (53-bit positive integers, ≤ 2^53 − 1 = `Number.MAX_SAFE_INTEGER`,
exact in a JS number). A worker keeps at most **16** databases open at once. An `h` that this process did
not issue, already closed, or issued before a restart gets an app error and the worker stays up; closing
twice is the same error, not a crash. Handles are lost when the worker restarts, so a client must reopen
after a restart (§5).

**Handle table (RS #215, #228).** `h = salt << 33 | generation << 4 | slot` (4-bit slot `0..15`, 29-bit generation `1..=0x1fff_ffff` bumping on every open of the slot, 20-bit per-process random non-zero salt `1..=0xf_ffff`; 53 bits total, ≤ `Number.MAX_SAFE_INTEGER`). Once a slot's generation reaches `0x1fff_ffff` (536,870,911 opens) that slot retires for the life of the worker process rather than wrapping, so a stale `h` can never alias a later open (ABA is impossible); restarting the worker allocates a fresh salt and clears retired slots. What the worker does with an `h`, as pinned by `rul-core/worker/conformance/handles.ts` + `Handles.test.ts` and `rul-core/conversations/tests/worker_handles.rs` (every op that takes an `h`: `leads.*`, `db.info`, `db.close`):

| `h` sent | Reply |
|---|---|
| `0`, negative, float, string, `null`, boolean, array, object, or missing | `-100 invalid request` |
| never issued (`1`, `4096`, `12345`, `2^20`, `2^41+7`, `2^53-1`, `2^62`) | app error "Database handle is not open …" |
| closed (any op, `db.close` again, thrice) | same app error; the slot is not freed twice |
| slot reused after a close | the old `h` stays dead (new generation); the new `h` and the neighbours work |
| `h` of another worker process (either direction, also `db.close`) | same app error; nothing is closed or read |
| 17th `db.open` with 16 open | app error "Too many open databases …"; a close frees one; 40 open/close cycles leak nothing |

In every row the worker keeps its pid and answers the next line. The C-ABI library (`db.rls` as `librustsale_core.so`, used by `DbPool` in `native/`) still hands out the raw `sqlite3*`: its caller is trusted Rust code and goes away with `native/` in #190, so no handle table is added there.

| App error (`err` string) | When |
|---|---|
| `Database handle is not open in this worker (closed, from another worker, or from before a restart)` | Unknown, closed or foreign `h` on any `db.*` / crm op. |
| `Too many open databases in this worker (max 16): close one first` | `db.open` with 16 handles open. |
| `Database path must be relative to the data dir: no '..' segment, no leading slash or drive letter, no 'file:' prefix` | `db.open` path outside the data dir (§1). A NUL byte in the path is `-100` instead. |

## 4. Errors and limits

| `err.code` | Message | When |
|---|---|---|
| `-100` | `invalid request` | The line is not valid JSON, is not an object, `op` is missing or not a string, `args` is not an object (or is `null`), the op's own request validation failed, or a `db.open` path has a NUL byte. Lines over the parser limit (524,288 bytes) get it too, with `"id": null`, before they are parsed. |
| `-102` | `reply larger than 1000000 bytes` | The op's result did not fit the 1,000,000-byte reply buffer. Nothing partial is sent. |
| `-103` | `request needs more scratch memory than allowed` | Module limit. |
| `-104` | `unsupported op` | Unknown `op`. |
| `-105` | `database error while writing the result` | Failure in the middle of a result set. |
| `-106` | `request line of 1048576 bytes or more` | The line filled the 1 MiB line buffer without a `\n`. The worker answers once (`"id": null`) and drops bytes up to the next `\n`. |
| `-107` | `id must be a number, string or null (max 128 bytes)` | Bad `id`. |

After any of these the worker **stays up** and keeps serving the next line.

Size limits (the smallest one wins):

| Limit | Value | Enforced by |
|---|---|---|
| Request line the JSON parser accepts | 524,288 B (`json_tape` `MAX_SRC_PARSE`) | worker → `-100` (524,289 to 1,048,575 B) |
| Request line buffer | 1,048,576 B | worker → `-106` (1,048,576 B or more) |
| Reply | 1,000,000 B | worker → `-102` |
| One stdout line the app receives | 8 MiB | NSH `lines: true` (never reached, because replies are ≤ 1 MB) |
| Pending (unflushed) stdin per child | 1 MiB | NSH: `write` throws `ERR_NSH_QUOTA_EXCEEDED`, and a single write of 1 MiB or more is always refused |
| Children per app | 32 | NSH |

**Client guard:** the reference client refuses requests whose encoded line is over
`MAX_REQUEST_BYTES = 512 KiB` (`REQUEST_TOO_LARGE`, nothing is sent), and maps the NSH quota error
to `STDIN_FULL`. Anything bigger (media, AI context, imports) must be **passed by file path** or
**paged** (cursor ops such as `leads.page`). It must not be inlined (§7).

## 5. Lifecycle

- **Start:** spawn at app start (or lazily). Readiness is the first `ping` → `pong`.
- **Clean shutdown:** close stdin (`child.end()`). On EOF the worker exits with code `0`.
- **App exit or crash:** NSH kills the child's process group on teardown. If the app dies
  without teardown (SIGKILL), the worker's stdin reaches EOF and it exits at once. Both cases were
  verified (`rul-core/worker/conformance/lifecycle.sh`).
- **Reader gone:** the worker does not ignore `SIGPIPE`, so a reply written after the app closed
  its end of stdout kills it with `SIGPIPE` (exit status 141 in a shell, `signal: "SIGPIPE"` /
  `-13` from a process API). Only when the host starts it with `SIGPIPE` ignored does the failed
  write end it with exit code `3`. A failed `read(2)` on stdin exits with code `4`; EOF exits `0`.
- **Worker crash:** every pending call is rejected (`WORKER_EXITED`) and the client respawns the
  worker. It allows at most `maxRestarts` (default 3) consecutive restarts without a successful
  reply in between. After that it stops restarting on exit, and the next `call()` starts a new
  worker lazily (one try per call). State held by the worker (db handles) is gone, so the
  app reopens the database. The app's pool client (#166, #237) does not count a `ping` as that
  successful reply, and forgives earlier restarts only after 5 other replies from one process (or
  one reply from a process that has been up for 30 s), so a worker that answers once and crashes,
  again and again, ends up `dead`. A read listed in `READ_OPS` that a crashing worker took is sent
  again to another reader (up to 4 tries in all), but a read that has crashed two workers is an
  error for the caller, and a read that has crashed any worker never goes to the writer, so one
  bad row cannot take the write path down while a reader is alive. A write is never sent again.
- **Per-call deadline:** the reference client rejects a call with no reply after `callTimeoutMs`
  (default 30,000 ms, `0` = off) with `TIMEOUT`. Because replies are strictly in order, a stuck
  call blocks every later one and a late reply must not be matched to a later call, so the client
  then kills the worker: the other pending calls get `WORKER_EXITED` and it restarts (same
  `maxRestarts` rule). The app's pool client (#166) instead abandons the call, drops its late
  reply by `id`, and restarts the worker only when nothing comes back for `timeoutMs` (stall).
- **Temporary files:** SQLite puts its temp files (large sorts, `VACUUM`) in its default temp
  directory (`SQLITE_TMPDIR`, then `TMPDIR`, then `/var/tmp`, `/usr/tmp`, `/tmp`), not in the data
  dir. Set `TMPDIR` in the worker's environment to keep them inside the data dir.
- **Idempotency:** a call rejected with `WORKER_EXITED` may or may not have run. A write in
  `KEYED_OPS` carries an idempotency key and is retried safely (§9); any other write is never
  sent again.

## 6. Concurrency model

One worker serialises its requests, so concurrent callers queue behind each other. Throughput
scales by running **N worker processes** (a pool of separate processes, each with its own SQLite
connection; WAL allows concurrent readers and one writer). The spike measured roughly a 3×
throughput gain at 4–16 in flight with a pool, against a single worker
([results](spike-157-results.md)). The app's pool (`app/worker/`, #166) runs one writer that
opens the database `rw` and takes every write, plus N readers that open it `ro` and take reads
(least busy first). Database handles are per process, so the pool maps a logical handle to each
worker's own and reopens it after a restart. Tests: `rul-core/worker/client-tests/`.

### One SQLite library per process (#258)

A process must never open the same database file through two SQLite copies, for example the
bundled `rusqlite` of `rustsale-core` and the system `libsqlite3` that the Rul `db` module loads.
POSIX advisory locks belong to the process, and each copy keeps its own lock and inode tables. When one
copy closes its connection, it drops locks the other copy still relies on. It can then checkpoint
and delete the `-wal` / `-shm` files the other copy still has open, so writes are lost or show up
stale (sqlite.org/howtocorrupt.html §2.2.1). Across processes this does not happen: the pool's
workers and the app process use ordinary WAL locking.

Where each SQLite copy runs (audit of `v4/main` 366a522, 12/12/2026):

- **Worker processes** (`rustsale-rul-worker`) load the Rul `db` module, which uses the system
  `libsqlite3`. They do not link `rusqlite`.
- **The app process** (`native/`) uses `rustsale-core` (bundled `rusqlite`). It loads
  `librustsale_core` through `abi_bridge::CoreLib` only for the stateless exports (`rustsale_conv_*`,
  `rustsale_core_abi_version`, probes). `abi_bridge::db` (`DbLib`, `DbPool`, `rustsale_db_exec` /
  `rustsale_crm_exec`) is not referenced from `native/src`.
- **Tests and the parity harness** do mix both copies in one process. They close the Rul handle
  before they touch the file with `rusqlite` and open it again afterwards (`outside()` in
  `rul-core/conversations/tests/db_*.rs`, `exec_batch` in `rul-core/tests/parity/src/rul_backend.rs`).
  New tests must do the same, or do the `rusqlite` side in a child process
  (`tests/db_commit_visibility.rs`, `tests/db_links.rs`).

Calling `DbLib` / `DbPool` from the app process would break this rule. That needs this section
to be revised first, and the app's own `rusqlite` connections would have to move to the worker.

`tests/db_commit_visibility.rs` checks that every write op has committed when it returns. It
runs the module with its connection open, then after each write a separate process reads the
rows and takes `BEGIN IMMEDIATE` with a zero busy timeout (this fails if a transaction is
still open). After the handle closes, a fresh connection is checked again.

## 7. Large payloads: cursors and file paths (#167, P2-3)

A request line is at most 512 KiB and a reply at most 1,000,000 bytes (§4). Phase 2 ops follow
three rules so no call depends on its data being small:

1. **Every list op is paged.** It takes `limit` and an optional `cursor`, and answers
   `{items, total?, nextCursor}` with `nextCursor: null` on the last page (`leads.page` is the
   model). An op that returns a whole table in one reply, such as `leads.listAll`, fails with
   `-102` once the table passes 1 MB: measured with 30 leads of ~60 KB. It stays in the worker
   only for parity with v3; app code that needs every row uses `collectAll()` over the paged op.
2. **The client shrinks pages that do not fit.** `pages()` / `collectAll()` in
   `app/worker/large.ts` start at `limit` 200 (max 1,000). When a page fails with `-102`,
   `-103` or `REPLY_TOO_LARGE`, they ask the **same** cursor again with half the limit and keep
   the smaller limit for the rest of the walk (real worker: 50 → 25 → 12 for ~60 KB rows). One
   item over 1 MB cannot be paged: that fails with `REPLY_TOO_LARGE`, and such data must go by
   file path. A cursor that does not move is `BAD_REPLY`; a walk over `maxPages` (10,000) or
   `maxItems` (100,000) is `PAGE_LIMIT`. Reads may be retried by the pool, so a page op must not
   have side effects. The W1 screens ask one page per call (`app/stores/crmWorker.ts`), so there
   `readPage()` does the same halving for that one page (`*Page` lists, `Leads.page`, `Deals.page`,
   `LeadsMore.outreachPage`, `LeadsMore.recentActivities`); a shrunk page that comes back full
   still has a next cursor.
3. **Big inputs go by file path.** The client writes the payload with `writeSpool()` (or
   `withSpool()`, which deletes the file when the call settles) to `spool/<prefix>-<unique>`
   inside the data dir, which is the worker's working directory, and passes that **relative**
   path as an op argument (for example `{"path": "spool/import-…"}` for the CSV import of D4).
   Paths follow the `db.open` rules of §1; `checkDataPath()` applies them in the client, so a
   bad path never reaches the worker. A spool file is at most 8 MiB (the NSH `writeFile`
   limit); larger inputs are split by the caller. The app needs
   `capabilities.fs.write: ["${dataDir}"]` (and `read` to read results back).

Ops that read or write a file must apply the §1 path checks in the worker too, open the file
without following symlinks, and stream it instead of loading it whole into one buffer. No worker
op reads a spool file yet; the first is the CSV import (D4, `ENG-IMPORT`).

Tests: `rul-core/worker/client-tests/Large.test.ts` (fake worker, headless) and the `Large`
scenario of `Real.test.ts` (real worker, `--target tui`).

## 8. Engine transport (`rustsale-engine`, #182)

The Rust sidecar `crates/rustsale-engine` speaks the same NDJSON framing as the worker (sections 1, 2 and 4),
with these differences. The app side is `app/engine/supervisor.ts`.

- **Replies are out of order.** The reader thread never runs an op: it parses the line, answers `ping` and
  every protocol error itself, and hands the op to a lane. Match replies by `id`, never by position.
- **Two lanes.** A `Fast` lane (4 threads, queue 64) for short ops (answer in well under 50 ms) and a `Slow`
  lane (4 threads, queue 16) for downloads, scraping and imports (`catalog.loadCountry`, ...). A slow op cannot
  delay `ping` or a fast op. A lane with no free slot answers `-108` at once; nothing queues without bound.
- **`ping`** is answered by the reader, `{"id":<id>,"ok":"pong"}`, in under 50 ms whatever the ops are doing.
  It is a reserved name; ops cannot register it.
- **Events** are unsolicited lines `{"event":"<kebab-name>","data":{...}}` (`a-z`, digits, single dashes, 64
  bytes at most), sent by ops through the event sink. They never block an op. At most 1024 events wait for the
  writer; when more arrive the oldest is dropped and the engine sends `{"event":"engine-lag","data":{"dropped":N}}`
  so the UI re-reads SQLite. Replies are never dropped and go out before queued events. A reply or event
  line is at most 1,000,000 bytes (large data goes through files).
- **Op output must be one single-line JSON value.** A result that is not valid JSON or contains a line break
  would corrupt the stream, so the engine replaces it with `-109`. A result over 1,000,000 bytes becomes `-102`.
- **Error shapes:** protocol and engine errors are `"err":{"code":N,"message":"..."}`; an application error is
  `"err":"text"` (legacy) or, for a stable app code, `"err":{"code":N,"message":"..."}`. New codes: `-108`
  engine busy, `-109` internal engine error.
- **Shutdown:** stdin EOF ends the engine at once with exit 0, even while a slow op runs; lines already
  queued are flushed first (200 ms at most). Release builds use `panic = "abort"`, so a bug in an op kills the
  process and the supervisor restarts it; `ping` timeouts catch a wedged process.
- **Exit codes:** 0 stdin closed, 64 bad arguments, 74 I/O failure, 75 `engine.lock` is held by another engine
  (the supervisor does not restart on 75), 78 the data dir is not a directory. `--data-dir` (or
  `RUSTSALE_DATA_DIR`) must be absolute.
- **Built-in op:** `engine.info` returns `{"name":"rustsale-engine","version":"...","protocol":1}`.

## 9. Idempotency keys (#168, P2-6)

A write the pool sent to a worker that then crashed (`WORKER_EXITED`, `maybeRan: true`) may or
may not have committed. Sending it again blindly could create a second lead. Idempotency keys
make that retry safe: a keyed write runs at most once, and a repeat of the same key gets the
first reply back.

**Which ops.** The writes in `KEYED_OPS`: `rul-core/conversations/src/db/idem.rs`, mirrored in
`app/worker/pool.ts` (the Rust test `db_idem.rs` checks that both lists are equal and that no
keyed op is a client read). Today these are the W1 CRM writes (`leads.*`, `leadsMore.*`,
`deals.*`, `categories.*`), the W2 `conversationActions.*` writes, `conversations.markRead` and
`conv.apply`, the quick-template writes (`conversationActions.createQuickTemplate`,
`updateQuickTemplate`, `deleteQuickTemplate`, `markQuickTemplateUsed`), the W4 `templates.*`
writes (`createTemplate`, `updateTemplate`, `deleteTemplate`, `incrementUsage`, `createFolder`,
`deleteFolder`, `createEmailTemplate`, `updateEmailTemplate`, `deleteEmailTemplate`,
`saveSmtpServer`, `deleteSmtpServer`), the W4 `campaigns.*` writes (`createOutreachTemplate`,
`updateOutreachTemplate`, `deleteOutreachTemplate`, `createWhatsappCampaign`,
`populateWhatsappCampaignRecipients`, `pauseWhatsappCampaign`, `resumeWhatsappCampaign`,
`cancelWhatsappCampaign`, `startUnifiedCampaign`, `pauseUnifiedCampaign`, `deleteUnifiedCampaign`,
`enrollLeadsIntoCampaign`, `saveUnifiedCampaign`), the W5 `settings.*` / `ai.*` writes
(`updateCurrency`, `updateNotifications`, `setCloseToTray`, `setDoNotDisturb`, `setLanguage`,
`ai.editProposal`, `ai.reviewProposal`), the W6 `facebook.*` writes (`deleteAccount`,
`schedulePost`, `publishPostNow`, `cancelScheduledPost`, `createCommentAutomation`,
`updateCommentAutomation`, `deleteCommentAutomation`), and the W7 `googleMaps.deleteJob` write.
Other ops ignore the
member. Every `effect` op of the §3 table must be in `KEYED_OPS` or in the test's `NOT_KEYED`
list with a reason (`db_idem.rs`); a new write op fails that test until it is placed.

**Request.** The key is an args member:

```json
{"id":7,"op":"leads.create","args":{"h":1,"name":"An","idempotencyKey":"0b8c…"}}
```

- A string of 1 to 128 bytes. Anything else (empty, longer, a number, an object) is `-100`.
  `null` or no member means "no key": the op runs as before.
- The worker keeps keys for 24 hours, so a key only has to be unique within that time.
- The worker compares only the key and the op name, not the other args. The same key with
  different args gets the first reply and the new args are ignored, so a client must make a new
  key for every new write (the pool does, per `call()`).

**Worker.** For a keyed op on handle `h` the worker:

1. Opens `BEGIN IMMEDIATE` and creates `rs_idempotency(key PRIMARY KEY, op, reply,
   created_at)` if it is missing (in the same database file as the data).
2. Looks the key up. If the key is already stored for **the same op**, the worker answers the stored
   reply byte for byte and runs nothing. If the key is stored for **another op**, the answer is
   `{"err":"Idempotency key was already used by another operation"}`, and nothing runs.
3. Otherwise it runs the op inside that transaction. The op's own `BEGIN`/`COMMIT` becomes
   `SAVEPOINT rs_op` / `RELEASE rs_op`, so the stored key and the op's rows commit together or
   not at all.
4. An `{"ok":…}` reply is stored with the key, and rows older than 24 h are pruned. An `{"err":…}`
   reply is **not** stored, so a retry runs the op again. The op's effects commit as they would
   without a key.
5. Stored replies are at most 65,536 bytes. A keyed write whose reply is longer fails with `-102`
   and is rolled back. No write op today comes close to that.

**Client (`WorkerPool.call`).**

- For a write in `KEYED_OPS` (lane chosen by `laneOf`, not forced) the pool makes a new key per
  `call()` (`newIdempotencyKey()`: `crypto.randomUUID()` where the runtime has it, otherwise time
  plus 80 random bits plus a counter). It sends the same key on every attempt of that call.
- So a keyed write that hits `WORKER_EXITED` after it was sent **is retried**, like a read. Two
  crashes on one call stop it (the same limit as reads), so one bad write cannot crash-loop the
  writer.
- The caller may pass its own key in `args.idempotencyKey` or `opts.idempotencyKey`. A bad key is
  `INVALID_CALL` and nothing is sent.
- Every `WorkerError` from a keyed write carries `idempotencyKey`. To retry it after `TIMEOUT` or
  `CANCELLED` (`maybeRan: true`), call again with `{ idempotencyKey: err.idempotencyKey }`.
- Unkeyed writes keep the old rule: never sent again once they may have run.

## 10. Ops added after the generator was retired (#354)

Not in the §3 table on purpose: `tests/db_idem.rs` requires every `effect` row of §3 to be in `KEYED_OPS`
or `NOT_KEYED`, and the Rust lists cannot be edited under the zero-new-Rust rule. They are write ops (the pool
sends them to the writer: `laneOf` defaults unknown ops to the write lane) and, like every op outside `KEYED_OPS`,
they ignore an `idempotencyKey` member.

| Op | Group | Entry | Request | Reply |
|---|---|---|---|---|
| `googleMaps.pauseQueuedJob` | effect (unkeyed) | `crm` entry (pure Rul) | `{h, job_id, idempotencyKey?}`; `job_id` is 1 to 128 bytes | `{id, status:"paused"}` |

`googleMaps.pauseQueuedJob` is the queue's "pause" button (a queued job that has not started). One
`BEGIN IMMEDIATE` transaction reads the status first and then updates with the guard `AND status='queued'`:

| Stored status | Reply | Row |
|---|---|---|
| no row | `{"err":"scrape job was not found"}` | none |
| `running` | `{"err":"scrape job is already active"}` | untouched |
| any other except `queued` (`paused`, `completed`, `cancelled`, `failed`, `partial`, `interrupted`, ...) | `{"err":"only a queued scrape job can be paused"}` | untouched |
| `queued` | `{"ok":{"id":"<job_id>","status":"paused"}}` | `status='paused'`, `action_required=NULL`, `updated_at` = now (UTC, `%Y-%m-%dT%H:%M:%SZ`), `event_sequence+1`, `version+1` |

A missing or mistyped `h`, a missing or non-string `job_id`, an empty one or one over 128 bytes is `-100`; a handle
that is not open is the standard "Database handle is not open…" error. Pausing twice is not idempotent by design:
the second call finds `paused` and is refused. In the app, `asCoreError` (`app/stores/coreError.ts`) maps "scrape job was not found" to `not_found`, "scrape job is already active" to `conflict`, and, since #354, "only a queued scrape job can be paused" to `conflict` as well. Tests: `rul-core/worker/conformance/pausejob.ts` (seeds rows with the
`sqlite3` CLI, since no worker op creates a scrape job).
