# RSale Local API (`rsale-daemon`)

Loopback-only HTTP control plane exposed by the pure-Rul **`rsale-daemon`** on `127.0.0.1:8787` (`--port` / `RSALE_LOCAL_API_PORT` / `RSALE_PORT`, fallback `RUSTSALE_*`). All authenticated routes require `Authorization: Bearer <token>`.

For full daemon architecture and supervisor flags, see [`docs/v4/rul-daemon.md`](v4/rul-daemon.md). For CLI and MCP clients, see [`docs/v4/rul-cli.md`](v4/rul-cli.md) and [`docs/v4/rul-mcp.md`](v4/rul-mcp.md).

---

## Endpoints

| Method | Path | Auth | Purpose |
|---|---|---|---|
| `GET` | `/healthz` | None | Liveness probe (`200 OK` healthy, `503 Service Unavailable` if supervised worker/engine unhealthy) |
| `POST` | `/v1/rpc` | Bearer + scope | Composite `daemon.*` ops and allowlisted forwarding to pure-Rul workers (`worker`, `engine`, `zalo`, `wa`, `license`, `util`, `scraper`, `media`) |
| `POST` | `/mcp` | Bearer + local `Origin` | In-process Streamable HTTP MCP server (`2025-06-18` / `2025-03-26` / `2024-11-05`, 10 front-line tools) |

## Clients, Tokens & Scopes

- **Clients registry:** `<data-dir>/local-api-clients.json` (override `RSALE_LOCAL_API_CLIENTS_FILE` / `RUSTSALE_LOCAL_API_CLIENTS_FILE`), mode `0600`, entries `[{"name","sha256","scopes":[...],"disabled":false}]`. Only SHA-256 digests are stored; verified in constant time; hot-reloaded on file `mtime`/`size` change with no restart.
- **Data dir safety:** Must be absolute, contain no `..`, and never target legacy `com.rustsale.crm` (desktop default: `~/.local/share/rsale`; container default: `/data`, mode `0700`).
- **Legacy env token:** `RSALE_LOCAL_API_TOKEN` / `RUSTSALE_LOCAL_API_TOKEN` acts as client `legacy-env` with all 5 scopes (prefer per-client tokens in `local-api-clients.json`).
- **Manage tokens with `rsale-cli`** (alias `rsale` in headless containers):
  ```bash
  rsale-cli token create --data-dir /data --name agent --scopes inbox,timeline,read,crm_write,send
  rsale-cli token list   --data-dir /data
  rsale-cli token revoke --data-dir /data --name agent [--purge]
  ```

### Scopes (5)

| Scope | Grants |
|---|---|
| `inbox` | Unread/top inbox reads (`daemon.inboxUnread`, `conversations.inboxTop`, `conversations.inboxPage`), `daemon.status`, `daemon.events` |
| `timeline` | Message timelines (`daemon.readTimeline`, `conversations.timeline`, `conversationActions.*Timeline`) and image attachments (`daemon.readAttachment`, `conversationNetwork.downloadAttachment`) |
| `read` | General CRM/template/campaign/dashboard/settings/Facebook/scraper/license reads, `daemon.markRead`, `conversations.markRead`, `ai.proposals`, `daemon.status`, `daemon.events` |
| `crm_write` | Lead/category/contact/deal/template/SMTP/settings/campaign mutations, `ai.editProposal`, `ai.reviewProposal` (reject), `conversationActions.setConversationMuted`, and **`conversations.markUnread`** (read-only tokens receive `403`) |
| `send` | Outbound messaging (`daemon.sendMessage`, `daemon.sendImage`, `conversationActions.sendMessage`, `conversationNetwork.forwardMessage`, `conversationNetwork.startDirect`), outreach/campaign execution, `ai.reviewProposal` (approve), and channel account/auth mutations |

## `POST /v1/rpc`

Request envelope:

```json
{"target": "daemon | worker | engine | zalo | wa | license | util | scraper | media", "op": "<op-name>", "args": {}}
```

### Composite `daemon.*` Ops

| Op | Scope | Summary |
|---|---|---|
| `daemon.status` | `inbox` or `read` | Worker/sidecar health, `data_dir`, `uptime_sec`, connected Zalo/WhatsApp/Facebook counts |
| `daemon.events` | `inbox` or `read` | Drain async sidecar events from 256-slot ring buffer (`since_seq`, `prefix?`, `limit?`) |
| `daemon.inboxUnread` | `inbox` | Unread conversations sorted newest first (`limit?` 1..200) |
| `daemon.readTimeline` | `timeline` | Conversation messages oldest first (`id`, `limit?`, `before?`) |
| `daemon.markRead` | `read` | Mark conversation read (`id`, audited) |
| `daemon.sendMessage` | `send` | Send text reply (`id`, `text` 1..4000, `replyTo?`, `channelAccountId?`, rate-limited, audited) |
| `daemon.sendImage` | `send` | Validate & send `1..=20` local images (`id`, `paths`, `caption?`, per-image rate-limited, audited) |
| `daemon.readAttachment` | `timeline` | Read one image attachment (`attachment_id`, `<= 8 MiB`, returns `data_base64` + `mime_type`) |
| `daemon.leadUpsert` | `crm_write` | Create or update lead (`id?`, `name`, `phone?`, `email?`, `company?`, `status?`, `category_id?`, audited) |
| `daemon.dealUpsert` | `crm_write` | Create or update deal (`id?`, `lead_id`, `title`, `value?`, `stage?`, `currency?`, `notes?`, audited) |
| `daemon.runCampaignTick` | `send` | Trigger an immediate unified multi-step campaign scheduler tick |

### Allowlisted Direct Ops

Direct ops outside the allowlist — including raw `db.open` / `db.close` — are denied with `403 UNSUPPORTED_OP`. Wave 2 (`RS #457`) added 13 direct ops for full CLI coverage:

- `conversationActions.setConversationMuted` (`crm_write`)
- `conversations.markUnread` (`crm_write`)
- `templates.deleteSmtpServer` (`crm_write`)
- `dashboard.summary` (`read`)
- `settings.language`, `settings.currency`, `settings.notifications`, `settings.tray` (`read`)
- `settings.setLanguage`, `settings.updateCurrency`, `settings.updateNotifications`, `settings.setCloseToTray`, `settings.setDoNotDisturb` (`crm_write`)

## `POST /mcp` (Streamable HTTP, 16 Tools)

Implements MCP `2025-06-18` (`initialize`, `ping`, `tools/list`, `tools/call`; notifications return `202`; non-POST returns `405`). Any request with a non-local `Origin` (host not strictly `localhost`, `127.0.0.1`, or `[::1]`) is rejected with `403 Forbidden`. Server identity: `{"name":"rsale-mcp","version":"0.1.0"}`.

| Tool | Scope | Backing RPC |
|---|---|---|
| `inbox_unread` | `inbox` | `daemon.inboxUnread` |
| `read_timeline` | `timeline` | `daemon.readTimeline` |
| `read_attachment` | `timeline` | `daemon.readAttachment` (returns standard MCP image block, up to 16 MiB base64) |
| `mark_read` | `read` | `daemon.markRead` |
| `send_message` | `send` | `daemon.sendMessage` |
| `send_image` | `send` | `daemon.sendImage` |
| `leads_search` | `read` | `worker` / `leads.page` |
| `lead_upsert` | `crm_write` | `daemon.leadUpsert` |
| `deal_upsert` | `crm_write` | `daemon.dealUpsert` |
| `ai_proposals` | `read` / `crm_write` / `send` | `worker` / `ai.proposals`, `ai.editProposal`, `ai.reviewProposal` |
| `accounts_list` | `readonly` | `daemon` / `accounts.list` |
| `inbox_list` | `readonly` | `daemon` / inbox query (all chats, including those not linked to a lead) |
| `chat_start` | `send` | `engine` / `conversationNetwork.startDirect` |
| `templates_list` | `readonly` | `templates.list` |
| `campaigns_list` | `readonly` | `campaigns.unifiedCampaigns` |
| `dashboard_summary` | `readonly` | `dashboard.summary` |

`readonly` = works with a token from `rsale-cli agent setup --preset readonly`.

For standalone stdio or dedicated HTTP MCP transport, run [`rsale-mcp`](v4/rul-mcp.md).

## Image & Attachment Safety

- **`daemon.sendImage` / `send_image`:**
  - `paths`: `1..=20` absolute paths, no `..`, no NUL (`\0`), no symlinks (`realpath` + `O_NOFOLLOW` + regular-file check).
  - Containment: paths must stay inside `RSALE_ALLOWED_IMAGE_DIRS` / `RUSTSALE_ALLOWED_IMAGE_DIRS` (default `<data-dir>/allowed-images:/tmp/rustsale-allowed-images`).
  - Content verification: JPG, PNG, or WebP magic bytes + header dimension check; max **`10 MiB`** and max **`24 MP`** (`413 IMAGE_TOO_LARGE` when exceeded).
  - Spooling: copied `0600` into `<data-dir>/attachment-spool/`, staged via `rsale-media-worker`, and rolled back via `discardStagedAttachment` if enqueue fails.
- **`daemon.readAttachment` / `read_attachment`:**
  - Downloads/reads image bytes via `O_RDONLY | O_NOFOLLOW`, capped at **`8 MiB`**. Never exposes raw local paths or provider URLs.

## Rate Limits & Audit Log

- **Rate limits (sliding 60-second window per client):**
  - Text sends: `RSALE_RATE_LIMIT_SEND_PER_MIN` / `RUSTSALE_RATE_LIMIT_SEND_PER_MIN` (default `20/min`)
  - Image sends: `RSALE_RATE_LIMIT_IMAGE_PER_MIN` / `RUSTSALE_RATE_LIMIT_IMAGE_PER_MIN` (default `30/min`)
  - Over budget returns `429 Too Many Requests` with `Retry-After` header and `retry_after_sec`.
- **Audit log:** `<data-dir>/audit.jsonl` (`O_WRONLY | O_CREAT | O_APPEND | O_NOFOLLOW`, mode `0600`) records every `mark_read`, `crm_write`, `send`, and denied/rate-limited (`401`/`403`/`429`) request as single-line JSON (`ts_ms`, `client`, `scope`, `op`, `status`, `target`). Raw tokens, passwords, and message bodies are never logged.

## HTTP Status Codes

| Code | Meaning |
|---|---|
| `200` / `202` | OK / MCP notification accepted |
| `400` | Malformed JSON, missing/invalid arguments, or bad request |
| `401` | Missing or invalid Bearer token |
| `403` | Insufficient scope, disallowed op (`UNSUPPORTED_OP`), disallowed image path, or non-local `Origin` |
| `404` | Unknown route or resource |
| `405` | Unsupported HTTP method |
| `413` | Request body too large or image exceeds size / 24 MP limit |
| `429` | Rate limit exceeded (`Retry-After`) |
| `502` / `503` | Supervised worker/provider failure or unhealthy daemon |
