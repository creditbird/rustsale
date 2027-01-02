# RSale (`rsale`, formerly `rustsale-v4`) Linux Packages (GTK 4 / NSH `v0.10.1`)

The Linux desktop release is the native GTK 4 host built by `nsh package --target linux` (NSH `v0.10.1`, `0` Rust) bundled with all **16 pure-Rul `v1.3.1` binaries** and the `cloak-runtime` Google Maps sidecar (package version `0.1.0-71`).
The v4 runner links `libgtk-4.so.1` (and the usual GTK/pango/cairo libraries) at load time (`DT_NEEDED`), so a missing
library stops the binary before it starts. WebKitGTK 6.0 is lazy-loaded via `dlopen` on demand (never `DT_NEEDED`). The
packages here declare those dependencies, which the plain nsh `.tar.gz` does not.

| Format | Files | Declares |
|---|---|---|
| `.deb` (Debian 13, Ubuntu 24.04) | `build-deb-container.sh` (runs `build-deb.sh` inside the distro) | `Depends` from `dpkg-shlibdeps` + `libsqlite3-0`, `zlib1g`, `libgdk-pixbuf-2.0-0`; `Recommends: libsecret-tools, webp-pixbuf-loader`; `Suggests: libwebkitgtk-6.0-4` |
| Arch `PKGBUILD` | `PKGBUILD` + `build-tarball.sh` | `depends=(gtk4 gdk-pixbuf2 libssl.so=3-64 libcrypto.so=3-64 glibc sqlite zlib)` (pacman pulls `openssl-3`: Arch's `openssl` 4.x has no `libssl.so.3`, RS #489), `optdepends=(webkitgtk-6.0)` |
| `.rpm` (Fedora) | `rsale.spec`, `build-rpm.sh` | `Requires: gtk4 >= 4.14, gdk-pixbuf2, glibc >= <floor read from the runner by build-rpm.sh>, libssl.so.3()(64bit), libcrypto.so.3()(64bit), sqlite-libs, zlib` (RS #502: OpenSSL 3 sonames, as in the PKGBUILD); `Suggests: webkitgtk6.0` |

Install tree (the same in all three): `/opt/rsale/` (runner `RSale`, bundle, all 16 pure-Rul binaries, and the `cloak-runtime` sidecar), `/usr/bin/rsale` (POSIX `#!/bin/sh` launcher: sets `MALLOC_ARENA_MAX=2` and `MALLOC_TRIM_THRESHOLD_=131072`, moves the old data directory `~/.local/share/rustsale-v4` to `~/.local/share/rsale` once (atomic rename, never copy; see `rsale-launcher.sh`), then `exec /opt/rsale/RSale`; compat symlink `/usr/bin/rustsale-v4`), `/usr/bin/rsale-cli` (CLI binary at `/opt/rsale/rsale-cli`; legacy compat symlinks `/usr/bin/rustsale`, `/usr/bin/rustsale-cli` point to it), `/usr/bin/rsale-mcp` (thin MCP server at `/opt/rsale/rsale-mcp`; compat `/usr/bin/rustsale-mcp`), `/usr/bin/rsale-daemon`, `/usr/bin/rsale-kelvot-sync` (RSale → KELVOT ERP CRM sync CLI, optional prebuilt env `RSALE_KELVOT_SYNC`), + pure-Rul workers (`rsale-rul-worker`, `rsale-zalo-worker`, `rsale-wa-worker`, `rsale-tg-worker`, `rsale-email-worker`, `rsale-webhook-worker`, `rsale-media-worker`, `rsale-scraper-worker`, `rsale-util-worker`, `rsale-license-worker`, `rsale-fb-poller`, `rsale-campaign-scheduler`),
`/usr/share/applications/com.rsale.crm.desktop`, `/usr/share/icons/hicolor/512x512/apps/rsale.png`.
*(Note: in the headless container without a GUI, `/usr/bin/rsale` links to `rsale-cli` instead; see [`packaging/container/README.md`](../container/README.md).)*
The package `rsale` replaces the earlier `rustsale-v4` package in place (Provides/Conflicts/Replaces; `pacman -U` / `dpkg -i` / `dnf` upgrade over it, one menu icon). These names differ from the retired v3 package (`rustsale`, `/opt/rustsale`, `com.rustsale.crm.v3.desktop`), so v3 and v4 install side by side (issue #248).

## Build

```sh
# one machine, heavy job: nsh package (prebuilt runtime, 0 Rust), pure-Rul workers, then .deb + tarball (+ .rpm if rpmbuild exists)
heavy-job <you> "RS: linux package" -- packaging/linux/build.sh [out-dir]

# or from an nsh output you already have:
packaging/linux/build-deb.sh     <nsh-output-dir> <out-dir>
packaging/linux/build-tarball.sh <nsh-output-dir> <out-dir>   # then copy PKGBUILD next to it and run makepkg
packaging/linux/build-rpm.sh     <nsh-output-dir> <out-dir>   # needs rpmbuild (or a Fedora container)
```

Without `dpkg-deb` (Arch, for example) `build-deb.sh` assembles the archive with `ar` and `tar`.
`build-*.sh` refuse a runner that carries `Demo.seed`/`Demo.prepare`, and `build.sh` refuses `RUSTSALE_DEMO=1`.

## The scraper sidecar (issue #111)

Google Maps scraping runs in a compiled sidecar, `cloak-runtime` (CloakBrowser, version pinned in `package.json`). The scraper worker finds it
at `<dir of the runner>/cloak-runtime`, so every package puts it at
`/opt/rsale/cloak-runtime`; without it no scrape job can start.

- `build-sidecar.sh <app-dir>` compiles it (`bun`, about 10 s, 83 MB) through `scripts/build-cloak-runtime.ts`, which runs
  `scripts/assert-portable-sidecar.ts` and, off CI, `scripts/smoke-test-compiled-sidecar.ts` (clean room: launches Chromium, evaluates a script).
  `build.sh` calls it right after `nsh package`; `build-deb-container.sh` builds it once on the host and copies it in.
- `stage_tree` (used by every package script) refuses a tree whose `cloak-runtime` is missing, not executable, not an ELF file, under
  10 MB (a stub) or carries a build path. `test-sidecar-gate.sh <sidecar>` checks those refusals; Linux releases are packaged and verified via [`.github/workflows/build-deb.yml`](../../.github/workflows/build-deb.yml).
- The browser itself (Chromium) is not in the package: CloakBrowser downloads it on the first job into its cache (`~/.cloakbrowser`).

## Where each package runs (checked 24/11/2026)

The runner is linked against the libraries of the machine that built it (here Arch: glibc 2.44, OpenSSL 4).
`build-deb.sh` writes that floor into `Depends` (`libc6 (>= 2.44)`) and warns about `libssl.so.4`.

| Target | Result |
|---|---|
| Arch Linux (clean container, `pacman -U`) | pulls `gtk4`, `openssl-3` (the Rul binaries need `libssl.so.3`); `ldd` of every binary in `/opt/rsale` has no `not found`; the app starts and keeps running under Xvfb |
| Fedora 44 and 45 (clean containers, `dnf install ./rsale-*.rpm` of the `.rpm` built from the `ubuntu:24.04` binaries, RS #502) | installs; `Requires` are `glibc >= 2.39` (read from the runner by `build-rpm.sh`), `libssl.so.3()(64bit)`, `libcrypto.so.3()(64bit)`; `ldd` of every ELF under `/opt/rsale` (subdirectories included) has no `not found`. Before RS #502 the spec asked for `glibc >= 2.44` and `libssl.so.4` and `dnf` refused the install (`nothing provides libssl.so.4()(64bit)`). The `rpm` job of `build-deb.yml` runs this check (`verify-rpm-install.sh`) |
| Ubuntu 24.04 (glibc 2.39, OpenSSL 3) | the Arch-built `.deb` is refused (`libc6 (>= 2.44)`, and the binary needs `libssl.so.4`). The `.deb` built in `ubuntu:24.04` (`build-deb-container.sh`) installs in a clean `ubuntu:24.04`, `ldd` has no `not found`, and the app keeps running for 15 s under Xvfb |
| Debian 13 (glibc 2.41, OpenSSL 3.5) | the `.deb` built in `debian:13` installs in a clean `debian:13`, `ldd` has no `not found`, the app keeps running for 15 s under Xvfb |

### Upgrading from `rustsale-v4` to `rsale` (Arch)

Since RS #484 the Arch package is called `rsale` (it `provides`, `conflicts` with and `replaces` `rustsale-v4`).
`pacman -U` then asks whether to remove the old package. To answer that prompt automatically use `--ask 4`
(`4` is the "answer yes to conflict/removal questions" bit of `pacman --ask`):

```sh
sudo pacman -U --ask 4 rsale-0.1.0-71-x86_64.pkg.tar.zst
```

- Tested in a clean `archlinux:latest` (20/12/2026, RS #489): `rustsale-v4 0.1.0-36` installed, then `pacman -U --ask 4 --noconfirm rsale-*.pkg.tar.zst` removes `rustsale-v4`, pulls `openssl-3` and installs `rsale`; without `--ask 4` the conflict question defaults to No and the transaction stops.
- Close RSale first, or reopen it after the install: a running app keeps using the old binaries until it is restarted.
- Back up `~/.local/share/rsale/rsale.db` (or legacy `~/.local/share/rustsale-v4/rustsale.db` and any per-user `~/.local/share/rsale/users/<user_id>/rsale.db` via `sqlite3 <db> ".backup '<copy>'"`, then `PRAGMA integrity_check`) before installing.
- Environment variables prefer `RSALE_*` (with `RUSTSALE_*` kept as backward-compatible fallback). The database is named `rsale.db` (legacy `rustsale.db` is migrated automatically on startup), and Google-authenticated accounts isolate local data under `~/.local/share/rsale/users/<user_id>/`. Linux packages inject `"dataDir":"${homeDir}/.local/share/rsale"` into `/opt/rsale/nsh/app.json` at staging time so Linux keeps `~/.local/share/rsale` while `app/nsh.json` uses OS defaults on macOS and Windows.

A runner is only installable on a distro at least as new as the machine that built it, so the `.deb` is built inside the target distro
(issue #57):

```sh
# one distro at a time (0 Rust toolchain; uses prebuilt nsh runtime + pure-Rul workers)
HEAVY_JOB_WAIT=5400 heavy-job <you> "RS: deb debian13" -- packaging/linux/build-deb-container.sh debian:13 [out-dir]
HEAVY_JOB_WAIT=5400 heavy-job <you> "RS: deb ubuntu2404" -- packaging/linux/build-deb-container.sh ubuntu:24.04 [out-dir]
```

The script builds `container/Containerfile.deb` (the distro's `libwebkitgtk-6.0-dev`, `libgtk-4-dev`, `libssl-dev`, GStreamer dev
packages, 0 Rust), copies the committed tree, host `nsh` home, and pure-Rul workers (`rsale-wa-worker`, etc.) in, runs `nsh package --target linux`, then
`build-deb.sh`. With `dpkg-shlibdeps` present `build-deb.sh` takes `Depends` from the distro (so `libssl3t64`, not a hand-written
OpenSSL name); without it (Arch) it keeps the hand-written list. Commit first: only `HEAD` is built, not uncommitted edits.

## Build-time settings (not in the repo)

The release reads two values when it is built, never at run time:

| Variable | What |
|---|---|
| `VITE_SUPABASE_URL` | Supabase project URL (`https://<ref>.supabase.co`) |
| `VITE_SUPABASE_ANON_KEY` | the project's public anon key |

Set them in the shell that runs the build, or put them in a `.env` at `app/.env` or the repo root (git-ignored, mode 0600; start
from `.env.example`). The environment wins over `.env` unless its value is blank or a placeholder; `app/.env`, if
present, is read before the repo-root `.env` (both `scripts/v4/build-config/build-config.ts` and `packaging/linux/common.sh`
use the same search order). Neither `.env` file is copied into build containers; the host packaging scripts run
`generate_build_config` (`build-config.ts --release`) to validate and block secret keys (`sb_secret_*` or non-`anon` JWTs),
then `export_supabase_env` exports validated `VITE_SUPABASE_*` and `RUSTSALE_SUPABASE_*` by env-var name only.
`scripts/v4/build-rul-license-worker.sh` bakes `RUSTSALE_SUPABASE_URL` and `RUSTSALE_SUPABASE_ANON_KEY` into `rsale-license-worker` at build time.

A release package must be able to log in (issue #88, after the v2 deploy of PR #84 shipped without `.env`), so a
build without usable values stops instead of producing a package:

| Where | Check | Without the values |
|---|---|---|
| `build-config.ts --release` (`generate_build_config`, run by `build.sh`, `build-deb-container.sh`, `build-arch-container.sh`) | URL is `https://`, key is non-empty, not a secret key (`sb_secret_*` / non-`anon` JWT), no line break; deletes stale `buildConfig.generated.ts` on error | build stops with missing/rejected variable names |
| `build.sh`, `build-deb-container.sh`, `build-arch-container.sh` (`assert_supabase_settings`, before container build) | URL is `https://`, key not empty or placeholder | `refusing to package: the Supabase settings are not usable` |
| `build-deb.sh`, `build-tarball.sh`, `build-rpm.sh` (`assert_supabase_baked`, after build) | `rsale-license-worker` (when staged, else runner) contains the exact URL and anon key given to the build | `refusing to package: ... does not contain the build's VITE_SUPABASE_URL` |

On success they print only `supabase settings: baked into rsale-license-worker (url + anon key found, values not shown)`; no
value is ever printed. `nsh check`, `nsh test`, and `bun test` run without release secrets, so CI stays green.
For a **Community self-build** package (AGPL-3.0, startup license gate disabled automatically), set `RUSTSALE_DEV_BUILD=1`: every billing check then only warns, and the built app runs directly without requiring a license server.
Do not commit real values; the anon key is public by design but still belongs to the official release configuration, not the source.

## Check an installed package

```sh
dpkg -s rsale | grep Depends           # or: pacman -Qi rsale | grep Depends
readelf -d /opt/rsale/RSale | grep NEEDED
ldd /opt/rsale/RSale | grep 'not found'    # must print nothing
```

`libgtk-4.so.1` and the other libraries in `NEEDED` correspond to the declared packages. WebKit is not among them.
