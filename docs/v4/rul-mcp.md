# `rsale-mcp` — Thin 18-Tool Pure-Rul MCP Server

`rsale-mcp` is RSale's standalone **100% pure-Rul Compact `.rul`** MCP server (Model Context Protocol `2025-06-18`, backward-compatible with `2025-03-26` and `2024-11-05`). It compiles to a single ~135 KiB native binary linked only against `libc.so.6` (`0` Rust, `0` GUI libraries, `24/64` regions, no `bunx mcp-remote` proxy required).

- **Binary & compat symlink:** `/opt/rsale/rsale-mcp` -> `/usr/bin/rsale-mcp` (legacy compat symlink `/usr/bin/rustsale-mcp` -> `rsale-mcp`).
- **CLI-First + Thin MCP Architecture:** `rsale-mcp` intentionally keeps `tools/list` lean (~7.2 KiB, ~1,800 cl100k tokens) with the **18 front-line tools** that benefit from structured image blocks, interactive chat flows, and webhook self-service. For full 26-group CRM/campaign/settings/import/backup operations, pair it with [`rsale-cli`](rul-cli.md) and [`skills/rsale-cli/SKILL.md`](../../skills/rsale-cli/SKILL.md).

---

## 1. Pure-Rul Module Layout (`rul-core/mcp/*.rul`)

| Module | Capabilities | Role |
|---|---|---|
| `rul-core/mcp/mcp_http_client.rul` | `NET\|DIVERGE` | Loopback HTTP/1.1 client to `rsale-daemon` `POST /v1/rpc` (supports `Content-Length` and `Transfer-Encoding: chunked` up to 16 MiB for `read_attachment`). |
| `rul-core/mcp/mcp_handler.rul` | `NET\|DIVERGE` | Transport-agnostic JSON-RPC 2.0 MCP handler (`mcp_handler::init`, `check_origin`, `handle_jsonrpc`), server info `{"name":"rsale-mcp","version":"0.1.0"}`. |
| `rul-core/mcp/mcp_main.rul` | `STDIO\|FS_READ\|NET\|DIVERGE\|FFI` | Entry point `mcp::main`: parses CLI flags and `RSALE_*` env (fallback `RUSTSALE_*`), loads token file, ignores `SIGPIPE`, runs `--stdio` or Streamable HTTP `--http`. |

### Build & Tests

```bash
# Build outside the repo (default: ~/.cache/rsale/p3/rsale-mcp + compat symlink rustsale-mcp)
scripts/v4/build-rul-mcp.sh [OUT_DIR]

# Cross-compile example
RUL_TARGET=aarch64-macos scripts/v4/build-rul-mcp.sh /tmp/rsale-mcp-mac

# Run E2E tests (isolated temp dir, never touches production DB or port 8787)
bun test rul-core/mcp/tests/mcp.e2e.test.ts
```

Every `.rul` module is verified independently with `rul check --module` before linking with `stdlib/{io,json_tape,http_client}.rul`.

---

## 2. Two Transports in One Binary

### Environment Variables (`RSALE_*` preferred, legacy `RUSTSALE_*` fallback)

| Flag | Preferred Env | Legacy Env Fallback | Default |
|---|---|---|---|
| `--api-url <url>` | `RSALE_URL` | `RUSTSALE_API_URL` | `http://127.0.0.1:8787` |
| `--token-file <path>` | `RSALE_TOKEN_FILE` | `RUSTSALE_TOKEN_FILE` | — |
| *(env token)* | `RSALE_TOKEN` | `RUSTSALE_LOCAL_API_TOKEN` | — |
| `--port <N>` (`--http`) | `RSALE_MCP_PORT` | `RUSTSALE_MCP_PORT` | `8788` |

### Mode 1 — `stdio` (Default or `--stdio`)

Reads newline-delimited JSON-RPC 2.0 on `stdin` and writes responses on `stdout` (notifications emit nothing on `stdout`; diagnostics go to `stderr`).

```bash
rsale-mcp --stdio \
  --api-url http://127.0.0.1:8787 \
  --token-file /path/to/client.token
```

Token precedence: `--token-file` -> `RSALE_TOKEN_FILE` -> `RUSTSALE_TOKEN_FILE` -> `RSALE_TOKEN` -> `RUSTSALE_LOCAL_API_TOKEN`.

### Mode 2 — Streamable HTTP `POST /mcp` (`--http`)

```bash
rsale-mcp --http --listen 127.0.0.1 --port 8788 --api-url http://127.0.0.1:8787
```

- Supports `--port 0` (ephemeral port, prints `rsale-mcp listening on http://<listen>:<port>/mcp` to `stderr`).
- `GET /healthz` returns `200 OK` (`{"ok":true,"status":"healthy","mode":"mcp-http","version":"0.1.0"}`).
- `POST /mcp`:
  - **Strict `Origin` guard:** if an `Origin` header is present, its host must be exactly `localhost`, `127.0.0.1`, or `[::1]` (optional `:port`). Any foreign or malformed `Origin` gets `403 Forbidden`.
  - **Bearer forwarding:** requires `Authorization: Bearer <token>` (`401 Unauthorized` if missing) and forwards it unchanged to `rsale-daemon` `POST /v1/rpc` (preserving scope checks, rate limits `429 Retry-After`, and `audit.jsonl`).
  - Notifications (no `id`) return `202 Accepted` with an empty body. Unknown paths return `404`; non-POST on `/mcp` returns `405`.

---

## 3. The 18 Front-Line Tools (`tools/list` & `tools/call`)

| # | Tool | Scope | `POST /v1/rpc` Mapping | Input Constraints & Behavior |
|---|---|---|---|---|
| 1 | `inbox_unread` | `inbox` | `daemon` / `daemon.inboxUnread` | `{limit?: 1..200, account_id?: int >= 1, channel?: "zalo"\|"whatsapp"\|"telegram"\|"email"\|"messenger"}` — filters by `channel`/`account_id` **before** applying `limit`; every returned item includes `account_id` and `account_label` (`COALESCE(NULLIF(label,''), NULLIF(display_name,''), provider_account_key)`). Invalid `account_id`/`channel`/`limit` returns `INVALID_ARGUMENT` (`isError: true`). |
| 2 | `read_timeline` | `timeline` | `daemon` / `daemon.readTimeline` | `{id: int, limit?: 1..200, before?: {occurredAt: string, messageId: int}}` — pass the previous page's `nextCursor` object unchanged to fetch older messages (CLI `--before` accepts the same JSON object). |
| 3 | `read_attachment` | `timeline` | `daemon` / `daemon.readAttachment` | `{attachment_id: int}` — returns standard MCP image block `{"content":[{"type":"image","data":"<base64>","mimeType":"<mime>"}],"isError":false}` (up to 16 MiB base64). |
| 4 | `mark_read` | `read` | `daemon` / `daemon.markRead` | `{id: int}` |
| 5 | `send_message` | `send` | `daemon` / `daemon.sendMessage` | `{id: int, text: string (1..4000), replyTo?: int}` |
| 6 | `send_image` | `send` | `daemon` / `daemon.sendImage` | `{id: int, paths: string[1..20], caption?: string (<=4000)}` — validates `1..=20` absolute paths without `..` or NUL before calling daemon; daemon enforces `RSALE_ALLOWED_IMAGE_DIRS`, `O_NOFOLLOW`, `<= 10 MiB`, and `<= 24 MP`. |
| 7 | `leads_search` | `read` | `worker` / `leads.page` | `{query?, status?, owner?, limit?: 1..200, cursor?}` |
| 8 | `lead_upsert` | `crm_write` | `daemon` / `daemon.leadUpsert` | `{id?: int, name: string, company?, phone?, email?, address?, status?, value?, currency?, about?, category_id?: int}` |
| 9 | `deal_upsert` | `crm_write` | `daemon` / `daemon.dealUpsert` | `{id?: int, lead_id: int, title: string, value?: number, stage?, currency?, notes?}` |
| 10 | `ai_proposals` | `read` / `crm_write` / `send` | `worker` / `ai.proposals` (`list`), `ai.editProposal` (`edit`), `ai.reviewProposal` (`reject` / `approve`) | `{action?: "list"\|"approve"\|"reject"\|"edit", proposal_id?: int, status?, edited_text?: string (1..8000), limit?: 1..200}`. `approve` requires `send`; `reject` and `edit` require `crm_write`. |
| 11 | `accounts_list` | readonly | `daemon` / `accounts.list` | `{channel?, status?}` |
| 12 | `inbox_list` | readonly | `daemon` / inbox query (all chats, including those not linked to a lead) | `{limit?: 1..200, channel?, account_id?: int}` |
| 13 | `chat_start` | `send` | `engine` / `conversationNetwork.startDirect` | `{channel, text: string (1..4000), target?` (alias `phone`)`, subject?, cc?, channel_account_id?: int}` |
| 14 | `templates_list` | readonly | `templates.list` | `{}` |
| 15 | `campaigns_list` | readonly | `campaigns.unifiedCampaigns` | `{limit?: 1..200}` |
| 16 | `dashboard_summary` | readonly | `dashboard.summary` | `{since?: string (days, e.g. "30")}` |
| 17 | `send_file` | `send` | `daemon` / `daemon.sendFile` | `{id: int, paths: string[1..10], caption?: string (<=4000), as_document?: bool, channel_account_id?: int}` — sends images (`jpg/png/webp/gif`), video (`mp4/mov/webm/3gp`), audio (`mp3/ogg/m4a/aac/wav`), or documents (`pdf/docx/xlsx/pptx/csv/txt/zip`). Pre-daemon guard rejects relative paths, `..`/`\u002e\u002e`, NUL, `<1`/`>10` paths, and unknown properties. Forwards `channel_account_id` as `channelAccountId` and preserves structured daemon errors (`PATH_NOT_ALLOWED`, `FORBIDDEN_FILE_TYPE`, `UNSUPPORTED_MEDIA_TYPE`, `FILE_TOO_LARGE_FOR_CHANNEL`, `RATE_LIMITED`, `FORBIDDEN`). |
| 18 | `webhooks` | `webhooks` | `daemon` / `webhooks.list`, `webhooks.create`, `webhooks.update`, `webhooks.delete`, `webhooks.test` | `{action: "list"\|"upsert"\|"delete"\|"test", id?: int >= 1, name?: string (1..120), url?: string (1..2048), signing_secret?: string (<=512), clear_signing_secret?: bool, enabled?: bool, channels?: ("zalo"\|"whatsapp"\|"telegram"\|"email"\|"messenger")[], account_ids?: int[], include_groups?: bool, conversation_ids?: int[], sender_external_ids?: string[], project_code?: string (<=64), debounce_ms?: int (0..120000), max_wait_ms?: int (0..180000), channel?: "zalo"\|"whatsapp"\|"telegram"\|"email"\|"messenger"}`. `additionalProperties: false`; `delete`/`test` require `id > 0`; `upsert` with `id > 0` routes to `webhooks.update`, without `id` requires `name` + `url` and routes to `webhooks.create`. |

### Per-Channel File Size Limits (`send_file` / `daemon.sendFile`)

| Channel | Max File Size | Notes |
|---|---|---|
| WhatsApp | `16 MiB` media / `100 MiB` document | Pass `as_document: true` (CLI `--as-document`) for files/videos `> 16 MiB` up to `100 MiB` |
| Telegram | `2000 MiB` | Native file & media ceiling |
| Zalo | `10 MiB` image / `100 MiB` file & video | Images capped at `10 MiB`; documents & videos up to `100 MiB` |
| Email (SMTP) | `24 MiB` MIME | Total MIME attachment ceiling |
| Messenger | `25 MiB` | Platform attachment ceiling |

Daemon directory allowlist: `RSALE_ALLOWED_MEDIA_DIRS` (fallback `RSALE_ALLOWED_IMAGE_DIRS`); rate limit: `RSALE_RATE_LIMIT_MEDIA_PER_MIN`.

`readonly` = works with a token from `rsale-cli agent setup --preset readonly`.

### Multi-Account `inbox_unread` Example

Filter unread conversations for a specific account or channel (both standalone `rsale-mcp` and embedded `rsale-daemon` `POST /mcp` enforce the exact same schema and validation):

```json
{
  "jsonrpc": "2.0",
  "id": 1,
  "method": "tools/call",
  "params": {
    "name": "inbox_unread",
    "arguments": {
      "channel": "zalo",
      "account_id": 2,
      "limit": 20
    }
  }
}
```

Each item in the returned JSON payload includes `account_id` and `account_label` alongside `id`, `title`, `unreadCount`, and `channel` so agents can identify which account received the message and reply using `send_message`/`send_image` with that conversation `id` (which is pinned 1:1 to `channel_account_id`):

```json
{
  "items": [
    {
      "id": 42,
      "title": "Nguyen Van An",
      "channel": "zalo",
      "account_id": 2,
      "account_label": "Sales 01",
      "unreadCount": 3
    }
  ],
  "total": 1
}
```

### Paginating `read_timeline` with `nextCursor`

Fetch the first page (returned oldest-first):

```json
{
  "jsonrpc": "2.0",
  "id": 2,
  "method": "tools/call",
  "params": {
    "name": "read_timeline",
    "arguments": {
      "id": 42,
      "limit": 20
    }
  }
}
```

When older messages exist, the JSON payload includes a `nextCursor` object (`null` on the last page):

```json
{
  "items": [
    {
      "id": 77,
      "occurredAt": "2026-12-26T10:00:00Z",
      "textContent": "Hello"
    }
  ],
  "nextCursor": {
    "occurredAt": "2026-12-26T10:00:00Z",
    "messageId": 77
  },
  "snapshotSequence": 120
}
```

Pass `nextCursor` directly as `before` to fetch the next (older) page:

```json
{
  "jsonrpc": "2.0",
  "id": 3,
  "method": "tools/call",
  "params": {
    "name": "read_timeline",
    "arguments": {
      "id": 42,
      "limit": 20,
      "before": {
        "occurredAt": "2026-12-26T10:00:00Z",
        "messageId": 77
      }
    }
  }
}
```

With `rsale-cli`, pass the same `nextCursor` JSON object to `--before`:

```bash
rsale-cli chat timeline --id 42 --limit 20 \
  --before '{"occurredAt":"2026-12-26T10:00:00Z","messageId":77}'
```

- **Linked region budget (hard cap `<= 64`):** `rsale-mcp` uses **`24/64` regions** (`0` Rust, `0` GUI libs); embedded `rsale-daemon` uses **`52/64` regions** (`+0` new regions for webhooks).

---

## 4. Client Configuration Example (OpenMausBot / Claude Desktop)

```json
{
  "mcpServers": {
    "rsale": {
      "command": "/usr/bin/rsale-mcp",
      "args": [
        "--stdio",
        "--api-url", "http://127.0.0.1:8787",
        "--token-file", "/path/to/client.token"
      ]
    }
  }
}
```

When running against a headless Podman container:

```bash
podman exec -i \
  -e RSALE_URL=http://127.0.0.1:8787 \
  -e RSALE_TOKEN="$TOKEN" \
  rsale-headless rsale-mcp --stdio
```
