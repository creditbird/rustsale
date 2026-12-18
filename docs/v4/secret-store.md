# Secret Vault (`rul-core/common/secret_vault.rul`)

RSale stores channel tokens, the Facebook vault master key, and license sessions through a single pure-Rul vault module: [`rul-core/common/secret_vault.rul`](../../rul-core/common/secret_vault.rul) (Compact `.rul`, `0` Rust), shared by `rustsale-license-worker`, `rustsale-fb-poller`, and `rustsale-scraper-worker`.

## Backends

| Backend | Storage Location | Writable | Intended Use |
|---|---|---|---|
| `keyring` | OS keyring via `secret-tool` (stdin pipe, never argv) | Yes | Linux Desktop (default) |
| `env` | Environment variable `RUSTSALE_SECRET_<NAME>` (upper-cased) | No | Headless containers, Podman Quadlet, Kubernetes |
| `file` | `<secrets-dir>/<name>.secret` | Yes | Headless servers with a private `0700` volume |

- Secret names match `[a-z0-9_-]{1,64}` (`store` is reserved).
- The Facebook vault master key is `facebook_vault_key` (`RUSTSALE_SECRET_FACEBOOK_VAULT_KEY`, base64 of 32 random bytes: `openssl rand -base64 32`).

## Configuration & Precedence

| Setting | CLI Flag | Environment | Default |
|---|---|---|---|
| Backend | `--secret-store <keyring\|env\|file>` | `RSALE_SECRET_STORE` / `RUSTSALE_SECRET_STORE` | `keyring` (desktop), `env` (headless container) |
| Secrets directory | `--secrets-dir <abs-path>` | `RSALE_SECRETS_DIR` / `RUSTSALE_SECRETS_DIR` | `<data-dir>/secrets` |
| Data directory | `--data-dir <abs-path>` | `RSALE_DATA_DIR` / `RUSTSALE_DATA_DIR` | `~/.local/share/rustsale-v4` (desktop), `/data` (container) |

Flags override environment variables; environment variables override defaults. Unknown backends or empty flag values fail closed with no silent fallback.

## `file` Backend Rules

- Directory is enforced at mode `0700`; each `.secret` file is written atomically via temp file + `rename` at mode `0600`.
- Reads use `O_NOFOLLOW` + regular-file verification and refuse any file readable by group or others (`mode & 0o077 != 0`), telling the operator to `chmod 600`.
- Maximum secret size is `64 KiB` on read and write. One trailing newline is trimmed on read.
- World-readable container secret mounts (`0444`/`0644`) are rejected on purpose; use the `env` backend or copy into a `0700`/`0600` volume at startup.

## Security Guarantees

- Secret values are never logged or printed in errors (`<redacted>`).
- `env` backend never writes; a missing key raises an explicit error naming only the variable to configure.
- `rustsale-util-worker` (`rul-core/util/smtp_outreach.rul`) calls `smtp::zero_secrets()` after every SMTP exchange and redacts credentials from error output.
