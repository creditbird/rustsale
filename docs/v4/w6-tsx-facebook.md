# W6-tsx (slice): Facebook hub data over the worker

Refs #180 (W6, Role: Toro + Ishar). The `facebook.*` ops are the Rul side (W6-rul, Toro) and do **not** exist in `rustsale-rul-worker` yet; this PR is the TSX routing plus the capability probe, so it can merge before the ops.

## What moves

12 `Facebook` commands now go through `coreBridge` (`routed("Facebook", ...)`) and, when the worker has the ops, to `facebook.*`:

| Group | Commands |
| --- | --- |
| Accounts | `accounts`, `deleteAccount` |
| Posts | `schedulePost`, `publishPostNow`, `scheduledPosts`, `cancelScheduledPost` |
| Comment automations | `createCommentAutomation`, `commentAutomations`, `updateCommentAutomation`, `deleteCommentAutomation` |
| Logs and health | `commentLogs`, `pageHealth` |

`FacebookHubScreen` and `SettingsScreen` import `Facebook` from `../stores/coreBridge` instead of `rustsale/native`.

## Stays native

`FACEBOOK_NATIVE_FALLBACK` lists them; none is ever wired.

- `Facebook.saveAccount`, `Facebook.discoverPages`: network; they become engine ops in #232 / #288 (`docs/v4/net1-move-to-engine.md`). `netDefaults.ts` and `SettingsScreen` keep calling them as today.
- `Facebook.syncConversations` (engine) and `Facebook.ingestWebhookEvents` (unused, dropped by PR-A).

## Probe

`workerWire.ts` probes `facebook.accounts` with `{limit: 1}` (a read, changes nothing). `-104` (unsupported op) leaves the whole group on the native core and adds the note "Facebook left on the native core". Any other error (locked database, missing table) also leaves it native. So this PR can merge before or after W6-rul and before the worker binary is rebuilt.

## Op contract the TSX expects (for W6-rul to match, or to tell us to change)

All members snake_case; the screens already build snake_case records (`stores/facebookHub.ts`). Every op takes the logical handle `h` that `dbWorker` adds.

| Op | Args | Reply (as v3) |
| --- | --- | --- |
| `facebook.accounts` | `limit`, `offset` | rows |
| `facebook.deleteAccount` | `page_id` | any (TSX answers `null`) |
| `facebook.schedulePost` | `draft_group_id?`, `channel_account_id`, `page_id`, `post_type`, `message`, `link_url?`, `media_paths`, `scheduled_publish_time?` | new post id |
| `facebook.publishPostNow` | `id` | bool: changed |
| `facebook.scheduledPosts` | `page_id?`, `limit`, `offset` | rows, newest first; the v3 cap of 100 rows holds across pages |
| `facebook.cancelScheduledPost` | `id` | bool: existed |
| `facebook.createCommentAutomation` | `channel_account_id`, `page_id`, `rule_name`, `post_ids`, `keywords`, `match_mode`, `auto_like`, `public_reply_template?`, `private_reply_template?`, `is_enabled` | new rule id |
| `facebook.commentAutomations` | `page_id?`, `limit`, `offset` | rows |
| `facebook.updateCommentAutomation` | `id` + the rule members above (never `page_id` / `channel_account_id`) | any |
| `facebook.deleteCommentAutomation` | `id` | bool: existed |
| `facebook.commentLogs` | `page_id?`, `limit`, `offset` | rows, newest first |
| `facebook.pageHealth` | `page_id` | health object |

`null` and `undefined` members are not sent. A page filter of `null` or `""` means all Pages.

## Paging

The three lists read pages of 40 rows (`pagedWorker.ts`); a `-102` / `REPLY_TOO_LARGE` page is halved down to 1 row; a list still not finished after 250 pages throws. `commentLogs(pageId, limit)` reads pages until `limit` rows (never more); with no limit it reads the core's default, which the op must keep across pages.

## Not done in this slice

- `RUL_PARITY` and the native exports stay: the "Done when" points (a)-(c) of the wave belong to W6-rul.
- `UiFacebookHub.test.tsx` is unchanged: it stubs the native exports, which are still the legacy path of `routed()`.
