# `rul-core` — Pure-Rul `v1.3.1` Compact `.rul` Backend & Workers

All 12 RSale v4 native backend binaries compile directly from hand-maintained **Compact `.rul`** modules under `rul-core/` using **Rul `v1.3.1`** (`0` Rust, `0` Cargo, `0` GUI/X11 libraries).

## Rules & CI Gates

- **100% Compact `.rul` (`scripts/v4/check-compact-rul.sh`):** All `70` tracked non-vendor `.rul` files (excluding `rul-core/vendor/stdlib/`) must use Compact `.rul` syntax (`0` canonical `node $name = ...` lines).
- **Zero Rust (`scripts/v4/check-zero-new-rust.sh`):** Strictly `0` tracked `.rs`, `Cargo.toml`, or `Cargo.lock` files repo-wide.
- **Region budget (`<= 64` per binary):** Keep every linked binary under Rul's 64 `region_decl` limit (e.g., `rsale-cli` `35/64`, `rsale-mcp` `23/64`, `rustsale-daemon` `37/64`, `rustsale-zalo-worker` `44/64`).
- **Build outside the repo:** Every `scripts/v4/build-rul-*.sh` refuses output directories inside the git tree.

## Module & Binary Layout (12 Binaries)

| Directory | Binary | Build Script | Role |
|---|---|---|---|
| `src/` | `rustsale-rul-worker` | `scripts/v4/build-rul-worker.sh` | SQLite WAL CRM, inbox/timelines, templates, campaigns, conversation normalizer, `CAP_NONE` AI rules ([`WORKER_PROTOCOL.md`](../docs/v4/WORKER_PROTOCOL.md)) |
| `daemon/` | `rustsale-daemon` | `scripts/v4/build-rul-daemon.sh` | Loopback HTTP `/healthz`, `/v1/rpc`, `/mcp`, child supervisor, SHA-256 scopes, rate limiter, `audit.jsonl`, 5s campaign tick ([`rul-daemon.md`](../docs/v4/rul-daemon.md)) |
| `cli/` | `rsale-cli` | `scripts/v4/build-rul-cli.sh` | 22-group CLI (`--fields`/`--compact`/`--limit`), token manager, `.csv`/`.xlsx` import, `.rsbak` backup/restore, ASCII QR ([`rul-cli.md`](../docs/v4/rul-cli.md)) |
| `mcp/` | `rsale-mcp` | `scripts/v4/build-rul-mcp.sh` | Thin 10-tool MCP server (`2025-06-18`, `--stdio` & `--http`, ~990 tokens) ([`rul-mcp.md`](../docs/v4/rul-mcp.md)) |
| `zalo/` | `rustsale-zalo-worker` | `scripts/v4/build-rul-zalo-worker.sh` | Pure-Rul Zalo worker (`vendor/zca_*.rul`, TLS + WebSocket + SQLite + zlib, THP disabled ~12–13 MiB RSS) |
| `wa/` | `rustsale-wa-worker` | `scripts/v4/build-rul-wa-worker.sh` | Pure-Rul WhatsApp worker (`vendor/wa_*.rul`, Noise/Signal/WS/QR/campaigns; see [`wa/README.md`](wa/README.md)) |
| `media/` | `rustsale-media-worker` | `scripts/v4/build-rul-media-worker.sh` | Spool containment, `<= 320px` thumbnail cache (`libgdk-pixbuf-2.0`, ~18 MiB RSS), clipboard stage, QR PNG, FB/Email/WA outbox |
| `scraper/` | `rustsale-scraper-worker` | `scripts/v4/build-rul-scraper-worker.sh` | NET-1 SSRF-guarded Facebook/GeoNames fetches + Google Maps & Bounds supervisor (`cloak-runtime`) |
| `util/` | `rustsale-util-worker` | `scripts/v4/build-rul-util-worker.sh` | `util.hardwareId`, `.csv`/`.xlsx` lead import, SMTP test & email outreach, shared `backup_restore.rul` |
| `license/` | `rustsale-license-worker` | `scripts/v4/build-rul-license-worker.sh` | Shared `common/secret_vault.rul` (`keyring`/`env`/`file`) + compile-time fail-closed baked Supabase auth/billing |
| `facebook/` | `rustsale-fb-poller` | `scripts/v4/build-rul-fb-poller.sh` | Facebook Comment Automation poller (`--once` / `--loop`, AES-256-GCM + TLS) |
| `campaigns/` | `rustsale-campaign-scheduler` | `scripts/v4/build-rul-campaign-scheduler.sh` | Unified multi-step campaign scheduler (`--claim` / `--complete`, SQLite WAL) |

### Shared & Support Directories

- `common/secret_vault.rul` — shared secret vault module ([`secret-store.md`](../docs/v4/secret-store.md))
- `db/legacy_schema.sql` — SQLite schema reference
- `vendor/stdlib/{csv,zip,smtp}.rul` — vendored pure-Rul RFC modules (excluded from `check-compact-rul.sh`)
- `worker/conformance/` & `worker/client-tests/` — NDJSON protocol conformance and worker pool tests
- `tests/fixtures/` — historical golden parity fixtures ([`tests/README.md`](tests/README.md))

## Quick Verification

```bash
scripts/v4/check-compact-rul.sh
scripts/v4/check-zero-new-rust.sh origin/master
bun test rul-core/cli rul-core/mcp/tests rul-core/daemon/tests rul-core/media/tests rul-core/wa/tests
```
