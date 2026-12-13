# W5-tsx (slice): Settings and AI approval over the worker

Refs #179 (W5: settings and AI approval, `docs/v4/phase2-tsx-migration-plan.md` §2 W5).

## What moves

13 active W5 commands now go through `coreBridge` (`routed("Settings", ...)` and `routed("Ai", ...)`) and, when their respective worker probes pass, to the `settings.*` and `ai.*` worker ops:

| Group | Commands |
| --- | --- |
| Settings (9) | `currency`, `updateCurrency`, `notifications`, `updateNotifications`, `tray`, `setCloseToTray`, `setDoNotDisturb`, `language`, `setLanguage` |
| AI approval (4) | `proposals`, `editProposal`, `reviewProposal`, `leadEvidenceContext` |

Screens updated to import `Settings` from `../stores/coreBridge` instead of `rustsale/native`: `SettingsScreen.tsx` and `DashboardScreen.tsx`. `stores/aiApproval.ts` already imports `Ai` from `./coreBridge`.

## Stays native

- `Settings.autostart`, `Settings.setAutostart` (`SETTINGS_NATIVE_FALLBACK` — OS autostart entry; `SettingsScreen` already uses `stores/gapShims.ts`).
- `Ai.pendingProposals` (`AI_NATIVE_FALLBACK` — unused, scheduled for PR-A).

## Independent probes (`-104` fallback)

`workerWire.ts` probes the two groups separately with read-only calls:

- **Settings:** `settings.currency` with `{}`.
- **AI approval:** `ai.proposals` with `{ limit: 1 }`.

A `-104` (`unsupported op`) or any non-success error leaves only that group on the native core and records a note. This PR can merge independently of the W5 Rul worker ops (#179, PR #303 `feat/rsv4-179-w5-rul-settings`) and before the worker binary is rebuilt.

**All-or-nothing per group:** `guarded()` translates worker failures into `CoreError` and does **not** fall back to native on `-104` at call time. Each group's single probe therefore assumes all ops in that group ship together in the worker binary (all 9 `settings.*` ops together; all 4 `ai.*` ops together — same assumption as `TEMPLATE_KEYS`).

## 1 MB-safe paging (`Ai.proposals`)

`Ai.proposals` reads pages of 40 rows via `pagedWorker.ts` (`readAllPages`). Proposal bodies allow up to 8,000 characters, so a `-102` / `REPLY_TOO_LARGE` page is halved down to 1 row; `limit: 0` and a bare `offset` are never sent; lists over 250 pages throw instead of truncating.

## Worker op contract (W5-rul, issue #179 / PR #303)

Every op takes the open handle `h` plus the members below. Records keep the core's snake_case field names. Until W5-rul (#179 / PR #303) lands and is built into the worker binary, both probes fail and commands stay native; the integration follow-up on #179 should add a probe/contract test against the real worker ops.

| Op | Lane (`READ_OPS`) | Request (besides `h`) | Reply (`ok`) | Handler answer |
| --- | --- | --- | --- | --- |
| `settings.currency` | `read` | — | `{ base_currency, exchange_rate }` | pass through |
| `settings.updateCurrency` | `write` | `base_currency`, `exchange_rate` | `{ base_currency, exchange_rate }` | pass through |
| `settings.notifications` | `read` | — | `{ enabled, sound_enabled, privacy_mode, mute_groups }` | pass through |
| `settings.updateNotifications` | `write` | `enabled`, `sound_enabled`, `privacy_mode`, `mute_groups` (all 4 booleans required) | `true` | `null` |
| `settings.tray` | `read` | — | `{ close_to_tray, dnd_enabled }` | pass through |
| `settings.setCloseToTray` | `write` | `enabled` | `true` | `null` |
| `settings.setDoNotDisturb` | `write` | `enabled` | `true` | `null` |
| `settings.language` | `read` | — | `{ language }` (or `"vi"\|"en"`) | `{ language }` |
| `settings.setLanguage` | `write` | `language` | `{ language }` (or `"vi"\|"en"`) | `{ language }` |
| `ai.proposals` | `read` | `status?` (absent/blank/`ALL` = all), `limit?`, `offset?` | `[AiActionProposal]` (newest id first) | joined array |
| `ai.editProposal` | `write` | `proposal_id`, `content` | `true` | `null` |
| `ai.reviewProposal` | `write` | `proposal_id`, `status`, `reviewer` | `true` | `null` |
| `ai.leadEvidenceContext` | `read` | `lead_id` | `LeadEvidenceContext` | pass through |

Contract notes:

- **`settings.updateNotifications`:** `settingsWorker.ts` forwards only defined non-null keys via `pick()`. Callers (such as `SettingsScreen`) must supply all four boolean flags; the W5-rul (#179 / PR #303) op requires all four booleans and rejects partial payloads with `-100` rather than silently resetting omitted flags to defaults.
- **`ai.proposals`:** returns rows newest id first (`id DESC`), and treats an absent or blank `status` (as well as `"ALL"`) as returning all proposals.

## Error mapping

`asCoreError` in `workerWire.ts` matches the branch precedence in `native/src/error.rs` for `APP_ERROR` messages: `not_found` → `invalid_request` (`invalid` / `required` / `unsupported` / `must not be empty`) → `unavailable` (`not logged in` / `disconnected` / `unavailable` / `not running`) → `conflict` (`already` / `conflict` / `duplicate`, covering `"duplicate phone"` and AI proposal state transitions like `AI proposal N is already APPROVED; ...`), falling back to `invalid_request`.
