# SecretStore (RS-V4 #229)

One interface for every secret the worker and the sidecars keep: channel
tokens, the Facebook vault master key, later the license session.
Code: `crates/rustsale-core/src/secret_store.rs`. It implements
[ARCHITECTURE.md](ARCHITECTURE.md) §3b rule 3 (no GUI/OS service in the core).

## Backends

| Backend   | Where the secret lives                                    | Writable | Use for                         |
|-----------|-----------------------------------------------------------|----------|---------------------------------|
| `keyring` | OS keyring, service `rustsale-v3-dev`                     | yes      | desktop (default)               |
| `env`     | variable `RUSTSALE_SECRET_<NAME>` (name upper-cased)      | no       | containers, k8s/Quadlet secrets |
| `file`    | `<secrets dir>/<name>.secret`                             | yes      | servers with a private volume   |

Secret names are `[a-z0-9_]{1,64}` (`store` is reserved). The Facebook vault
master key is `facebook_vault_key`, so with `env` it is
`RUSTSALE_SECRET_FACEBOOK_VAULT_KEY` and holds base64 of 32 random bytes
(`openssl rand -base64 32`).

## Choosing a backend and directory

| Setting        | Flag                    | Environment              | Default                  |
|----------------|-------------------------|--------------------------|--------------------------|
| backend        | `--secret-store <name>` | `RUSTSALE_SECRET_STORE`  | `keyring`                |
| secrets dir    | `--secrets-dir <path>`  | `RUSTSALE_SECRETS_DIR`   | `<data dir>/secrets`     |
| data dir       | -                       | `RUSTSALE_DATA_DIR`      | `~/.local/share/rustsale-v3-dev` (Linux) |

The flag wins over the environment, the environment over the default. Both
`--flag value` and `--flag=value` work. An empty environment value counts as
unset. An unknown backend or a flag without a value is an error; the process
does not fall back silently.

The vault lock file (`facebook-vault.lock`) also lives in the data dir.

## Rules the `file` backend enforces

- The directory is created with mode `0700`; each secret file with `0600`.
- Writes go to a temporary file in the same directory, then `rename`, so a
  reader never sees half a secret and no temporary file is left behind.
- On read, the file must be a regular file, not a symlink, and not accessible
  to group or others (`mode & 0o077 == 0`). Otherwise the read fails with a
  message telling the operator to `chmod 600`. Nothing is read first.
- A secret is at most 64 KiB, on read and on write.
- One trailing newline is dropped on read, so `echo token > x.secret` works.

Kubernetes and Docker secrets are often mounted `0444`/`0644`. That is
rejected on purpose. Use the `env` backend for them, or copy the file into a
private volume at start-up.

## What never happens

- A secret value is never in `Debug` output, errors or logs (`SecretValue`
  prints `<redacted>`).
- The `env` backend never writes. A missing vault key under `env` is an
  error, raised when the key is first needed, that names the variable to set, because a key kept only in memory would
  orphan every token encrypted with it.
- No `unwrap`, `expect` or panic in the production path.

## In code

```rust
let config = SecretStoreConfig::resolve(&args, &|k| std::env::var(k).ok(), data_dir.as_deref())?;
secret_store::init_process_store(Arc::from(config.build()?))?; // once, at start-up
let store = secret_store::process_store()?;                    // anywhere later
```

When nobody calls `init_process_store`, `process_store()` builds the store from
the environment only, with the keyring as default, which keeps the desktop app
working unchanged.

## Not in this change

- Channel session tokens and the license session still use their current
  storage. They move to `SecretStore` in #230 and later tickets.
- Wiring `--secret-store` into the `rustsale-worker` / sidecar argument parsers
  (they can call `SecretStoreConfig::resolve` with their `argv`).
