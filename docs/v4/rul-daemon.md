# `rustsale-daemon` — Headless Pure-Rul Local API & MCP Daemon

`rustsale-daemon` is a standalone, **100% pure-Rul `v1.3.1` Compact `.rul`** headless Linux daemon (`37/64` regions, `0` Rust, `0` GTK4/X11) that supervises RSale's pure-Rul worker/channel processes over NDJSON pipes and exposes:

- **`GET /healthz`** — unauthenticated liveness check (`200 OK` when supervised worker and channel sidecar are healthy, `503 Service Unavailable` otherwise).
- **`POST /v1/rpc`** — authenticated JSON RPC surface implementing composite `daemon.*` operations plus scope-checked allowlisted forwarding to supervised workers (`worker`, `engine`/`wa`, `zalo`, `license`, `util`, `scraper`, `media`).
- **`POST /mcp`** — in-process Streamable HTTP MCP server (`2025-06-18`, compatible with `2025-03-26` and `2024-11-05`), `Origin` guard, Bearer SHA-256 scope enforcement, banner `rsale-mcp`, and all 10 front-line tools.
- **Background campaign scheduler tick** — runs every `5s` by default (`RSALE_CAMPAIGN_TICK_MS` / `RUSTSALE_CAMPAIGN_TICK_MS`) and can be triggered on demand via `daemon.runCampaignTick`.

---

## 1. Pure-Rul Module Layout (`rul-core/daemon/*.rul`)

All source files are hand-maintained **Compact `.rul`** (`0` `.rls`), linked with Rul stdlib `io.rul` + `json_tape.rul` and `rul-core/campaigns/campaign_sched.rul`:

| Module | Role |
|---|---|
| `rul-core/campaigns/campaign_sched.rul` | Shared SQLite WAL unified campaign scheduler core (`csched::*`) |
| `rul-core/daemon/daemon_sha256.rul` | Pure-Rul SHA-256, lowercase hex encoding, constant-time 64-hex compare (`dsha::*`) |
| `rul-core/daemon/daemon_media.rul` | Pure-Rul Base64 encoder, JPEG/PNG/WebP magic + 24 MP check, `RSALE_ALLOWED_IMAGE_DIRS` + `realpath` + `O_NOFOLLOW` containment, `0600` spool copy (`<= 10 MiB`), and `O_NOFOLLOW` attachment reader (`<= 8 MiB`) (`dmed::*`) |
| `rul-core/daemon/daemon_auth.rul` | Bearer SHA-256 auth (`local-api-clients.json` `SysStat` hot-reload + `RSALE_LOCAL_API_TOKEN` `legacy-env` fallback), 5-scope bitmask (`inbox`, `timeline`, `read`, `crm_write`, `send`), sliding-window text/image rate limiter (`429 Retry-After`), and `O_NOFOLLOW` `0600` `audit.jsonl` writer (`dauth::*`) |
| `rul-core/daemon/daemon_children.rul` | POSIX pipe/fork/exec/waitpid/poll supervisor for `rustsale-rul-worker` (`rustsale.db` + lazy `administrative-catalog/catalog.db`), `rustsale-wa-worker`, `rustsale-zalo-worker`, `rustsale-license-worker`, `rustsale-util-worker`, `rustsale-scraper-worker`, `rustsale-media-worker`, plus 256-slot async event ring buffer with monotonic `seq` (`dch::*`) |
| `rul-core/daemon/daemon_ops.rul` | `POST /v1/rpc` dispatcher (composite `daemon.*` ops + allowlisted direct ops including 13 Wave 2 ops) and in-process `POST /mcp` (`dops::*`) |
| `rul-core/daemon/daemon_main.rul` | CLI/env parsing (`load_env_to_scr`: checks `RSALE_*` first, falls back to `RUSTSALE_*`), `--data-dir` guard + `chmod 0700`, `/proc/self/exe` sibling discovery (fallback `/opt/rustsale-v4/...`), and loopback HTTP server `127.0.0.1:<port>` (`daemon::main`) |

### Build & E2E Tests

```bash
# Build outside the repo (default: ~/.cache/rustsale-v4/p3/rustsale-daemon)
scripts/v4/build-rul-daemon.sh [OUT_DIR]

# Run full E2E suite on isolated temp dir & ephemeral loopback port
bun test rul-core/daemon/tests/daemon.e2e.test.ts
```

---

## 2. CLI Flags & Environment Precedence

`daemon_main.rul` (`load_env_to_scr`) checks **`RSALE_*` first** and falls back to **`RUSTSALE_*`** for every configuration variable:

```bash
rustsale-daemon \
  --data-dir /var/lib/rsale \
  [--secret-store file|env] \
  [--secrets-dir /var/lib/rsale/secrets] \
  [--port 8787] \
  [--worker-bin /opt/rustsale-v4/rustsale-rul-worker] \
  [--wa-worker-bin /opt/rustsale-v4/rustsale-wa-worker] \
  [--zalo-worker-bin /opt/rustsale-v4/rustsale-zalo-worker]
```

| Flag | Preferred Env (`RSALE_*`) | Legacy Env Fallback (`RUSTSALE_*`) | Default |
|---|---|---|---|
| `--data-dir <abs>` | `RSALE_DATA_DIR` | `RUSTSALE_DATA_DIR` | *(required)* |
| `--secret-store <mode>` | `RSALE_SECRET_STORE` | `RUSTSALE_SECRET_STORE` | *(passed through if set)* |
| `--secrets-dir <abs>` | `RSALE_SECRETS_DIR` | `RUSTSALE_SECRETS_DIR` | *(passed through if set)* |
| `--port <u16>` | `RSALE_LOCAL_API_PORT` / `RSALE_PORT` | `RUSTSALE_LOCAL_API_PORT` / `RUSTSALE_PORT` | `8787` (`0` = OS ephemeral port) |
| `--worker-bin <abs>` | `RSALE_WORKER_BIN` | `RUSTSALE_WORKER_BIN` | sibling `rustsale-rul-worker`, then `/opt/rustsale-v4/rustsale-rul-worker` |
| `--wa-worker-bin <abs>` (compat `--engine-bin`) | `RSALE_WA_WORKER_BIN` (`RSALE_ENGINE_BIN`) | `RUSTSALE_WA_WORKER_BIN` (`RUSTSALE_ENGINE_BIN`) | sibling `rustsale-wa-worker`, then `/opt/rustsale-v4/rustsale-wa-worker` |
| `--zalo-worker-bin <abs>` | `RSALE_ZALO_WORKER_BIN` | `RUSTSALE_ZALO_WORKER_BIN` | sibling `rustsale-zalo-worker`, then `/opt/rustsale-v4/rustsale-zalo-worker` |
| `--license-worker-bin <abs>` | `RSALE_LICENSE_WORKER_BIN` | `RUSTSALE_LICENSE_WORKER_BIN` | sibling / `/opt/rustsale-v4/rustsale-license-worker` |
| `--util-worker-bin <abs>` | `RSALE_UTIL_WORKER_BIN` | `RUSTSALE_UTIL_WORKER_BIN` | sibling / `/opt/rustsale-v4/rustsale-util-worker` |
| `--scraper-worker-bin <abs>` | `RSALE_SCRAPER_WORKER_BIN` | `RUSTSALE_SCRAPER_WORKER_BIN` | sibling / `/opt/rustsale-v4/rustsale-scraper-worker` |
| `--media-worker-bin <abs>` | `RSALE_MEDIA_WORKER_BIN` | `RUSTSALE_MEDIA_WORKER_BIN` | sibling / `/opt/rustsale-v4/rustsale-media-worker` |
| — | `RSALE_LOCAL_API_CLIENTS_FILE` | `RUSTSALE_LOCAL_API_CLIENTS_FILE` | `<data_dir>/local-api-clients.json` |
| — | `RSALE_LOCAL_API_TOKEN` | `RUSTSALE_LOCAL_API_TOKEN` | *(optional single-token fallback, all 5 scopes)* |
| — | `RSALE_ALLOWED_IMAGE_DIRS` | `RUSTSALE_ALLOWED_IMAGE_DIRS` | `<data_dir>/allowed-images:/tmp/rustsale-allowed-images` |
| — | `RSALE_RATE_LIMIT_SEND_PER_MIN` | `RUSTSALE_RATE_LIMIT_SEND_PER_MIN` | `20` |
| — | `RSALE_RATE_LIMIT_IMAGE_PER_MIN` | `RUSTSALE_RATE_LIMIT_IMAGE_PER_MIN` | `30` |
| — | `RSALE_CAMPAIGN_TICK_MS` | `RUSTSALE_CAMPAIGN_TICK_MS` | `5000` |

### Data Directory Safety

- Rejects missing, relative, `..`-containing, or legacy `com.rustsale.crm` paths (`com.rustsale.crm.v4` is allowed).
- Creates `<data_dir>` if absent and enforces mode `0700`.

---

## 3. Security, Scopes, Rate Limiting & Audit

1. **Loopback & Origin:** Binds exclusively to `127.0.0.1:<port>`. On `POST /mcp`, any `Origin` header whose host is not `localhost`, `127.0.0.1`, or `[::1]` is rejected with `403 Forbidden`.
2. **Bearer SHA-256 + 5 Scopes:**
   - Clients are loaded from `local-api-clients.json` (`[{"name","sha256","scopes":[...],"disabled":false}]`) and hot-reloaded on `mtime`/`size` change (`SysStat`).
   - Disabled clients (`"disabled": true`) are rejected. Tokens are hashed with pure-Rul SHA-256 and compared in constant time.
   - Scopes: `inbox`, `timeline`, `read`, `crm_write`, `send`. Missing/invalid token -> `401 Unauthorized`; missing scope -> `403 Forbidden` with `required_scope`.
   - **`conversations.markUnread` requires `crm_write`** (`RS #457`); read-only tokens receive `403`.
   - Direct calls to `db.open`, `db.close`, or any op outside `classify_direct_op` are denied with `403 UNSUPPORTED_OP`.
3. **Rate Limiting:** Sliding 60-second window for `send` operations (`20` text sends/min, `30` images/min by default). Exceeding budget returns `429 Too Many Requests` with `Retry-After` and `retry_after_sec`.
4. **Audit Log:** Every `mark_read`, `crm_write`, `send`, and denied/rate-limited (`401`/`403`/`429`) request appends a JSON line to `<data_dir>/audit.jsonl` (`O_WRONLY | O_CREAT | O_APPEND | O_NOFOLLOW`, mode `0600`). Raw tokens and secrets are never logged.

---

## 4. Operations Summary

### Composite `daemon.*` Ops

1. `daemon.status` (`inbox` or `read`) — worker/sidecar liveness, `data_dir`, `uptime_sec`, connected account counts.
2. `daemon.events` (`inbox` or `read`) — drains async sidecar events from the 256-slot ring buffer (`since_seq`, `prefix?`, `limit?`).
3. `daemon.inboxUnread` (`inbox`) — calls `conversations.inboxTop` and filters `unreadCount > 0`.
4. `daemon.readTimeline` (`timeline`) — calls `conversations.timeline` for `{id, limit?, before?}`.
5. `daemon.markRead` (`read`, audited) — calls `conversations.markRead`.
6. `daemon.sendMessage` (`send`, rate-limited, audited) — resolves `channelAccountId` from SQLite if omitted, then sends via channel outbox.
7. `daemon.sendImage` (`send`, per-image rate-limited, audited) — validates `1..=20` paths against `RSALE_ALLOWED_IMAGE_DIRS` + `realpath` + `O_NOFOLLOW` + regular file `<= 10 MiB` + JPG/PNG/WebP magic + `<= 24 MP` (`413 IMAGE_TOO_LARGE`), stages `0600` to `<data_dir>/attachment-spool/`, sends optional caption + `sendBatch`, and discards staged files on failure.
8. `daemon.readAttachment` (`timeline`) — calls `conversationNetwork.downloadAttachment`, reads `localPath` with `O_RDONLY | O_NOFOLLOW` (`<= 8 MiB`), returns Base64 + `mime_type` + `byte_length`.
9. `daemon.leadUpsert` (`crm_write`, audited) — updates by `id` or exact `phone` match, else inserts, and optionally assigns `category_id`.
10. `daemon.dealUpsert` (`crm_write`, audited) — updates stage by `id`, else creates a new deal.
11. `daemon.runCampaignTick` (`send`) — runs an immediate unified campaign scheduler tick.

### Wave 2 Direct Ops (`classify_direct_op`)

Added in `RS #457` for 100% `rsale-cli` coverage:
- `read`: `dashboard.summary`, `settings.language`, `settings.currency`, `settings.notifications`, `settings.tray`
- `crm_write`: `conversationActions.setConversationMuted`, `conversations.markUnread`, `templates.deleteSmtpServer`, `settings.setLanguage`, `settings.updateCurrency`, `settings.updateNotifications`, `settings.setCloseToTray`, `settings.setDoNotDisturb`

### `POST /mcp` (In-Process MCP `2025-06-18`)

Serves the exact same 10 front-line tools as standalone [`rsale-mcp`](rul-mcp.md): `inbox_unread`, `read_timeline`, `read_attachment`, `mark_read`, `send_message`, `send_image`, `leads_search`, `lead_upsert`, `deal_upsert`, `ai_proposals`.
