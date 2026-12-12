# W4-tsx-a (slice): Templates over the worker

Refs #177 (W4-tsx-a), #175. Depends on the ops in #264 (`templates.*`, `docs/v4/rul-core-db.md`).

## What moves

15 `Templates` commands now go through `coreBridge` (`routed("Templates", ...)`) and, when the worker has the ops, to `templates.*`:

| Group | Commands |
| --- | --- |
| Templates | `list`, `createTemplate`, `updateTemplate`, `deleteTemplate`, `incrementUsage` |
| Folders | `folders`, `createFolder`, `deleteFolder` |
| Email templates | `emailTemplates`, `createEmailTemplate`, `updateEmailTemplate`, `deleteEmailTemplate` |
| SMTP | `smtpAccounts`, `saveSmtpServer`, `deleteSmtpServer` |

Five screens/components import `Templates` from `../stores/coreBridge` instead of `rustsale/native`: TemplatesScreen, EmailOutreachScreen, CampaignCenterScreen, SettingsScreen, LeadDetail.

## Stays native

- `Templates.testSmtpConnection` (needs a network client in the sidecar).
- `Templates.template` (not ported by #264).

`TEMPLATE_NATIVE_FALLBACK` lists them; they are never wired.

## Probe

`workerWire.ts` probes `templates.folders` with `{limit: 1}` (a read, changes nothing). `-104` (unsupported op) leaves the whole group on the native core and adds the note "Templates left on the native core". So this PR can merge before or after #264 and before the worker binary is rebuilt.

## 1 MB-safe paging

The four lists read pages of 40 rows (`pagedWorker.ts`). A `-102` / `REPLY_TOO_LARGE` page is halved down to 1 row. `limit: 0` and a bare `offset` are never sent (the worker reads both as "all rows"). A list that is still not finished after 250 pages throws instead of coming back truncated.

## Argument mapping

Handlers take the v3 positional arguments and send only the snake_case members that are set (null/undefined dropped). Creates and `saveSmtpServer` answer the id; updates, deletes and `incrementUsage` answer `null`. `smtpAccounts` has no password; a blank password on save keeps the stored one (worker side).

## Follow-up

`pagedWorker.ts` repeats the pager of `quickWorker.ts` (#267). Merge them into one after both land.
