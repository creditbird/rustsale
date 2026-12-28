# `rsale-cli` — CLI-First Pure-Rul Tool (`RS #457` / `RS #570` Wave 2 / `RS #571` Wave 3 / `RS #572` Wave 4)

`rsale-cli` is RSale's standalone **100% pure-Rul Compact `.rul`** CLI (`0` Rust, `0` GUI libraries, `37/64` regions). It covers all **26 command groups** over `rsale-daemon`'s Local API (`GET /healthz`, `POST /v1/rpc` + Bearer auth) plus local token management and `.rsbak` backup/restore.

- **Binary & aliases:**
  - Canonical binary: `/opt/rsale/rsale-cli` -> `/usr/bin/rsale-cli`
  - **Headless container & build dir:** `/usr/bin/rsale` links directly to `rsale-cli`
  - **Desktop Linux packages:** `/usr/bin/rsale` launches the **GUI** (`/usr/bin/rustsale-v4`), so desktop users invoke `rsale-cli` for the CLI
  - **Legacy compat symlinks:** `/usr/bin/rustsale`, `/usr/bin/rustsale-cli`, `/opt/rsale/rustsale-cli` all resolve to `rsale-cli`
- **AI Agent Skill:** [`skills/rsale-cli/SKILL.md`](../../skills/rsale-cli/SKILL.md). Top-level `rsale-cli --help` is `1,424 B` (`26` lines, `<= 26` lines / `2,200 B`).

---

## 1. Build & Tests

```bash
# Build outside the repo (default output: ~/.cache/rsale/cli/rsale-cli)
scripts/v4/build-rul-cli.sh [OUT_DIR]

# Cross-compile example
RUL_TARGET=aarch64-macos scripts/v4/build-rul-cli.sh /tmp/rsale-cli-mac

# Run full CLI unit & real-daemon E2E suites
bun test rul-core/cli
```

- Output inside the repository is refused (exit 2).
- Every module in `rul-core/cli/*.rul` is hand-maintained **Compact `.rul`** (`0` `.rls`, `0` codegen) checked with `rul check --module` before linking.
- **Link order (`scripts/v4/build-rul-cli.sh`):** `stdlib/sqlite_stmt.rul`, `rul-core/util/backup_restore.rul`, `cli_http.rul`, `sha256_hex.rul`, `qr_ascii.rul`, `cli_token.rul`, `cli_backup.rul`, `cli_filter.rul`, `cli_leads.rul`, `cli_commands.rul`, `cli_agent.rul`, `cli_help.rul`, `cli_main.rul`.

---

## 2. Global Flags, Output Filters & Environment Precedence

Default output is single-line JSON. Exit codes: `0` success, `1` API/runtime error, `2` usage/validation error.

### Global Flags

| Flag | Environment (preferred -> legacy fallback) | Default / Behavior |
|---|---|---|
| `--api-url <url>` | `RSALE_URL` -> `RSALE_API_URL` -> `RUSTSALE_API_URL` | `http://127.0.0.1:8787` (`http://` IPv4 literal or `localhost` only; `https://` rejected) |
| `--token-file <path>` | `RSALE_TOKEN_FILE` -> `RUSTSALE_TOKEN_FILE` | Falls back to `RSALE_TOKEN` -> `RSALE_LOCAL_API_TOKEN` -> `RUSTSALE_LOCAL_API_TOKEN`, then `<data-dir>/cli.token` (resolved by the [data directory rule](#data-directory-resolution) below) |
| `--data-dir <dir>` | `RSALE_DATA_DIR` -> `RUSTSALE_DATA_DIR` | Optional for all CLI commands (`serve`, `agent`, `token`, `leads import`, `backup`, `restore`); see [Data Directory Resolution](#data-directory-resolution) |
| `--json` | — | Accepted (single-line JSON is always the default) |
| `--compact` | — | Minifies output and strips `null`, `""`, `[]`, and `{}` object members (`ok`/`result` keys are preserved) |
| `--fields f1,f2,...` | — | Keeps only listed top-level keys on record objects (array elements or root `ok`/`result` object) |
| `--limit <N>` | — | List page limit (default **`20`**). Must be `>= 1`; `--limit 0` or negative values fail with usage error (**exit 2**) |

### Data Directory Resolution

The desktop app (`app/nsh.json`), Linux launcher (`packaging/linux/rsale-launcher.sh`), and every CLI command (`serve`, `agent`, `token`, `leads import`, `backup`, `restore`, plus default `cli.token` lookup) share one rule so the CLI and desktop app never split across two directories:

1. Explicit `--data-dir <dir>` flag (empty or invalid value exits `2`).
2. `RSALE_DATA_DIR`, then legacy `RUSTSALE_DATA_DIR` (empty treated as unset).
3. First **existing** directory in order:
   1. `$HOME/.local/share/rsale`
   2. `$HOME/.local/share/rustsale-v4`
   3. `$XDG_DATA_HOME/rsale` (only when `XDG_DATA_HOME` is an absolute path)
   4. `$XDG_DATA_HOME/rustsale-v4` (only when `XDG_DATA_HOME` is an absolute path)
4. Default when none exists: `$HOME/.local/share/rsale` (matching the desktop app and launcher even when `XDG_DATA_HOME` points elsewhere; falls back to `$XDG_DATA_HOME/rsale` only if `HOME` is unset and `XDG_DATA_HOME` is absolute). Missing parent directories are created with mode `0700` when starting/writing. To create a new data directory elsewhere, pass `--data-dir` or `RSALE_DATA_DIR`.

(`token` still honours `RSALE_LOCAL_API_CLIENTS_FILE` / `RUSTSALE_LOCAL_API_CLIENTS_FILE` first when set, and `backup`/`restore` honour `--db <path>` first when set.)

### Command-Specific Secret Env Fallbacks

Explicit CLI flags always override environment variables:

| Env Var | Used By | Fallback / Security Rule |
|---|---|---|
| `RSALE_GOOGLE_OAUTH_CLIENT_ID` / `RSALE_MS_OAUTH_CLIENT_ID` | `rsale-cli email oauth-start` (handled by `rsale-email-worker`) | Optional `<data-dir>/email-oauth.json` config; fail-closed (`OAUTH_NOT_CONFIGURED`) if missing; OAuth2 tokens encrypted AES-256-GCM in `secret_vault` |
| `RSALE_EMAIL_PASSWORD` | `rsale-cli email create\|update\|test`, `rsale-cli smtp create\|update` | Fallback `RSALE_SMTP_PASSWORD` -> `RUSTSALE_EMAIL_PASSWORD` -> `--password-stdin` / piped `stdin`; for `email`, `--password` on argv is **strictly forbidden** (exit `2`), never echoed/logged, and RAM buffers are zero-filled right after RPC |
| `RSALE_SMTP_PASSWORD` | `rsale-cli smtp create` (legacy compat) / `email` fallback | Legacy alias `smtp create` still accepts `--password <p>` for backward compatibility, preferring env/stdin and zeroing RAM |
| `RSALE_FB_TOKEN` | `rsale-cli facebook pages` | `--token <fb-token>` |
| `RSALE_TG_PASSWORD` | `rsale-cli auth telegram-password` | Reads 1 line from `stdin` if unset; `--password` on argv is **strictly forbidden** (exit `2`), never echoed/logged, and RAM buffers are zero-filled right after RPC |
| `RSALE_WEBHOOK_SECRET` | `rsale-cli webhooks create\|update` | Fallback when neither `--secret-env <VAR>`, `--secret-stdin`, nor `--clear-secret` is passed (legacy fallback `RUSTSALE_WEBHOOK_SECRET`); `--secret` / `--signing-secret` on argv is **strictly forbidden** (exit `2`), and RAM buffers are zero-filled right after RPC |

---

## 3. Command Groups (26 Groups)

Run `rsale-cli <group> --help` for concise per-group flags.

| Group | Subcommands & Key Flags |
|---|---|
| `agent` | AI client setup, see [`agent` below](#agent--ai-client-setup): `status`, `setup`, `print-config`, `skill`. |
| `serve` | `exec`s `rsale-daemon` (`$RSALE_DAEMON_BIN` -> `$RUSTSALE_DAEMON_BIN` -> sibling `/proc/self/exe` -> `/opt/rsale/rsale-daemon`). `--data-dir` is optional (uses the [data directory rule](#data-directory-resolution), creating missing parents `0700`); forwards `--data-dir`, `--secret-store file\|env`, `--secrets-dir`, `--port` (default `8787`). Rejects empty/invalid `--data-dir`, `'` in values, or overlong paths/commands (exit 2). |
| `status` | Checks `GET /healthz` and `daemon.status`. Exits `1` if either fails. |
| `token` | `create --name <client> --scopes <csv> [--data-dir <dir>]` (scopes: `inbox,timeline,read,crm_write,send,webhooks,admin`; prints `rs_<64 hex>` once, writes SHA-256 atomically `0600` to `local-api-clients.json`), `list [--data-dir <dir>]` (never prints token/hash), `revoke --name <client> [--purge] [--data-dir <dir>]`. |
| `auth` | `status`, `zalo-qr [--wait-sec <N>] [--ascii]`, `whatsapp-qr [--attempt-id <id>] [--wait-sec <N>] [--ascii]`, `telegram-qr [--attempt-id <id>] [--wait-sec <N>] [--ascii]` (ephemeral `--login-only`, auto-generates safe `cli-<16hex>` `attemptId` when omitted), `telegram-phone --phone <+...> [--attempt-id <id>]`, `telegram-code --attempt-id <id> --code <otp>`, `telegram-password --attempt-id <id>` (reads `RSALE_TG_PASSWORD` or `stdin`; rejects `--password` argv with exit `2`, zero-fills RAM), `disconnect-zalo --imei <i>`, `disconnect-whatsapp --account-id <A>`, `disconnect-telegram --account-id <A>`, `telegram-accounts`, `telegram-sync`, `telegram-status`. |
| `accounts` | `list [--channel <zalo\|whatsapp\|telegram\|email\|messenger>] [--status active\|paused\|disconnected]`, `pause --id <N>`, `resume --id <N>`, `set-default --id <N>`, `set-label --id <N> --label <str> [--color <tok>]`, `set-proxy --id <N> --proxy <url\|none>` (`none` sends `"proxyUrl": null`), `test-proxy [--id <N>] [--proxy <url>]` (`accounts.testProxy`), `health [--id <N>]`. |
| `inbox` | `list [--limit <N>] [--channel <ch>] [--account-id <N>]`, `unread [--limit <N>] [--channel <ch>] [--account-id <N>]` (`--account-id` must be integer `>= 1`). |
| `chat` | `timeline --id N [--limit N] [--before c]`, `read --id N`, `unread --id N` (`conversations.markUnread`, requires `crm_write`), `send --id\|--conversation-id N --text s [--subject s] [--cc csv] [--reply-to M] [--channel-account-id A]`, `send-file --id N --path P [--path P2] [--caption S] [--as-document] [--channel-account-id A]` (1..10 files via `daemon.sendFile`: images/video/audio/docs with per-channel size caps — WA 16 MiB media / 100 MiB doc with `--as-document`, TG 2000 MiB, Zalo 10 MiB image / 100 MiB file-video, Email 24 MiB MIME, Messenger 25 MiB), `send-image --id N --path P [--path P2] [--caption S]` (1..20 images `<= 10 MiB` via `daemon.sendImage`), `download-attachment --id <attachment-id>`, `react --message-id M --conversation-id C [--reaction heart] [--active true\|false] [--channel c]`, `pin\|unpin --conversation-id C --message-id M`, `recall --message-id M`, `forward --op-id K --message-id M --to C[,C2]`, `delete --id N`, `mute --id N [--muted true\|false] [--until t]`, `search [--search q] [--limit N] [--cursor c]` (contact search via `leads.page`), `start [--name n] --phone\|--target P [--subject s] [--cc csv] [--text s] [--channel-account-id A] [--channel c]`, `group-members --id N`, `group-scan --id N [--channel c]`, `zalo-add-friend --uid U [--message s] [--conversation-id C]`. |
| `leads` | `list [--search q] [--status s] [--owner o] [--limit N] [--cursor c]`, `get --id N`, `create --name str [...]`, `update --id N [...]`, `delete --id N`, `import --file <f.csv\|f.xlsx> [--no-header] [--conflict skip\|overwrite] [--status s] [--name-col N] [--company-col N] [--phone-col N] [--email-col N] [--value-col N] [--address-col N] [--about-col N]`, `export [--search q] [--limit N (200)] [--cursor c] [--fields f1,f2]` (writes CSV to stdout). |
| `categories` | `list`, `leads --id N`, `create --name str [--color c]`, `delete --id N`, `assign --category-id C --lead-id L`, `unassign --category-id C --lead-id L`. |
| `contacts` | `list`, `timeline --lead-id N [--limit N] [--before cur]`, `link --identity-id I --lead-id L`, `unlink --identity-id I`. |
| `deals` | `list`, `create --lead-id L --title t [--value v] [--stage s] [--currency c] [--notes n]`, `update-stage --id N --stage s`, `delete --id N`. |
| `campaigns` | `list`, `whatsapp-list`, `get --id N`, `analytics --id N`, `start --id N [--account-ids <csv>] [--strategy round_robin\|sticky]`, `pause --id N`, `delete --id N`. |
| `templates` | `list [--channel ch] [--stage s] [--search q] [--folder-id F]`, `create`, `update`, `delete --id N`, `folders [--limit N]`, `quick-list`, `quick-create --shortcut s --content c [--title t] [--category cat]`, `quick-update --shortcut s --id N --content c [...]`, `quick-delete --id N`. |
| `outreach` | `leads`, `templates`, `history [--limit N] [--before-id N]`, `zalo-start [--imei i] [--account-ids <csv>] [--strategy round_robin\|sticky] --template-id T --lead-ids csv [--delay sec]`, `whatsapp-start --campaign-id N [--account-ids <csv>] [--strategy round_robin\|sticky]`, `email-send [--smtp-id S] [--account-ids <csv>] [--strategy round_robin\|sticky] --template-id T --lead-ids csv`. |
| `maps` | `jobs`, `job --id <job_id>`, `results --job-id <job_id>`, `create --keyword k --location loc [--mode keyword\|grid] [--headless true\|false] [--start true\|false]` (grid also takes `--bbox latMin,latMax,lngMin,lngMax [--step-km 0.2..50]`, at most 10000 cells; the job starts at once, or stays queued while another job runs), `pause\|resume\|cancel\|delete --id <job_id>`, `provinces`, `countries`. |
| `ai` | `proposals [--status s] [--limit N] [--offset O]`, `approve --id N [--reviewer r]`, `reject --id N [--reason r] [--reviewer r]`, `edit --id N --text t`, `evidence --lead-id N`. |
| `facebook` | `accounts [--limit N] [--offset O]`, `pages [--token <fb-token>]` (fallback `RSALE_FB_TOKEN`), `posts [--page-id P] [--limit N]`, `comments [--page-id P] [--limit N]`, `health --page-id P`. |
| `email` | 2-way multi-account Email (SMTP + IMAP + OAuth2 PKCE S256 / SASL XOAUTH2): `list [--limit N] [--offset O]`, `create --from-email e --host\|--smtp-host h [--port\|--smtp-port P] [--username\|--smtp-username u] [--security\|--smtp-security starttls\|tls\|none] [--from-name n] [--name n] [--label s] [--color tok] [--auth-type app_password\|oauth2_google\|oauth2_microsoft] [--imap-enabled true\|false] [--imap-host h] [--imap-port P] [--imap-security tls\|starttls\|none] [--imap-username u] [--sync-folders csv] [--signature text] [--password-stdin]`, `update --id N [...]`, `test [--id N] [...]`, `delete --id N`, `sync [--id N]`, `oauth-start --provider google\|microsoft [--label <name>] [--color <tok>] [--proxy <url>]` (`email.startOAuth`), `oauth-cancel --attempt-id <id>` (`email.cancelOAuth`). Password via `RSALE_EMAIL_PASSWORD` (fallback `RSALE_SMTP_PASSWORD` / `RUSTSALE_EMAIL_PASSWORD`) or `--password-stdin` / piped `stdin`; `--password` argv strictly rejected (exit `2`). |
| `smtp` | 100% backward-compatible alias: `list [--limit N]`, `create --name n --host h --port P --from-email e [--username u] [--from-name n] [--security starttls\|tls\|none] [--password-stdin]` (reads `RSALE_EMAIL_PASSWORD` / `RSALE_SMTP_PASSWORD` / stdin; legacy `--password` accepted for compat), `update --id N [email flags...]`, `test --host h --port P`, `delete --id N`. |
| `dashboard` | `summary [--since <iso\|30\|90\|year>]` — revenue, won deals, open leads, pipeline, stage distribution. |
| `settings` | `get-language`, `get-currency`, `get-notifications`, `get-tray`, `set-language --language <vi\|en>`, `set-currency --currency <c> --rate <r>`, `set-notifications [--enabled b] [--sound b] [--privacy b] [--mute-groups b]`, `set-tray\|set-dnd --enabled <true\|false>`. |
| `license` | `status` — cached license status and hardware id. |
| `backup` | `[--output <file>] [--db <path>] [--force] [--json]` — creates a single `.rsbak` ZIP (`manifest.json` + `database.sqlite`, mode `0600`); refuses overwriting existing files unless `--force` is passed and never overwrites `--db` or its `-wal`/`-shm` sidecars; strips live sessions, cookies, tokens, and passwords; read-only against the live DB. |
| `restore` | `--input <file> [--db <path>] [--dry-run] [--json]` — idempotent merge from `.rsbak` or `.db`; writes `<db>.pre-restore-<ts>.bak` (`0600`) first and preserves live sessions. |
| `webhooks` | Outbound push webhook subscriptions (`webhooks` scope): `list [--enabled true\|false] [--channel <ch>]`, `create --name <name> (--url <url> \| --url-env <VAR>) [--channels <csv>] [--account-ids <csv>] [--include-groups true\|false] [--conversation-ids <csv>] [--sender-ids <csv>] [--project-code <code>] [--debounce-ms <ms>] [--max-wait-ms <ms>] [--enabled true\|false] [--secret-env <VAR> \| --secret-stdin]`, `update --id <N> [...flags] [--clear-secret]`, `enable --id <N>`, `disable --id <N>`, `delete --id <N>`, `test --id <N>`. Rejects `--secret` / `--signing-secret` on argv with exit `2`. |

### `agent` — AI client setup

```bash
rsale-cli agent setup --install-skills --register-mcp auto   # default preset: crm
rsale-cli agent status --json
rsale-cli agent print-config --client codex
rsale-cli agent skill
```

| Subcommand | Behavior |
|---|---|
| `status [--json]` | Daemon `/healthz`, current token (source, client, scopes; never the token itself), bundled `SKILL.md` path (`embedded` when no file is installed), and detected Claude Desktop / Claude Code / Cursor / Codex / OpenCode / `~/.agents/skills` directories and MCP registration. |
| `setup` | `--preset readonly` (`inbox,timeline,read`), `crm` (default, `+crm_write`), `full` (`+send,webhooks`); `--name <client>` (default `rsale-agent`); `--data-dir <dir>`. Writes `local-api-clients.json` and `<data-dir>/cli.token`. A second run keeps the token unless the scopes or the registry entry no longer match. The raw token is printed only with `--show-token`. |
| `setup --install-skills` | Writes `rsale/SKILL.md` into `~/.agents/skills`, `~/.claude/skills`, `~/.codex/skills`, `~/.config/opencode/skills` only when that directory already exists; updates `~/.agents/skills/rsale-cli/SKILL.md` if present. |
| `setup --register-mcp auto\|csv` | Merges the `rsale` server (`/usr/bin/rsale-mcp --stdio`) into the client config and keeps other servers. `auto` touches detected clients only. An existing config is backed up to `<file>.bak-<timestamp>` first; invalid JSON is refused and left unchanged. A non-default `--data-dir` is passed as `env.RSALE_DATA_DIR`. |
| `print-config [--client c]` | Prints the snippet for `claude-desktop`, `claude-code`, `cursor`, `codex`, `opencode`, `openmausbot` or `http`; writes nothing. |
| `skill` | Prints the bundled `SKILL.md` (`$RSALE_SKILL_FILE`, then `/opt/rsale`, `/usr/share/rsale`, else the embedded copy). |

Files are written atomically (`O_EXCL` temp + rename) with mode `0600`; symlinked targets are refused. `setup` exits `1` if any target was refused and `2` on a usage error.

### `leads import` Safety Notes

- Rejects `--file` if it is a symlink (exit 2) or larger than `32 MiB`.
- Stages each run into a unique file `<data-dir>/import-spool/cli-import-<pid-hex>-<monotonic-ns-hex>.<ext>` (`0700` dir, `0600` `O_EXCL` file), so parallel `leads import` invocations never collide and each run cleans up only its own staged file.
- If the daemon runs with a non-default data directory, pass matching `--data-dir` (or `RSALE_DATA_DIR`).

---

## 4. Pure-Rul Module Map (`rul-core/cli/*.rul`)

| Module | Role |
|---|---|
| `cli_http.rul` | Argv/env parsing (`RSALE_*` -> `RUSTSALE_*`), HTTP/1.1 loopback client, JSON helpers, consolidated `cli_http.s8`/`s64` regions (`RS #449`) |
| `cli_filter.rul` | Single-pass JSON walker (`clf::apply`) implementing `--fields` and `--compact` (fail-safe restore on malformed/oversized payloads) |
| `cli_leads.rul` | `leads import` unique spool staging, symlink rejection, and `importLeads.execute` call (`clli::try_run`) |
| `cli_backup.rul` | `backup` and `restore` `.rsbak` CLI commands (linked with `rul-core/util/backup_restore.rul` and `sqlite_stmt.rul`) |
| `sha256_hex.rul` | Pure-Rul SHA-256 + 32-byte `/dev/urandom` token generator |
| `qr_ascii.rul` | Pure-Rul ISO-18004 QR encoder (byte mode, level L, v1–v10, `<= 271 B`) + UTF-8 half-block ASCII renderer |
| `cli_token.rul` | Atomic `local-api-clients.json` (`0600`) create/list/revoke |
| `cli_commands.rul` | Table-driven RPC dispatcher across business groups + `RSALE_SMTP_PASSWORD`/`RSALE_FB_TOKEN` fallback |
| `cli_agent.rul` | `agent status\|setup\|print-config\|skill`; embeds a copy of `skills/rsale/SKILL.md` |
| `cli_help.rul` | Tiered zero-token-bloat help (`0..25`, top-level `1,424 B`) |
| `cli_main.rul` | Entry point: group routing, `serve`, `status`, `auth` QR polling + `telegram-phone` / secure `telegram-password` |
