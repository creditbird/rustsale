# RustSale v4 — Phase 2 plan: port the `rustsale/native` imports to TSX + Rul worker

Status: **proposal, draft**. Docs only. No code, no issues created; Nakroth creates issues after approval.
Parent: #131 (RS-V4). Inputs: `docs/v4/native-import-inventory.md` (PR #160, merged at `ba7b3d7`), spike #157 (PR #161, `WORKER_PROTOCOL.md`, `spike-157-results.md` §5), Rul db milestones M1–M4 in `docs/v4/rul-core-db.md` (#152 / #155).
Language: English (repository docs).

## 0. Summary and decisions needed

The inventory counts **210** distinct native functions imported from `"rustsale/native"`. This plan keeps the same three buckets and does not add or move any function:

| Bucket | Count | Plan | Section |
| --- | ---: | --- | --- |
| `missing` (no Rul op yet) | **136** | 125 are called by app code → ported in waves W1–W7. 11 have no caller → removed by PR-A, not ported. | §2 |
| `keep native` | **69** | 57 are called by app code → NSH API / worker / engine sidecar (§3). 12 have no caller → removed by PR-A. | §3 |
| `unused` (no caller in `app/`) | **26** | One separate PR (PR-A): 3 available + 11 missing + 12 keep. | §4 |
| `available` (Rul op exists) | 5 | 2 stay (`RulCore.convUtil`, `RulCore.convNormalize`), 3 are in PR-A. Not part of the 136/69/26 split. | — |

The three counts overlap by design: **26 = 3 available + 11 missing + 12 keep**. So the work is 125 functions to port + 57 to re-home + 26 to delete + 2 already available = 210. Section 1.3 shows the reconciliation.

### Decisions needed from Nakroth

| # | Decision | Recommendation |
| --- | --- | --- |
| D1 | **Engines (28 functions: Zalo, WhatsApp, SMTP, scraper, import).** Port them to Rul now, or host the existing `rustsale-core` v3 engines in a separate prebuilt Rust sidecar that speaks the same NDJSON protocol? | Sidecar for Phase 2 (P2-8), Rul port deferred to Phase 3. The slow part of CI is building `native/` + `rustsale-core` v3 inside the *app* job; a sidecar built and cached in its own job removes that without rewriting the engines. |
| D2 | **7 NSH gaps** (notification, autostart, hardware id, save-as, open file, CSV export). NSH 0.8.0 docs show no first-class API for them. | Shim with `process.spawn` + `fs/promises` now (desktop only, needs capability grants), and ask NSH for first-class APIs (P2-9/P2-10 style upstream issues). Needs a spike to confirm `process.execute` works in packaged builds. |
| D3 | **PR-A (drop 26) timing.** | Merge first or in parallel with W1: it has no dependency and shrinks W2–W6 by 11 functions and the native test surface. |
| D4 | **xlsx import** (`ImportLeads.inspectFile` / `execute`). | CSV through the Rul worker with a file path (P2-3); xlsx stays in the sidecar until Rul has a zip/XML reader. Needs a decision on whether xlsx stays a supported format. |
| D5 | **Role split.** Toro: Rul + worker + sidecar. Ishar and Lữ Bố: TSX. Teemee: CI and packaging. | As in §5. W1+W2 to Ishar, W4+W5 to Lữ Bố so they can run in parallel. |

### What is not verified

- Op names (`leads.page` style `<module>.<method>`) are proposals; the real names come from the Rul generator.
- Sizes (S/M/L) are estimates: S ≤ 1 day, M 2–4 days, L > 4 days of one engineer. They have not been checked with Toro.
- Test lists come from grepping `app/*.test.tsx` and `native/*.test.tsx` for call sites in the inventory. A test that reaches a function indirectly (through a store) is listed only if a call site of the function sits in a file it imports, per the inventory.
- No build, no CI run, no heavy-job was used for this document.

## 1. Ground rules

### 1.1 How a function is ported

1. **Rul side (Toro).** Add the op to the generator in `rul-core/conversations` (`gen-db`), commit the generated `.rls`, add fixtures (`crm_ops_*`, `channel_filter_*`, `db_schema_*` style) that compare against `rustsale-core` v3 output. The Rul generator limits from #152/#155 apply (≤ 64 locals, ≤ 4 call arguments, 64 ST words), so wide rows need a struct-by-handle or split ops.
2. **Worker command.** Each Rul op is exposed as one NDJSON command in `rustsale-rul-worker` (`WORKER_PROTOCOL.md`). Errors use the existing -100..-107 range. Limits: request ≤ 512 KiB, reply ≤ 1,000,000 B; any list op needs a cursor, any big payload goes by file path (P2-3).
3. **TSX side (Ishar / Lữ Bố).** Register the op in `app/stores/coreRoute.ts` through `routed()` with `RUL_PARITY` (shadow compare) first, then `RUL_HANDLERS` (cut over). Both tables are empty today. Remove the `"rustsale/native"` import from the file only when every function it uses has moved.
4. **Delete the native function** in the cutover PR of the same wave, with its Rust test and its `native/*.test.tsx` case. Never leave a function live in both places after its wave ends.

### 1.2 Cross-cutting prerequisites (Wave 0, 0 functions)

| Id | Item | Needed by |
| --- | --- | --- |
| P2-1 | Worker pool and routing in the TSX client (N readers, one writer, reopen handles after restart, backpressure on `STDIN_FULL`) | all waves |
| P2-3 | Large payloads by file path and cursors for every list op | W1, W3, W7 and import |
| P2-6 | Idempotency keys for writes (a call rejected with `WORKER_EXITED` may have committed) | every write op, first W1 |
| P2-10 | Tests: headless `nsh test` has no `process`, so worker-backed tests run with `--target tui` | all test changes |

### 1.3 Reconciliation of 136 / 69 / 26

| | available | missing | keep | total |
| --- | ---: | ---: | ---: | ---: |
| All functions | 5 | 136 | 69 | 210 |
| Unused (PR-A) | 3 | 11 | 12 | 26 |
| Active (called from `app/`) | 2 | 125 | 57 | 184 |

Check: 3 + 11 + 12 = 26; 2 + 125 + 57 = 184; 26 + 184 = 210.

## 2. Wave plan for the 136 `missing` functions

Waves follow the screen/module that owns the call site, ordered by how much Rul work they need. "Unused" functions are listed inside their wave for the count only; they are deleted by PR-A (§4), not ported.

| Wave | Scope | Functions (136) | Port | In PR-A | Rul milestone | Depends on |
| --- | --- | ---: | ---: | ---: | --- | --- |
| W1 | CRM core (leads, activities, deals, categories) | 27 | 25 | 2 | M3 | W0, #152 merged (`db.rls` + `leads.*`), M3 (`crm_ops_01..06`) |
| W2 | Inbox, timelines, identity links, pins, deletes | 18 | 14 | 4 | M1 + M2 | W0, M1 (`db_schema_03..06`), M2 (`channel_filter_01..22`) |
| W3 | Outbox, quick templates, group ops, managed accounts | 15 | 13 | 2 | M1 + new | W2 (message/outbox tables), P2-3 |
| W4 | Templates, SMTP accounts and campaigns | 37 | 36 | 1 | M3 | W0, M3 (templates, folders, campaigns/steps, outreach/email templates) |
| W5 | Settings and AI approval | 14 | 13 | 1 | M3 + new | M3 (settings); AI proposals table is new |
| W6 | Facebook hub (data side) | 13 | 12 | 1 | new | W5 (settings/tokens), new Facebook tables |
| W7 | Scraper (jobs, results, area catalog) | 12 | 12 | 0 | new | P2-3 (area catalog is large), new scraper tables |
| **Total** | | **136** | **125** | **11** | | |

Suggested order: W0 → W1 and W2 in parallel → W3, W4, W5 in parallel → W6 → W7. W7 is last because the scraper data side only matters once the scraper engine (§3, ENG-SCRAPER) has a home.

### W1 — CRM core (leads, activities, deals, categories) (27 functions)

- **Depends on:** W0, #152 merged (`db.rls` + `leads.*`), M3 (`crm_ops_01..06`).
- **TSX files affected (runtime):** `components/LeadDetail.tsx`, `components/conversation/LeadLinkDialogs.tsx`, `screens/CampaignCenterScreen.tsx`, `screens/CategoriesScreen.tsx`, `screens/ContactsScreen.tsx`, `screens/DashboardScreen.tsx`, `screens/LeadsScreen.tsx`, `screens/PipelineScreen.tsx`, `stores/aiApproval.ts`, `stores/leadCsv.ts`, `stores/outreach.ts`, `stores/whatsapp.ts`.
- **Existing tests to change (`app/`):** `Leads.test.tsx`, `UiCampaignCenter.test.tsx`, `UiConversationAdv.test.tsx`, `UiConversationParity.test.tsx`, `UiKitPolish.test.tsx`, `UiL1Categories.test.tsx`, `UiL1Contacts.test.tsx`, `UiL2Email.test.tsx`, `UiL2Filters.test.tsx`, `UiL2Outreach.test.tsx`, `UiL3AiApproval.test.tsx`, `UiL3EmptyRun.test.tsx`, `UiL3WhatsApp.test.tsx`, `UiL5Dashboard.test.tsx`, `UiL5Leads.test.tsx`, `UiL5bCsv.test.tsx`, `UiL5bDeals.test.tsx`, `UiL5bFilters.test.tsx`, `UiL5cDashboard.test.tsx`, `UiL5cSend.test.tsx`, `UiPipeline.test.tsx`, `UiPipelineBoardScroll.test.tsx`.
- **Existing native tests to move or delete:** `native/App.test.tsx`, `native/Bulk.test.tsx`, `native/Errcode.test.tsx`, `native/Int8Core.test.tsx`, `native/LeadsFilters.test.tsx`, `native/NativeRest.test.tsx`, `native/SerdeBodies.test.tsx`, `native/UiCore.test.tsx`.
- **Rul functions / worker commands to port:**
  - Leads (8): `leads.page`, `leads.details`, `leads.add`, `leads.updateStatus`, `leads.categories`, `leads.owners`, `leads.byCategoryPage` _(unused)_, `leads.activitiesPage` _(unused)_
  - LeadsMore (8): `leadsMore.outreachPage`, `leadsMore.outreachIds`, `leadsMore.list`, `leadsMore.activities`, `leadsMore.recentActivities`, `leadsMore.addActivity`, `leadsMore.update`, `leadsMore.delete`
  - Deals (4): `deals.list`, `deals.updateStage`, `deals.create`, `deals.delete`
  - Categories (7): `categories.list`, `categories.forLead`, `categories.create`, `categories.delete`, `categories.addLeads`, `categories.removeLeads`, `categories.leads`

### W2 — Inbox, timelines, identity links, pins, deletes (18 functions)

- **Depends on:** W0, M1 (`db_schema_03..06`), M2 (`channel_filter_01..22`).
- **TSX files affected (runtime):** `components/conversation/DeleteConversationModal.tsx`, `components/conversation/LeadLinkDialogs.tsx`, `screens/ConversationScreen.tsx`, `screens/NewChatDialog.tsx`.
- **Existing tests to change (`app/`):** `Conversation.test.tsx`, `RulPort.test.tsx`, `UiChannelViewFilter.test.tsx`, `UiConversationAdv.test.tsx`, `UiConversationParity.test.tsx`, `UiInboxL5.test.tsx`.
- **Existing native tests to move or delete:** `native/App.test.tsx`, `native/Bulk.test.tsx`, `native/Errcode.test.tsx`, `native/SerdeBodies.test.tsx`, `native/UiCore.test.tsx`.
- **Rul functions / worker commands to port:**
  - Conversations (4): `conversations.inboxPage`, `conversations.directChatAccounts`, `conversations.markRead`, `conversations.timeline`
  - ConversationActions (14): `conversationActions.contactTimeline`, `conversationActions.identityTimeline`, `conversationActions.linkIdentity`, `conversationActions.unlinkIdentity`, `conversationActions.unlinkLead`, `conversationActions.relinkLead`, `conversationActions.deleteConversation`, `conversationActions.pinMessage`, `conversationActions.unpinMessage`, `conversationActions.pinnedMessages`, `conversationActions.deleteConversations` _(unused)_, `conversationActions.mentionCandidates` _(unused)_, `conversationActions.resumeDeltas` _(unused)_, `conversationActions.highWaterMark` _(unused)_

### W3 — Outbox, quick templates, group ops, managed accounts (15 functions)

- **Depends on:** W2 (message/outbox tables), P2-3.
- **TSX files affected (runtime):** `components/LeadDetail.tsx`, `components/conversation/ForwardConversationDialog.tsx`, `components/conversation/GroupMembersModal.tsx`, `components/conversation/QuickTemplatesPanel.tsx`, `screens/ConversationScreen.tsx`, `screens/NewChatDialog.tsx`, `screens/OutreachScreen.tsx`, `screens/SettingsScreen.tsx`, `stores/whatsapp.ts`.
- **Existing tests to change (`app/`):** `UiChannelViewFilter.test.tsx`, `UiConversationAdv.test.tsx`, `UiConversationParity.test.tsx`, `UiInboxL5.test.tsx`, `UiL3EmptyRun.test.tsx`, `UiL3WhatsApp.test.tsx`, `UiL5cSend.test.tsx`.
- **Existing native tests to move or delete:** `native/Bulk.test.tsx`, `native/Errcode.test.tsx`, `native/Int8Core.test.tsx`, `native/NativeRest.test.tsx`, `native/SerdeBodies.test.tsx`, `native/UiCore.test.tsx`.
- **Rul functions / worker commands to port:**
  - ConversationActions (8): `conversationActions.sendMessage`, `conversationActions.sendBatch`, `conversationActions.quickTemplates`, `conversationActions.createQuickTemplate`, `conversationActions.updateQuickTemplate`, `conversationActions.deleteQuickTemplate`, `conversationActions.markQuickTemplateUsed`, `conversationActions.forwardOperation` _(unused)_
  - ConversationNetwork (6): `conversationNetwork.startDirect`, `conversationNetwork.forwardMessage`, `conversationNetwork.groupMembers`, `conversationNetwork.importGroupMembers`, `conversationNetwork.whatsappAccounts`, `conversationNetwork.retryForwardTarget` _(unused)_
  - Zalo (1): `zalo.accounts`

### W4 — Templates, SMTP accounts and campaigns (37 functions)

- **Depends on:** W0, M3 (templates, folders, campaigns/steps, outreach/email templates).
- **TSX files affected (runtime):** `components/LeadDetail.tsx`, `screens/CampaignCenterScreen.tsx`, `screens/EmailOutreachScreen.tsx`, `screens/OutreachScreen.tsx`, `screens/SettingsScreen.tsx`, `screens/TemplatesScreen.tsx`, `stores/whatsapp.ts`.
- **Existing tests to change (`app/`):** `Templates.test.tsx`, `UiCampaignCenter.test.tsx`, `UiL2Email.test.tsx`, `UiL2Filters.test.tsx`, `UiL2Outreach.test.tsx`, `UiL3EmptyRun.test.tsx`, `UiL3WhatsApp.test.tsx`, `UiL4Settings.test.tsx`, `UiL5bTemplates.test.tsx`, `UiL5cSend.test.tsx`, `UiL5cTemplateUnfiled.test.tsx`.
- **Existing native tests to move or delete:** `native/Bulk.test.tsx`, `native/Errcode.test.tsx`, `native/Int7Core.test.tsx`, `native/Int8Core.test.tsx`, `native/NativeRest.test.tsx`, `native/SerdeBodies.test.tsx`, `native/UiCore.test.tsx`.
- **Rul functions / worker commands to port:**
  - Campaigns (21): `campaigns.outreachTemplates`, `campaigns.createOutreachTemplate`, `campaigns.updateOutreachTemplate`, `campaigns.deleteOutreachTemplate`, `campaigns.createWhatsappCampaign`, `campaigns.populateWhatsappCampaignRecipients`, `campaigns.pauseWhatsappCampaign`, `campaigns.resumeWhatsappCampaign`, `campaigns.cancelWhatsappCampaign`, `campaigns.whatsappCampaign`, `campaigns.whatsappCampaigns`, `campaigns.whatsappCampaignRecipients`, `campaigns.startUnifiedCampaign`, `campaigns.pauseUnifiedCampaign`, `campaigns.enrollLeadsIntoCampaign`, `campaigns.unifiedCampaignAnalytics`, `campaigns.unifiedCampaignSteps`, `campaigns.unifiedCampaignSaveImpact`, `campaigns.unifiedCampaigns`, `campaigns.saveUnifiedCampaign`, `campaigns.deleteUnifiedCampaign`
  - Templates (16): `templates.emailTemplates`, `templates.createEmailTemplate`, `templates.updateEmailTemplate`, `templates.deleteEmailTemplate`, `templates.list`, `templates.createTemplate`, `templates.updateTemplate`, `templates.deleteTemplate`, `templates.folders`, `templates.createFolder`, `templates.deleteFolder`, `templates.incrementUsage`, `templates.smtpAccounts`, `templates.saveSmtpServer`, `templates.deleteSmtpServer`, `templates.template` _(unused)_

### W5 — Settings and AI approval (14 functions)

- **Depends on:** M3 (settings); AI proposals table is new.
- **TSX files affected (runtime):** `screens/DashboardScreen.tsx`, `screens/SettingsScreen.tsx`, `stores/aiApproval.ts`.
- **Existing tests to change (`app/`):** `UiL3AiApproval.test.tsx`, `UiL4Settings.test.tsx`, `UiL5Dashboard.test.tsx`, `UiL5cDashboard.test.tsx`.
- **Existing native tests to move or delete:** `native/App.test.tsx`, `native/Errcode.test.tsx`, `native/Int7Core.test.tsx`, `native/Int8Core.test.tsx`, `native/NativeRest.test.tsx`.
- **Rul functions / worker commands to port:**
  - Ai (5): `ai.proposals`, `ai.editProposal`, `ai.reviewProposal`, `ai.leadEvidenceContext`, `ai.pendingProposals` _(unused)_
  - Settings (9): `settings.currency`, `settings.updateCurrency`, `settings.notifications`, `settings.updateNotifications`, `settings.tray`, `settings.setCloseToTray`, `settings.setDoNotDisturb`, `settings.language`, `settings.setLanguage`

### W6 — Facebook hub (data side) (13 functions)

- **Depends on:** W5 (settings/tokens), new Facebook tables.
- **TSX files affected (runtime):** `screens/FacebookHubScreen.tsx`, `screens/SettingsScreen.tsx`.
- **Existing tests to change (`app/`):** `UiFacebookHub.test.tsx`.
- **Existing native tests to move or delete:** `native/Errcode.test.tsx`, `native/NativeRest.test.tsx`.
- **Rul functions / worker commands to port:**
  - Facebook (13): `facebook.accounts`, `facebook.deleteAccount`, `facebook.schedulePost`, `facebook.publishPostNow`, `facebook.scheduledPosts`, `facebook.cancelScheduledPost`, `facebook.createCommentAutomation`, `facebook.commentAutomations`, `facebook.updateCommentAutomation`, `facebook.deleteCommentAutomation`, `facebook.commentLogs`, `facebook.pageHealth`, `facebook.ingestWebhookEvents` _(unused)_

### W7 — Scraper (jobs, results, area catalog) (12 functions)

- **Depends on:** P2-3 (area catalog is large), new scraper tables.
- **TSX files affected (runtime):** `screens/ScraperAreaPicker.tsx`, `screens/ScraperScreen.tsx`.
- **Existing tests to change (`app/`):** `Scraper.test.tsx`, `ScraperGaps.test.tsx`, `ScraperL5.test.tsx`, `ScraperL5c.test.tsx`.
- **Existing native tests to move or delete:** `native/App.test.tsx`, `native/Errcode.test.tsx`, `native/NativeRest.test.tsx`.
- **Rul functions / worker commands to port:**
  - GoogleMaps (4): `googleMaps.listJobs`, `googleMaps.getJob`, `googleMaps.deleteJob`, `googleMaps.resultsPage`
  - GoogleMapsMore (8): `googleMapsMore.planGrid`, `googleMapsMore.presetProvinces`, `googleMapsMore.countries`, `googleMapsMore.countryStatus`, `googleMapsMore.areas`, `googleMapsMore.searchAreas`, `googleMapsMore.resolveBounds`, `googleMapsMore.geocodeBbox`

Notes per wave:

- **W1** is the first real cutover. `leads.*` already exists from #152, so the worker work is mostly wiring; `LeadsMore`, `Deals` and `Categories` need M3. CSV helpers in `stores/leadCsv.ts` call `Leads` ops and must move with it.
- **W2** needs the conversation schema and the exact v3 channel/tenant filtering (22 fixtures). `ConversationActions.pinMessage`, `unpinMessage`, `unlinkLead`, `relinkLead` and the identity-link ops are writes: they need idempotency keys (P2-6).
- **W3** holds the outbox and group operations. Operations that talk to a network (send, forward execution) stay in the engine sidecar; only their *state* (queue rows, status, retry counters) is ported here.
- **W4** is the largest wave (37). Split it into two TSX PRs: templates/SMTP accounts, then campaigns. Campaign *start/run* functions are `keep` (engines, §3); W4 only ports campaign data.
- **W5** `Ai.*` here is the approval-queue data side. Model calls stay out of Rul.
- **W6** Facebook data (accounts, pages, conversations rows). Token exchange and page discovery are `NET` (§3).
- **W7** scraper job/result/area catalog data. The area catalog is large, so it is loaded by file path and paged (P2-3).

## 3. The 69 `keep native` functions: boundary and the exit condition for `"rust": "../native"`

12 of the 69 have no caller and go in PR-A (§4). The other 57 are classified below.

| Class | Count | Where it lives after Phase 2 | Needs `native/`? |
| --- | ---: | --- | --- |
| `NSH` | 13 | NSH API in TSX (`process.spawn`, `Picker`, `Clipboard`, `nsh/updater`, `fs/promises`) | No |
| `GAP` | 7 | TSX shim over `process.spawn` / `fs/promises` until NSH ships a first-class API (D2) | No, if the shim is accepted; otherwise yes |
| `TEST` | 6 | TSX test harness plus worker seed ops | No |
| `NET` | 3 | TSX `fetch` with network capability grants | No |
| `ENG-IMPORT` | 2 | Worker (CSV, file path); xlsx in sidecar (D4) | No |
| `ENG-ZALO` | 11 | Engine sidecar (D1) | No (sidecar is a separate binary) |
| `ENG-WA` | 5 | Engine sidecar (D1) | No (sidecar) |
| `ENG-MAIL` | 2 | Engine sidecar (D1) | No (sidecar) |
| `ENG-SCRAPER` | 8 | Engine sidecar (D1), data side in W7 | No (sidecar) |
| `DROP` (unused keep) | 12 | PR-A | — |
| **Total** | **69** | | |

"Via worker" therefore means: 2 import functions through the Rul worker, 26 engine functions through the sidecar, 0 through `native/`. Only the 7 GAP functions could still force `native/` to stay, and only if D2 is rejected.

**NSH-replaceable (13):** `Host.start`, `Host.onEvent`, `Host.onUpdaterRequest`, `Host.answerUpdater`, `ImportLeads.pickFile`, `ConversationNetwork.discardStagedAttachment`, `ConversationNetwork.downloadAttachment`, `ConversationNetwork.pickAndStageAttachments`, `ConversationNetwork.stageClipboardImageFromSystem`, `ConversationNetwork.attachmentMediaDataUrl`, `ConversationNetwork.readStagedImageDataUrl`, `RulCore.load`, `Util.supabaseConfig`

Tests to change: (every app test that calls `Host.start`; see §3.2)

**NSH gaps (7):** `Desktop.testNotification`, `ImportLeads.exportCsv`, `ConversationNetwork.openAttachmentFile`, `ConversationNetwork.saveAttachmentAs`, `Settings.autostart`, `Settings.setAutostart`, `Util.hardwareId`

Tests to change: `UiConversationParity.test.tsx`, `UiL4Settings.test.tsx`, `UiL5bCsv.test.tsx`, `UiLicenseModal.test.tsx`

**Test helpers (6):** `Demo.emit`, `Demo.shotsOnly`, `Demo.tempDir`, `Demo.prepare`, `Demo.seed`, `Demo.seedZaloAccount`

Tests to change: `Conversation.test.tsx`, `Scraper.test.tsx`, `ScraperL5.test.tsx`, `UiChannelViewFilter.test.tsx`, `UiConversationAdv.test.tsx`, `UiConversationParity.test.tsx`, `UiInboxL5.test.tsx`, `UiL4Settings.test.tsx`

**Plain network (3):** `Facebook.saveAccount`, `Facebook.discoverPages`, `GoogleMapsMore.loadCountry`

Tests to change: —

**Engine: Zalo (11):** `Campaigns.startZaloOutreach`, `ConversationNetwork.searchStickers`, `ConversationNetwork.stickerDetail`, `ConversationNetwork.recallMessage`, `ConversationNetwork.setReaction`, `ConversationNetwork.deepScanGroupMembers`, `ConversationNetwork.syncZaloGroupHistory`, `Zalo.startQrLogin`, `Zalo.deleteSession`, `Zalo.verifySession`, `Zalo.reconnect`

Tests to change: `UiConversationParity.test.tsx`, `UiL3EmptyRun.test.tsx`, `UiL4Settings.test.tsx`, `UiL5cSend.test.tsx`

**Engine: WhatsApp (5):** `Campaigns.startWhatsappCampaign`, `ConversationNetwork.startWhatsappQr`, `ConversationNetwork.cancelWhatsappQr`, `ConversationNetwork.whatsappQrImage`, `ConversationNetwork.disconnectWhatsappAccount`

Tests to change: `UiL4Settings.test.tsx`

**Engine: SMTP (2):** `Campaigns.sendEmailOutreach`, `Templates.testSmtpConnection`

Tests to change: `UiL5cSend.test.tsx`

**Engine: scraper (8):** `GoogleMaps.runtimeStatus`, `GoogleMaps.createJob`, `GoogleMaps.pauseJob`, `GoogleMaps.resumeJob`, `GoogleMaps.cancelJob`, `GoogleMapsMore.prepareRuntime`, `GoogleMapsMore.retryFailedUnits`, `GoogleMapsMore.retryEmailEnrichment`

Tests to change: `Scraper.test.tsx`, `ScraperGaps.test.tsx`, `ScraperL5.test.tsx`, `ScraperL5c.test.tsx`

**Import (2):** `ImportLeads.inspectFile`, `ImportLeads.execute`

Tests to change: `UiL5bCsv.test.tsx`

### 3.1 Replacement notes

- `Host.start`, `Host.onEvent` → worker client start (P2-1) using NSH `process.spawn` of `rustsale-rul-worker`; events arrive as unsolicited `{"event": …}` lines (P2-8).
- `Host.onUpdaterRequest`, `Host.answerUpdater` → `nsh/updater` in TSX.
- `RulCore.load` → removed; the worker replaces the `dlopen` path in `app/stores/rulPort.ts`.
- `ImportLeads.pickFile`, `ConversationNetwork.pickAndStageAttachments`, `stageClipboardImageFromSystem`, `discardStagedAttachment`, `attachmentMediaDataUrl`, `readStagedImageDataUrl`, `downloadAttachment` → `Picker.pickFiles` (open only), `Clipboard`, `fs/promises`, `fetch`.
- GAP: no documented save dialog, desktop notification, autostart or hardware id in the NSH 0.8.0 docs read for this plan. `saveAttachmentAs`, `exportCsv` can write to a default folder with `fs/promises` and show the path; `openAttachmentFile` can use `process.spawn` with `xdg-open` / `open` / `start`; `testNotification`, `autostart`, `setAutostart`, `hardwareId` need per-OS shell-outs. These are fragile and are only a stopgap.

### 3.2 Conditions to remove `"rust": "../native"` from `app/nsh.json`

All must hold on `v4/main`:

1. `grep -r "rustsale/native" app/` returns nothing (add this as a CI check). Today 66 TSX files import 19 functions from it.
2. Waves W1–W7 are cut over: all 125 active `missing` functions are served by worker ops, and `RUL_PARITY` ran clean on each (fixtures green) before its `RUL_HANDLERS` entry was added.
3. PR-A merged (26 functions gone).
4. The 13 NSH-class functions use NSH APIs; `Host.start` starts the worker (P2-1).
5. The 7 GAP functions have an accepted replacement (D2) or have been cut from the product.
6. The 28 engine functions are served by the sidecar (D1, P2-8) or by Rul.
7. Worker binary is packaged with the app per platform (P2-4), and the `app` CI job is `build-rul-worker.sh` + `nsh check` + `nsh test --target tui` (P2-5).
8. `native/` tests are moved to Rul fixtures or deleted, and the `native/` crate no longer builds in the `app` job.

Effect: the app job stops compiling `native/` (7.6k lines) and `rustsale-core` v3 (~138k lines). Run 48657017566 shows 43 min for the app job and 40 min for the native `nsh test`; the Rul side took a few minutes. That saving is only real if D1 puts the engines in a separate job.

## 4. PR-A: drop the 26 unused functions

One separate PR, no behaviour change (no caller in `app/`). It deletes the Rust definitions, the bridge registration (`native/src/lib.rs`, `abi_bridge`), the generated TSX typing, and the test cases below. It can merge at any time and does not wait for any wave.

| # | Function | Status in inventory | Rust definition | Tests that reference it |
| ---: | --- | --- | --- | --- |
| 1 | `Ai.classifyIntent` | available | `native/src/ai.rs` | none |
| 2 | `Ai.smartReplySuggestions` | keep | `native/src/ai.rs` | none |
| 3 | `Ai.pendingProposals` | missing | `native/src/ai.rs` | `native/NativeRest.test.tsx` |
| 4 | `Leads.byCategoryPage` | missing | `native/src/leads.rs` | `native/Errcode.test.tsx` |
| 5 | `Leads.activitiesPage` | missing | `native/src/leads.rs` | `native/App.test.tsx`, `native/Errcode.test.tsx` |
| 6 | `Desktop.setActiveConversationFocus` | keep | `native/src/desktop.rs` | `native/Errcode.test.tsx`, `native/NativeRest.test.tsx` |
| 7 | `ImportLeads.downloadTemplate` | keep | `native/src/import.rs` | none |
| 8 | `Facebook.syncConversations` | keep | `native/src/facebook.rs` | `native/Errcode.test.tsx`, `native/NativeRest.test.tsx` |
| 9 | `Facebook.ingestWebhookEvents` | missing | `native/src/facebook.rs` | `native/NativeRest.test.tsx` |
| 10 | `Conversations.runtimeStatus` | keep | `native/src/conversations.rs` | `native/App.test.tsx` |
| 11 | `ConversationActions.deleteConversations` | missing | `native/src/conversation_actions.rs` | none |
| 12 | `ConversationActions.forwardOperation` | missing | `native/src/conversation_actions.rs` | `native/Bulk.test.tsx` |
| 13 | `ConversationActions.mentionCandidates` | missing | `native/src/conversation_actions.rs` | `native/Bulk.test.tsx` |
| 14 | `ConversationActions.resumeDeltas` | missing | `native/src/conversation_actions.rs` | `native/Bulk.test.tsx` |
| 15 | `ConversationActions.highWaterMark` | missing | `native/src/conversation_actions.rs` | `native/Bulk.test.tsx` |
| 16 | `ConversationNetwork.restartAccount` | keep | `native/src/conversation_network.rs` | `native/NativeRest.test.tsx` |
| 17 | `ConversationNetwork.stageAttachmentPaths` | keep | `native/src/conversation_network.rs` | `native/NativeRest.test.tsx` |
| 18 | `ConversationNetwork.stageClipboardImage` | keep | `native/src/conversation_network.rs` | `native/NativeRest.test.tsx` |
| 19 | `ConversationNetwork.retryForwardTarget` | missing | `native/src/conversation_network.rs` | `native/NativeRest.test.tsx` |
| 20 | `ConversationNetwork.syncWhatsappConversations` | keep | `native/src/conversation_network.rs` | `native/NativeRest.test.tsx` |
| 21 | `ConversationNetwork.pickAttachmentPaths` | keep | `native/src/conversation_network.rs` | `native/NativeRest.test.tsx` |
| 22 | `Templates.template` | missing | `native/src/templates.rs` | `native/Bulk.test.tsx`, `native/Errcode.test.tsx` |
| 23 | `RulCore.ping` | available | `native/src/rul_core.rs` | `native/RulConv.test.tsx`, `native/RulCore.test.tsx`, `native/abi_bridge/tests/rul_core.rs` |
| 24 | `RulCore.selfTest` | available | `native/src/rul_core.rs` | `native/RulCore.test.tsx` |
| 25 | `Util.greet` | keep | `native/src/util.rs` | `native/NativeRest.test.tsx` |
| 26 | `Util.saveImage` | keep | `native/src/util.rs` | none |

Counts: 3 available, 11 missing, 12 keep = 26.

Tests touched by PR-A: `native/App.test.tsx`, `native/Bulk.test.tsx`, `native/Errcode.test.tsx`, `native/NativeRest.test.tsx`, `native/RulConv.test.tsx`, `native/RulCore.test.tsx`, `native/abi_bridge/tests/rul_core.rs`. All of them are in `native/` (plus `native/abi_bridge/tests/rul_core.rs`); no `app/` test references an unused function. `RulCore.ping` / `RulCore.selfTest` also appear in `native/abi_bridge/src/lib.rs`.

Caveats: `Templates.template` and `Conversations.runtimeStatus` share a method name with a function that is used (`Templates.*` elsewhere, `GoogleMaps.runtimeStatus`), so the grep was done on the qualified name. `Conversations.runtimeStatus` is called only in `native/App.test.tsx`. Verify with `bun run check` and `nsh test` in the PR itself (not run for this plan).

## 5. Proposed Phase 2 issues

Titles are drafts; Nakroth creates the issues. Roles: **T** = Toro (Rul, worker, sidecar), **I** = Ishar (TSX), **L** = Lữ Bố (TSX), **D** = Teemee (CI, packaging). Size: S ≤ 1 day, M 2–4 days, L > 4 days (estimate).

| # | Title | Scope | Size | Role | Depends on |
| ---: | --- | --- | :-: | :-: | --- |
| 1 | PR-A: remove 26 unused native functions | §4. Rust defs, bridge, native tests. | S | T | — |
| 2 | P2-1: worker pool and routing in the TSX client | N workers, one writer, restart reopen, `STDIN_FULL` backpressure, `Host.start` replacement. | L | I + T | #161 merged |
| 3 | P2-3: large payloads by file path and cursors | Worker + client guard (512 KiB / 1 MB). | M | T | P2-1 |
| 4 | P2-6: idempotency keys for write ops | Keys on `leads.create` and the write ops of every wave. | M | T | P2-1 |
| 5 | W1-rul: CRM core ops (LeadsMore, Deals, Categories) + worker commands | 27 functions (25 active). | L | T | #152, M3 |
| 6 | W1-tsx: switch leads, deals, categories screens to worker ops | Files in §2 W1; tests in §2 W1. | M | I | W1-rul, P2-1 |
| 7 | W2-rul: inbox, timelines, identity, pins, deletes | 18 functions (14 active); M1 + M2 fixtures. | L | T | M1, M2 |
| 8 | W2-tsx: switch conversation screens | ConversationScreen, dialogs. | M | I | W2-rul, P2-1 |
| 9 | W3-rul: outbox, quick templates, group ops, accounts (state side) | 15 functions (13 active). | M | T | W2-rul, P2-3 |
| 10 | W3-tsx: switch outbox/group/account UI |  | M | L | W3-rul |
| 11 | W4-rul: templates, SMTP accounts, campaigns data | 37 functions (36 active). | L | T | M3 |
| 12 | W4-tsx-a: templates and SMTP screens |  | M | L | W4-rul |
| 13 | W4-tsx-b: campaign center and outreach screens |  | M | L | W4-rul |
| 14 | W5: settings and AI approval (Rul + TSX) | 14 functions (13 active). | M | T + L | M3 |
| 15 | W6: Facebook hub data side (Rul + TSX) | 13 functions (12 active). | M | T + I | W5 |
| 16 | W7: scraper data side (Rul + TSX) | 12 functions; area catalog by file path. | M | T + I | P2-3 |
| 17 | P2-8: engine sidecar (Zalo, WhatsApp, SMTP, scraper, xlsx) over NDJSON + events | 28 functions; protocol extension in `WORKER_PROTOCOL.md`. | L | T | D1, P2-1 |
| 18 | P2-8b: TSX side of the engine sidecar (event stream, start/stop UI) |  | M | I | P2-8 |
| 19 | NSH-1: replace `Host.*`, pickers, clipboard, updater with NSH APIs | 13 functions. | M | I | P2-1 |
| 20 | NSH-2: GAP shims (save, open, notify, autostart, hardware id) + upstream requests | 7 functions; spike first. | M | I | D2 |
| 21 | NET-1: Facebook account/pages and country loader via TSX `fetch` | 3 functions; capability grants. | S | I | — |
| 22 | TEST-1: TSX test harness replacing `Demo.*` | 6 functions; `--target tui` (P2-10). | S | I | P2-1 |
| 23 | P2-4: package the worker (and sidecar) per platform | Signing / notarisation check. | M | D | P2-1 |
| 24 | P2-5: CI without Rust in the app job | `app` job = build-rul-worker + `nsh check` + `nsh test --target tui`; sidecar job separate. | S | D | P2-4 |
| 25 | FINAL: remove `"rust": "../native"` and the `native/` crate | All §3.2 conditions; add the grep guard. | S | I | all above |
| 26 | P2-7 / P2-9 / P2-10: upstream NSH reports | Per-call overhead, orphaned host on SIGKILL, headless `process`. | S | I | — |

26 issues: 6 S, 15 M, 5 L.

## 6. Risks and open questions

- **Single writer.** One writer worker serialises all writes; the spike measured reads (16 concurrent: 1.7–3k rps) but not a mixed write-heavy load such as a large campaign import. Measure in W1.
- **Rul generator limits.** Tables with many columns (leads, campaigns) may exceed the ≤ 64 locals / ≤ 4 call args limits. Row shape may need a split op; Toro to confirm in W1-rul.
- **Parity.** The v3 behaviour is the oracle. Every op needs fixtures before `RUL_HANDLERS` is filled; ops without fixtures stay on native.
- **Sidecar build.** D1 moves, not removes, the Rust build. It is only a win if the sidecar job is cached and independent of the app job.
- **Platform shims (D2).** `process.spawn` is desktop-only; mobile targets have no equivalent. Confirm whether mobile is in scope for v4.
- **License hardware id.** `Util.hardwareId` feeds licensing; a different derivation changes ids for existing installs. Needs a product decision before NSH-2.
- **Tests.** 38 app test files exercise the native layer through `Host.start`; they all change at once when `Host.start` is replaced (NSH-1). Do that change behind the dual-route so tests keep passing wave by wave.

## Appendix A — the 136 `missing` functions

| # | Function | Wave | Proposed op | Callers (non-test files) | In PR-A |
| ---: | --- | :-: | --- | ---: | :-: |
| 5 | `Ai.proposals` | W5 | `ai.proposals` | 1 |  |
| 6 | `Ai.editProposal` | W5 | `ai.editProposal` | 1 |  |
| 7 | `Ai.reviewProposal` | W5 | `ai.reviewProposal` | 1 |  |
| 8 | `Ai.leadEvidenceContext` | W5 | `ai.leadEvidenceContext` | 1 |  |
| 9 | `Leads.page` | W1 | `leads.page` | 7 |  |
| 10 | `Leads.details` | W1 | `leads.details` | 4 |  |
| 11 | `Leads.add` | W1 | `leads.add` | 2 |  |
| 12 | `Leads.updateStatus` | W1 | `leads.updateStatus` | 2 |  |
| 13 | `Leads.categories` | W1 | `leads.categories` | 3 |  |
| 14 | `Leads.owners` | W1 | `leads.owners` | 1 |  |
| 15 | `LeadsMore.outreachPage` | W1 | `leadsMore.outreachPage` | 1 |  |
| 16 | `LeadsMore.outreachIds` | W1 | `leadsMore.outreachIds` | 1 |  |
| 17 | `LeadsMore.list` | W1 | `leadsMore.list` | 3 |  |
| 18 | `LeadsMore.activities` | W1 | `leadsMore.activities` | 2 |  |
| 19 | `LeadsMore.recentActivities` | W1 | `leadsMore.recentActivities` | 1 |  |
| 20 | `LeadsMore.addActivity` | W1 | `leadsMore.addActivity` | 1 |  |
| 21 | `LeadsMore.update` | W1 | `leadsMore.update` | 3 |  |
| 22 | `LeadsMore.delete` | W1 | `leadsMore.delete` | 0 |  |
| 23 | `Deals.list` | W1 | `deals.list` | 4 |  |
| 24 | `Deals.updateStage` | W1 | `deals.updateStage` | 1 |  |
| 25 | `Deals.create` | W1 | `deals.create` | 1 |  |
| 26 | `Deals.delete` | W1 | `deals.delete` | 1 |  |
| 32 | `Campaigns.outreachTemplates` | W4 | `campaigns.outreachTemplates` | 2 |  |
| 33 | `Campaigns.createOutreachTemplate` | W4 | `campaigns.createOutreachTemplate` | 1 |  |
| 34 | `Campaigns.updateOutreachTemplate` | W4 | `campaigns.updateOutreachTemplate` | 1 |  |
| 35 | `Campaigns.deleteOutreachTemplate` | W4 | `campaigns.deleteOutreachTemplate` | 1 |  |
| 38 | `Campaigns.createWhatsappCampaign` | W4 | `campaigns.createWhatsappCampaign` | 1 |  |
| 39 | `Campaigns.populateWhatsappCampaignRecipients` | W4 | `campaigns.populateWhatsappCampaignRecipients` | 1 |  |
| 41 | `Campaigns.pauseWhatsappCampaign` | W4 | `campaigns.pauseWhatsappCampaign` | 1 |  |
| 42 | `Campaigns.resumeWhatsappCampaign` | W4 | `campaigns.resumeWhatsappCampaign` | 1 |  |
| 43 | `Campaigns.cancelWhatsappCampaign` | W4 | `campaigns.cancelWhatsappCampaign` | 1 |  |
| 44 | `Campaigns.whatsappCampaign` | W4 | `campaigns.whatsappCampaign` | 1 |  |
| 45 | `Campaigns.whatsappCampaigns` | W4 | `campaigns.whatsappCampaigns` | 1 |  |
| 46 | `Campaigns.whatsappCampaignRecipients` | W4 | `campaigns.whatsappCampaignRecipients` | 1 |  |
| 47 | `Campaigns.startUnifiedCampaign` | W4 | `campaigns.startUnifiedCampaign` | 1 |  |
| 48 | `Campaigns.pauseUnifiedCampaign` | W4 | `campaigns.pauseUnifiedCampaign` | 1 |  |
| 49 | `Campaigns.enrollLeadsIntoCampaign` | W4 | `campaigns.enrollLeadsIntoCampaign` | 1 |  |
| 50 | `Campaigns.unifiedCampaignAnalytics` | W4 | `campaigns.unifiedCampaignAnalytics` | 1 |  |
| 51 | `Campaigns.unifiedCampaignSteps` | W4 | `campaigns.unifiedCampaignSteps` | 1 |  |
| 52 | `Campaigns.unifiedCampaignSaveImpact` | W4 | `campaigns.unifiedCampaignSaveImpact` | 1 |  |
| 53 | `Campaigns.unifiedCampaigns` | W4 | `campaigns.unifiedCampaigns` | 1 |  |
| 54 | `Campaigns.saveUnifiedCampaign` | W4 | `campaigns.saveUnifiedCampaign` | 1 |  |
| 55 | `Campaigns.deleteUnifiedCampaign` | W4 | `campaigns.deleteUnifiedCampaign` | 1 |  |
| 56 | `Categories.list` | W1 | `categories.list` | 1 |  |
| 57 | `Categories.forLead` | W1 | `categories.forLead` | 1 |  |
| 58 | `Categories.create` | W1 | `categories.create` | 1 |  |
| 59 | `Categories.delete` | W1 | `categories.delete` | 1 |  |
| 60 | `Categories.addLeads` | W1 | `categories.addLeads` | 1 |  |
| 61 | `Categories.removeLeads` | W1 | `categories.removeLeads` | 1 |  |
| 62 | `Categories.leads` | W1 | `categories.leads` | 1 |  |
| 63 | `Facebook.accounts` | W6 | `facebook.accounts` | 2 |  |
| 64 | `Facebook.deleteAccount` | W6 | `facebook.deleteAccount` | 1 |  |
| 67 | `Facebook.schedulePost` | W6 | `facebook.schedulePost` | 1 |  |
| 68 | `Facebook.publishPostNow` | W6 | `facebook.publishPostNow` | 1 |  |
| 69 | `Facebook.scheduledPosts` | W6 | `facebook.scheduledPosts` | 1 |  |
| 70 | `Facebook.cancelScheduledPost` | W6 | `facebook.cancelScheduledPost` | 1 |  |
| 71 | `Facebook.createCommentAutomation` | W6 | `facebook.createCommentAutomation` | 1 |  |
| 72 | `Facebook.commentAutomations` | W6 | `facebook.commentAutomations` | 1 |  |
| 73 | `Facebook.updateCommentAutomation` | W6 | `facebook.updateCommentAutomation` | 1 |  |
| 74 | `Facebook.deleteCommentAutomation` | W6 | `facebook.deleteCommentAutomation` | 1 |  |
| 75 | `Facebook.commentLogs` | W6 | `facebook.commentLogs` | 1 |  |
| 76 | `Facebook.pageHealth` | W6 | `facebook.pageHealth` | 1 |  |
| 77 | `Conversations.inboxPage` | W2 | `conversations.inboxPage` | 1 |  |
| 78 | `Conversations.directChatAccounts` | W2 | `conversations.directChatAccounts` | 1 |  |
| 79 | `Conversations.markRead` | W2 | `conversations.markRead` | 1 |  |
| 80 | `Conversations.timeline` | W2 | `conversations.timeline` | 1 |  |
| 81 | `ConversationActions.contactTimeline` | W2 | `conversationActions.contactTimeline` | 1 |  |
| 82 | `ConversationActions.identityTimeline` | W2 | `conversationActions.identityTimeline` | 1 |  |
| 83 | `ConversationActions.linkIdentity` | W2 | `conversationActions.linkIdentity` | 1 |  |
| 84 | `ConversationActions.unlinkIdentity` | W2 | `conversationActions.unlinkIdentity` | 1 |  |
| 85 | `ConversationActions.unlinkLead` | W2 | `conversationActions.unlinkLead` | 1 |  |
| 86 | `ConversationActions.relinkLead` | W2 | `conversationActions.relinkLead` | 1 |  |
| 87 | `ConversationActions.sendMessage` | W3 | `conversationActions.sendMessage` | 1 |  |
| 88 | `ConversationActions.sendBatch` | W3 | `conversationActions.sendBatch` | 1 |  |
| 89 | `ConversationActions.deleteConversation` | W2 | `conversationActions.deleteConversation` | 1 |  |
| 90 | `ConversationActions.quickTemplates` | W3 | `conversationActions.quickTemplates` | 1 |  |
| 91 | `ConversationActions.createQuickTemplate` | W3 | `conversationActions.createQuickTemplate` | 1 |  |
| 92 | `ConversationActions.updateQuickTemplate` | W3 | `conversationActions.updateQuickTemplate` | 1 |  |
| 93 | `ConversationActions.deleteQuickTemplate` | W3 | `conversationActions.deleteQuickTemplate` | 1 |  |
| 94 | `ConversationActions.markQuickTemplateUsed` | W3 | `conversationActions.markQuickTemplateUsed` | 1 |  |
| 95 | `ConversationActions.pinMessage` | W2 | `conversationActions.pinMessage` | 1 |  |
| 96 | `ConversationActions.unpinMessage` | W2 | `conversationActions.unpinMessage` | 1 |  |
| 97 | `ConversationActions.pinnedMessages` | W2 | `conversationActions.pinnedMessages` | 1 |  |
| 98 | `ConversationNetwork.startDirect` | W3 | `conversationNetwork.startDirect` | 1 |  |
| 104 | `ConversationNetwork.forwardMessage` | W3 | `conversationNetwork.forwardMessage` | 1 |  |
| 105 | `ConversationNetwork.groupMembers` | W3 | `conversationNetwork.groupMembers` | 1 |  |
| 106 | `ConversationNetwork.importGroupMembers` | W3 | `conversationNetwork.importGroupMembers` | 1 |  |
| 112 | `ConversationNetwork.whatsappAccounts` | W3 | `conversationNetwork.whatsappAccounts` | 2 |  |
| 122 | `GoogleMaps.listJobs` | W7 | `googleMaps.listJobs` | 1 |  |
| 123 | `GoogleMaps.getJob` | W7 | `googleMaps.getJob` | 0 |  |
| 128 | `GoogleMaps.deleteJob` | W7 | `googleMaps.deleteJob` | 1 |  |
| 129 | `GoogleMaps.resultsPage` | W7 | `googleMaps.resultsPage` | 1 |  |
| 130 | `GoogleMapsMore.planGrid` | W7 | `googleMapsMore.planGrid` | 1 |  |
| 131 | `GoogleMapsMore.presetProvinces` | W7 | `googleMapsMore.presetProvinces` | 1 |  |
| 132 | `GoogleMapsMore.countries` | W7 | `googleMapsMore.countries` | 1 |  |
| 133 | `GoogleMapsMore.countryStatus` | W7 | `googleMapsMore.countryStatus` | 1 |  |
| 135 | `GoogleMapsMore.areas` | W7 | `googleMapsMore.areas` | 1 |  |
| 136 | `GoogleMapsMore.searchAreas` | W7 | `googleMapsMore.searchAreas` | 1 |  |
| 137 | `GoogleMapsMore.resolveBounds` | W7 | `googleMapsMore.resolveBounds` | 1 |  |
| 138 | `GoogleMapsMore.geocodeBbox` | W7 | `googleMapsMore.geocodeBbox` | 1 |  |
| 142 | `Templates.emailTemplates` | W4 | `templates.emailTemplates` | 2 |  |
| 143 | `Templates.createEmailTemplate` | W4 | `templates.createEmailTemplate` | 1 |  |
| 144 | `Templates.updateEmailTemplate` | W4 | `templates.updateEmailTemplate` | 1 |  |
| 145 | `Templates.deleteEmailTemplate` | W4 | `templates.deleteEmailTemplate` | 1 |  |
| 146 | `Templates.list` | W4 | `templates.list` | 2 |  |
| 147 | `Templates.createTemplate` | W4 | `templates.createTemplate` | 2 |  |
| 148 | `Templates.updateTemplate` | W4 | `templates.updateTemplate` | 1 |  |
| 149 | `Templates.deleteTemplate` | W4 | `templates.deleteTemplate` | 1 |  |
| 150 | `Templates.folders` | W4 | `templates.folders` | 2 |  |
| 151 | `Templates.createFolder` | W4 | `templates.createFolder` | 2 |  |
| 152 | `Templates.deleteFolder` | W4 | `templates.deleteFolder` | 1 |  |
| 153 | `Templates.incrementUsage` | W4 | `templates.incrementUsage` | 1 |  |
| 154 | `Templates.smtpAccounts` | W4 | `templates.smtpAccounts` | 3 |  |
| 155 | `Templates.saveSmtpServer` | W4 | `templates.saveSmtpServer` | 1 |  |
| 156 | `Templates.deleteSmtpServer` | W4 | `templates.deleteSmtpServer` | 1 |  |
| 158 | `Settings.currency` | W5 | `settings.currency` | 2 |  |
| 159 | `Settings.updateCurrency` | W5 | `settings.updateCurrency` | 1 |  |
| 160 | `Settings.notifications` | W5 | `settings.notifications` | 1 |  |
| 161 | `Settings.updateNotifications` | W5 | `settings.updateNotifications` | 1 |  |
| 162 | `Settings.tray` | W5 | `settings.tray` | 1 |  |
| 163 | `Settings.setCloseToTray` | W5 | `settings.setCloseToTray` | 1 |  |
| 164 | `Settings.setDoNotDisturb` | W5 | `settings.setDoNotDisturb` | 1 |  |
| 165 | `Settings.language` | W5 | `settings.language` | 1 |  |
| 166 | `Settings.setLanguage` | W5 | `settings.setLanguage` | 1 |  |
| 175 | `Zalo.accounts` | W3 | `zalo.accounts` | 3 |  |
| 3 | `Ai.pendingProposals` | W5 | `ai.pendingProposals` | 0 | yes |
| 4 | `Leads.byCategoryPage` | W1 | `leads.byCategoryPage` | 0 | yes |
| 5 | `Leads.activitiesPage` | W1 | `leads.activitiesPage` | 0 | yes |
| 9 | `Facebook.ingestWebhookEvents` | W6 | `facebook.ingestWebhookEvents` | 0 | yes |
| 11 | `ConversationActions.deleteConversations` | W2 | `conversationActions.deleteConversations` | 0 | yes |
| 12 | `ConversationActions.forwardOperation` | W3 | `conversationActions.forwardOperation` | 0 | yes |
| 13 | `ConversationActions.mentionCandidates` | W2 | `conversationActions.mentionCandidates` | 0 | yes |
| 14 | `ConversationActions.resumeDeltas` | W2 | `conversationActions.resumeDeltas` | 0 | yes |
| 15 | `ConversationActions.highWaterMark` | W2 | `conversationActions.highWaterMark` | 0 | yes |
| 19 | `ConversationNetwork.retryForwardTarget` | W3 | `conversationNetwork.retryForwardTarget` | 0 | yes |
| 22 | `Templates.template` | W4 | `templates.template` | 0 | yes |

Total: 136 (125 to port, 11 in PR-A).

## Appendix B — the 69 `keep native` functions

| # | Function | Class | Replacement |
| ---: | --- | :-: | --- |
| 1 | `Host.start` | NSH | NSH API |
| 2 | `Host.onEvent` | NSH | NSH API |
| 3 | `Host.onUpdaterRequest` | NSH | NSH API |
| 4 | `Host.answerUpdater` | NSH | NSH API |
| 27 | `Desktop.testNotification` | GAP | TSX shim / NSH request |
| 28 | `ImportLeads.pickFile` | NSH | NSH API |
| 29 | `ImportLeads.inspectFile` | ENG-IMPORT | worker (xlsx: sidecar) |
| 30 | `ImportLeads.execute` | ENG-IMPORT | worker (xlsx: sidecar) |
| 31 | `ImportLeads.exportCsv` | GAP | TSX shim / NSH request |
| 36 | `Campaigns.startZaloOutreach` | ENG-ZALO | sidecar |
| 37 | `Campaigns.sendEmailOutreach` | ENG-MAIL | sidecar |
| 40 | `Campaigns.startWhatsappCampaign` | ENG-WA | sidecar |
| 65 | `Facebook.saveAccount` | NET | TSX fetch |
| 66 | `Facebook.discoverPages` | NET | TSX fetch |
| 99 | `ConversationNetwork.discardStagedAttachment` | NSH | NSH API |
| 100 | `ConversationNetwork.searchStickers` | ENG-ZALO | sidecar |
| 101 | `ConversationNetwork.stickerDetail` | ENG-ZALO | sidecar |
| 102 | `ConversationNetwork.recallMessage` | ENG-ZALO | sidecar |
| 103 | `ConversationNetwork.setReaction` | ENG-ZALO | sidecar |
| 107 | `ConversationNetwork.deepScanGroupMembers` | ENG-ZALO | sidecar |
| 108 | `ConversationNetwork.syncZaloGroupHistory` | ENG-ZALO | sidecar |
| 109 | `ConversationNetwork.downloadAttachment` | NSH | NSH API |
| 110 | `ConversationNetwork.startWhatsappQr` | ENG-WA | sidecar |
| 111 | `ConversationNetwork.cancelWhatsappQr` | ENG-WA | sidecar |
| 113 | `ConversationNetwork.whatsappQrImage` | ENG-WA | sidecar |
| 114 | `ConversationNetwork.disconnectWhatsappAccount` | ENG-WA | sidecar |
| 115 | `ConversationNetwork.pickAndStageAttachments` | NSH | NSH API |
| 116 | `ConversationNetwork.stageClipboardImageFromSystem` | NSH | NSH API |
| 117 | `ConversationNetwork.attachmentMediaDataUrl` | NSH | NSH API |
| 118 | `ConversationNetwork.readStagedImageDataUrl` | NSH | NSH API |
| 119 | `ConversationNetwork.openAttachmentFile` | GAP | TSX shim / NSH request |
| 120 | `ConversationNetwork.saveAttachmentAs` | GAP | TSX shim / NSH request |
| 121 | `GoogleMaps.runtimeStatus` | ENG-SCRAPER | sidecar |
| 124 | `GoogleMaps.createJob` | ENG-SCRAPER | sidecar |
| 125 | `GoogleMaps.pauseJob` | ENG-SCRAPER | sidecar |
| 126 | `GoogleMaps.resumeJob` | ENG-SCRAPER | sidecar |
| 127 | `GoogleMaps.cancelJob` | ENG-SCRAPER | sidecar |
| 134 | `GoogleMapsMore.loadCountry` | NET | TSX fetch |
| 139 | `GoogleMapsMore.prepareRuntime` | ENG-SCRAPER | sidecar |
| 140 | `GoogleMapsMore.retryFailedUnits` | ENG-SCRAPER | sidecar |
| 141 | `GoogleMapsMore.retryEmailEnrichment` | ENG-SCRAPER | sidecar |
| 157 | `Templates.testSmtpConnection` | ENG-MAIL | sidecar |
| 167 | `Settings.autostart` | GAP | TSX shim / NSH request |
| 168 | `Settings.setAutostart` | GAP | TSX shim / NSH request |
| 169 | `RulCore.load` | NSH | NSH API |
| 172 | `Util.hardwareId` | GAP | TSX shim / NSH request |
| 173 | `Util.supabaseConfig` | NSH | NSH API |
| 174 | `Zalo.startQrLogin` | ENG-ZALO | sidecar |
| 176 | `Zalo.deleteSession` | ENG-ZALO | sidecar |
| 177 | `Zalo.verifySession` | ENG-ZALO | sidecar |
| 178 | `Zalo.reconnect` | ENG-ZALO | sidecar |
| 179 | `Demo.emit` | TEST | TSX harness + seed op |
| 180 | `Demo.shotsOnly` | TEST | TSX harness + seed op |
| 181 | `Demo.tempDir` | TEST | TSX harness + seed op |
| 182 | `Demo.prepare` | TEST | TSX harness + seed op |
| 183 | `Demo.seed` | TEST | TSX harness + seed op |
| 184 | `Demo.seedZaloAccount` | TEST | TSX harness + seed op |
| 2 | `Ai.smartReplySuggestions` | DROP | PR-A |
| 6 | `Desktop.setActiveConversationFocus` | DROP | PR-A |
| 7 | `ImportLeads.downloadTemplate` | DROP | PR-A |
| 8 | `Facebook.syncConversations` | DROP | PR-A |
| 10 | `Conversations.runtimeStatus` | DROP | PR-A |
| 16 | `ConversationNetwork.restartAccount` | DROP | PR-A |
| 17 | `ConversationNetwork.stageAttachmentPaths` | DROP | PR-A |
| 18 | `ConversationNetwork.stageClipboardImage` | DROP | PR-A |
| 20 | `ConversationNetwork.syncWhatsappConversations` | DROP | PR-A |
| 21 | `ConversationNetwork.pickAttachmentPaths` | DROP | PR-A |
| 25 | `Util.greet` | DROP | PR-A |
| 26 | `Util.saveImage` | DROP | PR-A |

Total: 69 (57 active, 12 in PR-A).

## Appendix C — the 26 unused functions

| # | Function | Inventory status |
| ---: | --- | --- |
| 1 | `Ai.classifyIntent` | available |
| 2 | `Ai.smartReplySuggestions` | keep |
| 3 | `Ai.pendingProposals` | missing |
| 4 | `Leads.byCategoryPage` | missing |
| 5 | `Leads.activitiesPage` | missing |
| 6 | `Desktop.setActiveConversationFocus` | keep |
| 7 | `ImportLeads.downloadTemplate` | keep |
| 8 | `Facebook.syncConversations` | keep |
| 9 | `Facebook.ingestWebhookEvents` | missing |
| 10 | `Conversations.runtimeStatus` | keep |
| 11 | `ConversationActions.deleteConversations` | missing |
| 12 | `ConversationActions.forwardOperation` | missing |
| 13 | `ConversationActions.mentionCandidates` | missing |
| 14 | `ConversationActions.resumeDeltas` | missing |
| 15 | `ConversationActions.highWaterMark` | missing |
| 16 | `ConversationNetwork.restartAccount` | keep |
| 17 | `ConversationNetwork.stageAttachmentPaths` | keep |
| 18 | `ConversationNetwork.stageClipboardImage` | keep |
| 19 | `ConversationNetwork.retryForwardTarget` | missing |
| 20 | `ConversationNetwork.syncWhatsappConversations` | keep |
| 21 | `ConversationNetwork.pickAttachmentPaths` | keep |
| 22 | `Templates.template` | missing |
| 23 | `RulCore.ping` | available |
| 24 | `RulCore.selfTest` | available |
| 25 | `Util.greet` | keep |
| 26 | `Util.saveImage` | keep |

Total: 26 = 3 available + 11 missing + 12 keep.
