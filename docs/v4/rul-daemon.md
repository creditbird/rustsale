# `rustsale-daemon` — Headless Pure-Rul Local API & MCP Daemon (RS-V4 #345)

`rustsale-daemon` is a standalone, **100% pure-Rul** (`.rls`) headless Linux daemon that supervises `rustsale-rul-worker` and `rustsale-engine` over NDJSON pipes (`0` GTK4/X11, `0` new Rust code, `0` Cargo dependencies) and exposes:

- **`GET /healthz`** — unauthenticated liveness check (`200 OK` when both children are healthy, `503 Service Unavailable` otherwise).
- **`POST /v1/rpc`** — authenticated JSON RPC surface implementing all 10 `daemon.*` composite operations plus strict scope-checked forwarding to `worker` (`rustsale-rul-worker`) and `engine` (`rustsale-engine`).
- **`POST /mcp`** — in-process Streamable HTTP MCP server implementing protocol `2025-06-18` (with backward compatibility for `2025-03-26` and `2024-11-05`), `Origin` validation, Bearer SHA-256 scope enforcement, and all 10 front-line MCP tools.

## Architecture & Pure-Rul Module Layout

All source code lives directly in `rul-core/daemon/*.rls` and links with Rul stdlib `io.rls` + `json_tape.rls` (total 30 regions, well under Rul's 64-region ceiling, compiling to a ~170 KB native ELF64 binary linked only against `libc.so.6`, `libsqlite3.so.0`, and `libm.so.6`):

| Module | Role |
|---|---|
| `rul-core/daemon/daemon_sha256.rls` | Pure-Rul SHA-256, lowercase hex encoding, and constant-time 64-hex comparison (`dsha::*`). |
| `rul-core/daemon/daemon_media.rls` | Pure-Rul Base64 encoder, JPEG/PNG/WebP magic + 24 MP dimension parser, `RUSTSALE_ALLOWED_IMAGE_DIRS` + `realpath` + `O_NOFOLLOW` containment, `0600` spool copy (`<= 10 MiB`), and `O_NOFOLLOW` attachment reader (`<= 8 MiB`) (`dmed::*`). |
| `rul-core/daemon/daemon_auth.rls` | Bearer SHA-256 auth (`local-api-clients.json` with `SysStat` mtime/size hot-reload + `RUSTSALE_LOCAL_API_TOKEN` `legacy-env` fallback), 5-scope bitmask (`inbox`, `timeline`, `read`, `crm_write`, `send`), sliding-window text/image rate limiter (`429` + `Retry-After`), and `O_NOFOLLOW` `0600` `audit.jsonl` writer (`dauth::*`). |
| `rul-core/daemon/daemon_children.rls` | POSIX pipe/fork/exec/waitpid/poll supervisor for `rustsale-rul-worker` (auto-restart + `db.open` on `rustsale.db` and lazy `administrative-catalog/catalog.db`) and `rustsale-engine` (NDJSON request/reply + 256-slot async event ring buffer with monotonic `seq`), plus read-only SQLite `channel_account_id` lookup (`dch::*`). |
| `rul-core/daemon/daemon_ops.rls` | `POST /v1/rpc` dispatcher (10 `daemon.*` ops + allowlisted `worker`/`engine` forwarding) and in-process `POST /mcp` (`2025-06-18`, 10 tools, `Origin` validator) (`dops::*`). |
| `rul-core/daemon/daemon_main.rls` | CLI/env parsing, `--data-dir` guard + `chmod 0700`, `/proc/self/exe` sibling binary discovery (fallback `/opt/rustsale-v4/...`), and loopback HTTP server `127.0.0.1:<port>` (`daemon::main`). |

## Build

```bash
scripts/v4/build-rul-daemon.sh /tmp/rsv4-out
```

By default, output is written outside the repo to `~/.cache/rustsale-v4/p3/rustsale-daemon`. The script refuses any output path inside the repository, runs `rul check --module` on all 6 modules independently, links them with Rul stdlib, and AOT-compiles the binary.

## CLI & Environment Variables

```bash
rustsale-daemon \
  --data-dir /var/lib/rustsale \
  [--secret-store file|env] \
  [--secrets-dir /var/lib/rustsale/secrets] \
  [--port 8787] \
  [--worker-bin /opt/rustsale-v4/rustsale-rul-worker] \
  [--engine-bin /opt/rustsale-v4/rustsale-engine]
```

| Flag | Environment fallback | Default |
|---|---|---|
| `--data-dir <abs>` | `RUSTSALE_DATA_DIR` | *(required)* |
| `--secret-store <mode>` | `RUSTSALE_SECRET_STORE` | *(passed through if set)* |
| `--secrets-dir <abs>` | `RUSTSALE_SECRETS_DIR` | *(passed through if set)* |
| `--port <u16>` | `RUSTSALE_LOCAL_API_PORT` | `8787` (`0` = OS ephemeral port) |
| `--worker-bin <abs>` | `RUSTSALE_WORKER_BIN` | sibling `rustsale-rul-worker`, then `/opt/rustsale-v4/rustsale-rul-worker` |
| `--engine-bin <abs>` | `RUSTSALE_ENGINE_BIN` | sibling `rustsale-engine`, then `/opt/rustsale-v4/rustsale-engine` |
| — | `RUSTSALE_LOCAL_API_CLIENTS_FILE` | `<data_dir>/local-api-clients.json` |
| — | `RUSTSALE_LOCAL_API_TOKEN` | *(legacy single-token fallback, all 5 scopes)* |
| — | `RUSTSALE_ALLOWED_IMAGE_DIRS` | `<data_dir>/allowed-images:/tmp/rustsale-allowed-images` |
| — | `RUSTSALE_RATE_LIMIT_SEND_PER_MIN` | `20` |
| — | `RUSTSALE_RATE_LIMIT_IMAGE_PER_MIN` | `30` |

### Data Directory Safety

- Rejects missing, relative, `..`-containing, or legacy `com.rustsale.crm` paths (allows `com.rustsale.crm.v4`).
- Creates `<data_dir>` if absent and enforces mode `0700`.

## Security, Auth, Rate Limiting & Audit

1. **Loopback & Origin:** Binds exclusively to `127.0.0.1:<port>`. On `POST /mcp`, any request carrying an `Origin` header whose host is not `localhost`, `127.0.0.1`, or `[::1]` is rejected with `403 Forbidden`.
2. **Bearer SHA-256 + 5 Scopes:**
   - Clients are loaded from `local-api-clients.json` (`[{"name","sha256","scopes":[...],"disabled":false}]`) and hot-reloaded automatically when file `mtime` or `size` changes (`SysStat`).
   - Disabled clients (`"disabled": true`) are skipped.
   - Tokens are hashed with pure-Rul SHA-256 and compared in constant time (`ct_eq_hex64`).
   - Scopes: `inbox`, `timeline`, `read`, `crm_write`, `send`. Missing/invalid token returns `401 Unauthorized`; insufficient scope returns `403 Forbidden` with `required_scope`.
   - Direct `worker` calls to `db.open`, `db.close`, or any op not in the contract allowlist are denied with `403 UNSUPPORTED_OP`.
3. **Rate Limiting:** Sliding 60-second window for `send` operations (`RUSTSALE_RATE_LIMIT_SEND_PER_MIN` for text, `RUSTSALE_RATE_LIMIT_IMAGE_PER_MIN` for images). Exceeding the limit returns `429 Too Many Requests` with `Retry-After` header and `retry_after_sec` body field.
4. **Audit Log:** Every `mark_read`, `crm_write`, `send`, and denied/rate-limited (`401`/`403`/`429`) request appends a JSON line to `<data_dir>/audit.jsonl` opened with `O_WRONLY | O_CREAT | O_APPEND | O_NOFOLLOW` and mode `0600`. Raw bearer tokens and secrets are never written.

## Operations

### `target: "daemon"` (10 composite ops)

1. `daemon.status` (`inbox` or `read`) — worker/engine liveness, `data_dir`, `uptime_sec`, connected Zalo/WhatsApp/Facebook account counts.
2. `daemon.events` (`inbox` or `read`) — drains async engine events from the 256-slot ring buffer with `since_seq`, optional `prefix` filter, and `limit`.
3. `daemon.inboxUnread` (`inbox`) — calls `conversations.inboxTop` and filters to `unreadCount > 0`.
4. `daemon.readTimeline` (`timeline`) — calls `conversations.timeline` for `{id, limit?, before?}`.
5. `daemon.markRead` (`read`, audited) — calls `conversations.markRead`.
6. `daemon.sendMessage` (`send`, rate-limited, audited) — resolves `channelAccountId` from SQLite if omitted, then calls `conversationActions.sendMessage`.
7. `daemon.sendImage` (`send`, per-image rate-limited, audited) — validates `1..=20` paths against `RUSTSALE_ALLOWED_IMAGE_DIRS` + `realpath` + `O_NOFOLLOW` + regular file `<= 10 MiB` + JPEG/PNG/WebP magic + `<= 24 MP` (`413 IMAGE_TOO_LARGE`), copies to `<data_dir>/attachment-spool/` (`0600`), stages via `conversationNetwork.stageAttachmentPaths`, sends optional caption + `conversationActions.sendBatch`, and calls `conversationNetwork.discardStagedAttachment` if `sendBatch` fails.
8. `daemon.readAttachment` (`timeline`) — calls `conversationNetwork.downloadAttachment`, reads `localPath` with `O_RDONLY | O_NOFOLLOW` (`<= 8 MiB`), and returns pure-Rul Base64 + `mime_type` + `byte_length`.
9. `daemon.leadUpsert` (`crm_write`, audited) — updates via `leadsMore.update` when `id` is supplied or an existing lead matches exact `phone` via `leads.page`; otherwise creates via `leads.add`, and optionally attaches `category_id` via `categories.addLeads`.
10. `daemon.dealUpsert` (`crm_write`, audited) — updates stage via `deals.updateStage` when `id` is supplied, otherwise creates via `deals.create`.

### `POST /mcp` (MCP `2025-06-18`, 10 tools)

Served directly on the daemon port (`8787`) and also compatible with the standalone `rustsale-mcp` stdio/HTTP proxy (#346):
`inbox_unread`, `read_timeline`, `read_attachment` (returns standard MCP `{"type":"image","data":"<base64>","mimeType":"<mime>"}` block), `mark_read`, `send_message`, `send_image`, `leads_search`, `lead_upsert`, `deal_upsert`, `ai_proposals`.

## E2E Verification

```bash
bun test rul-core/daemon/tests/daemon.e2e.test.ts
```

The E2E suite compiles `rustsale-daemon` to `/tmp/rsv4-p3-daemon-*`, launches it on an ephemeral loopback port (`--port 0`) against real `rustsale-rul-worker` and `rustsale-engine` binaries, and verifies CLI guards, `/healthz`, SHA-256 hot-reload auth + 5 scopes, rate-limit `429`, `audit.jsonl` (`0600`, zero token leak), all `daemon.*` / `worker` / `engine` ops, `sendImage` containment (`symlink`, `..`, outside allowlist, bad magic, `>24MP` `413`), `readAttachment` Base64 round-trip, `POST /mcp` (`Origin` guard + 10 tools), child auto-restart, and external `rustsale-mcp` stdio integration.
