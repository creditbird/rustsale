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

A `-104` (`unsupported op`) or any non-success error leaves only that group on the native core and records a note. This PR can merge independently of the W5 Rul worker ops and before the worker binary is rebuilt.

## 1 MB-safe paging (`Ai.proposals`)

`Ai.proposals` reads pages of 40 rows via `pagedWorker.ts` (`readAllPages`). Proposal bodies allow up to 8,000 characters, so a `-102` / `REPLY_TOO_LARGE` page is halved down to 1 row; `limit: 0` and a bare `offset` are never sent; lists over 250 pages throw instead of truncating.

## Worker op contract (for the Rul side)

Every op takes the open handle `h` plus the members below. Records keep the core's snake_case field names.

| Op | Lane (`READ_OPS`) | Request (besides `h`) | Reply (`ok`) | Handler answer |
| --- | --- | --- | --- | --- |
| `settings.currency` | `read` | — | `{ base_currency, exchange_rate }` | pass through |
| `settings.updateCurrency` | `write` | `base_currency`, `exchange_rate` | `{ base_currency, exchange_rate }` | pass through |
| `settings.notifications` | `read` | — | `{ enabled, sound_enabled, privacy_mode, mute_groups }` | pass through |
| `settings.updateNotifications` | `write` | `enabled`, `sound_enabled`, `privacy_mode`, `mute_groups` | `true` | `null` |
| `settings.tray` | `read` | — | `{ close_to_tray, dnd_enabled }` | pass through |
| `settings.setCloseToTray` | `write` | `enabled` | `true` | `null` |
| `settings.setDoNotDisturb` | `write` | `enabled` | `true` | `null` |
| `settings.language` | `read` | — | `{ language }` (or `"vi"\|"en"`) | `{ language }` |
| `settings.setLanguage` | `write` | `language` | `{ language }` (or `"vi"\|"en"`) | `{ language }` |
| `ai.proposals` | `read` | `status?`, `limit?`, `offset?` | `[AiActionProposal]` (newest first) | joined array |
| `ai.editProposal` | `write` | `proposal_id`, `content` | `true` | `null` |
| `ai.reviewProposal` | `write` | `proposal_id`, `status`, `reviewer` | `true` | `null` |
| `ai.leadEvidenceContext` | `read` | `lead_id` | `LeadEvidenceContext` | pass through |

## Error mapping

`asCoreError` in `workerWire.ts` now maps `APP_ERROR` messages containing `already` / `conflict` / `duplicate` (when not `not found` or `invalid` / `required` / `unsupported` / `must not be empty`) to `CoreError("conflict", ...)` to match `native/src/error.rs` for AI proposal state transitions (`AI proposal N is already APPROVED; ...`).
