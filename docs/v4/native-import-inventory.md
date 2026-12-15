# RustSale v4 — `"rustsale/native"` Import & Function Inventory (Phase 2 Migration)

- **Tracking:** Epic #131, Refs #157 (Phase 2 pure-TSX + `rustsale-rul-worker` NDJSON stdio architecture)
- **Baseline commit:** `v4/main` @ `94e75d8`
- **Scope:** Complete audit of every `"rustsale/native"` reference in `app/` and every exported Rust function in `native/src/*.rs` against existing Rul v1.2 ops in `rul-core/`.

## Executive Summary & Grep Verification

Reproducible commands run at repo root (`94e75d8`):

```bash
rg -l 'rustsale/native' app/ | wc -l   # 68 files total (66 importing files + 2 comment-only files)
rg -n 'rustsale/native' app/ | wc -l   # 90 matching lines
```

| Metric | Exact Count | Notes |
| --- | ---: | --- |
| Files matching `rg -l 'rustsale/native' app/` | **68** | **66** files with `import { ... } from "rustsale/native"` + **2** comment-only files (`app/shots/run.sh:10`, `app/shots/shotsRunner.ts:2`) |
| Lines matching `rg -n 'rustsale/native' app/` | **90** | 66 import lines + 21 test mock block headers (across 15 test files) + 3 comment lines |
| Direct importing files breakdown | **28 runtime / 38 test** | Runtime: `app/Shell.tsx`, `app/screens/*` (13), `app/components/*` (2), `app/stores/*` (9), `app/harness/*` (2), `app/shots/ShotsApp.tsx` (1) |
| Additional UI/store files using `app/stores/coreBridge.ts` | **12** | Indirectly invoke 8 wrapped native modules (`Ai`, `Categories`, `ConversationActions`, `ConversationNetwork`, `Conversations`, `Deals`, `Leads`, `LeadsMore`) |
| Unique modules imported from `"rustsale/native"` | **21** | All 21 modules registered in `native/src/lib.rs` (including test-only `Demo`). *Note:* 19 appear in single-line imports; `Ai` and `ConversationActions` appear only in multi-line imports (`app/stores/coreBridge.ts`, `app/UiConversationAdv.test.tsx`). |
| Exported native functions (`native/src/*.rs`) | **210** | **184** referenced in `app/` (direct, via `coreBridge.ts`, or in test mocks) + **26** exported with 0 `app/` references |

## 1. Module Import Index (`import { ... } from "rustsale/native"`)

Every module exported by `native/src/lib.rs` is imported in `app/`. The table below accounts for all **66** importing files (every single `import` statement matching `rg -n 'rustsale/native' app/`).

| Module | Source File | Direct Import Files | Indirect `coreBridge` Files | Exported / Used Fns | Direct Importing Files (`file:line`) |
| --- | --- | ---: | ---: | ---: | --- |
| `Host` | `native/src/host.rs` | 46 | 0 | 4 / 4 | `app/Conversation.test.tsx:2`, `app/Leads.test.tsx:4`, `app/Scraper.test.tsx:3`, `app/ScraperGaps.test.tsx:4`, `app/ScraperL5.test.tsx:4`, `app/ScraperL5c.test.tsx:3`, `app/Shell.tsx:3`, `app/Templates.test.tsx:3`, `app/UiCampaignCenter.test.tsx:3`, `app/UiChannelViewFilter.test.tsx:7`, `app/UiConversationAdv.test.tsx:7`, `app/UiConversationParity.test.tsx:7`, `app/UiFacebookHub.test.tsx:4`, `app/UiInboxL5.test.tsx:2`, `app/UiKitPolish.test.tsx:6`, `app/UiL1Categories.test.tsx:5`, `app/UiL1Contacts.test.tsx:5`, `app/UiL2Email.test.tsx:5`, `app/UiL2Filters.test.tsx:4`, `app/UiL2Outreach.test.tsx:5`, `app/UiL3AiApproval.test.tsx:5`, `app/UiL3EmptyRun.test.tsx:4`, `app/UiL3LogText.test.tsx:3`, `app/UiL3WhatsApp.test.tsx:5`, `app/UiL4Settings.test.tsx:5`, `app/UiL5Dashboard.test.tsx:4`, `app/UiL5Leads.test.tsx:5`, `app/UiL5bCsv.test.tsx:4`, `app/UiL5bDeals.test.tsx:3`, `app/UiL5bFilters.test.tsx:4`, `app/UiL5bTemplates.test.tsx:3`, `app/UiL5cDashboard.test.tsx:3`, `app/UiL5cSend.test.tsx:5`, `app/UiL5cTemplateUnfiled.test.tsx:3`, `app/UiLicenseModal.test.tsx:6`, `app/UiPipeline.test.tsx:4`, `app/UiPipelineBoardScroll.test.tsx:4`, `app/UiUpdateModal.test.tsx:5`, `app/components/LeadImportDialog.tsx:2`, `app/screens/ConversationScreen.tsx:3`, `app/screens/ScraperScreen.tsx:3`, `app/screens/SettingsScreen.tsx:3`, `app/shots/ShotsApp.tsx:7`, `app/stores/campaign.ts:2`, `app/stores/core.ts:1`, `app/stores/updater.ts:10` |
| `Ai` | `native/src/ai.rs` | 1 | 1 | 7 / 4 | `app/stores/coreBridge.ts:7` |
| `Leads` | `native/src/leads.rs` | 23 | 3 | 8 / 6 | `app/Leads.test.tsx:4`, `app/UiConversationAdv.test.tsx:7`, `app/UiKitPolish.test.tsx:6`, `app/UiL1Categories.test.tsx:5`, `app/UiL1Contacts.test.tsx:5`, `app/UiL2Email.test.tsx:5`, `app/UiL2Outreach.test.tsx:5`, `app/UiL3AiApproval.test.tsx:5`, `app/UiL3WhatsApp.test.tsx:5`, `app/UiL5Leads.test.tsx:5`, `app/UiL5bCsv.test.tsx:4`, `app/UiL5bDeals.test.tsx:3`, `app/UiL5bFilters.test.tsx:4`, `app/UiL5cSend.test.tsx:5`, `app/UiPipeline.test.tsx:4`, `app/UiPipelineBoardScroll.test.tsx:4`, `app/screens/CampaignCenterScreen.tsx:2`, `app/screens/CategoriesScreen.tsx:3`, `app/screens/LeadsScreen.tsx:3`, `app/screens/PipelineScreen.tsx:2`, `app/stores/coreBridge.ts:7`, `app/stores/leadCsv.ts:1`, `app/stores/outreach.ts:2` |
| `LeadsMore` | `native/src/leads_more.rs` | 12 | 2 | 8 / 8 | `app/UiCampaignCenter.test.tsx:3`, `app/UiConversationAdv.test.tsx:7`, `app/UiL3WhatsApp.test.tsx:5`, `app/UiL5Dashboard.test.tsx:4`, `app/UiL5Leads.test.tsx:5`, `app/UiL5cSend.test.tsx:5`, `app/screens/DashboardScreen.tsx:2`, `app/screens/LeadsScreen.tsx:3`, `app/screens/PipelineScreen.tsx:2`, `app/stores/coreBridge.ts:7`, `app/stores/outreach.ts:2`, `app/stores/whatsapp.ts:2` |
| `Deals` | `native/src/deals.rs` | 9 | 1 | 4 / 4 | `app/UiL1Contacts.test.tsx:5`, `app/UiL5Dashboard.test.tsx:4`, `app/UiL5bDeals.test.tsx:3`, `app/UiPipeline.test.tsx:4`, `app/UiPipelineBoardScroll.test.tsx:4`, `app/screens/DashboardScreen.tsx:2`, `app/screens/LeadsScreen.tsx:3`, `app/screens/PipelineScreen.tsx:2`, `app/stores/coreBridge.ts:7` |
| `Desktop` | `native/src/desktop.rs` | 1 | 0 | 2 / 1 | `app/screens/SettingsScreen.tsx:3` |
| `ImportLeads` | `native/src/import.rs` | 2 | 0 | 5 / 4 | `app/components/LeadImportDialog.tsx:2`, `app/stores/leadCsv.ts:1` |
| `Campaigns` | `native/src/campaigns.rs` | 11 | 0 | 24 / 24 | `app/UiCampaignCenter.test.tsx:3`, `app/UiL2Filters.test.tsx:4`, `app/UiL2Outreach.test.tsx:5`, `app/UiL3EmptyRun.test.tsx:4`, `app/UiL3Parity.test.tsx:3`, `app/UiL3WhatsApp.test.tsx:5`, `app/components/LeadDetail.tsx:2`, `app/screens/CampaignCenterScreen.tsx:2`, `app/screens/EmailOutreachScreen.tsx:3`, `app/screens/OutreachScreen.tsx:3`, `app/stores/whatsapp.ts:2` |
| `Categories` | `native/src/categories.rs` | 5 | 1 | 7 / 7 | `app/UiL1Categories.test.tsx:5`, `app/UiL2Filters.test.tsx:4`, `app/UiL5Leads.test.tsx:5`, `app/screens/CategoriesScreen.tsx:3`, `app/stores/coreBridge.ts:7` |
| `Facebook` | `native/src/facebook.rs` | 2 | 0 | 16 / 14 | `app/screens/FacebookHubScreen.tsx:2`, `app/screens/SettingsScreen.tsx:3` |
| `Conversations` | `native/src/conversations.rs` | 4 | 2 | 5 / 4 | `app/Conversation.test.tsx:2`, `app/UiConversationAdv.test.tsx:7`, `app/UiInboxL5.test.tsx:2`, `app/stores/coreBridge.ts:7` |
| `ConversationActions` | `native/src/conversation_actions.rs` | 2 | 4 | 22 / 17 | `app/UiConversationAdv.test.tsx:7`, `app/stores/coreBridge.ts:7` |
| `ConversationNetwork` | `native/src/conversation_network.rs` | 6 | 7 | 29 / 23 | `app/UiConversationAdv.test.tsx:7`, `app/UiInboxL5.test.tsx:2`, `app/UiL4Settings.test.tsx:5`, `app/screens/SettingsScreen.tsx:3`, `app/stores/coreBridge.ts:7`, `app/stores/whatsapp.ts:2` |
| `GoogleMaps` | `native/src/maps.rs` | 3 | 0 | 9 / 9 | `app/Scraper.test.tsx:3`, `app/ScraperL5.test.tsx:4`, `app/screens/ScraperScreen.tsx:3` |
| `GoogleMapsMore` | `native/src/maps_more.rs` | 3 | 0 | 12 / 12 | `app/ScraperL5.test.tsx:4`, `app/screens/ScraperAreaPicker.tsx:3`, `app/screens/ScraperScreen.tsx:3` |
| `Templates` | `native/src/templates.rs` | 12 | 0 | 17 / 16 | `app/Templates.test.tsx:3`, `app/UiCampaignCenter.test.tsx:3`, `app/UiL2Email.test.tsx:5`, `app/UiL2Filters.test.tsx:4`, `app/UiL4Settings.test.tsx:5`, `app/UiL5bTemplates.test.tsx:3`, `app/UiL5cTemplateUnfiled.test.tsx:3`, `app/components/LeadDetail.tsx:2`, `app/screens/CampaignCenterScreen.tsx:2`, `app/screens/EmailOutreachScreen.tsx:3`, `app/screens/SettingsScreen.tsx:3`, `app/screens/TemplatesScreen.tsx:2` |
| `Settings` | `native/src/settings.rs` | 5 | 0 | 11 / 11 | `app/UiL4Settings.test.tsx:5`, `app/UiL5Dashboard.test.tsx:4`, `app/UiL5cDashboard.test.tsx:3`, `app/screens/DashboardScreen.tsx:2`, `app/screens/SettingsScreen.tsx:3` |
| `RulCore` | `native/src/rul_core.rs` | 1 | 0 | 5 / 3 | `app/stores/rulPort.ts:11` |
| `Util` | `native/src/util.rs` | 2 | 0 | 4 / 2 | `app/UiLicenseModal.test.tsx:6`, `app/stores/license.ts:2` |
| `Zalo` | `native/src/zalo.rs` | 4 | 0 | 5 / 5 | `app/UiL4Settings.test.tsx:5`, `app/components/LeadDetail.tsx:2`, `app/screens/OutreachScreen.tsx:3`, `app/screens/SettingsScreen.tsx:3` |
| `Demo` | `native/src/demo.rs` | 11 | 0 | 6 / 6 | `app/Conversation.test.tsx:2`, `app/Scraper.test.tsx:3`, `app/ScraperL5.test.tsx:4`, `app/UiChannelViewFilter.test.tsx:7`, `app/UiConversationAdv.test.tsx:7`, `app/UiConversationParity.test.tsx:7`, `app/UiInboxL5.test.tsx:2`, `app/UiL4Settings.test.tsx:5`, `app/harness/ChannelFilterEventApp.tsx:7`, `app/harness/EventApp.tsx:8`, `app/shots/ShotsApp.tsx:7` |

**Comment-only mentions (2 files, no import — included in `rg -l` count of 68):**
- `app/shots/run.sh:10` — documents why the file intentionally avoids importing `rustsale/native`.
- `app/shots/shotsRunner.ts:2` — documents why the file intentionally avoids importing `rustsale/native`.
- (A third comment line, `app/stores/coreBridge.ts:3`, sits in a file that also has a real import, so it is counted in the 66 importing files, not here.)

## 2. Table 1 — Native Functions Inventory

Call-site tags: unmarked = direct call from `import { ... } from "rustsale/native"`; `(bridge)` = called via `app/stores/coreBridge.ts`; `(mock)` = overridden in a test's `modules: { "rustsale/native": { ... } }` block. Signatures are taken verbatim from `#[module] impl` blocks in `native/src/*.rs` (with `Result<T, JsError>` mapping to `Promise<T>` for `async fn` and `T` for sync `fn` in TSX).

### Table 1A — Active Functions Referenced in `app/` (184 functions)

| # | Native Function (`Module.method` / Rust `fn`) | Files | Call Sites (`file:line`) | Signature (`params -> return`) | Functional Group |
| ---: | --- | ---: | --- | --- | --- |
| 1 | `Host.start` (`start`) | 39 | `app/Conversation.test.tsx:9`, `app/Leads.test.tsx:9`, `app/Scraper.test.tsx:10`, `app/ScraperGaps.test.tsx:66`, `app/ScraperL5.test.tsx:15`, `app/ScraperL5c.test.tsx:71`, `app/Templates.test.tsx:8`, `app/UiCampaignCenter.test.tsx:13,39,113,185,220,238,257`, `app/UiChannelViewFilter.test.tsx:39`, `app/UiConversationAdv.test.tsx:41`, `app/UiConversationParity.test.tsx:38`, `app/UiFacebookHub.test.tsx:262`, `app/UiInboxL5.test.tsx:11`, `app/UiKitPolish.test.tsx:74,119`, `app/UiL1Categories.test.tsx:10,50,78`, `app/UiL1Contacts.test.tsx:20,33,52,81,111,132,159`, `app/UiL2Email.test.tsx:10,27,56`, `app/UiL2Filters.test.tsx:12,41,65`, `app/UiL2Outreach.test.tsx:10,21,37,66,86`, `app/UiL3AiApproval.test.tsx:25,83,137,160,187,222`, `app/UiL3EmptyRun.test.tsx:11,15`, `app/UiL3LogText.test.tsx:11`, `app/UiL3WhatsApp.test.tsx:12,37,44,76,91,133,188,204`, `app/UiL4Settings.test.tsx:11,27,39,64,95,109,121,132,142,156`, `app/UiL5Dashboard.test.tsx:29,99`, `app/UiL5Leads.test.tsx:17,37,54,68,84,98`, `app/UiL5bCsv.test.tsx:32,157`, `app/UiL5bDeals.test.tsx:18,43,63`, `app/UiL5bFilters.test.tsx:12,76`, `app/UiL5bTemplates.test.tsx:18`, `app/UiL5cDashboard.test.tsx:104`, `app/UiL5cSend.test.tsx:58,102,177,235,266,284,302,329,361,434,461`, `app/UiL5cTemplateUnfiled.test.tsx:17`, `app/UiLicenseModal.test.tsx:58,77,164,238,375`, `app/UiPipeline.test.tsx:10,27,43,73,84,104`, `app/UiPipelineBoardScroll.test.tsx:10,50`, `app/UiUpdateModal.test.tsx:13`, `app/shots/ShotsApp.tsx:17`, `app/stores/core.ts:30` | `async (data_dir: Option<String>) -> Result<StartInfo, JsError>` | Host / Core / Util |
| 2 | `Host.onEvent` (`on_event`) | 5 | `app/components/LeadImportDialog.tsx:50`, `app/screens/ConversationScreen.tsx:922`, `app/screens/ScraperScreen.tsx:324`, `app/screens/SettingsScreen.tsx:508,1146`, `app/stores/campaign.ts:42` | `(listener: Callback<(String, JsonValue)>) -> Stop` | Host / Core / Util |
| 3 | `Host.onUpdaterRequest` (`on_updater_request`) | 2 | `app/Shell.tsx:106`, `app/stores/updater.ts:229` | `(listener: Callback<(f64, String)>) -> Stop` | Host / Core / Util |
| 4 | `Host.answerUpdater` (`answer_updater`) | 1 | `app/stores/updater.ts:254,278,281,283,292` | `(id: f64, update: Option<JsonValue>, error: Option<String>) -> bool` | Host / Core / Util |
| 5 | `Ai.proposals` (`proposals`) | 2 | `app/UiL3AiApproval.test.tsx:62,228` (mock), `app/stores/aiApproval.ts:138` (bridge) | `async (status: Option<String>) -> Result<JsonValue, JsError>` | AI |
| 6 | `Ai.editProposal` (`edit_proposal`) | 2 | `app/UiL3AiApproval.test.tsx:63` (mock), `app/stores/aiApproval.ts:203,215` (bridge) | `async (proposal_id: JsonValue, content: String) -> Result<JsonValue, JsError>` | AI |
| 7 | `Ai.reviewProposal` (`review_proposal`) | 2 | `app/UiL3AiApproval.test.tsx:69,232` (mock), `app/stores/aiApproval.ts:168,216` (bridge) | `async (proposal_id: JsonValue, status: String, reviewer: String) -> Result<JsonValue, JsError>` | AI |
| 8 | `Ai.leadEvidenceContext` (`lead_evidence_context`) | 2 | `app/UiL3AiApproval.test.tsx:75` (mock), `app/stores/aiApproval.ts:36,241` (bridge) | `async (lead_id_: JsonValue) -> Result<JsonValue, JsError>` | AI |
| 9 | `Leads.page` (`page`) | 12 | `app/UiConversationAdv.test.tsx:199`, `app/UiL1Contacts.test.tsx:34`, `app/UiL5Leads.test.tsx:47`, `app/UiL5bFilters.test.tsx:18,82,88,95,104`, `app/UiL5bFilters.test.tsx:18` (mock), `app/UiPipeline.test.tsx:50,109`, `app/components/conversation/LeadLinkDialogs.tsx:109` (bridge), `app/screens/CampaignCenterScreen.tsx:360`, `app/screens/CategoriesScreen.tsx:129`, `app/screens/ContactsScreen.tsx:39` (bridge), `app/screens/LeadsScreen.tsx:112`, `app/screens/PipelineScreen.tsx:86`, `app/stores/leadCsv.ts:76` | `async (query: Option<JsonValue>, cursor: Option<String>, limit_: Option<f64>) -> Result<JsonValue, JsError>` | CRM / Leads |
| 10 | `Leads.details` (`details`) | 8 | `app/Leads.test.tsx:38`, `app/UiConversationParity.test.tsx:251` (mock), `app/UiL1Contacts.test.tsx:100,125,148`, `app/UiL5Leads.test.tsx:61,78,107`, `app/components/conversation/LeadLinkDialogs.tsx:80` (bridge), `app/screens/ContactsScreen.tsx:76,126` (bridge), `app/screens/LeadsScreen.tsx:179,223`, `app/stores/aiApproval.ts:146` (bridge) | `async (id: JsonValue) -> Result<JsonValue, JsError>` | CRM / Leads |
| 11 | `Leads.add` (`add`) | 17 | `app/UiConversationAdv.test.tsx:168`, `app/UiKitPolish.test.tsx:77`, `app/UiL1Categories.test.tsx:51`, `app/UiL1Contacts.test.tsx:35,36,53,82,112,133,160`, `app/UiL2Email.test.tsx:62`, `app/UiL2Outreach.test.tsx:23,40,72`, `app/UiL3AiApproval.test.tsx:84`, `app/UiL3WhatsApp.test.tsx:77,78,92`, `app/UiL5Leads.test.tsx:38,55,69,85,99`, `app/UiL5bCsv.test.tsx:159`, `app/UiL5bDeals.test.tsx:21,47,48,66`, `app/UiL5bFilters.test.tsx:78,79,86`, `app/UiL5cSend.test.tsx:180,238,269,287,310,332,364,437,464`, `app/UiPipeline.test.tsx:20,44,85,105`, `app/UiPipelineBoardScroll.test.tsx:11,52`, `app/components/conversation/LeadLinkDialogs.tsx:161` (bridge), `app/screens/LeadsScreen.tsx:243` | `async (lead: JsonValue) -> Result<JsonValue, JsError>` | CRM / Leads |
| 12 | `Leads.updateStatus` (`update_status`) | 2 | `app/screens/ContactsScreen.tsx:92` (bridge), `app/screens/LeadsScreen.tsx:194` | `async (id: JsonValue, status: String) -> Result<JsonValue, JsError>` | CRM / Leads |
| 13 | `Leads.categories` (`categories`) | 3 | `app/screens/CampaignCenterScreen.tsx:379`, `app/screens/LeadsScreen.tsx:150`, `app/stores/outreach.ts:122` | `async () -> Result<JsonValue, JsError>` | CRM / Leads |
| 14 | `Leads.owners` (`owners`) | 2 | `app/UiL5bFilters.test.tsx:17,80,87`, `app/UiL5bFilters.test.tsx:17` (mock), `app/screens/LeadsScreen.tsx:141` | `async () -> Result<JsonValue, JsError>` | CRM / Leads |
| 15 | `LeadsMore.outreachPage` (`outreach_page`) | 5 | `app/UiL2Filters.test.tsx:17` (mock), `app/UiL3EmptyRun.test.tsx:28` (mock), `app/UiL3WhatsApp.test.tsx:38`, `app/UiL5cSend.test.tsx:118`, `app/UiL5cSend.test.tsx:118` (mock), `app/stores/outreach.ts:64` | `async (filters: Option<JsonValue>, cursor: Option<f64>, limit_: Option<f64>) -> Result<JsonValue, JsError>` | CRM / Leads |
| 16 | `LeadsMore.outreachIds` (`outreach_ids`) | 3 | `app/UiL3EmptyRun.test.tsx:45` (mock), `app/UiL5cSend.test.tsx:133`, `app/UiL5cSend.test.tsx:133` (mock), `app/stores/outreach.ts:162` | `async (filters: Option<JsonValue>, excluded_lead_ids: Option<Vec<JsonValue>>) -> Result<JsonValue, JsError>` | CRM / Leads |
| 17 | `LeadsMore.list` (`list`) | 6 | `app/UiCampaignCenter.test.tsx:40,258`, `app/UiL5Dashboard.test.tsx:56,87,100`, `app/UiL5cDashboard.test.tsx:110` (mock), `app/screens/DashboardScreen.tsx:52`, `app/screens/PipelineScreen.tsx:42`, `app/stores/whatsapp.ts:57,299` | `async () -> Result<JsonValue, JsError>` | CRM / Leads |
| 18 | `LeadsMore.activities` (`activities`) | 3 | `app/UiL5cSend.test.tsx:223,254,320,353,384`, `app/screens/ContactsScreen.tsx:77` (bridge), `app/screens/LeadsScreen.tsx:180` | `async (lead_id: JsonValue) -> Result<JsonValue, JsError>` | CRM / Leads |
| 19 | `LeadsMore.recentActivities` (`recent_activities`) | 2 | `app/UiL5Dashboard.test.tsx:76`, `app/screens/DashboardScreen.tsx:54` | `async (limit_: Option<f64>) -> Result<JsonValue, JsError>` | CRM / Leads |
| 20 | `LeadsMore.addActivity` (`add_activity`) | 1 | `app/components/LeadDetail.tsx:239,310` (bridge) | `async (activity: JsonValue) -> Result<JsonValue, JsError>` | CRM / Leads |
| 21 | `LeadsMore.update` (`update`) | 3 | `app/components/LeadDetail.tsx:34` (bridge), `app/screens/ContactsScreen.tsx:110` (bridge), `app/screens/LeadsScreen.tsx:210` | `async (lead: JsonValue) -> Result<JsonValue, JsError>` | CRM / Leads |
| 22 | `LeadsMore.delete` (`delete`) | 3 | `app/UiConversationAdv.test.tsx:242,245`, `app/UiL5Leads.test.tsx:89`, `app/UiL5cSend.test.tsx:230,261,279,297,323,356,390,456,487` | `async (id: JsonValue) -> Result<JsonValue, JsError>` | CRM / Leads |
| 23 | `Deals.list` (`list`) | 7 | `app/UiL5Dashboard.test.tsx:55,91,104,111`, `app/UiL5cDashboard.test.tsx:109` (mock), `app/UiPipeline.test.tsx:18,56,115`, `app/screens/ContactsScreen.tsx:78` (bridge), `app/screens/DashboardScreen.tsx:53`, `app/screens/LeadsScreen.tsx:181`, `app/screens/PipelineScreen.tsx:42` | `async () -> Result<JsonValue, JsError>` | CRM / Leads |
| 24 | `Deals.updateStage` (`update_stage`) | 1 | `app/screens/PipelineScreen.tsx:57` | `async (id: JsonValue, stage: String) -> Result<JsonValue, JsError>` | CRM / Leads |
| 25 | `Deals.create` (`create`) | 6 | `app/UiL1Contacts.test.tsx:60`, `app/UiL5Dashboard.test.tsx:88,102`, `app/UiL5bDeals.test.tsx:22,49,50`, `app/UiPipeline.test.tsx:21,87`, `app/UiPipelineBoardScroll.test.tsx:12`, `app/screens/PipelineScreen.tsx:122` | `async (deal: JsonValue) -> Result<JsonValue, JsError>` | CRM / Leads |
| 26 | `Deals.delete` (`delete`) | 3 | `app/UiL5Dashboard.test.tsx:112`, `app/UiPipeline.test.tsx:77,120`, `app/screens/PipelineScreen.tsx:72` | `async (id: JsonValue) -> Result<JsonValue, JsError>` | CRM / Leads |
| 27 | `Desktop.testNotification` (`test_notification`) | 1 | `app/screens/SettingsScreen.tsx:251` | `async () -> Result<JsonValue, JsError>` | Settings & Desktop |
| 28 | `ImportLeads.pickFile` (`pick_file`) | 2 | `app/UiL5bCsv.test.tsx:36` (mock), `app/components/LeadImportDialog.tsx:96` | `async () -> Result<JsonValue, JsError>` | CRM / Leads |
| 29 | `ImportLeads.inspectFile` (`inspect_file`) | 2 | `app/UiL5bCsv.test.tsx:37,120` (mock), `app/components/LeadImportDialog.tsx:81` | `async (file_path: String, sheet_name: Option<String>) -> Result<JsonValue, JsError>` | CRM / Leads |
| 30 | `ImportLeads.execute` (`execute`) | 2 | `app/UiL5bCsv.test.tsx:38,143` (mock), `app/components/LeadImportDialog.tsx:131` | `async (options: JsonValue) -> Result<JsonValue, JsError>` | CRM / Leads |
| 31 | `ImportLeads.exportCsv` (`export_csv`) | 2 | `app/UiL5bCsv.test.tsx:42` (mock), `app/stores/leadCsv.ts:86` | `async (default_filename: String, content: String) -> Result<JsonValue, JsError>` | CRM / Leads |
| 32 | `Campaigns.outreachTemplates` (`outreach_templates`) | 3 | `app/UiL5cSend.test.tsx:63,115` (mock), `app/components/LeadDetail.tsx:191`, `app/screens/OutreachScreen.tsx:88` | `async () -> Result<JsonValue, JsError>` | Campaigns |
| 33 | `Campaigns.createOutreachTemplate` (`create_outreach_template`) | 4 | `app/UiL2Filters.test.tsx:43,44`, `app/UiL2Outreach.test.tsx:67`, `app/UiL3EmptyRun.test.tsx:12`, `app/screens/OutreachScreen.tsx:135` | `async (name: String, content: String, image_url: Option<String>) -> Result<JsonValue, JsError>` | Campaigns |
| 34 | `Campaigns.updateOutreachTemplate` (`update_outreach_template`) | 1 | `app/screens/OutreachScreen.tsx:133` | `async (template_id: JsonValue, name: String, content: String, image_url: Option<String>) -> Result<JsonValue, JsError>` | Campaigns |
| 35 | `Campaigns.deleteOutreachTemplate` (`delete_outreach_template`) | 1 | `app/screens/OutreachScreen.tsx:156` | `async (template_id: JsonValue) -> Result<JsonValue, JsError>` | Campaigns |
| 36 | `Campaigns.startZaloOutreach` (`start_zalo_outreach`) | 4 | `app/UiL3EmptyRun.test.tsx:46`, `app/UiL3EmptyRun.test.tsx:46` (mock), `app/UiL5cSend.test.tsx:66,134` (mock), `app/components/LeadDetail.tsx:229`, `app/screens/OutreachScreen.tsx:227` | `async (imeis: Vec<String>, template_id: JsonValue, lead_ids_: Vec<JsonValue>, enable_burst_limit: Option<bool>, burst_max_messages: Option<f64>, burst_delay_seconds: Option<f64>, inter_message_delay_seconds: Option<f64>) -> Result<JsonValue, JsError>` | Campaigns |
| 37 | `Campaigns.sendEmailOutreach` (`send_email_outreach`) | 3 | `app/UiL5cSend.test.tsx:80` (mock), `app/components/LeadDetail.tsx:307`, `app/screens/EmailOutreachScreen.tsx:173` | `async (smtp_id: JsonValue, template_id: JsonValue, lead_ids_: Vec<JsonValue>) -> Result<JsonValue, JsError>` | Campaigns |
| 38 | `Campaigns.createWhatsappCampaign` (`create_whatsapp_campaign`) | 2 | `app/UiL3WhatsApp.test.tsx:21`, `app/stores/whatsapp.ts:358` | `async (request: JsonValue) -> Result<JsonValue, JsError>` | Campaigns |
| 39 | `Campaigns.populateWhatsappCampaignRecipients` (`populate_whatsapp_campaign_recipients`) | 2 | `app/UiL3WhatsApp.test.tsx:47,215`, `app/stores/whatsapp.ts:67,371` | `async (campaign_id: JsonValue, recipients: JsonValue, template: Option<String>) -> Result<JsonValue, JsError>` | Campaigns |
| 40 | `Campaigns.startWhatsappCampaign` (`start_whatsapp_campaign`) | 1 | `app/stores/whatsapp.ts:386` | `async (campaign_id: JsonValue) -> Result<JsonValue, JsError>` | Campaigns |
| 41 | `Campaigns.pauseWhatsappCampaign` (`pause_whatsapp_campaign`) | 2 | `app/UiL3WhatsApp.test.tsx:143,152,193`, `app/UiL3WhatsApp.test.tsx:193` (mock), `app/stores/whatsapp.ts:387` | `async (campaign_id: JsonValue) -> Result<JsonValue, JsError>` | Campaigns |
| 42 | `Campaigns.resumeWhatsappCampaign` (`resume_whatsapp_campaign`) | 1 | `app/stores/whatsapp.ts:388` | `async (campaign_id: JsonValue) -> Result<JsonValue, JsError>` | Campaigns |
| 43 | `Campaigns.cancelWhatsappCampaign` (`cancel_whatsapp_campaign`) | 1 | `app/stores/whatsapp.ts:389` | `async (campaign_id: JsonValue) -> Result<JsonValue, JsError>` | Campaigns |
| 44 | `Campaigns.whatsappCampaign` (`whatsapp_campaign`) | 1 | `app/stores/whatsapp.ts:413` | `async (campaign_id: JsonValue) -> Result<JsonValue, JsError>` | Campaigns |
| 45 | `Campaigns.whatsappCampaigns` (`whatsapp_campaigns`) | 2 | `app/UiL3WhatsApp.test.tsx:126,192`, `app/UiL3WhatsApp.test.tsx:192` (mock), `app/stores/whatsapp.ts:250` | `async () -> Result<JsonValue, JsError>` | Campaigns |
| 46 | `Campaigns.whatsappCampaignRecipients` (`whatsapp_campaign_recipients`) | 1 | `app/stores/whatsapp.ts:409` | `async (campaign_id: JsonValue, limit_: Option<f64>, offset: Option<f64>) -> Result<JsonValue, JsError>` | Campaigns |
| 47 | `Campaigns.startUnifiedCampaign` (`start_unified_campaign`) | 1 | `app/screens/CampaignCenterScreen.tsx:303` | `async (campaign_id: JsonValue) -> Result<JsonValue, JsError>` | Campaigns |
| 48 | `Campaigns.pauseUnifiedCampaign` (`pause_unified_campaign`) | 1 | `app/screens/CampaignCenterScreen.tsx:302` | `async (campaign_id: JsonValue) -> Result<JsonValue, JsError>` | Campaigns |
| 49 | `Campaigns.enrollLeadsIntoCampaign` (`enroll_leads_into_campaign`) | 2 | `app/UiCampaignCenter.test.tsx:270`, `app/screens/CampaignCenterScreen.tsx:391` | `async (campaign_id: JsonValue, lead_ids_: Vec<JsonValue>) -> Result<JsonValue, JsError>` | Campaigns |
| 50 | `Campaigns.unifiedCampaignAnalytics` (`unified_campaign_analytics`) | 2 | `app/UiCampaignCenter.test.tsx:75,303`, `app/screens/CampaignCenterScreen.tsx:336` | `async (campaign_id: JsonValue) -> Result<JsonValue, JsError>` | Campaigns |
| 51 | `Campaigns.unifiedCampaignSteps` (`unified_campaign_steps`) | 2 | `app/UiCampaignCenter.test.tsx:180`, `app/screens/CampaignCenterScreen.tsx:82` | `async (campaign_id: JsonValue) -> Result<JsonValue, JsError>` | Campaigns |
| 52 | `Campaigns.unifiedCampaignSaveImpact` (`unified_campaign_save_impact`) | 1 | `app/screens/CampaignCenterScreen.tsx:137` | `async (campaign_id: JsonValue, steps: JsonValue) -> Result<JsonValue, JsError>` | Campaigns |
| 53 | `Campaigns.unifiedCampaigns` (`unified_campaigns`) | 2 | `app/UiCampaignCenter.test.tsx:21`, `app/screens/CampaignCenterScreen.tsx:42` | `async () -> Result<JsonValue, JsError>` | Campaigns |
| 54 | `Campaigns.saveUnifiedCampaign` (`save_unified_campaign`) | 2 | `app/UiCampaignCenter.test.tsx:222,240,264,282`, `app/screens/CampaignCenterScreen.tsx:114` | `async (campaign: JsonValue, steps: JsonValue, confirm_remove_pending: Option<bool>) -> Result<JsonValue, JsError>` | Campaigns |
| 55 | `Campaigns.deleteUnifiedCampaign` (`delete_unified_campaign`) | 2 | `app/UiCampaignCenter.test.tsx:215,233,246,322`, `app/screens/CampaignCenterScreen.tsx:319` | `async (campaign_id: JsonValue) -> Result<JsonValue, JsError>` | Campaigns |
| 56 | `Categories.list` (`list`) | 2 | `app/UiL1Categories.test.tsx:20`, `app/screens/CategoriesScreen.tsx:42` | `async () -> Result<JsonValue, JsError>` | CRM / Leads |
| 57 | `Categories.forLead` (`for_lead`) | 2 | `app/UiConversationParity.test.tsx:252` (mock), `app/components/conversation/LeadLinkDialogs.tsx:81` (bridge) | `async (lead_id: JsonValue) -> Result<JsonValue, JsError>` | CRM / Leads |
| 58 | `Categories.create` (`create`) | 4 | `app/UiL1Categories.test.tsx:79`, `app/UiL2Filters.test.tsx:42,66`, `app/UiL5Leads.test.tsx:39`, `app/screens/CategoriesScreen.tsx:90` | `async (name: String) -> Result<JsonValue, JsError>` | CRM / Leads |
| 59 | `Categories.delete` (`delete`) | 2 | `app/UiL1Categories.test.tsx:84`, `app/screens/CategoriesScreen.tsx:106` | `async (id: JsonValue) -> Result<JsonValue, JsError>` | CRM / Leads |
| 60 | `Categories.addLeads` (`add_leads`) | 2 | `app/UiL5Leads.test.tsx:40`, `app/screens/CategoriesScreen.tsx:140` | `async (lead_ids: Vec<JsonValue>, category_id: JsonValue) -> Result<JsonValue, JsError>` | CRM / Leads |
| 61 | `Categories.removeLeads` (`remove_leads`) | 1 | `app/screens/CategoriesScreen.tsx:158` | `async (lead_ids: Vec<JsonValue>, category_id: JsonValue) -> Result<JsonValue, JsError>` | CRM / Leads |
| 62 | `Categories.leads` (`leads`) | 2 | `app/UiL1Categories.test.tsx:66`, `app/screens/CategoriesScreen.tsx:56` | `async (category_id: JsonValue) -> Result<JsonValue, JsError>` | CRM / Leads |
| 63 | `Facebook.accounts` (`accounts`) | 3 | `app/UiFacebookHub.test.tsx:126` (mock), `app/screens/FacebookHubScreen.tsx:258`, `app/screens/SettingsScreen.tsx:859` | `async () -> Result<JsonValue, JsError>` | Facebook |
| 64 | `Facebook.deleteAccount` (`delete_account`) | 1 | `app/screens/SettingsScreen.tsx:963` | `async (page_id: String) -> Result<JsonValue, JsError>` | Facebook |
| 65 | `Facebook.saveAccount` (`save_account`) | 1 | `app/screens/SettingsScreen.tsx:886,939` | `async (request: JsonValue) -> Result<JsonValue, JsError>` | Facebook |
| 66 | `Facebook.discoverPages` (`discover_pages`) | 1 | `app/screens/SettingsScreen.tsx:912` | `async (token: String, app_id: Option<String>) -> Result<JsonValue, JsError>` | Facebook |
| 67 | `Facebook.schedulePost` (`schedule_post`) | 2 | `app/UiFacebookHub.test.tsx:136` (mock), `app/screens/FacebookHubScreen.tsx:380` | `async (request: JsonValue) -> Result<JsonValue, JsError>` | Facebook |
| 68 | `Facebook.publishPostNow` (`publish_post_now`) | 2 | `app/UiFacebookHub.test.tsx:167` (mock), `app/screens/FacebookHubScreen.tsx:382,408` | `async (post_id: JsonValue) -> Result<JsonValue, JsError>` | Facebook |
| 69 | `Facebook.scheduledPosts` (`scheduled_posts`) | 2 | `app/UiFacebookHub.test.tsx:132` (mock), `app/screens/FacebookHubScreen.tsx:194` | `async (page_id: Option<String>) -> Result<JsonValue, JsError>` | Facebook |
| 70 | `Facebook.cancelScheduledPost` (`cancel_scheduled_post`) | 2 | `app/UiFacebookHub.test.tsx:179` (mock), `app/screens/FacebookHubScreen.tsx:424` | `async (post_id: JsonValue) -> Result<JsonValue, JsError>` | Facebook |
| 71 | `Facebook.createCommentAutomation` (`create_comment_automation`) | 2 | `app/UiFacebookHub.test.tsx:192` (mock), `app/screens/FacebookHubScreen.tsx:519` | `async (request: JsonValue) -> Result<JsonValue, JsError>` | Facebook |
| 72 | `Facebook.commentAutomations` (`comment_automations`) | 2 | `app/UiFacebookHub.test.tsx:188` (mock), `app/screens/FacebookHubScreen.tsx:197` | `async (page_id: Option<String>) -> Result<JsonValue, JsError>` | Facebook |
| 73 | `Facebook.updateCommentAutomation` (`update_comment_automation`) | 2 | `app/UiFacebookHub.test.tsx:213` (mock), `app/screens/FacebookHubScreen.tsx:504,551` | `async (request: JsonValue) -> Result<JsonValue, JsError>` | Facebook |
| 74 | `Facebook.deleteCommentAutomation` (`delete_comment_automation`) | 2 | `app/UiFacebookHub.test.tsx:231` (mock), `app/screens/FacebookHubScreen.tsx:567` | `async (rule_id: JsonValue) -> Result<JsonValue, JsError>` | Facebook |
| 75 | `Facebook.commentLogs` (`comment_logs`) | 2 | `app/UiFacebookHub.test.tsx:240` (mock), `app/screens/FacebookHubScreen.tsx:200,319` | `async (page_id: Option<String>, limit_: Option<f64>) -> Result<JsonValue, JsError>` | Facebook |
| 76 | `Facebook.pageHealth` (`page_health`) | 2 | `app/UiFacebookHub.test.tsx:245` (mock), `app/screens/FacebookHubScreen.tsx:191,298` | `async (page_id: String) -> Result<JsonValue, JsError>` | Facebook |
| 77 | `Conversations.inboxPage` (`inbox_page`) | 6 | `app/Conversation.test.tsx:23`, `app/UiChannelViewFilter.test.tsx:242,449` (mock), `app/UiConversationAdv.test.tsx:162,503`, `app/UiConversationAdv.test.tsx:503` (mock), `app/UiConversationParity.test.tsx:247,404` (mock), `app/UiInboxL5.test.tsx:63,64,121`, `app/screens/ConversationScreen.tsx:230` (bridge) | `async (query: Option<JsonValue>, cursor: Option<String>, limit_: Option<f64>) -> Result<JsonValue, JsError>` | Conversations |
| 78 | `Conversations.directChatAccounts` (`direct_chat_accounts`) | 3 | `app/UiConversationAdv.test.tsx:145`, `app/UiInboxL5.test.tsx:127`, `app/screens/NewChatDialog.tsx:34` (bridge) | `async () -> Result<JsonValue, JsError>` | Conversations |
| 79 | `Conversations.markRead` (`mark_read`) | 2 | `app/RulPort.test.tsx:35` (mock), `app/screens/ConversationScreen.tsx:339` (bridge) | `async (key: String) -> Result<JsonValue, JsError>` | Conversations |
| 80 | `Conversations.timeline` (`timeline`) | 3 | `app/UiChannelViewFilter.test.tsx:504` (mock), `app/UiConversationParity.test.tsx:405` (mock), `app/screens/ConversationScreen.tsx:282` (bridge) | `async (conversation_id: JsonValue, before: Option<JsonValue>, limit_: Option<f64>) -> Result<JsonValue, JsError>` | Conversations |
| 81 | `ConversationActions.contactTimeline` (`contact_timeline`) | 4 | `app/UiChannelViewFilter.test.tsx:243,453` (mock), `app/UiConversationAdv.test.tsx:254`, `app/UiConversationParity.test.tsx:248` (mock), `app/screens/ConversationScreen.tsx:276` (bridge) | `async (lead_id: JsonValue, channels: Option<JsonValue>, before: Option<JsonValue>, limit_: Option<f64>) -> Result<JsonValue, JsError>` | Conversations |
| 82 | `ConversationActions.identityTimeline` (`identity_timeline`) | 3 | `app/UiChannelViewFilter.test.tsx:481` (mock), `app/UiConversationAdv.test.tsx:504`, `app/UiConversationAdv.test.tsx:504` (mock), `app/screens/ConversationScreen.tsx:278` (bridge) | `async (identity_id: JsonValue, before: Option<JsonValue>, limit_: Option<f64>) -> Result<JsonValue, JsError>` | Conversations |
| 83 | `ConversationActions.linkIdentity` (`link_identity`) | 1 | `app/components/conversation/LeadLinkDialogs.tsx:172,206` (bridge) | `async (request: JsonValue) -> Result<JsonValue, JsError>` | Conversations |
| 84 | `ConversationActions.unlinkIdentity` (`unlink_identity`) | 2 | `app/UiConversationAdv.test.tsx:235`, `app/components/conversation/LeadLinkDialogs.tsx:233` (bridge) | `async (request: JsonValue) -> Result<JsonValue, JsError>` | Conversations |
| 85 | `ConversationActions.unlinkLead` (`unlink_lead`) | 2 | `app/UiConversationAdv.test.tsx:229,232`, `app/components/conversation/LeadLinkDialogs.tsx:231` (bridge) | `async (request: JsonValue) -> Result<JsonValue, JsError>` | Conversations |
| 86 | `ConversationActions.relinkLead` (`relink_lead`) | 1 | `app/components/conversation/LeadLinkDialogs.tsx:204` (bridge) | `async (request: JsonValue) -> Result<JsonValue, JsError>` | Conversations |
| 87 | `ConversationActions.sendMessage` (`send_message`) | 3 | `app/UiChannelViewFilter.test.tsx:518` (mock), `app/UiConversationParity.test.tsx:274` (mock), `app/screens/ConversationScreen.tsx:891` (bridge) | `async (request: JsonValue) -> Result<JsonValue, JsError>` | Conversations |
| 88 | `ConversationActions.sendBatch` (`send_batch`) | 3 | `app/UiConversationAdv.test.tsx:519`, `app/UiConversationAdv.test.tsx:519` (mock), `app/UiConversationParity.test.tsx:408` (mock), `app/screens/ConversationScreen.tsx:818,883` (bridge) | `async (request: JsonValue) -> Result<JsonValue, JsError>` | Conversations |
| 89 | `ConversationActions.deleteConversation` (`delete_conversation`) | 3 | `app/UiConversationAdv.test.tsx:236,239`, `app/UiConversationParity.test.tsx:494` (mock), `app/components/conversation/DeleteConversationModal.tsx:37` (bridge) | `async (request: JsonValue) -> Result<JsonValue, JsError>` | Conversations |
| 90 | `ConversationActions.quickTemplates` (`quick_templates`) | 4 | `app/UiChannelViewFilter.test.tsx:250,523` (mock), `app/UiConversationAdv.test.tsx:343,366,518`, `app/UiConversationAdv.test.tsx:518` (mock), `app/UiConversationParity.test.tsx:250,407` (mock), `app/screens/ConversationScreen.tsx:317` (bridge) | `async (request: Option<JsonValue>) -> Result<JsonValue, JsError>` | Conversations |
| 91 | `ConversationActions.createQuickTemplate` (`create_quick_template`) | 1 | `app/components/conversation/QuickTemplatesPanel.tsx:202` (bridge) | `async (request: JsonValue) -> Result<JsonValue, JsError>` | Conversations |
| 92 | `ConversationActions.updateQuickTemplate` (`update_quick_template`) | 1 | `app/components/conversation/QuickTemplatesPanel.tsx:192,224` (bridge) | `async (request: JsonValue) -> Result<JsonValue, JsError>` | Conversations |
| 93 | `ConversationActions.deleteQuickTemplate` (`delete_quick_template`) | 2 | `app/UiConversationAdv.test.tsx:385`, `app/components/conversation/QuickTemplatesPanel.tsx:245` (bridge) | `async (request: JsonValue) -> Result<JsonValue, JsError>` | Conversations |
| 94 | `ConversationActions.markQuickTemplateUsed` (`mark_quick_template_used`) | 1 | `app/screens/ConversationScreen.tsx:709` (bridge) | `async (request: JsonValue) -> Result<JsonValue, JsError>` | Conversations |
| 95 | `ConversationActions.pinMessage` (`pin_message`) | 1 | `app/screens/ConversationScreen.tsx:561` (bridge) | `async (request: JsonValue) -> Result<JsonValue, JsError>` | Conversations |
| 96 | `ConversationActions.unpinMessage` (`unpin_message`) | 2 | `app/UiConversationAdv.test.tsx:297`, `app/screens/ConversationScreen.tsx:558,576` (bridge) | `async (request: JsonValue) -> Result<JsonValue, JsError>` | Conversations |
| 97 | `ConversationActions.pinnedMessages` (`pinned_messages`) | 4 | `app/UiChannelViewFilter.test.tsx:249,522` (mock), `app/UiConversationAdv.test.tsx:517`, `app/UiConversationAdv.test.tsx:517` (mock), `app/UiConversationParity.test.tsx:249,406` (mock), `app/screens/ConversationScreen.tsx:304` (bridge) | `async (conversation_id: JsonValue) -> Result<JsonValue, JsError>` | Conversations |
| 98 | `ConversationNetwork.startDirect` (`start_direct`) | 3 | `app/UiConversationAdv.test.tsx:154`, `app/UiInboxL5.test.tsx:129`, `app/screens/NewChatDialog.tsx:55` (bridge) | `async (request: JsonValue) -> Result<JsonValue, JsError>` | Conversations |
| 99 | `ConversationNetwork.discardStagedAttachment` (`discard_staged_attachment`) | 3 | `app/UiConversationAdv.test.tsx:410`, `app/UiConversationAdv.test.tsx:410` (mock), `app/UiConversationParity.test.tsx:453` (mock), `app/screens/ConversationScreen.tsx:329,799` (bridge) | `async (staged_attachment_id: String) -> Result<JsonValue, JsError>` | Media / Attachments |
| 100 | `ConversationNetwork.searchStickers` (`search_stickers`) | 2 | `app/UiConversationParity.test.tsx:454` (mock), `app/components/conversation/EmojiStickerPopover.tsx:77` (bridge) | `async (conversation_id: JsonValue, query: String, limit_: Option<f64>) -> Result<JsonValue, JsError>` | Zalo |
| 101 | `ConversationNetwork.stickerDetail` (`sticker_detail`) | 2 | `app/UiConversationParity.test.tsx:260` (mock), `app/components/conversation/MessageBubble.tsx:158` (bridge) | `async (conversation_id: JsonValue, sticker: JsonValue) -> Result<JsonValue, JsError>` | Zalo |
| 102 | `ConversationNetwork.recallMessage` (`recall_message`) | 2 | `app/UiConversationParity.test.tsx:428` (mock), `app/components/conversation/DeleteConversationModal.tsx:102` (bridge) | `async (request: JsonValue) -> Result<JsonValue, JsError>` | Conversations |
| 103 | `ConversationNetwork.setReaction` (`set_reaction`) | 2 | `app/UiConversationParity.test.tsx:412` (mock), `app/screens/ConversationScreen.tsx:588` (bridge) | `async (request: JsonValue) -> Result<JsonValue, JsError>` | Conversations |
| 104 | `ConversationNetwork.forwardMessage` (`forward_message`) | 2 | `app/UiConversationParity.test.tsx:419` (mock), `app/components/conversation/ForwardConversationDialog.tsx:34,78` (bridge) | `async (request: JsonValue) -> Result<JsonValue, JsError>` | Conversations |
| 105 | `ConversationNetwork.groupMembers` (`group_members`) | 2 | `app/UiConversationParity.test.tsx:457` (mock), `app/components/conversation/GroupMembersModal.tsx:53` (bridge) | `async (conversation_id: JsonValue) -> Result<JsonValue, JsError>` | Conversations |
| 106 | `ConversationNetwork.importGroupMembers` (`import_group_members`) | 2 | `app/UiConversationParity.test.tsx:486` (mock), `app/components/conversation/GroupMembersModal.tsx:137` (bridge) | `async (request: JsonValue) -> Result<JsonValue, JsError>` | Conversations |
| 107 | `ConversationNetwork.deepScanGroupMembers` (`deep_scan_group_members`) | 2 | `app/UiConversationParity.test.tsx:469` (mock), `app/components/conversation/GroupMembersModal.tsx:100` (bridge) | `async (conversation_id: JsonValue) -> Result<JsonValue, JsError>` | Zalo |
| 108 | `ConversationNetwork.syncZaloGroupHistory` (`sync_zalo_group_history`) | 2 | `app/UiConversationParity.test.tsx:490` (mock), `app/screens/ConversationScreen.tsx:625` (bridge) | `async (conversation_id: JsonValue) -> Result<JsonValue, JsError>` | Zalo |
| 109 | `ConversationNetwork.downloadAttachment` (`download_attachment`) | 1 | `app/screens/ConversationScreen.tsx:514` (bridge) | `async (attachment_id: JsonValue) -> Result<JsonValue, JsError>` | Media / Attachments |
| 110 | `ConversationNetwork.startWhatsappQr` (`start_whatsapp_qr`) | 1 | `app/screens/SettingsScreen.tsx:1115` | `async (attempt_id: String) -> Result<JsonValue, JsError>` | WhatsApp |
| 111 | `ConversationNetwork.cancelWhatsappQr` (`cancel_whatsapp_qr`) | 1 | `app/screens/SettingsScreen.tsx:1130` | `async (attempt_id: String) -> Result<JsonValue, JsError>` | WhatsApp |
| 112 | `ConversationNetwork.whatsappAccounts` (`whatsapp_accounts`) | 3 | `app/UiL3WhatsApp.test.tsx:96` (mock), `app/screens/SettingsScreen.tsx:1093`, `app/stores/whatsapp.ts:7,264` | `async () -> Result<JsonValue, JsError>` | WhatsApp |
| 113 | `ConversationNetwork.whatsappQrImage` (`whatsapp_qr_image`) | 2 | `app/UiL4Settings.test.tsx:157,159`, `app/screens/SettingsScreen.tsx:1156` | `(qr_raw: String) -> Result<JsonValue, JsError>` | Media / Attachments |
| 114 | `ConversationNetwork.disconnectWhatsappAccount` (`disconnect_whatsapp_account`) | 1 | `app/screens/SettingsScreen.tsx:1138` | `async (channel_account_id: JsonValue) -> Result<JsonValue, JsError>` | WhatsApp |
| 115 | `ConversationNetwork.pickAndStageAttachments` (`pick_and_stage_attachments`) | 2 | `app/UiConversationAdv.test.tsx:397`, `app/UiConversationAdv.test.tsx:397` (mock), `app/screens/ConversationScreen.tsx:759` (bridge) | `async (conversation_id: JsonValue) -> Result<JsonValue, JsError>` | Media / Attachments |
| 116 | `ConversationNetwork.stageClipboardImageFromSystem` (`stage_clipboard_image_from_system`) | 2 | `app/UiConversationParity.test.tsx:438` (mock), `app/screens/ConversationScreen.tsx:779` (bridge) | `async (conversation_id: JsonValue) -> Result<JsonValue, JsError>` | Media / Attachments |
| 117 | `ConversationNetwork.attachmentMediaDataUrl` (`attachment_media_data_url`) | 2 | `app/UiConversationParity.test.tsx:253` (mock), `app/screens/ConversationScreen.tsx:455` (bridge) | `async (attachment_id: JsonValue) -> Result<JsonValue, JsError>` | Media / Attachments |
| 118 | `ConversationNetwork.readStagedImageDataUrl` (`read_staged_image_data_url`) | 2 | `app/UiConversationParity.test.tsx:449` (mock), `app/screens/ConversationScreen.tsx:716` (bridge) | `async (local_path: String) -> Result<JsonValue, JsError>` | Media / Attachments |
| 119 | `ConversationNetwork.openAttachmentFile` (`open_attachment_file`) | 2 | `app/UiConversationParity.test.tsx:266` (mock), `app/screens/ConversationScreen.tsx:525` (bridge) | `async (local_path: String) -> Result<JsonValue, JsError>` | Media / Attachments |
| 120 | `ConversationNetwork.saveAttachmentAs` (`save_attachment_as`) | 2 | `app/UiConversationParity.test.tsx:270` (mock), `app/screens/ConversationScreen.tsx:537` (bridge) | `async (attachment_id: JsonValue) -> Result<JsonValue, JsError>` | Media / Attachments |
| 121 | `GoogleMaps.runtimeStatus` (`runtime_status`) | 3 | `app/ScraperGaps.test.tsx:71` (mock), `app/ScraperL5.test.tsx:154`, `app/ScraperL5.test.tsx:154` (mock), `app/screens/ScraperScreen.tsx:140` | `async () -> Result<JsonValue, JsError>` | Google Maps Scraper |
| 122 | `GoogleMaps.listJobs` (`list_jobs`) | 5 | `app/Scraper.test.tsx:46,48`, `app/ScraperGaps.test.tsx:70` (mock), `app/ScraperL5.test.tsx:130,143,168,169`, `app/ScraperL5c.test.tsx:75` (mock), `app/screens/ScraperScreen.tsx:129` | `async () -> Result<JsonValue, JsError>` | Google Maps Scraper |
| 123 | `GoogleMaps.getJob` (`get_job`) | 2 | `app/Scraper.test.tsx:40`, `app/ScraperL5.test.tsx:95,98,104,107` | `async (job_id: String) -> Result<JsonValue, JsError>` | Google Maps Scraper |
| 124 | `GoogleMaps.createJob` (`create_job`) | 3 | `app/Scraper.test.tsx:47`, `app/ScraperGaps.test.tsx:72` (mock), `app/screens/ScraperScreen.tsx:287` | `async (request: JsonValue) -> Result<JsonValue, JsError>` | Google Maps Scraper |
| 125 | `GoogleMaps.pauseJob` (`pause_job`) | 1 | `app/screens/ScraperScreen.tsx:306` | `async (job_id: String) -> Result<JsonValue, JsError>` | Google Maps Scraper |
| 126 | `GoogleMaps.resumeJob` (`resume_job`) | 3 | `app/ScraperGaps.test.tsx:76` (mock), `app/ScraperL5c.test.tsx:76` (mock), `app/screens/ScraperScreen.tsx:254,307` | `async (job_id: String) -> Result<JsonValue, JsError>` | Google Maps Scraper |
| 127 | `GoogleMaps.cancelJob` (`cancel_job`) | 2 | `app/ScraperL5c.test.tsx:80` (mock), `app/screens/ScraperScreen.tsx:308` | `async (job_id: String) -> Result<JsonValue, JsError>` | Google Maps Scraper |
| 128 | `GoogleMaps.deleteJob` (`delete_job`) | 1 | `app/screens/ScraperScreen.tsx:310` | `async (job_id: String) -> Result<JsonValue, JsError>` | Google Maps Scraper |
| 129 | `GoogleMaps.resultsPage` (`results_page`) | 1 | `app/screens/ScraperScreen.tsx:121` | `async (job_id: String, query: Option<JsonValue>, cursor: Option<String>, limit_: Option<f64>) -> Result<JsonValue, JsError>` | Google Maps Scraper |
| 130 | `GoogleMapsMore.planGrid` (`plan_grid`) | 3 | `app/ScraperGaps.test.tsx:80` (mock), `app/ScraperL5.test.tsx:119`, `app/screens/ScraperScreen.tsx:195` | `async (bbox: Vec<f64>, step_km: f64) -> Result<JsonValue, JsError>` | Google Maps Scraper |
| 131 | `GoogleMapsMore.presetProvinces` (`preset_provinces`) | 2 | `app/ScraperGaps.test.tsx:88` (mock), `app/screens/ScraperAreaPicker.tsx:72` | `async () -> Result<JsonValue, JsError>` | Google Maps Scraper |
| 132 | `GoogleMapsMore.countries` (`countries`) | 2 | `app/ScraperGaps.test.tsx:89` (mock), `app/screens/ScraperAreaPicker.tsx:72` | `async () -> Result<JsonValue, JsError>` | Google Maps Scraper |
| 133 | `GoogleMapsMore.countryStatus` (`country_status`) | 3 | `app/ScraperGaps.test.tsx:90` (mock), `app/ScraperL5.test.tsx:184`, `app/screens/ScraperAreaPicker.tsx:109` | `async (country_code: String) -> Result<JsonValue, JsError>` | Google Maps Scraper |
| 134 | `GoogleMapsMore.loadCountry` (`load_country`) | 1 | `app/screens/ScraperAreaPicker.tsx:123` | `async (country_code: String, force_refresh: Option<bool>) -> Result<JsonValue, JsError>` | Google Maps Scraper |
| 135 | `GoogleMapsMore.areas` (`areas`) | 2 | `app/ScraperGaps.test.tsx:91` (mock), `app/screens/ScraperAreaPicker.tsx:93` | `async (country_code: String, parent_id: Option<f64>, limit_: Option<f64>) -> Result<JsonValue, JsError>` | Google Maps Scraper |
| 136 | `GoogleMapsMore.searchAreas` (`search_areas`) | 1 | `app/screens/ScraperAreaPicker.tsx:92` | `async (country_code: String, query: String, limit_: Option<f64>) -> Result<JsonValue, JsError>` | Google Maps Scraper |
| 137 | `GoogleMapsMore.resolveBounds` (`resolve_bounds`) | 1 | `app/screens/ScraperAreaPicker.tsx:150` | `async (geoname_id: f64) -> Result<JsonValue, JsError>` | Google Maps Scraper |
| 138 | `GoogleMapsMore.geocodeBbox` (`geocode_bbox`) | 1 | `app/screens/ScraperScreen.tsx:223` | `async (query: String, country_code: Option<String>) -> Result<JsonValue, JsError>` | Google Maps Scraper |
| 139 | `GoogleMapsMore.prepareRuntime` (`prepare_runtime`) | 3 | `app/ScraperGaps.test.tsx:84` (mock), `app/ScraperL5.test.tsx:155`, `app/ScraperL5.test.tsx:155` (mock), `app/screens/ScraperScreen.tsx:164` | `async () -> Result<JsonValue, JsError>` | Google Maps Scraper |
| 140 | `GoogleMapsMore.retryFailedUnits` (`retry_failed_units`) | 1 | `app/screens/ScraperScreen.tsx:241` | `async (job_id: String) -> Result<JsonValue, JsError>` | Google Maps Scraper |
| 141 | `GoogleMapsMore.retryEmailEnrichment` (`retry_email_enrichment`) | 1 | `app/screens/ScraperScreen.tsx:242` | `async (job_id: String) -> Result<JsonValue, JsError>` | Google Maps Scraper |
| 142 | `Templates.emailTemplates` (`email_templates`) | 4 | `app/UiL2Email.test.tsx:20`, `app/UiL5cSend.test.tsx:77` (mock), `app/components/LeadDetail.tsx:278`, `app/screens/EmailOutreachScreen.tsx:78` | `async () -> Result<JsonValue, JsError>` | Templates & SMTP |
| 143 | `Templates.createEmailTemplate` (`create_email_template`) | 3 | `app/UiL2Email.test.tsx:57`, `app/UiL2Filters.test.tsx:67,68`, `app/screens/EmailOutreachScreen.tsx:120` | `async (name: String, subject: String, content: String) -> Result<JsonValue, JsError>` | Templates & SMTP |
| 144 | `Templates.updateEmailTemplate` (`update_email_template`) | 1 | `app/screens/EmailOutreachScreen.tsx:118` | `async (id: JsonValue, name: String, subject: String, content: String) -> Result<JsonValue, JsError>` | Templates & SMTP |
| 145 | `Templates.deleteEmailTemplate` (`delete_email_template`) | 1 | `app/screens/EmailOutreachScreen.tsx:141` | `async (id: JsonValue) -> Result<JsonValue, JsError>` | Templates & SMTP |
| 146 | `Templates.list` (`list`) | 6 | `app/Templates.test.tsx:22,24,34,43`, `app/UiCampaignCenter.test.tsx:137`, `app/UiL5bTemplates.test.tsx:52,53,106`, `app/UiL5cTemplateUnfiled.test.tsx:14,32`, `app/screens/CampaignCenterScreen.tsx:182`, `app/screens/TemplatesScreen.tsx:63` | `async (filter: Option<JsonValue>) -> Result<JsonValue, JsError>` | Templates & SMTP |
| 147 | `Templates.createTemplate` (`create_template`) | 4 | `app/UiCampaignCenter.test.tsx:115`, `app/UiL5cTemplateUnfiled.test.tsx:20,26`, `app/screens/CampaignCenterScreen.tsx:275`, `app/screens/TemplatesScreen.tsx:134` | `async (input: JsonValue) -> Result<JsonValue, JsError>` | Templates & SMTP |
| 148 | `Templates.updateTemplate` (`update_template`) | 1 | `app/screens/TemplatesScreen.tsx:133` | `async (input: JsonValue) -> Result<JsonValue, JsError>` | Templates & SMTP |
| 149 | `Templates.deleteTemplate` (`delete_template`) | 2 | `app/UiCampaignCenter.test.tsx:139`, `app/screens/TemplatesScreen.tsx:148` | `async (id: JsonValue) -> Result<JsonValue, JsError>` | Templates & SMTP |
| 150 | `Templates.folders` (`folders`) | 3 | `app/UiL5bTemplates.test.tsx:32,33,100`, `app/screens/CampaignCenterScreen.tsx:182,247,258`, `app/screens/TemplatesScreen.tsx:75` | `async () -> Result<JsonValue, JsError>` | Templates & SMTP |
| 151 | `Templates.createFolder` (`create_folder`) | 3 | `app/UiL5cTemplateUnfiled.test.tsx:19`, `app/screens/CampaignCenterScreen.tsx:257`, `app/screens/TemplatesScreen.tsx:94` | `async (name: String, color: Option<String>) -> Result<JsonValue, JsError>` | Templates & SMTP |
| 152 | `Templates.deleteFolder` (`delete_folder`) | 1 | `app/screens/TemplatesScreen.tsx:106` | `async (id: JsonValue) -> Result<JsonValue, JsError>` | Templates & SMTP |
| 153 | `Templates.incrementUsage` (`increment_usage`) | 1 | `app/screens/CampaignCenterScreen.tsx:211` | `async (id: JsonValue) -> Result<JsonValue, JsError>` | Templates & SMTP |
| 154 | `Templates.smtpAccounts` (`smtp_accounts`) | 5 | `app/UiL4Settings.test.tsx:22`, `app/UiL5cSend.test.tsx:74` (mock), `app/components/LeadDetail.tsx:277`, `app/screens/EmailOutreachScreen.tsx:59`, `app/screens/SettingsScreen.tsx:640` | `async () -> Result<JsonValue, JsError>` | Templates & SMTP |
| 155 | `Templates.saveSmtpServer` (`save_smtp_server`) | 1 | `app/screens/SettingsScreen.tsx:684` | `async (server: JsonValue) -> Result<JsonValue, JsError>` | Templates & SMTP |
| 156 | `Templates.deleteSmtpServer` (`delete_smtp_server`) | 1 | `app/screens/SettingsScreen.tsx:724` | `async (id: JsonValue) -> Result<JsonValue, JsError>` | Templates & SMTP |
| 157 | `Templates.testSmtpConnection` (`test_smtp_connection`) | 1 | `app/screens/SettingsScreen.tsx:708` | `async (host: String, port: f64) -> Result<JsonValue, JsError>` | Templates & SMTP |
| 158 | `Settings.currency` (`currency`) | 4 | `app/UiL4Settings.test.tsx:40,48,55`, `app/UiL5Dashboard.test.tsx:57,92`, `app/screens/DashboardScreen.tsx:55`, `app/screens/SettingsScreen.tsx:170` | `async () -> Result<JsonValue, JsError>` | Settings & Desktop |
| 159 | `Settings.updateCurrency` (`update_currency`) | 2 | `app/UiL5cDashboard.test.tsx:105`, `app/screens/SettingsScreen.tsx:235` | `async (base_currency: String, exchange_rate: f64) -> Result<JsonValue, JsError>` | Settings & Desktop |
| 160 | `Settings.notifications` (`notifications`) | 2 | `app/UiL4Settings.test.tsx:28,33`, `app/screens/SettingsScreen.tsx:168` | `async () -> Result<JsonValue, JsError>` | Settings & Desktop |
| 161 | `Settings.updateNotifications` (`update_notifications`) | 1 | `app/screens/SettingsScreen.tsx:204` | `async (settings: JsonValue) -> Result<JsonValue, JsError>` | Settings & Desktop |
| 162 | `Settings.tray` (`tray`) | 1 | `app/screens/SettingsScreen.tsx:169` | `async () -> Result<JsonValue, JsError>` | Settings & Desktop |
| 163 | `Settings.setCloseToTray` (`set_close_to_tray`) | 1 | `app/screens/SettingsScreen.tsx:339` | `async (enabled: bool) -> Result<JsonValue, JsError>` | Settings & Desktop |
| 164 | `Settings.setDoNotDisturb` (`set_do_not_disturb`) | 1 | `app/screens/SettingsScreen.tsx:342` | `async (enabled: bool) -> Result<JsonValue, JsError>` | Settings & Desktop |
| 165 | `Settings.language` (`language`) | 2 | `app/UiL4Settings.test.tsx:112,115,117`, `app/screens/SettingsScreen.tsx:171` | `async () -> Result<JsonValue, JsError>` | Settings & Desktop |
| 166 | `Settings.setLanguage` (`set_language`) | 1 | `app/screens/SettingsScreen.tsx:286` | `async (language: String) -> Result<JsonValue, JsError>` | Settings & Desktop |
| 167 | `Settings.autostart` (`autostart`) | 2 | `app/UiL4Settings.test.tsx:123`, `app/screens/SettingsScreen.tsx:189` | `() -> Result<JsonValue, JsError>` | Settings & Desktop |
| 168 | `Settings.setAutostart` (`set_autostart`) | 1 | `app/screens/SettingsScreen.tsx:303` | `(enabled: bool) -> Result<JsonValue, JsError>` | Settings & Desktop |
| 169 | `RulCore.load` (`load`) | 1 | `app/stores/rulPort.ts:56` | `(path: Option<String>) -> Result<JsonValue, JsError>` | Host / Core / Util |
| 170 | `RulCore.convUtil` (`conv_util`) | 1 | `app/stores/rulPort.ts:22` | `async (request: JsonValue) -> Result<JsonValue, JsError>` | Conversations |
| 171 | `RulCore.convNormalize` (`conv_normalize`) | 1 | `app/stores/rulPort.ts:27` | `async (request: JsonValue) -> Result<JsonValue, JsError>` | Conversations |
| 172 | `Util.hardwareId` (`hardware_id`) | 2 | `app/UiLicenseModal.test.tsx:78,165,239,376`, `app/stores/license.ts:309,312` | `async () -> Result<JsonValue, JsError>` | Host / Core / Util |
| 173 | `Util.supabaseConfig` (`supabase_config`) | 1 | `app/stores/license.ts:173,196` | `() -> Result<JsonValue, JsError>` | Host / Core / Util |
| 174 | `Zalo.startQrLogin` (`start_qr_login`) | 1 | `app/screens/SettingsScreen.tsx:493` | `async () -> Result<JsonValue, JsError>` | Zalo |
| 175 | `Zalo.accounts` (`accounts`) | 5 | `app/UiL3EmptyRun.test.tsx:19` (mock), `app/UiL5cSend.test.tsx:62,106` (mock), `app/components/LeadDetail.tsx:190`, `app/screens/OutreachScreen.tsx:72`, `app/screens/SettingsScreen.tsx:435` | `async () -> Result<JsonValue, JsError>` | Zalo |
| 176 | `Zalo.deleteSession` (`delete_session`) | 1 | `app/screens/SettingsScreen.tsx:477` | `async (imei: String) -> Result<JsonValue, JsError>` | Zalo |
| 177 | `Zalo.verifySession` (`verify_session`) | 1 | `app/screens/SettingsScreen.tsx:448` | `async (imei: String) -> Result<JsonValue, JsError>` | Zalo |
| 178 | `Zalo.reconnect` (`reconnect`) | 2 | `app/UiL4Settings.test.tsx:138`, `app/screens/SettingsScreen.tsx:462` | `async (account_key: String) -> Result<JsonValue, JsError>` | Zalo |
| 179 | `Demo.emit` (`emit`) | 2 | `app/harness/ChannelFilterEventApp.tsx:21,41`, `app/harness/EventApp.tsx:21,22,23,24,25,26,27,28,29,30` | `(name: String, payload: JsonValue) -> ()` | Demo / Test |
| 180 | `Demo.shotsOnly` (`shots_only`) | 1 | `app/shots/ShotsApp.tsx:11` | `() -> Option<String>` | Demo / Test |
| 181 | `Demo.tempDir` (`temp_dir`) | 1 | `app/shots/ShotsApp.tsx:15` | `async () -> Result<String, JsError>` | Demo / Test |
| 182 | `Demo.prepare` (`prepare`) | 9 | `app/Conversation.test.tsx:8`, `app/Scraper.test.tsx:9`, `app/ScraperL5.test.tsx:14`, `app/UiChannelViewFilter.test.tsx:38`, `app/UiConversationAdv.test.tsx:40`, `app/UiConversationParity.test.tsx:37`, `app/UiInboxL5.test.tsx:10`, `app/UiL4Settings.test.tsx:10`, `app/shots/ShotsApp.tsx:16` | `async (dir: String) -> Result<(), JsError>` | Demo / Test |
| 183 | `Demo.seed` (`seed`) | 6 | `app/Conversation.test.tsx:10`, `app/Scraper.test.tsx:11`, `app/ScraperL5.test.tsx:16`, `app/UiConversationAdv.test.tsx:42`, `app/UiInboxL5.test.tsx:12`, `app/shots/ShotsApp.tsx:18` | `async () -> Result<JsonValue, JsError>` | Demo / Test |
| 184 | `Demo.seedZaloAccount` (`seed_zalo_account`) | 1 | `app/UiL4Settings.test.tsx:133` | `async () -> Result<JsonValue, JsError>` | Demo / Test |

### Table 1B — Exported in `native/src/*.rs` with 0 References in `app/` (26 functions)

> **Status (RS-V4 #165, PR-A):** All 26 functions listed in Table 1B (and Table 2B below) have been removed from `native/src/*.rs`, `native/abi_bridge`, and the corresponding `native/` tests. Counts in the tables remain at the `94e75d8` baseline for historical traceability.

These functions are registered in `native/src/lib.rs` but have no call sites or mock overrides anywhere in `app/`. 21 of the 26 are exercised by `native/*.test.tsx`; the other 5 (`Ai.classifyIntent`, `Ai.smartReplySuggestions`, `ImportLeads.downloadTemplate`, `ConversationActions.deleteConversations`, `Util.saveImage`) have no test in `native/` either. They are candidates to drop rather than port unless a Phase 2 worker or external test harness requires them.

| # | Native Function (`Module.method` / Rust `fn`) | Source (`file:line`) | Signature (`params -> return`) | Functional Group |
| ---: | --- | --- | --- | --- |
| 1 | `Ai.classifyIntent` (`classify_intent`) | `native/src/ai.rs:25` | `async (text: String) -> Result<JsonValue, JsError>` | AI |
| 2 | `Ai.smartReplySuggestions` (`smart_reply_suggestions`) | `native/src/ai.rs:35` | `async (lead_id_: JsonValue, conversation_id: Option<JsonValue>, custom_prompt: Option<String>) -> Result<JsonValue, JsError>` | AI |
| 3 | `Ai.pendingProposals` (`pending_proposals`) | `native/src/ai.rs:53` | `async () -> Result<JsonValue, JsError>` | AI |
| 4 | `Leads.byCategoryPage` (`by_category_page`) | `native/src/leads.rs:68` | `async (category_id: JsonValue, query: Option<JsonValue>, cursor: Option<String>, limit_: Option<f64>) -> Result<JsonValue, JsError>` | CRM / Leads |
| 5 | `Leads.activitiesPage` (`activities_page`) | `native/src/leads.rs:132` | `async (lead_id: Option<JsonValue>, cursor: Option<String>, limit_: Option<f64>) -> Result<JsonValue, JsError>` | CRM / Leads |
| 6 | `Desktop.setActiveConversationFocus` (`set_active_conversation_focus`) | `native/src/desktop.rs:26` | `async (active_conversation_id: Option<JsonValue>, is_focused: bool, seq: Option<f64>) -> Result<JsonValue, JsError>` | Settings & Desktop |
| 7 | `ImportLeads.downloadTemplate` (`download_template`) | `native/src/import.rs:59` | `async (format: String) -> Result<JsonValue, JsError>` | CRM / Leads |
| 8 | `Facebook.syncConversations` (`sync_conversations`) | `native/src/facebook.rs:182` | `async (page_id: Option<String>) -> Result<JsonValue, JsError>` | Facebook |
| 9 | `Facebook.ingestWebhookEvents` (`ingest_webhook_events`) | `native/src/facebook.rs:192` | `async (page_id: String, events: JsonValue) -> Result<JsonValue, JsError>` | Facebook |
| 10 | `Conversations.runtimeStatus` (`runtime_status`) | `native/src/conversations.rs:89` | `async () -> Result<JsonValue, JsError>` | Conversations |
| 11 | `ConversationActions.deleteConversations` (`delete_conversations`) | `native/src/conversation_actions.rs:208` | `async (requests: JsonValue) -> Result<JsonValue, JsError>` | Conversations |
| 12 | `ConversationActions.forwardOperation` (`forward_operation`) | `native/src/conversation_actions.rs:290` | `async (client_operation_id: String) -> Result<JsonValue, JsError>` | Conversations |
| 13 | `ConversationActions.mentionCandidates` (`mention_candidates`) | `native/src/conversation_actions.rs:302` | `async (request: JsonValue) -> Result<JsonValue, JsError>` | Conversations |
| 14 | `ConversationActions.resumeDeltas` (`resume_deltas`) | `native/src/conversation_actions.rs:353` | `async (after_sequence: f64, limit_: Option<f64>) -> Result<JsonValue, JsError>` | Conversations |
| 15 | `ConversationActions.highWaterMark` (`high_water_mark`) | `native/src/conversation_actions.rs:371` | `async () -> Result<JsonValue, JsError>` | Conversations |
| 16 | `ConversationNetwork.restartAccount` (`restart_account`) | `native/src/conversation_network.rs:96` | `async (provider_account_key: String) -> Result<JsonValue, JsError>` | Zalo |
| 17 | `ConversationNetwork.stageAttachmentPaths` (`stage_attachment_paths`) | `native/src/conversation_network.rs:120` | `async (conversation_id: JsonValue, paths: Vec<String>) -> Result<JsonValue, JsError>` | Media / Attachments |
| 18 | `ConversationNetwork.stageClipboardImage` (`stage_clipboard_image`) | `native/src/conversation_network.rs:137` | `async (request: JsonValue) -> Result<JsonValue, JsError>` | Media / Attachments |
| 19 | `ConversationNetwork.retryForwardTarget` (`retry_forward_target`) | `native/src/conversation_network.rs:236` | `async (request: JsonValue) -> Result<JsonValue, JsError>` | Conversations |
| 20 | `ConversationNetwork.syncWhatsappConversations` (`sync_whatsapp_conversations`) | `native/src/conversation_network.rs:308` | `async () -> Result<JsonValue, JsError>` | WhatsApp |
| 21 | `ConversationNetwork.pickAttachmentPaths` (`pick_attachment_paths`) | `native/src/conversation_network.rs:376` | `async () -> Result<JsonValue, JsError>` | Media / Attachments |
| 22 | `Templates.template` (`template`) | `native/src/templates.rs:142` | `async (id: JsonValue) -> Result<JsonValue, JsError>` | Templates & SMTP |
| 23 | `RulCore.ping` (`ping`) | `native/src/rul_core.rs:393` | `(token: f64) -> Result<f64, JsError>` | Host / Core / Util |
| 24 | `RulCore.selfTest` (`self_test`) | `native/src/rul_core.rs:422` | `() -> Result<JsonValue, JsError>` | Host / Core / Util |
| 25 | `Util.greet` (`greet`) | `native/src/util.rs:28` | `async (name: String) -> Result<JsonValue, JsError>` | Host / Core / Util |
| 26 | `Util.saveImage` (`save_image`) | `native/src/util.rs:47` | `async (default_filename: Option<String>, url: Option<String>, base64_data: Option<String>) -> Result<JsonValue, JsError>` | Media / Attachments |

## 3. Table 2 — Rul Core Replacement Status

Status legend against current `rul-core/` (`v4/main` @ `94e75d8`):
- **`available: <op>`** — Equivalent Rul export is already implemented and linked in `rul-core/src/{rustsale_core,conversations,ai_rules}.rls`.
- **`missing`** — Pure SQLite/domain/catalog logic that belongs in `rustsale-rul-worker` (Phase 2) but is not yet implemented in `rul-core/` (many already have reserved Phase 1 ABI contracts `rustsale_db_open`, `rustsale_crm_exec`, `rustsale_conv_filter` in `rul-core/abi/rustsale_core.h` and golden parity fixtures in `rul-core/tests/fixtures/`).
- **`keep native (<reason>)`** — External I/O (Zalo, Facebook Graph API, WhatsApp E2EE, SMTP, CDP/browser scraper, media spool/download, LLM HTTP), OS-native desktop APIs (file dialogs, clipboard, autostart, notifications, hardware ID), NSH host lifecycle, or test-only `Demo` harness. In Phase 2/3 these move to NSH built-in capabilities, dedicated sidecar binaries, or Phase 2 Rul network workers (`TaskSpawn` + `tls.rls`/`ws_frame.rls`/`http_client.rls`).

### Table 2A — Active `app/` Functions (184 functions)

| # | Native Function | Functional Group | Rul Core Status | Phase 2/3 Target & Notes |
| ---: | --- | --- | --- | --- |
| 1 | `Host.start` | Host / Core / Util | keep native (host boot / NSH port pump) | Phase 2 replaces with NSH `process.spawn` of `rustsale-rul-worker` + reserved `rustsale_db_open`. |
| 2 | `Host.onEvent` | Host / Core / Util | keep native (host event bus) | Phase 2 replaces with NDJSON notification stream over `rustsale-rul-worker` stdout. |
| 3 | `Host.onUpdaterRequest` | Host / Core / Util | keep native (NSH updater host bridge) | Removed in #184: the core never calls its updater port; TSX already uses `nsh/updater` directly. |
| 4 | `Host.answerUpdater` | Host / Core / Util | keep native (NSH updater host bridge) | Removed in #184: the core never calls its updater port; TSX already uses `nsh/updater` directly. |
| 5 | `Ai.proposals` | AI | missing | SQLite AI proposal / CRM evidence query; move to `rustsale-rul-worker` (`ai.*` ops). |
| 6 | `Ai.editProposal` | AI | missing | SQLite AI proposal / CRM evidence query; move to `rustsale-rul-worker` (`ai.*` ops). |
| 7 | `Ai.reviewProposal` | AI | missing | SQLite AI proposal / CRM evidence query; move to `rustsale-rul-worker` (`ai.*` ops). |
| 8 | `Ai.leadEvidenceContext` | AI | missing | SQLite AI proposal / CRM evidence query; move to `rustsale-rul-worker` (`ai.*` ops). |
| 9 | `Leads.page` | CRM / Leads | missing | SQLite CRM query/CRUD; reserved under `rustsale_crm_exec` (`crm_contacts_*` golden fixtures exist; #133 part A / #157 `leads.page`). |
| 10 | `Leads.details` | CRM / Leads | missing | SQLite CRM query/CRUD; reserved under `rustsale_crm_exec` (`crm_contacts_*` golden fixtures exist; #133 part A / #157 `leads.page`). |
| 11 | `Leads.add` | CRM / Leads | missing | SQLite CRM query/CRUD; reserved under `rustsale_crm_exec` (`crm_contacts_*` golden fixtures exist; #133 part A / #157 `leads.page`). |
| 12 | `Leads.updateStatus` | CRM / Leads | missing | SQLite CRM query/CRUD; reserved under `rustsale_crm_exec` (`crm_contacts_*` golden fixtures exist; #133 part A / #157 `leads.page`). |
| 13 | `Leads.categories` | CRM / Leads | missing | SQLite CRM query/CRUD; reserved under `rustsale_crm_exec` (`crm_contacts_*` golden fixtures exist; #133 part A / #157 `leads.page`). |
| 14 | `Leads.owners` | CRM / Leads | missing | SQLite CRM query/CRUD; reserved under `rustsale_crm_exec` (`crm_contacts_*` golden fixtures exist; #133 part A / #157 `leads.page`). |
| 15 | `LeadsMore.outreachPage` | CRM / Leads | missing | SQLite CRM leads/outreach/activities CRUD; reserved under `rustsale_crm_exec` (#133 part A). |
| 16 | `LeadsMore.outreachIds` | CRM / Leads | missing | SQLite CRM leads/outreach/activities CRUD; reserved under `rustsale_crm_exec` (#133 part A). |
| 17 | `LeadsMore.list` | CRM / Leads | missing | SQLite CRM leads/outreach/activities CRUD; reserved under `rustsale_crm_exec` (#133 part A). |
| 18 | `LeadsMore.activities` | CRM / Leads | missing | SQLite CRM leads/outreach/activities CRUD; reserved under `rustsale_crm_exec` (#133 part A). |
| 19 | `LeadsMore.recentActivities` | CRM / Leads | missing | SQLite CRM leads/outreach/activities CRUD; reserved under `rustsale_crm_exec` (#133 part A). |
| 20 | `LeadsMore.addActivity` | CRM / Leads | missing | SQLite CRM leads/outreach/activities CRUD; reserved under `rustsale_crm_exec` (#133 part A). |
| 21 | `LeadsMore.update` | CRM / Leads | missing | SQLite CRM leads/outreach/activities CRUD; reserved under `rustsale_crm_exec` (#133 part A). |
| 22 | `LeadsMore.delete` | CRM / Leads | missing | SQLite CRM leads/outreach/activities CRUD; reserved under `rustsale_crm_exec` (#133 part A). |
| 23 | `Deals.list` | CRM / Leads | missing | SQLite deals CRUD; reserved under `rustsale_crm_exec` (`crm_ops_01` golden fixture exists; #133 part A). |
| 24 | `Deals.updateStage` | CRM / Leads | missing | SQLite deals CRUD; reserved under `rustsale_crm_exec` (`crm_ops_01` golden fixture exists; #133 part A). |
| 25 | `Deals.create` | CRM / Leads | missing | SQLite deals CRUD; reserved under `rustsale_crm_exec` (`crm_ops_01` golden fixture exists; #133 part A). |
| 26 | `Deals.delete` | CRM / Leads | missing | SQLite deals CRUD; reserved under `rustsale_crm_exec` (`crm_ops_01` golden fixture exists; #133 part A). |
| 27 | `Desktop.testNotification` | Settings & Desktop | keep native (OS desktop notifications / focus) | Replace with NSH built-in desktop notification & window focus APIs in Phase 2. |
| 28 | `ImportLeads.pickFile` | CRM / Leads | keep native (external I/O: OS file/save dialog & filesystem) | Replace OS file picker / save dialog with NSH dialog/fs APIs; template generation can run in worker or TSX. |
| 29 | `ImportLeads.inspectFile` | CRM / Leads | keep native (external I/O: `.xlsx` `calamine` / filesystem) | Excel `.xlsx` parsing moves to thin sidecar binary in Phase 3 (per `ARCHITECTURE.md`); CSV parsing & DB insert move to `rustsale-rul-worker`. |
| 30 | `ImportLeads.execute` | CRM / Leads | keep native (external I/O: `.xlsx` `calamine` / filesystem) | Excel `.xlsx` parsing moves to thin sidecar binary in Phase 3 (per `ARCHITECTURE.md`); CSV parsing & DB insert move to `rustsale-rul-worker`. |
| 31 | `ImportLeads.exportCsv` | CRM / Leads | keep native (external I/O: OS file/save dialog & filesystem) | Replace OS file picker / save dialog with NSH dialog/fs APIs; template generation can run in worker or TSX. |
| 32 | `Campaigns.outreachTemplates` | Campaigns | missing | SQLite outreach template CRUD; reserved under `rustsale_crm_exec` (`crm_ops_06` golden fixture exists). |
| 33 | `Campaigns.createOutreachTemplate` | Campaigns | missing | SQLite outreach template CRUD; reserved under `rustsale_crm_exec` (`crm_ops_06` golden fixture exists). |
| 34 | `Campaigns.updateOutreachTemplate` | Campaigns | missing | SQLite outreach template CRUD; reserved under `rustsale_crm_exec` (`crm_ops_06` golden fixture exists). |
| 35 | `Campaigns.deleteOutreachTemplate` | Campaigns | missing | SQLite outreach template CRUD; reserved under `rustsale_crm_exec` (`crm_ops_06` golden fixture exists). |
| 36 | `Campaigns.startZaloOutreach` | Campaigns | keep native (external I/O: Zalo outreach sender) | Triggers Zalo network delivery (`zca-rs`); Phase 2 target is Rul worker `TaskSpawn` + Zalo engine or sidecar. |
| 37 | `Campaigns.sendEmailOutreach` | Campaigns | keep native (external I/O: SMTP email sender) | Sends emails over SMTP/TLS; requires Rul `tls.rls` SMTP engine or email sidecar. |
| 38 | `Campaigns.createWhatsappCampaign` | Campaigns | missing | SQLite WhatsApp campaign metadata/recipient/status CRUD; move to `rustsale-rul-worker` (actual delivery remains in WA sidecar). |
| 39 | `Campaigns.populateWhatsappCampaignRecipients` | Campaigns | missing | SQLite WhatsApp campaign metadata/recipient/status CRUD; move to `rustsale-rul-worker` (actual delivery remains in WA sidecar). |
| 40 | `Campaigns.startWhatsappCampaign` | Campaigns | keep native (external I/O: WhatsApp E2EE worker) | Drives closed-protocol `whatsapp-rust` sender; moves to WhatsApp sidecar in Phase 3. |
| 41 | `Campaigns.pauseWhatsappCampaign` | Campaigns | missing | SQLite WhatsApp campaign metadata/recipient/status CRUD; move to `rustsale-rul-worker` (actual delivery remains in WA sidecar). |
| 42 | `Campaigns.resumeWhatsappCampaign` | Campaigns | missing | SQLite WhatsApp campaign metadata/recipient/status CRUD; move to `rustsale-rul-worker` (actual delivery remains in WA sidecar). |
| 43 | `Campaigns.cancelWhatsappCampaign` | Campaigns | missing | SQLite WhatsApp campaign metadata/recipient/status CRUD; move to `rustsale-rul-worker` (actual delivery remains in WA sidecar). |
| 44 | `Campaigns.whatsappCampaign` | Campaigns | missing | SQLite WhatsApp campaign metadata/recipient/status CRUD; move to `rustsale-rul-worker` (actual delivery remains in WA sidecar). |
| 45 | `Campaigns.whatsappCampaigns` | Campaigns | missing | SQLite WhatsApp campaign metadata/recipient/status CRUD; move to `rustsale-rul-worker` (actual delivery remains in WA sidecar). |
| 46 | `Campaigns.whatsappCampaignRecipients` | Campaigns | missing | SQLite WhatsApp campaign metadata/recipient/status CRUD; move to `rustsale-rul-worker` (actual delivery remains in WA sidecar). |
| 47 | `Campaigns.startUnifiedCampaign` | Campaigns | missing | SQLite unified campaign & step CRUD/state; reserved under `rustsale_crm_exec` (`crm_ops_04` golden fixture exists). |
| 48 | `Campaigns.pauseUnifiedCampaign` | Campaigns | missing | SQLite unified campaign & step CRUD/state; reserved under `rustsale_crm_exec` (`crm_ops_04` golden fixture exists). |
| 49 | `Campaigns.enrollLeadsIntoCampaign` | Campaigns | missing | SQLite unified campaign & step CRUD/state; reserved under `rustsale_crm_exec` (`crm_ops_04` golden fixture exists). |
| 50 | `Campaigns.unifiedCampaignAnalytics` | Campaigns | missing | SQLite unified campaign & step CRUD/state; reserved under `rustsale_crm_exec` (`crm_ops_04` golden fixture exists). |
| 51 | `Campaigns.unifiedCampaignSteps` | Campaigns | missing | SQLite unified campaign & step CRUD/state; reserved under `rustsale_crm_exec` (`crm_ops_04` golden fixture exists). |
| 52 | `Campaigns.unifiedCampaignSaveImpact` | Campaigns | missing | SQLite unified campaign & step CRUD/state; reserved under `rustsale_crm_exec` (`crm_ops_04` golden fixture exists). |
| 53 | `Campaigns.unifiedCampaigns` | Campaigns | missing | SQLite unified campaign & step CRUD/state; reserved under `rustsale_crm_exec` (`crm_ops_04` golden fixture exists). |
| 54 | `Campaigns.saveUnifiedCampaign` | Campaigns | missing | SQLite unified campaign & step CRUD/state; reserved under `rustsale_crm_exec` (`crm_ops_04` golden fixture exists). |
| 55 | `Campaigns.deleteUnifiedCampaign` | Campaigns | missing | SQLite unified campaign & step CRUD/state; reserved under `rustsale_crm_exec` (`crm_ops_04` golden fixture exists). |
| 56 | `Categories.list` | CRM / Leads | missing | SQLite categories & lead-category assignment; reserved under `rustsale_crm_exec` (`crm_ops_02` golden fixture exists; #133 part A). |
| 57 | `Categories.forLead` | CRM / Leads | missing | SQLite categories & lead-category assignment; reserved under `rustsale_crm_exec` (`crm_ops_02` golden fixture exists; #133 part A). |
| 58 | `Categories.create` | CRM / Leads | missing | SQLite categories & lead-category assignment; reserved under `rustsale_crm_exec` (`crm_ops_02` golden fixture exists; #133 part A). |
| 59 | `Categories.delete` | CRM / Leads | missing | SQLite categories & lead-category assignment; reserved under `rustsale_crm_exec` (`crm_ops_02` golden fixture exists; #133 part A). |
| 60 | `Categories.addLeads` | CRM / Leads | missing | SQLite categories & lead-category assignment; reserved under `rustsale_crm_exec` (`crm_ops_02` golden fixture exists; #133 part A). |
| 61 | `Categories.removeLeads` | CRM / Leads | missing | SQLite categories & lead-category assignment; reserved under `rustsale_crm_exec` (`crm_ops_02` golden fixture exists; #133 part A). |
| 62 | `Categories.leads` | CRM / Leads | missing | SQLite categories & lead-category assignment; reserved under `rustsale_crm_exec` (`crm_ops_02` golden fixture exists; #133 part A). |
| 63 | `Facebook.accounts` | Facebook | missing | SQLite Facebook Page / scheduled post / comment automation CRUD & logs; move to `rustsale-rul-worker` (live Graph publishing stays in background worker). |
| 64 | `Facebook.deleteAccount` | Facebook | missing | SQLite Facebook Page / scheduled post / comment automation CRUD & logs; move to `rustsale-rul-worker` (live Graph publishing stays in background worker). |
| 65 | `Facebook.saveAccount` | Facebook | keep native (external I/O: Facebook Graph API) | Performs live HTTPS calls to Meta Graph API; Phase 2 target is Rul `http_client.rls` + `tls.rls` worker or FB sidecar. |
| 66 | `Facebook.discoverPages` | Facebook | keep native (external I/O: Facebook Graph API) | Performs live HTTPS calls to Meta Graph API; Phase 2 target is Rul `http_client.rls` + `tls.rls` worker or FB sidecar. |
| 67 | `Facebook.schedulePost` | Facebook | missing | SQLite Facebook Page / scheduled post / comment automation CRUD & logs; move to `rustsale-rul-worker` (live Graph publishing stays in background worker). |
| 68 | `Facebook.publishPostNow` | Facebook | missing | SQLite Facebook Page / scheduled post / comment automation CRUD & logs; move to `rustsale-rul-worker` (live Graph publishing stays in background worker). |
| 69 | `Facebook.scheduledPosts` | Facebook | missing | SQLite Facebook Page / scheduled post / comment automation CRUD & logs; move to `rustsale-rul-worker` (live Graph publishing stays in background worker). |
| 70 | `Facebook.cancelScheduledPost` | Facebook | missing | SQLite Facebook Page / scheduled post / comment automation CRUD & logs; move to `rustsale-rul-worker` (live Graph publishing stays in background worker). |
| 71 | `Facebook.createCommentAutomation` | Facebook | missing | SQLite Facebook Page / scheduled post / comment automation CRUD & logs; move to `rustsale-rul-worker` (live Graph publishing stays in background worker). |
| 72 | `Facebook.commentAutomations` | Facebook | missing | SQLite Facebook Page / scheduled post / comment automation CRUD & logs; move to `rustsale-rul-worker` (live Graph publishing stays in background worker). |
| 73 | `Facebook.updateCommentAutomation` | Facebook | missing | SQLite Facebook Page / scheduled post / comment automation CRUD & logs; move to `rustsale-rul-worker` (live Graph publishing stays in background worker). |
| 74 | `Facebook.deleteCommentAutomation` | Facebook | missing | SQLite Facebook Page / scheduled post / comment automation CRUD & logs; move to `rustsale-rul-worker` (live Graph publishing stays in background worker). |
| 75 | `Facebook.commentLogs` | Facebook | missing | SQLite Facebook Page / scheduled post / comment automation CRUD & logs; move to `rustsale-rul-worker` (live Graph publishing stays in background worker). |
| 76 | `Facebook.pageHealth` | Facebook | missing | SQLite Facebook Page / scheduled post / comment automation CRUD & logs; move to `rustsale-rul-worker` (live Graph publishing stays in background worker). |
| 77 | `Conversations.inboxPage` | Conversations | missing | SQLite inbox query (`channel_filter_18..22` golden fixtures exist; pure in-memory channel-set filter exists in `rustsale_conv_util` op `channel_filter`). |
| 78 | `Conversations.directChatAccounts` | Conversations | missing | SQLite direct-chat account list; move to `rustsale-rul-worker`. |
| 79 | `Conversations.markRead` | Conversations | missing | SQLite unread/read state update (`db_schema_05` golden fixture exists); move to `rustsale-rul-worker`. |
| 80 | `Conversations.timeline` | Conversations | missing | SQLite timeline pagination; reserved under `rustsale_conv_filter` (`db_schema_06`, `channel_filter_*` golden fixtures exist). |
| 81 | `ConversationActions.contactTimeline` | Conversations | missing | SQLite multi-channel lead timeline; reserved under `rustsale_conv_filter` (`channel_filter_04..17` golden fixtures exist). |
| 82 | `ConversationActions.identityTimeline` | Conversations | missing | SQLite conversation ledger / identity link / quick templates / pins / delta log; move to `rustsale-rul-worker`. |
| 83 | `ConversationActions.linkIdentity` | Conversations | missing | SQLite conversation ledger / identity link / quick templates / pins / delta log; move to `rustsale-rul-worker`. |
| 84 | `ConversationActions.unlinkIdentity` | Conversations | missing | SQLite conversation ledger / identity link / quick templates / pins / delta log; move to `rustsale-rul-worker`. |
| 85 | `ConversationActions.unlinkLead` | Conversations | missing | SQLite conversation ledger / identity link / quick templates / pins / delta log; move to `rustsale-rul-worker`. |
| 86 | `ConversationActions.relinkLead` | Conversations | missing | SQLite conversation ledger / identity link / quick templates / pins / delta log; move to `rustsale-rul-worker`. |
| 87 | `ConversationActions.sendMessage` | Conversations | missing | SQLite outbox enqueue (`on_blocking`); move to `rustsale-rul-worker` (actual network delivery is performed by background channel supervisors). |
| 88 | `ConversationActions.sendBatch` | Conversations | missing | SQLite outbox enqueue (`on_blocking`); move to `rustsale-rul-worker` (actual network delivery is performed by background channel supervisors). |
| 89 | `ConversationActions.deleteConversation` | Conversations | missing | SQLite conversation ledger / identity link / quick templates / pins / delta log; move to `rustsale-rul-worker`. |
| 90 | `ConversationActions.quickTemplates` | Conversations | missing | SQLite conversation ledger / identity link / quick templates / pins / delta log; move to `rustsale-rul-worker`. |
| 91 | `ConversationActions.createQuickTemplate` | Conversations | missing | SQLite conversation ledger / identity link / quick templates / pins / delta log; move to `rustsale-rul-worker`. |
| 92 | `ConversationActions.updateQuickTemplate` | Conversations | missing | SQLite conversation ledger / identity link / quick templates / pins / delta log; move to `rustsale-rul-worker`. |
| 93 | `ConversationActions.deleteQuickTemplate` | Conversations | missing | SQLite conversation ledger / identity link / quick templates / pins / delta log; move to `rustsale-rul-worker`. |
| 94 | `ConversationActions.markQuickTemplateUsed` | Conversations | missing | SQLite conversation ledger / identity link / quick templates / pins / delta log; move to `rustsale-rul-worker`. |
| 95 | `ConversationActions.pinMessage` | Conversations | missing | SQLite conversation ledger / identity link / quick templates / pins / delta log; move to `rustsale-rul-worker`. |
| 96 | `ConversationActions.unpinMessage` | Conversations | missing | SQLite conversation ledger / identity link / quick templates / pins / delta log; move to `rustsale-rul-worker`. |
| 97 | `ConversationActions.pinnedMessages` | Conversations | missing | SQLite conversation ledger / identity link / quick templates / pins / delta log; move to `rustsale-rul-worker`. |
| 98 | `ConversationNetwork.startDirect` | Conversations | missing | SQLite conversation / outbox / group-member CRM operation (`on_blocking`); move to `rustsale-rul-worker`. |
| 99 | `ConversationNetwork.discardStagedAttachment` | Media / Attachments | keep native (external I/O: media spool / download / image encoding) | Reads/writes/downloads attachment files and encodes image data URLs; moves to media sidecar or NSH fs. |
| 100 | `ConversationNetwork.searchStickers` | Zalo | keep native (external I/O: Zalo) | Live Zalo protocol / runtime call (`zca-rs`); Phase 2 target is Rul Zalo engine or Zalo sidecar. |
| 101 | `ConversationNetwork.stickerDetail` | Zalo | keep native (external I/O: Zalo) | Live Zalo protocol / runtime call (`zca-rs`); Phase 2 target is Rul Zalo engine or Zalo sidecar. |
| 102 | `ConversationNetwork.recallMessage` | Conversations | keep native (external I/O: Zalo/WhatsApp/FB network) | Dispatches live recall/reaction mutation to remote messaging provider; Phase 2/3 channel engine or sidecar. |
| 103 | `ConversationNetwork.setReaction` | Conversations | keep native (external I/O: Zalo/WhatsApp/FB network) | Dispatches live recall/reaction mutation to remote messaging provider; Phase 2/3 channel engine or sidecar. |
| 104 | `ConversationNetwork.forwardMessage` | Conversations | missing | SQLite conversation / outbox / group-member CRM operation (`on_blocking`); move to `rustsale-rul-worker`. |
| 105 | `ConversationNetwork.groupMembers` | Conversations | missing | SQLite conversation / outbox / group-member CRM operation (`on_blocking`); move to `rustsale-rul-worker`. |
| 106 | `ConversationNetwork.importGroupMembers` | Conversations | missing | SQLite conversation / outbox / group-member CRM operation (`on_blocking`); move to `rustsale-rul-worker`. |
| 107 | `ConversationNetwork.deepScanGroupMembers` | Zalo | keep native (external I/O: Zalo) | Live Zalo protocol / runtime call (`zca-rs`); Phase 2 target is Rul Zalo engine or Zalo sidecar. |
| 108 | `ConversationNetwork.syncZaloGroupHistory` | Zalo | keep native (external I/O: Zalo) | Live Zalo protocol / runtime call (`zca-rs`); Phase 2 target is Rul Zalo engine or Zalo sidecar. |
| 109 | `ConversationNetwork.downloadAttachment` | Media / Attachments | keep native (external I/O: media spool / download / image encoding) | Reads/writes/downloads attachment files and encodes image data URLs; moves to media sidecar or NSH fs. |
| 110 | `ConversationNetwork.startWhatsappQr` | WhatsApp | keep native (external I/O: WhatsApp E2EE) | Closed-protocol `whatsapp-rust` (Signal/Noise E2EE); moves to WhatsApp sidecar binary in Phase 3. |
| 111 | `ConversationNetwork.cancelWhatsappQr` | WhatsApp | keep native (external I/O: WhatsApp E2EE) | Closed-protocol `whatsapp-rust` (Signal/Noise E2EE); moves to WhatsApp sidecar binary in Phase 3. |
| 112 | `ConversationNetwork.whatsappAccounts` | WhatsApp | missing | SQLite managed WhatsApp account list (`on_blocking`); move to `rustsale-rul-worker`. |
| 113 | `ConversationNetwork.whatsappQrImage` | Media / Attachments | keep native (media: QR PNG encoder) | Renders QR string to `data:image/png;base64,...`; move to TSX/SVG renderer or media sidecar. |
| 114 | `ConversationNetwork.disconnectWhatsappAccount` | WhatsApp | keep native (external I/O: WhatsApp E2EE) | Closed-protocol `whatsapp-rust` (Signal/Noise E2EE); moves to WhatsApp sidecar binary in Phase 3. |
| 115 | `ConversationNetwork.pickAndStageAttachments` | Media / Attachments | keep native (external I/O: OS file dialog/opener & media spool) | Uses OS native file dialogs / shell opener + attachment spool; migrate dialogs to NSH APIs and spool/download to worker/sidecar. |
| 116 | `ConversationNetwork.stageClipboardImageFromSystem` | Media / Attachments | keep native (external I/O: OS clipboard & media spool) | Reads system clipboard image and stages to spool; use NSH clipboard API + media sidecar/worker. |
| 117 | `ConversationNetwork.attachmentMediaDataUrl` | Media / Attachments | keep native (external I/O: media spool / download / image encoding) | Reads/writes/downloads attachment files and encodes image data URLs; moves to media sidecar or NSH fs. |
| 118 | `ConversationNetwork.readStagedImageDataUrl` | Media / Attachments | keep native (external I/O: media spool / download / image encoding) | Reads/writes/downloads attachment files and encodes image data URLs; moves to media sidecar or NSH fs. |
| 119 | `ConversationNetwork.openAttachmentFile` | Media / Attachments | keep native (external I/O: OS file dialog/opener & media spool) | Uses OS native file dialogs / shell opener + attachment spool; migrate dialogs to NSH APIs and spool/download to worker/sidecar. |
| 120 | `ConversationNetwork.saveAttachmentAs` | Media / Attachments | keep native (external I/O: OS file dialog/opener & media spool) | Uses OS native file dialogs / shell opener + attachment spool; migrate dialogs to NSH APIs and spool/download to worker/sidecar. |
| 121 | `GoogleMaps.runtimeStatus` | Google Maps Scraper | keep native (external I/O: CDP/browser scraper runtime) | Controls Playwright/Chromium CDP scraping jobs; Phase 2 target is Rul `TaskSpawn`+`ws_frame` or scraper sidecar. |
| 122 | `GoogleMaps.listJobs` | Google Maps Scraper | missing | SQLite scraper job & results query/CRUD; move to `rustsale-rul-worker`. |
| 123 | `GoogleMaps.getJob` | Google Maps Scraper | missing | SQLite scraper job & results query/CRUD; move to `rustsale-rul-worker`. |
| 124 | `GoogleMaps.createJob` | Google Maps Scraper | keep native (external I/O: CDP/browser scraper runtime) | Controls Playwright/Chromium CDP scraping jobs; Phase 2 target is Rul `TaskSpawn`+`ws_frame` or scraper sidecar. |
| 125 | `GoogleMaps.pauseJob` | Google Maps Scraper | keep native (external I/O: CDP/browser scraper runtime) | Controls Playwright/Chromium CDP scraping jobs; Phase 2 target is Rul `TaskSpawn`+`ws_frame` or scraper sidecar. |
| 126 | `GoogleMaps.resumeJob` | Google Maps Scraper | keep native (external I/O: CDP/browser scraper runtime) | Controls Playwright/Chromium CDP scraping jobs; Phase 2 target is Rul `TaskSpawn`+`ws_frame` or scraper sidecar. |
| 127 | `GoogleMaps.cancelJob` | Google Maps Scraper | keep native (external I/O: CDP/browser scraper runtime) | Controls Playwright/Chromium CDP scraping jobs; Phase 2 target is Rul `TaskSpawn`+`ws_frame` or scraper sidecar. |
| 128 | `GoogleMaps.deleteJob` | Google Maps Scraper | missing | SQLite scraper job & results query/CRUD; move to `rustsale-rul-worker`. |
| 129 | `GoogleMaps.resultsPage` | Google Maps Scraper | missing | SQLite scraper job & results query/CRUD; move to `rustsale-rul-worker`. |
| 130 | `GoogleMapsMore.planGrid` | Google Maps Scraper | missing | Pure grid geometry or local GeoNames SQLite/catalog query (no external HTTP); move to `rustsale-rul-worker`. |
| 131 | `GoogleMapsMore.presetProvinces` | Google Maps Scraper | missing | Pure grid geometry or local GeoNames SQLite/catalog query (no external HTTP); move to `rustsale-rul-worker`. |
| 132 | `GoogleMapsMore.countries` | Google Maps Scraper | missing | Pure grid geometry or local GeoNames SQLite/catalog query (no external HTTP); move to `rustsale-rul-worker`. |
| 133 | `GoogleMapsMore.countryStatus` | Google Maps Scraper | missing | Pure grid geometry or local GeoNames SQLite/catalog query (no external HTTP); move to `rustsale-rul-worker`. |
| 134 | `GoogleMapsMore.loadCountry` | Google Maps Scraper | keep native (external I/O: GeoNames HTTP download) | Downloads country administrative dataset over HTTPS; Phase 2 Rul `http_client.rls` or sidecar. |
| 135 | `GoogleMapsMore.areas` | Google Maps Scraper | missing | Pure grid geometry or local GeoNames SQLite/catalog query (no external HTTP); move to `rustsale-rul-worker`. |
| 136 | `GoogleMapsMore.searchAreas` | Google Maps Scraper | missing | Pure grid geometry or local GeoNames SQLite/catalog query (no external HTTP); move to `rustsale-rul-worker`. |
| 137 | `GoogleMapsMore.resolveBounds` | Google Maps Scraper | missing | Pure grid geometry or local GeoNames SQLite/catalog query (no external HTTP); move to `rustsale-rul-worker`. |
| 138 | `GoogleMapsMore.geocodeBbox` | Google Maps Scraper | missing | Pure grid geometry or local GeoNames SQLite/catalog query (no external HTTP); move to `rustsale-rul-worker`. |
| 139 | `GoogleMapsMore.prepareRuntime` | Google Maps Scraper | keep native (external I/O: browser runtime installer) | Downloads/installs Chromium scraper runtime; stays in scraper sidecar. |
| 140 | `GoogleMapsMore.retryFailedUnits` | Google Maps Scraper | keep native (external I/O: CDP/browser scraper runtime) | Re-queues failed crawl units on live scraper runtime; Phase 2 Rul worker or scraper sidecar. |
| 141 | `GoogleMapsMore.retryEmailEnrichment` | Google Maps Scraper | keep native (external I/O: HTTP website email crawler) | Fetches business websites over HTTPS to extract emails; Phase 2 Rul HTTP worker or scraper sidecar. |
| 142 | `Templates.emailTemplates` | Templates & SMTP | missing | SQLite email/multi-channel template, folder, or SMTP account CRUD; reserved under `rustsale_crm_exec` (`crm_ops_03`, `crm_ops_06` golden fixtures exist). |
| 143 | `Templates.createEmailTemplate` | Templates & SMTP | missing | SQLite email/multi-channel template, folder, or SMTP account CRUD; reserved under `rustsale_crm_exec` (`crm_ops_03`, `crm_ops_06` golden fixtures exist). |
| 144 | `Templates.updateEmailTemplate` | Templates & SMTP | missing | SQLite email/multi-channel template, folder, or SMTP account CRUD; reserved under `rustsale_crm_exec` (`crm_ops_03`, `crm_ops_06` golden fixtures exist). |
| 145 | `Templates.deleteEmailTemplate` | Templates & SMTP | missing | SQLite email/multi-channel template, folder, or SMTP account CRUD; reserved under `rustsale_crm_exec` (`crm_ops_03`, `crm_ops_06` golden fixtures exist). |
| 146 | `Templates.list` | Templates & SMTP | missing | SQLite email/multi-channel template, folder, or SMTP account CRUD; reserved under `rustsale_crm_exec` (`crm_ops_03`, `crm_ops_06` golden fixtures exist). |
| 147 | `Templates.createTemplate` | Templates & SMTP | missing | SQLite email/multi-channel template, folder, or SMTP account CRUD; reserved under `rustsale_crm_exec` (`crm_ops_03`, `crm_ops_06` golden fixtures exist). |
| 148 | `Templates.updateTemplate` | Templates & SMTP | missing | SQLite email/multi-channel template, folder, or SMTP account CRUD; reserved under `rustsale_crm_exec` (`crm_ops_03`, `crm_ops_06` golden fixtures exist). |
| 149 | `Templates.deleteTemplate` | Templates & SMTP | missing | SQLite email/multi-channel template, folder, or SMTP account CRUD; reserved under `rustsale_crm_exec` (`crm_ops_03`, `crm_ops_06` golden fixtures exist). |
| 150 | `Templates.folders` | Templates & SMTP | missing | SQLite email/multi-channel template, folder, or SMTP account CRUD; reserved under `rustsale_crm_exec` (`crm_ops_03`, `crm_ops_06` golden fixtures exist). |
| 151 | `Templates.createFolder` | Templates & SMTP | missing | SQLite email/multi-channel template, folder, or SMTP account CRUD; reserved under `rustsale_crm_exec` (`crm_ops_03`, `crm_ops_06` golden fixtures exist). |
| 152 | `Templates.deleteFolder` | Templates & SMTP | missing | SQLite email/multi-channel template, folder, or SMTP account CRUD; reserved under `rustsale_crm_exec` (`crm_ops_03`, `crm_ops_06` golden fixtures exist). |
| 153 | `Templates.incrementUsage` | Templates & SMTP | missing | SQLite email/multi-channel template, folder, or SMTP account CRUD; reserved under `rustsale_crm_exec` (`crm_ops_03`, `crm_ops_06` golden fixtures exist). |
| 154 | `Templates.smtpAccounts` | Templates & SMTP | missing | SQLite email/multi-channel template, folder, or SMTP account CRUD; reserved under `rustsale_crm_exec` (`crm_ops_03`, `crm_ops_06` golden fixtures exist). |
| 155 | `Templates.saveSmtpServer` | Templates & SMTP | missing | SQLite email/multi-channel template, folder, or SMTP account CRUD; reserved under `rustsale_crm_exec` (`crm_ops_03`, `crm_ops_06` golden fixtures exist). |
| 156 | `Templates.deleteSmtpServer` | Templates & SMTP | missing | SQLite email/multi-channel template, folder, or SMTP account CRUD; reserved under `rustsale_crm_exec` (`crm_ops_03`, `crm_ops_06` golden fixtures exist). |
| 157 | `Templates.testSmtpConnection` | Templates & SMTP | keep native (external I/O: SMTP TCP/TLS probe) | Opens live TCP connection to `host:port`; requires Rul `tls.rls` or email sidecar. |
| 158 | `Settings.currency` | Settings & Desktop | missing | SQLite app/currency/language/notification/tray setting CRUD; reserved under `rustsale_crm_exec` (`crm_ops_05` golden fixture exists). |
| 159 | `Settings.updateCurrency` | Settings & Desktop | missing | SQLite app/currency/language/notification/tray setting CRUD; reserved under `rustsale_crm_exec` (`crm_ops_05` golden fixture exists). |
| 160 | `Settings.notifications` | Settings & Desktop | missing | SQLite app/currency/language/notification/tray setting CRUD; reserved under `rustsale_crm_exec` (`crm_ops_05` golden fixture exists). |
| 161 | `Settings.updateNotifications` | Settings & Desktop | missing | SQLite app/currency/language/notification/tray setting CRUD; reserved under `rustsale_crm_exec` (`crm_ops_05` golden fixture exists). |
| 162 | `Settings.tray` | Settings & Desktop | missing | SQLite app/currency/language/notification/tray setting CRUD; reserved under `rustsale_crm_exec` (`crm_ops_05` golden fixture exists). |
| 163 | `Settings.setCloseToTray` | Settings & Desktop | missing | SQLite app/currency/language/notification/tray setting CRUD; reserved under `rustsale_crm_exec` (`crm_ops_05` golden fixture exists). |
| 164 | `Settings.setDoNotDisturb` | Settings & Desktop | missing | SQLite app/currency/language/notification/tray setting CRUD; reserved under `rustsale_crm_exec` (`crm_ops_05` golden fixture exists). |
| 165 | `Settings.language` | Settings & Desktop | missing | SQLite app/currency/language/notification/tray setting CRUD; reserved under `rustsale_crm_exec` (`crm_ops_05` golden fixture exists). |
| 166 | `Settings.setLanguage` | Settings & Desktop | missing | SQLite app/currency/language/notification/tray setting CRUD; reserved under `rustsale_crm_exec` (`crm_ops_05` golden fixture exists). |
| 167 | `Settings.autostart` | Settings & Desktop | keep native (OS autostart / XDG desktop entry) | Replace with NSH `launch_at_login` desktop capability in Phase 2. |
| 168 | `Settings.setAutostart` | Settings & Desktop | keep native (OS autostart / XDG desktop entry) | Replace with NSH `launch_at_login` desktop capability in Phase 2. |
| 169 | `RulCore.load` | Host / Core / Util | keep native (RLFX `dlopen` lifecycle) | Phase 1 C-ABI loader only; dropped in Phase 2 when `app/` spawns `rustsale-rul-worker` over stdio. |
| 170 | `RulCore.convUtil` | Conversations | available: `rustsale_conv_util` | Implemented in `rul-core/src/conversations.rls` (11 ops: `phone_digits`, `e164`, `jid`, `zalo_target`, `mime_reaction`, `channel_parse`, `channel_filter`, `wa_timestamp`, `resolve_lead`, `fb_timestamp_attachments`, `fb_customer`). |
| 171 | `RulCore.convNormalize` | Conversations | available: `rustsale_conv_normalize` | Implemented in `rul-core/src/conversations.rls` (channels: `zalo`, `whatsapp`, `messenger`). |
| 172 | `Util.hardwareId` | Host / Core / Util | keep native (OS hardware fingerprint) | Hashes OS/arch/hostname/machine-id for licensing; thin OS helper or NSH system info. |
| 173 | `Util.supabaseConfig` | Host / Core / Util | keep native (build-time env config) | Returns compile-time Supabase URL/anon key; replace with TSX build-time env config in Phase 2. |
| 174 | `Zalo.startQrLogin` | Zalo | keep native (external I/O: Zalo) | Live Zalo QR login / session verification / WebSocket listener (`zca-rs`); Phase 2 Rul `ws_frame`+`tls` engine or Zalo sidecar. |
| 175 | `Zalo.accounts` | Zalo | missing | SQLite managed Zalo account list (`on_blocking`); move to `rustsale-rul-worker` (live connection flags updated by Zalo worker/sidecar). |
| 176 | `Zalo.deleteSession` | Zalo | keep native (external I/O: Zalo) | Live Zalo QR login / session verification / WebSocket listener (`zca-rs`); Phase 2 Rul `ws_frame`+`tls` engine or Zalo sidecar. |
| 177 | `Zalo.verifySession` | Zalo | keep native (external I/O: Zalo) | Live Zalo QR login / session verification / WebSocket listener (`zca-rs`); Phase 2 Rul `ws_frame`+`tls` engine or Zalo sidecar. |
| 178 | `Zalo.reconnect` | Zalo | keep native (external I/O: Zalo) | Live Zalo QR login / session verification / WebSocket listener (`zca-rs`); Phase 2 Rul `ws_frame`+`tls` engine or Zalo sidecar. |
| 179 | `Demo.emit` | Demo / Test | keep native (test/demo-only harness) | Compiled only under `#[cfg(any(feature = "demo", rustsale_demo))]` (`demo` feature or `RUSTSALE_DEMO=1` via `native/build.rs`, off by default); Phase 2 tests seed SQLite directly via `rustsale-rul-worker` test mode. |
| 180 | `Demo.shotsOnly` | Demo / Test | keep native (test/demo-only harness) | Compiled only under `#[cfg(any(feature = "demo", rustsale_demo))]` (`demo` feature or `RUSTSALE_DEMO=1` via `native/build.rs`, off by default); Phase 2 tests seed SQLite directly via `rustsale-rul-worker` test mode. |
| 181 | `Demo.tempDir` | Demo / Test | keep native (test/demo-only harness) | Compiled only under `#[cfg(any(feature = "demo", rustsale_demo))]` (`demo` feature or `RUSTSALE_DEMO=1` via `native/build.rs`, off by default); Phase 2 tests seed SQLite directly via `rustsale-rul-worker` test mode. |
| 182 | `Demo.prepare` | Demo / Test | keep native (test/demo-only harness) | Compiled only under `#[cfg(any(feature = "demo", rustsale_demo))]` (`demo` feature or `RUSTSALE_DEMO=1` via `native/build.rs`, off by default); Phase 2 tests seed SQLite directly via `rustsale-rul-worker` test mode. |
| 183 | `Demo.seed` | Demo / Test | keep native (test/demo-only harness) | Compiled only under `#[cfg(any(feature = "demo", rustsale_demo))]` (`demo` feature or `RUSTSALE_DEMO=1` via `native/build.rs`, off by default); Phase 2 tests seed SQLite directly via `rustsale-rul-worker` test mode. |
| 184 | `Demo.seedZaloAccount` | Demo / Test | keep native (test/demo-only harness) | Compiled only under `#[cfg(any(feature = "demo", rustsale_demo))]` (`demo` feature or `RUSTSALE_DEMO=1` via `native/build.rs`, off by default); Phase 2 tests seed SQLite directly via `rustsale-rul-worker` test mode. |

### Table 2B — Exported-but-Unused `native/` Functions (26 functions)

> **Status (RS-V4 #165, PR-A):** All 26 functions below have been removed from `native/`.

| # | Native Function | Functional Group | Rul Core Status | Phase 2/3 Target & Notes |
| ---: | --- | --- | --- | --- |
| 1 | `Ai.classifyIntent` | AI | available: `rul_ai_classify_intent` | Heuristic classifier implemented in `rul-core/src/ai_rules.rls` (#134, unused in `app/`); optional remote LLM fallback is external HTTP I/O. |
| 2 | `Ai.smartReplySuggestions` | AI | keep native (external I/O: AI LLM HTTP provider) | Calls external LLM API (configured remote/local LLM provider); reply policy gate already exists as `rul_ai_policy_decide` in `rul-core/src/ai_rules.rls` (unused in `app/`). |
| 3 | `Ai.pendingProposals` | AI | missing | SQLite AI proposal / CRM evidence query; move to `rustsale-rul-worker` (`ai.*` ops). |
| 4 | `Leads.byCategoryPage` | CRM / Leads | missing | SQLite CRM query/CRUD; reserved under `rustsale_crm_exec` (`crm_contacts_*` golden fixtures exist; #133 part A / #157 `leads.page`). |
| 5 | `Leads.activitiesPage` | CRM / Leads | missing | SQLite CRM query/CRUD; reserved under `rustsale_crm_exec` (`crm_contacts_*` golden fixtures exist; #133 part A / #157 `leads.page`). |
| 6 | `Desktop.setActiveConversationFocus` | Settings & Desktop | keep native (OS desktop notifications / focus) | Replace with NSH built-in desktop notification & window focus APIs in Phase 2. |
| 7 | `ImportLeads.downloadTemplate` | CRM / Leads | keep native (external I/O: OS file/save dialog & filesystem) | Replace OS file picker / save dialog with NSH dialog/fs APIs; template generation can run in worker or TSX. |
| 8 | `Facebook.syncConversations` | Facebook | keep native (external I/O: Facebook Graph API) | Performs live HTTPS calls to Meta Graph API; Phase 2 target is Rul `http_client.rls` + `tls.rls` worker or FB sidecar. |
| 9 | `Facebook.ingestWebhookEvents` | Facebook | missing | SQLite webhook event ingest (unused in `app/`); pure message normalization already exists as `rustsale_conv_normalize` (`channel: "messenger"`). |
| 10 | `Conversations.runtimeStatus` | Conversations | keep native (external I/O: live channel runtime status) | Queries live Zalo/FB/WhatsApp connection states (unused in `app/`); worker/sidecar health check in Phase 2. |
| 11 | `ConversationActions.deleteConversations` | Conversations | missing | SQLite conversation ledger / identity link / quick templates / pins / delta log; move to `rustsale-rul-worker`. |
| 12 | `ConversationActions.forwardOperation` | Conversations | missing | SQLite conversation ledger / identity link / quick templates / pins / delta log; move to `rustsale-rul-worker`. |
| 13 | `ConversationActions.mentionCandidates` | Conversations | missing | SQLite conversation ledger / identity link / quick templates / pins / delta log; move to `rustsale-rul-worker`. |
| 14 | `ConversationActions.resumeDeltas` | Conversations | missing | SQLite conversation ledger / identity link / quick templates / pins / delta log; move to `rustsale-rul-worker`. |
| 15 | `ConversationActions.highWaterMark` | Conversations | missing | SQLite conversation ledger / identity link / quick templates / pins / delta log; move to `rustsale-rul-worker`. |
| 16 | `ConversationNetwork.restartAccount` | Zalo | keep native (external I/O: Zalo) | Live Zalo protocol / runtime call (`zca-rs`); Phase 2 target is Rul Zalo engine or Zalo sidecar. |
| 17 | `ConversationNetwork.stageAttachmentPaths` | Media / Attachments | keep native (external I/O: media spool / download / image encoding) | Reads/writes/downloads attachment files and encodes image data URLs; moves to media sidecar or NSH fs. |
| 18 | `ConversationNetwork.stageClipboardImage` | Media / Attachments | keep native (external I/O: media spool / download / image encoding) | Reads/writes/downloads attachment files and encodes image data URLs; moves to media sidecar or NSH fs. |
| 19 | `ConversationNetwork.retryForwardTarget` | Conversations | missing | SQLite conversation / outbox / group-member CRM operation (`on_blocking`); move to `rustsale-rul-worker`. |
| 20 | `ConversationNetwork.syncWhatsappConversations` | WhatsApp | keep native (external I/O: WhatsApp E2EE) | Closed-protocol `whatsapp-rust` (Signal/Noise E2EE); moves to WhatsApp sidecar binary in Phase 3. |
| 21 | `ConversationNetwork.pickAttachmentPaths` | Media / Attachments | keep native (external I/O: OS file dialog/opener & media spool) | Uses OS native file dialogs / shell opener + attachment spool; migrate dialogs to NSH APIs and spool/download to worker/sidecar. |
| 22 | `Templates.template` | Templates & SMTP | missing | SQLite email/multi-channel template, folder, or SMTP account CRUD; reserved under `rustsale_crm_exec` (`crm_ops_03`, `crm_ops_06` golden fixtures exist). |
| 23 | `RulCore.ping` | Host / Core / Util | available: `rustsale_core_ping` | Implemented in `rul-core/src/rustsale_core.rls` (unused in `app/`; NDJSON `ping` in #157 spike). |
| 24 | `RulCore.selfTest` | Host / Core / Util | available: `rustsale_core_abi_version` / `rustsale_core_ping` / `rustsale_core_buf_echo` | Implemented in `rul-core/src/rustsale_core.rls` + test-only `rustsale_probe.rls` (unused in `app/`). |
| 25 | `Util.greet` | Host / Core / Util | keep native (legacy v2 sample) | Unused in `app/`; drop in Phase 2. |
| 26 | `Util.saveImage` | Media / Attachments | keep native (external I/O: media HTTP/base64 + OS save dialog) | Unused in `app/`; drop or replace with NSH save dialog. |

## 4. Summary Totals

### Totals by Rul Core Status

| Rul Core Status | Active in `app/` | Unused in `app/` | All Exported (`native/`) |
| --- | ---: | ---: | ---: |
| **Available in `rul-core/` (`available: <op>`)** | 2 | 3 | 5 |
| **Missing in `rul-core/` (`missing` — port to `rustsale-rul-worker`)** | 125 | 11 | 136 |
| **Keep native (`keep native` — external I/O, OS/NSH, sidecar, or test-only)** | 57 | 12 | 69 |
| **Total** | **184** | **26** | **210** |

### Breakdown by Functional Group (Active in `app/` / All Exported)

| Functional Group | Available (Active / All) | Missing (Active / All) | Keep Native (Active / All) | Total (Active / All) |
| --- | ---: | ---: | ---: | ---: |
| CRM / Leads | 0 / 0 | 25 / 27 | 4 / 5 | **29 / 32** |
| Conversations | 2 / 2 | 25 / 31 | 2 / 3 | **29 / 36** |
| Campaigns | 0 / 0 | 21 / 21 | 3 / 3 | **24 / 24** |
| Templates & SMTP | 0 / 0 | 15 / 16 | 1 / 1 | **16 / 17** |
| Facebook | 0 / 0 | 12 / 13 | 2 / 3 | **14 / 16** |
| Google Maps Scraper | 0 / 0 | 12 / 12 | 9 / 9 | **21 / 21** |
| Media / Attachments | 0 / 0 | 0 / 0 | 9 / 13 | **9 / 13** |
| Settings & Desktop | 0 / 0 | 9 / 9 | 3 / 4 | **12 / 13** |
| Host / Core / Util | 0 / 2 | 0 / 0 | 7 / 8 | **7 / 10** |
| AI | 0 / 1 | 4 / 5 | 0 / 1 | **4 / 7** |
| Zalo | 0 / 0 | 1 / 1 | 8 / 9 | **9 / 10** |
| WhatsApp | 0 / 0 | 1 / 1 | 3 / 4 | **4 / 5** |
| Demo / Test | 0 / 0 | 0 / 0 | 6 / 6 | **6 / 6** |
| **Total** | **2 / 5** | **125 / 136** | **57 / 69** | **184 / 210** |
