# AGENTS.md — RSale v4 Agent & Engineering Guide

This repository (`creditbird/rustsale`, `master`) is **RSale v4**: a native **GTK 4 / NSH `v0.10.1` pure TSX** desktop CRM & omnichannel inbox (`app/`) backed by **12 pure-Rul `v1.3.1` Compact `.rul` native binaries** (`rul-core/`) and the `cloak-runtime` headless Chromium scraper sidecar (`sidecars/cloak-runtime/`).

## Hard Rules (Non-Negotiable)

1. **Zero Rust Policy:** Strictly **0 tracked `.rs`, `Cargo.toml`, or `Cargo.lock` files** anywhere in the repo (`scripts/v4/check-zero-new-rust.sh`). All backend/worker/daemon/CLI/MCP code is pure **Rul `v1.3.1`**. Never add Rust code or Cargo dependencies without explicit owner approval.
2. **100% Compact `.rul`:** Every `rul-core/**/*.rul` file (excluding `rul-core/vendor/stdlib/`) must use **Compact `.rul`** format (`scripts/v4/check-compact-rul.sh`, 0 canonical `node $` lines) and stay within Rul's `<= 64` `region_decl` ceiling per linked binary. Do not create `.rls` files.
3. **Use `bun` / `bunx` Only:** Always use `bun` and `bunx` instead of `node`, `npm`, or `npx`.
4. **Worktree Isolation & Live Protection:** Work in a dedicated git worktree/branch, never dirty `master` directly. Never touch `~/.local/share/rsale/rustsale.db` or kill the running `RSale` GUI process; always isolate tests in `mktemp -d`.
5. **NSH `0.10.1` UI, Motion & Glass Rules (`app/`):**
   - `app/nsh.json` contains **no `"rust"` key** (`0` Rust in `app/`). Check NSH docs before modifying native UI primitives.
   - Motion duration `<= 200ms` (standard `150ms`), zero `transition-all`, honor `reduceMotion()` on every animated surface.
   - Frosted glass `backdropFilter <= 16px`; **never** put `backdropFilter`, `glassEffect`, or per-row signals inside `<List>` rows.
   - Thumbnails go through `rsale-media-worker` (`<= 320px` in `${dataDir}/thumbs`, `0` image bytes in the QuickJS heap).
6. **4-Channel Omnichannel Parity:** Keep messaging features consistent across **Zalo** (`zca-rl`), **WhatsApp** (`wa-rl`), **Facebook Messenger**, and **Email**.
7. **CLI-First + Thin MCP:**
   - Canonical binaries: `rsale-cli` (22 groups, `--json --compact --fields ... --limit 20`, `--limit <= 0` rejected with exit 2) and thin 10-tool `rsale-mcp` (`2025-06-18`, `--stdio` / `--http`).
   - Env vars: `RSALE_*` (`RSALE_URL`, `RSALE_TOKEN`, `RSALE_TOKEN_FILE`, `RSALE_DATA_DIR`, `RSALE_MCP_PORT`, `RSALE_SMTP_PASSWORD`, `RSALE_FB_TOKEN`) with fallback to legacy `RUSTSALE_*`.
   - Desktop packages map `/usr/bin/rsale` -> GUI launcher (`/opt/rsale/RSale`) and `/usr/bin/rsale-cli` -> CLI; the headless container maps `/usr/bin/rsale` -> `rsale-cli`. Compat symlinks `rustsale`, `rustsale-cli`, `rustsale-mcp` remain intact.
   - AI agent skill: [`skills/rsale-cli/SKILL.md`](skills/rsale-cli/SKILL.md).
8. **Archive Boundary:** Legacy v2/Tauri, v3, and completed migration documents live under [`docs/archive/`](docs/archive/README.md) and are strictly historical.
9. **Sample Data Only:** Screenshots, fixtures, logs, and test values must use sample data only (`scripts/check-sample-data.ts`, manifest `scripts/sample-media-manifest.tsv`; install hook with `./scripts/install-hooks.sh`).

## 5 Anti-Escape QA Gates

Every non-trivial change must clear all 5 gates with fresh evidence before handoff to QA (see also [`docs/IMPLEMENTATION_COMPLETION_HARNESS.md`](docs/IMPLEMENTATION_COMPLETION_HARNESS.md)):

1. **Real Build & Static Gates:** `nsh check`, `nsh build`, `rul check --module`, `scripts/v4/check-compact-rul.sh`, `scripts/v4/check-zero-new-rust.sh origin/master`, and `bun test scripts/v4/build-config scripts/v4/nsh-capabilities`.
2. **Real Runtime & E2E Verification:** Run real compiled binaries / daemon / workers against isolated `mktemp -d` databases; no silent skips, no mock-only proof for protocol or persistence changes.
3. **Security & Boundary Invariants:** Loopback-only HTTP bind (`127.0.0.1`), strict `/mcp` `Origin` validation, Bearer SHA-256 scopes (including `conversations.markUnread` under `crm_write`), `O_NOFOLLOW` + symlink rejection on spool/import files, SSRF IPv4/IPv6 blocking, secret redaction/zeroization, and fail-closed build-time Supabase validation.
4. **Resource & Packaging Budgets:** Headless binaries link `0` GUI/X11 libraries (`libgtk-4`, `libwebkit`, `libX11`), worker RAM budgets respected (`zalo-worker` ~12–13 MiB, `media-worker` ~18 MiB), `0` FD/zombie leaks.
5. **Clean Evidence Handoff:** Report exact verification commands, pass/fail counts, commit SHA, PR link, and post-cleanup worktree/disk status. Never self-merge or declare complete prior to QA sign-off.

## Essential Commands

```bash
# Desktop TSX type-check, build, and headless test suite
(cd app && nsh check && nsh build && nsh test -j 2)

# Build pure-Rul binaries outside the repo
scripts/v4/build-rul-worker.sh /tmp/rsale-bin
scripts/v4/build-rul-cli.sh /tmp/rsale-bin
scripts/v4/build-rul-mcp.sh /tmp/rsale-bin
scripts/v4/build-rul-daemon.sh /tmp/rsale-bin

# Static & E2E verification
scripts/v4/check-zero-new-rust.sh origin/master
scripts/v4/check-compact-rul.sh
bun test scripts/v4/build-config scripts/v4/nsh-capabilities
bun test rul-core/cli rul-core/mcp/tests rul-core/daemon/tests
```

## Documentation Map

- [`docs/README.md`](docs/README.md) — Active documentation index
- [`docs/v4/ARCHITECTURE.md`](docs/v4/ARCHITECTURE.md) — System architecture, binary inventory, security, CI
- [`docs/v4/WORKER_PROTOCOL.md`](docs/v4/WORKER_PROTOCOL.md) — NDJSON framing, op groups, handles, limits
- [`docs/v4/rul-cli.md`](docs/v4/rul-cli.md) · [`docs/v4/rul-mcp.md`](docs/v4/rul-mcp.md) · [`docs/v4/rul-daemon.md`](docs/v4/rul-daemon.md) · [`docs/local-api.md`](docs/local-api.md)
- [`docs/design-system.md`](docs/design-system.md) — UI design system (tokens, 4/8 grid, motion ≤150ms, inbox row, corner channel icon, 56px header, bubbles, composer); read before any `app/` UI change
- [`rul-core/README.md`](rul-core/README.md) · [`packaging/linux/README.md`](packaging/linux/README.md) · [`packaging/container/README.md`](packaging/container/README.md)
- [`skills/rsale-cli/SKILL.md`](skills/rsale-cli/SKILL.md) — Token-efficient agent CLI skill
