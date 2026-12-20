# CLAUDE.md — RSale v4 Repository Rules

This repository (`creditbird/rustsale`, `master`) is **RSale v4**: a native **GTK 4 / NSH `v0.10.1` pure TSX** desktop CRM & omnichannel inbox (`app/`) backed by **12 pure-Rul `v1.3.1` Compact `.rul` native binaries** (`rul-core/`) and the `cloak-runtime` headless Chromium scraper sidecar (`sidecars/cloak-runtime/`).

## Hard Rules (Non-Negotiable)

1. **Zero Rust Policy:** Strictly **0 tracked `.rs`, `Cargo.toml`, or `Cargo.lock` files** anywhere in the repo (enforced by `scripts/v4/check-zero-new-rust.sh`). All backend/worker/daemon/CLI/MCP logic is pure **Rul `v1.3.1`**. Never introduce Rust code or Cargo dependencies without explicit owner approval.
2. **100% Compact `.rul`:** Every `rul-core/**/*.rul` file (outside `rul-core/vendor/stdlib/`) must use **Compact `.rul`** syntax (0 canonical `node $name = ...` lines, enforced by `scripts/v4/check-compact-rul.sh`) and keep each linked binary within Rul's `<= 64` `region_decl` ceiling. Do not use retired `.rls` extensions.
3. **Use `bun` / `bunx` Only:** Always use `bun` and `bunx` instead of `node`, `npm`, or `npx`.
4. **Never Touch Production Data or Running GUI:** Never read, modify, or stop `~/.local/share/rsale/rustsale.db` or the live desktop `RSale` process. Every test or smoke run must use an isolated temporary directory (`mktemp -d`).
5. **NSH `0.10.1` UI, Motion & Glass Rules (`app/`):**
   - `app/nsh.json` has **no `"rust"` key** (`0` Rust in `app/`). Query NSH docs before using or changing native primitives.
   - Keep UI motion `<= 200ms` (standard `150ms`), zero `transition-all`, and honor `reduceMotion()` on every animated surface.
   - Keep frosted glass `backdropFilter <= 16px`, and **never** apply `backdropFilter`, `glassEffect`, or per-row signals inside virtualized `<List>` rows.
   - Keep media thumbnails routed through `rsale-media-worker` (`<= 320px` in `${dataDir}/thumbs`, `0` image bytes in the QuickJS heap).
6. **4-Channel Omnichannel Parity:** Conversations and messaging flows cover all 4 channels: **Zalo** (`zca-rl` pure Rul), **WhatsApp** (`wa-rl` pure Rul), **Facebook Messenger**, and **Email**.
7. **CLI-First + Thin MCP:**
   - Canonical binaries: `rsale-cli` (22 groups, `--json --compact --fields ... --limit 20`, `--limit <= 0` rejected with exit 2) and thin 10-tool `rsale-mcp` (`2025-06-18`, `--stdio` / `--http`).
   - Preferred env vars: `RSALE_*` (`RSALE_URL`, `RSALE_TOKEN`, `RSALE_TOKEN_FILE`, `RSALE_DATA_DIR`, `RSALE_MCP_PORT`, `RSALE_SMTP_PASSWORD`, `RSALE_FB_TOKEN`), automatically falling back to legacy `RUSTSALE_*`.
   - Desktop packages keep `/usr/bin/rsale` -> GUI launcher (`/opt/rsale/RSale`) and `/usr/bin/rsale-cli` for CLI; the headless container links `/usr/bin/rsale` -> `rsale-cli`. Compat symlinks `rustsale`, `rustsale-cli`, `rustsale-mcp` remain supported.
   - Agent CLI guide lives at [`skills/rsale-cli/SKILL.md`](skills/rsale-cli/SKILL.md).
8. **Archive Boundary:** Retired v2/Tauri, v3, and completed migration docs live under [`docs/archive/`](docs/archive/README.md). Never cite archived files as current behavior.

## 5 Anti-Escape QA Gates

Before marking any task ready for QA or release, verify all five gates with fresh command output:

1. **Real Build & Static Gates:** `nsh check`, `nsh build`, `rul check --module`, `scripts/v4/check-compact-rul.sh`, `scripts/v4/check-zero-new-rust.sh origin/master`, and `bun test scripts/v4/build-config scripts/v4/nsh-capabilities`.
2. **Real Runtime & E2E Evidence:** Exercise the real compiled binary / daemon / worker against an isolated `mktemp -d` SQLite WAL database (never rely solely on mocks for contract changes; fail on silent test skips).
3. **Security & Boundary Invariants:** Loopback-only HTTP bind (`127.0.0.1`), `Origin` validation on `/mcp`, Bearer SHA-256 scopes (including `conversations.markUnread` under `crm_write`), `O_NOFOLLOW` + symlink rejection on spool/import paths, SSRF IPv4/IPv6 block, secret redaction/zeroization, and compile-time fail-closed Supabase config.
4. **Resource & Packaging Hygiene:** Headless binaries link `0` GUI/X11 libraries (`libgtk-4`, `libwebkit`, `libX11`), RAM/RSS budgets respected (`zalo-worker` ~12–13 MiB, `media-worker` ~18 MiB), `0` FD/zombie leaks.
5. **Evidence-Backed Handoff:** Report exact commands, pass/fail counts, commit SHA, and clean worktree/disk status. Never claim completion before QA sign-off.

## Common Commands

```bash
# Desktop TSX checks & tests (0 Rust)
(cd app && nsh check && nsh build && nsh test -j 2)

# Build pure-Rul binaries outside the repo (scripts/v4/build-rul-*.sh)
scripts/v4/build-rul-worker.sh /tmp/rsale-bin
scripts/v4/build-rul-cli.sh /tmp/rsale-bin
scripts/v4/build-rul-mcp.sh /tmp/rsale-bin
scripts/v4/build-rul-daemon.sh /tmp/rsale-bin

# Repo policy & E2E test suites
scripts/v4/check-zero-new-rust.sh origin/master
scripts/v4/check-compact-rul.sh
bun test scripts/v4/build-config scripts/v4/nsh-capabilities
bun test rul-core/cli rul-core/mcp/tests rul-core/daemon/tests
```

## Key References

- [`README.md`](README.md) / [`README.vi.md`](README.vi.md) — Project overview and quick start
- [`docs/README.md`](docs/README.md) — Full active docs index
- [`docs/v4/ARCHITECTURE.md`](docs/v4/ARCHITECTURE.md) — 3-layer architecture, binaries, security, benchmarks
- [`docs/v4/WORKER_PROTOCOL.md`](docs/v4/WORKER_PROTOCOL.md) — NDJSON protocol, op groups, handles, limits
- [`docs/v4/rul-cli.md`](docs/v4/rul-cli.md) · [`docs/v4/rul-mcp.md`](docs/v4/rul-mcp.md) · [`docs/v4/rul-daemon.md`](docs/v4/rul-daemon.md) · [`docs/local-api.md`](docs/local-api.md)
- [`docs/design-system.md`](docs/design-system.md) — UI design system (tokens, 4/8 grid, motion ≤150ms, inbox row, corner channel icon, 56px header, bubbles, composer); read before any `app/` UI change
- [`rul-core/README.md`](rul-core/README.md) · [`packaging/linux/README.md`](packaging/linux/README.md) · [`packaging/container/README.md`](packaging/container/README.md)
