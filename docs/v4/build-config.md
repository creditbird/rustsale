# Build-time Supabase config and key guard (RS-V4 W0-cfg, issue #169)

Replaces `Util.supabaseConfig` and the three guards of `native/build.rs` / `native/build_env.rs` (#88, #103, #116), so they survive when
`native/` is deleted (plan `phase2-tsx-migration-plan.md` section 3.1, condition 9). `native/build.rs` is **unchanged** and stays until the FINAL issue (#190).

## How it works

`bun scripts/v4/build-config/build-config.ts [--release] [--out <file>] [--root <repo>]`

1. Reads `VITE_SUPABASE_URL` and `VITE_SUPABASE_ANON_KEY` from the environment, then `app/.env`, `native/.env`, repo-root `.env` (same precedence and the same `.env` syntax as `build_env.rs`: `export`, quotes, `#` comments; `.env.example` placeholders do not count).
2. Rules (messages are the Rust ones; they name the variable only, never a value):
   - a key that is not public (`sb_secret_`, or a JWT whose `role` is not `anon`) stops **every** build, dev and release, also with `RUSTSALE_DEV_BUILD=1`;
   - a **release** build (`--release` or `RUSTSALE_BUILD_PROFILE=release`; `packaging/linux/build.sh` always passes it) without a usable `https://` URL and a valid key stops, unless `RUSTSALE_DEV_BUILD=1`;
   - only a validated key, together with an `https://` URL, is written. Anything else writes `buildConfig = null` (dev builds: license sync off).
3. Writes `app/stores/buildConfig.generated.ts` (git-ignored). `app/stores/license.ts` imports it **statically**.

Fail closed (Alice R1): the module is written to a temp file and renamed on success; on any failure the previous module is deleted. A build that skipped the guard has no module and does not compile.

## Where it runs

| Path | When |
|---|---|
| `packaging/linux/build.sh` | after `assert_supabase_settings`, before `nsh package` (`generate_build_config` in `common.sh`) |
| `packaging/linux/build-deb-container.sh` | on the host, output copied into the container's source tree (`git archive` does not carry git-ignored files) |
| CI job `nsh` | dev profile, before `nsh test` / `nsh check` |
| `app/shots/run.sh` | dev profile, before the screenshot run |
| Developers | run `bun scripts/v4/build-config/build-config.ts` once (and after changing `.env`) before `nsh check` / `nsh test` / `nsh dev` |

Not verified: whether NSH offers a pre-build hook. Until it does, `nsh package` must be called through `packaging/linux/build*.sh` (or after the generator) so the guard has run.

## Tests and gates

- `bun test scripts/v4/build-config`: `validate.test.ts` is a 1:1 port of every test in `native/build_env.rs` (R3: quoted value with inline comment, `export` prefix, an env var holding two tokens, #112 N1, #119 N1-N2), `build-config.test.ts` runs the four fixtures (secret key, `service_role` JWT, valid anon/publishable key, missing in release) through `plan()` and the real CLI, `check-env-reads.test.ts` covers R2. Fixtures are made up and built at run time; assertions report a label, never a key.
- `check-env-reads.ts` (R2): app TS/TSX (tests and the generated module excluded) must not mention `VITE_SUPABASE_*` or read `import.meta.env` / `process.env` / `Bun.env`.
- `ci-fail-on-secret.sh`: runs the real packaging entry with secret fixtures and asserts non-zero exit, no module (a stale one is deleted), `nsh package` never reached, no key in the output; a valid anon key is the positive control.

The scripts live in `scripts/v4/build-config/`, not `app/scripts/`: `nsh test` runs every `*.test.ts` under `app/`, which would pick up the bun tests, and `app/tsconfig.json` type-checks every `.ts` there.
