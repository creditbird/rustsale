# Build-Time Supabase Config & Secret Guard

RSale validates and bakes public Supabase release settings at build time via [`scripts/v4/build-config/build-config.ts`](../../scripts/v4/build-config/build-config.ts) (TypeScript/Bun) and [`scripts/v4/build-rul-license-worker.sh`](../../scripts/v4/build-rul-license-worker.sh) (pure Rul), ensuring no secret keys can leak into client bundles and no release ships without login settings.

## How It Works

```bash
bun scripts/v4/build-config/build-config.ts [--release] [--out <file>] [--root <repo>]
```

1. **Resolution order:** Environment (`VITE_SUPABASE_URL`, `VITE_SUPABASE_ANON_KEY`) -> `app/.env` -> repo-root `.env` (`export`, quotes, `#` comments supported; `.env.example` placeholders are ignored).
2. **Fail-closed rules** (errors print only variable names, never values):
   - Any non-public key (`sb_secret_*` or a JWT whose `role` is not `anon`) **stops every build** (dev and release, even with `RUSTSALE_DEV_BUILD=1`).
   - A **release** build (`--release` or `RUSTSALE_BUILD_PROFILE=release`) without a valid `https://` URL and valid anon key **stops** unless `RUSTSALE_DEV_BUILD=1` is set for a deliberate demo artifact.
   - Only validated values are written; dev builds without settings emit `buildConfig = null`.
3. **Generated outputs:**
   - Writes `app/stores/buildConfig.generated.ts` (git-ignored) atomically via temp file + `rename` (deleted on failure so skipped guards fail compilation).
   - Packaging scripts (`packaging/linux/common.sh`) export validated `RUSTSALE_SUPABASE_URL` / `RUSTSALE_SUPABASE_ANON_KEY` to `scripts/v4/build-rul-license-worker.sh`, which bakes them into `rustsale-license-worker` at compile time and verifies presence via `assert_supabase_baked`.

## Where It Runs

| Path | Mode |
|---|---|
| `packaging/linux/build.sh`, `build-deb-container.sh`, `build-arch-container.sh` | `--release` (plus `assert_supabase_settings` & `assert_supabase_baked`) |
| CI (`nsh-v4-app-no-rust.yml`, `build-deb.yml`) | Dev profile for `nsh check`/`nsh test`; release or `RUSTSALE_DEV_BUILD=1` for packaging |
| Local dev | Run `bun scripts/v4/build-config/build-config.ts` once (and after changing `.env`) before `nsh check` / `nsh test` |

## Tests & Static Guards

```bash
bun test scripts/v4/build-config
scripts/v4/build-config/ci-fail-on-secret.sh
```

- `validate.test.ts` & `build-config.test.ts`: validate `.env` parsing, secret key rejection, `service_role` JWT rejection, and missing release config failure.
- `check-env-reads.ts`: enforces that `app/` TSX (outside tests and `buildConfig.generated.ts`) never reads `VITE_SUPABASE_*`, `import.meta.env`, `process.env`, or `Bun.env`.
- `ci-fail-on-secret.sh`: exercises real packaging entrypoints with synthetic secret fixtures and asserts non-zero exit with zero echoed key values.
