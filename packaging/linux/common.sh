#!/usr/bin/env bash
# Shared by the package scripts: finds the runner in an `nsh package --target linux` output directory and
# stages the install tree (/opt/rsale, /usr/bin/rsale (GUI launcher), /usr/bin/rsale-*, compat links, .desktop, icon).
# shellcheck shell=bash
set -euo pipefail

# RS #484: the package, install dir, launcher, app id and icon are all `rsale` / `com.rsale.crm`. The old package `rustsale-v4`
# (/opt/rustsale-v4, com.rustsale.crm.v4.desktop) is replaced in place: the PKGBUILD / .deb / .rpm declare Provides, Conflicts and
# Replaces (and Breaks on Debian) for `rustsale-v4`. The v3 package (`rustsale`, /opt/rustsale) is a different product, untouched.
# APP_ID is the app id of app/nsh.json: the desktop file's StartupWMClass must equal it.
PKG_NAME=rsale
INSTALL_DIR=/opt/rsale
BIN_NAME=rsale
APP_ID=com.rsale.crm
ICON_NAME=rsale
# Names of the retired v4 package that stay resolvable as compat links (RS #484): GUI launcher, CLI, MCP.
LEGACY_PKG_NAME=rustsale-v4
# The GTK4 floor the v4 runner links against.
GTK_MIN=4.14

here() { cd "$(dirname "${BASH_SOURCE[0]}")" && pwd; }
HERE="$(here)"
REPO="$(cd "$HERE/../.." && pwd)"

# The app version, from app/nsh.json (single source of truth).
app_version() {
  sed -n 's/^[[:space:]]*"version":[[:space:]]*"\([^"]*\)".*/\1/p' "$REPO/app/nsh.json" | head -n1
}

# The Linux package revision, from packaging/linux/PKGBUILD (single source of truth for Arch pkgrel and Debian revision).
pkg_release() {
  local rel
  rel="${PKG_RELEASE:-$(sed -n 's/^pkgrel=\([0-9][0-9]*\).*/\1/p' "$HERE/PKGBUILD" | head -n1)}"
  printf '%s\n' "${rel:-1}"
}

# Full Linux package version (<upstream>-<pkgrel>, e.g. 0.1.0-71) shared by .deb and Arch packages.
deb_version() {
  printf '%s-%s\n' "$(app_version)" "$(pkg_release)"
}

# The runner binary inside the nsh output directory: the one ELF file named like the app.
find_runner() {
  local dir="$1" f
  for f in "$dir"/RSale "$dir"/rsale "$dir"/RustSale "$dir"/rustsale; do
    if [[ -f "$f" && -x "$f" ]]; then printf '%s\n' "$f"; return 0; fi
  done
  echo "no RSale runner in $dir (expected RSale from: nsh package --target linux)" >&2
  return 1
}

# The compiled cloak-runtime sidecar must sit next to the runner: default_sidecar_path() looks for
# <dir of the runner>/cloak-runtime first, and falls back to a path that does not exist (issue #111).
# Same leak check as scripts/assert-portable-sidecar.ts, without needing bun (the .deb is staged in a container too).
assert_sidecar() {
  local dir="$1" f="$1/cloak-runtime" magic
  [[ -f "$f" && -x "$f" ]] || { echo "refusing to package: no executable cloak-runtime next to the runner in $dir (issue #111; build it with packaging/linux/build-sidecar.sh)" >&2; return 1; }
  magic="$(head -c 4 "$f" | od -An -c | tr -d ' ')"
  [[ "$magic" == '177ELF' ]] || { echo "refusing to package: $f is not an ELF binary" >&2; return 1; }
  [[ "$(stat -c %s "$f")" -gt 10000000 ]] || { echo "refusing to package: $f is smaller than 10 MB (a stub, not the compiled sidecar)" >&2; return 1; }
  if grep -aqF -e 'playwright-core/package.json' -e 'playwright-core\package.json' "$f"; then
    echo "refusing to package: $f carries a build path (playwright-core/package.json), see scripts/assert-portable-sidecar.ts" >&2
    return 1
  fi
}

# RS #743: verifies an RLFX shared library has 0 dynamic `fork` symbols (nm -D / readelf --dyn-syms -W).
assert_rlfx_no_fork() {
  local f="$1"
  if command -v nm >/dev/null 2>&1; then
    if nm -D "$f" 2>/dev/null | grep -Eq '\bfork(@|$)'; then
      echo "refusing to package: $f unexpectedly references dynamic symbol fork" >&2
      return 1
    fi
  fi
  if command -v readelf >/dev/null 2>&1; then
    if readelf --dyn-syms -W "$f" 2>/dev/null | grep -Eq '\bfork(@|$)'; then
      echo "refusing to package: $f unexpectedly references dynamic symbol fork" >&2
      return 1
    fi
  fi
}

# RS #742: validates the in-process RLFX v1 worker shared library (librsale_worker.so):
# must be a regular ELF shared object (ET_DYN) with 0 missing libs and 0 GUI libs.
assert_worker_lib() {
  local f="$1" magic
  [[ -f "$f" ]] || { echo "refusing to package: missing worker shared library $f" >&2; return 1; }
  magic="$(head -c 4 "$f" | od -An -c | tr -d ' ')"
  [[ "$magic" == '177ELF' ]] || { echo "refusing to package: $f is not an ELF binary" >&2; return 1; }
  if command -v readelf >/dev/null 2>&1; then
    if ! readelf -h "$f" 2>/dev/null | grep -Eq 'Type:[[:space:]]+DYN\b'; then
      echo "refusing to package: $f is not an ELF shared object (ET_DYN)" >&2
      return 1
    fi
  fi
  if command -v ldd >/dev/null 2>&1; then
    local ldd_out
    ldd_out="$(ldd "$f" 2>&1 || true)"
    if grep -q 'not found' <<<"$ldd_out"; then
      echo "refusing to package: $f has missing shared libraries:" >&2
      grep 'not found' <<<"$ldd_out" >&2
      return 1
    fi
    if grep -iE 'libgtk-4|libwebkit|libX11' <<<"$ldd_out"; then
      echo "refusing to package: $f unexpectedly links GUI libraries" >&2
      return 1
    fi
  fi
}

# RS #743: validates the in-process RLFX v1 media shared library (librsale_media.so):
# must be a regular ELF shared object (ET_DYN), 0 missing libs, 0 dynamic fork symbols.
# Allowed: libgdk_pixbuf-2.0, libglib-2.0, libgobject-2.0, libgio-2.0 (media_thumb.rul).
# Forbidden: GTK/GDK/WebKit/Cairo/Pango/X11/XCB/Wayland/Qt/GL/Vulkan/Pulse/ALSA/DBus.
assert_media_lib() {
  local f="$1" magic
  [[ -f "$f" ]] || { echo "refusing to package: missing media shared library $f" >&2; return 1; }
  magic="$(head -c 4 "$f" | od -An -c | tr -d ' ')"
  [[ "$magic" == '177ELF' ]] || { echo "refusing to package: $f is not an ELF binary" >&2; return 1; }
  if command -v readelf >/dev/null 2>&1; then
    if ! readelf -h "$f" 2>/dev/null | grep -Eq 'Type:[[:space:]]+DYN\b'; then
      echo "refusing to package: $f is not an ELF shared object (ET_DYN)" >&2
      return 1
    fi
  fi
  if command -v ldd >/dev/null 2>&1; then
    local ldd_out
    ldd_out="$(ldd "$f" 2>&1 || true)"
    if grep -q 'not found' <<<"$ldd_out"; then
      echo "refusing to package: $f has missing shared libraries:" >&2
      grep 'not found' <<<"$ldd_out" >&2
      return 1
    fi
    if grep -iE 'libgtk|libgdk-4|libgdk-3|libwebkit|libcairo|libpango|libx11|libxcb|libwayland|libqt|libgl\.|libglx|libvulkan|libpulse|libalsa|libasound|libdbus' <<<"$ldd_out"; then
      echo "refusing to package: $f unexpectedly links forbidden GUI libraries" >&2
      return 1
    fi
  fi
  assert_rlfx_no_fork "$f"
}

# RS #743/#744: validates strict headless RLFX v1 shared libraries (librsale_util.so, librsale_campaigns.so,
# librsale_fb_poller.so, librsale_license.so): must be a regular ELF shared object (ET_DYN), 0 missing libs,
# 0 GUI/GLib/GDK/X11/Wayland/Qt/Audio/DBus libs, 0 dynamic fork symbols.
_assert_strict_rlfx_lib() {
  local label="$1" f="$2" magic
  [[ -f "$f" ]] || { echo "refusing to package: missing ${label} shared library $f" >&2; return 1; }
  magic="$(head -c 4 "$f" | od -An -c | tr -d ' ')"
  [[ "$magic" == '177ELF' ]] || { echo "refusing to package: $f is not an ELF binary" >&2; return 1; }
  if command -v readelf >/dev/null 2>&1; then
    if ! readelf -h "$f" 2>/dev/null | grep -Eq 'Type:[[:space:]]+DYN\b'; then
      echo "refusing to package: $f is not an ELF shared object (ET_DYN)" >&2
      return 1
    fi
  fi
  if command -v ldd >/dev/null 2>&1; then
    local ldd_out
    ldd_out="$(ldd "$f" 2>&1 || true)"
    if grep -q 'not found' <<<"$ldd_out"; then
      echo "refusing to package: $f has missing shared libraries:" >&2
      grep 'not found' <<<"$ldd_out" >&2
      return 1
    fi
    if grep -iE 'libgtk|libgdk|libglib|libgobject|libgio|libwebkit|libcairo|libpango|libx11|libxcb|libwayland|libqt|libgl\.|libglx|libvulkan|libpulse|libalsa|libasound|libdbus' <<<"$ldd_out"; then
      echo "refusing to package: $f unexpectedly links forbidden GUI/GLib/DBus libraries" >&2
      return 1
    fi
  fi
  assert_rlfx_no_fork "$f"
}

# RS #743: validates the in-process RLFX v1 util shared library (librsale_util.so).
assert_util_lib() {
  _assert_strict_rlfx_lib "util" "$1"
}

# RS #744: validates the in-process RLFX v1 campaigns shared library (librsale_campaigns.so).
assert_campaigns_lib() {
  _assert_strict_rlfx_lib "campaigns" "$1"
}

# RS #744: validates the in-process RLFX v1 fb_poller shared library (librsale_fb_poller.so).
assert_fb_poller_lib() {
  _assert_strict_rlfx_lib "fb_poller" "$1"
}

# RS #744: validates the in-process RLFX v1 license shared library (librsale_license.so).
assert_license_lib() {
  _assert_strict_rlfx_lib "license" "$1"
}

# RS #598: the agent skill ships read-only with the package, next to the daemon (which serves it at GET /skill.md)
# and under /usr/share. Single source: skills/rsale/SKILL.md. Nothing is ever written under $HOME.
stage_skill() {
  local root="$1" src="$REPO/skills/rsale/SKILL.md" dest
  [[ -f "$src" && ! -L "$src" && -s "$src" ]] || { echo "refusing to package: missing $src (RS #598)" >&2; return 1; }
  [[ "$(stat -c %s "$src")" -le 65536 ]] || { echo "refusing to package: $src is larger than 64 KiB (the daemon would not serve it)" >&2; return 1; }
  for dest in "$INSTALL_DIR" /usr/share/rsale; do
    # cp -a of an unpacked install dir may already have put a copy there; replace it with the repo's file.
    rm -rf "$root$dest/skills/rsale/SKILL.md"
    install -D -m 0644 "$src" "$root$dest/skills/rsale/SKILL.md"
  done
}

# RS #740: app/nsh.json omits "dataDir" so macOS and Windows use OS defaults, while Linux packages keep
# ~/.local/share/rsale for 100% compatibility with existing installs and rsale-launcher.sh migration.
# Idempotently ensures staged nsh/app.json sets "dataDir":"${homeDir}/.local/share/rsale" using python3, jq, or POSIX awk.
ensure_linux_data_dir() {
  local app_json="$1"
  local target_dir='${homeDir}/.local/share/rsale'
  local tool="${RSALE_JSON_TOOL:-}"
  local tmp
  [[ -f "$app_json" ]] || { echo "ensure_linux_data_dir: missing $app_json" >&2; return 1; }

  if [[ -z "$tool" ]]; then
    if command -v python3 >/dev/null 2>&1; then
      tool="python3"
    elif command -v jq >/dev/null 2>&1; then
      tool="jq"
    else
      tool="awk"
    fi
  fi

  tmp="$(mktemp "$(dirname "$app_json")/.app.json.XXXXXX")"
  case "$tool" in
    python3)
      if ! python3 -I - "$app_json" "$tmp" "$target_dir" <<'PYEOF'
import json
import os
import sys

src, dst, target = sys.argv[1], sys.argv[2], sys.argv[3]
with open(src, "r", encoding="utf-8") as f:
    data = json.load(f)
if not isinstance(data, dict):
    sys.stderr.write(f"ensure_linux_data_dir: {src} is not a JSON object\n")
    sys.exit(1)
cur = data.get("dataDir")
if isinstance(cur, str) and cur.strip():
    os.unlink(dst)
    sys.exit(0)
data["dataDir"] = target
with open(dst, "w", encoding="utf-8") as f:
    json.dump(data, f, ensure_ascii=False, separators=(",", ":"))
    f.write("\n")
os.chmod(dst, 0o644)
os.replace(dst, src)
PYEOF
      then
        rm -f "$tmp"
        return 1
      fi
      ;;
    jq)
      if ! jq -e 'type == "object"' "$app_json" >/dev/null 2>&1; then
        rm -f "$tmp"
        echo "ensure_linux_data_dir: $app_json is not a valid JSON object" >&2
        return 1
      fi
      if jq -e '(.dataDir | type == "string") and ((.dataDir | gsub("^[[:space:]]+|[[:space:]]+$"; "")) != "")' "$app_json" >/dev/null 2>&1; then
        rm -f "$tmp"
        return 0
      fi
      if ! jq -c --arg dd "$target_dir" '. + {dataDir: $dd}' "$app_json" > "$tmp"; then
        rm -f "$tmp"
        return 1
      fi
      chmod 0644 "$tmp"
      mv -f "$tmp" "$app_json"
      ;;
    awk)
      local rc=0
      awk -v dd="$target_dir" '
        BEGIN { buf = "" }
        { buf = buf (NR > 1 ? "\n" : "") $0 }
        END {
          gsub(/^[[:space:]]+|[[:space:]]+$/, "", buf)
          if (substr(buf, 1, 1) != "{" || substr(buf, length(buf), 1) != "}") {
            print "ensure_linux_data_dir: invalid JSON object" > "/dev/stderr"
            exit 1
          }
          if (buf ~ /"dataDir"[[:space:]]*:[[:space:]]*"[^"[:space:]][^"]*"/) {
            exit 2
          }
          if (buf ~ /"dataDir"[[:space:]]*:[[:space:]]*(null|"[[:space:]]*")/) {
            sub(/"dataDir"[[:space:]]*:[[:space:]]*(null|"[[:space:]]*")/, "\"dataDir\":\"" dd "\"", buf)
            print buf
            exit 0
          }
          inner = substr(buf, 2, length(buf) - 2)
          gsub(/^[[:space:]]+|[[:space:]]+$/, "", inner)
          if (inner == "") {
            print "{\"dataDir\":\"" dd "\"}"
          } else {
            sub(/[[:space:]]*\}[[:space:]]*$/, ",\"dataDir\":\"" dd "\"}", buf)
            print buf
          }
        }
      ' "$app_json" > "$tmp" || rc=$?
      if [[ "$rc" -eq 2 ]]; then
        rm -f "$tmp"
        return 0
      elif [[ "$rc" -ne 0 ]]; then
        rm -f "$tmp"
        return "$rc"
      fi
      chmod 0644 "$tmp"
      mv -f "$tmp" "$app_json"
      ;;
    *)
      rm -f "$tmp"
      echo "ensure_linux_data_dir: unsupported RSALE_JSON_TOOL=$tool" >&2
      return 1
      ;;
  esac
}

# Copies the nsh output into $2$INSTALL_DIR and adds the launcher, desktop file and icon.
stage_tree() {
  local src="$1" root="$2" runner runner_target
  runner="$(find_runner "$src")"
  assert_sidecar "$src"
  install -d "$root$INSTALL_DIR" "$root/usr/bin" "$root/usr/share/applications" \
    "$root/usr/share/icons/hicolor/512x512/apps"
  cp -a "$src"/. "$root$INSTALL_DIR/"
  if [[ -f "$root$INSTALL_DIR/nsh/app.json" ]]; then
    ensure_linux_data_dir "$root$INSTALL_DIR/nsh/app.json"
  fi
  # The nsh-made .desktop is replaced by ours (it names a path that only exists in the build folder).
  find "$root$INSTALL_DIR" -maxdepth 1 -name '*.desktop' -delete
  runner_target="$INSTALL_DIR/$(basename "$runner")"
  case "$runner_target" in
    *[!A-Za-z0-9._/+:-]*)
      echo "refusing to package: unexpected characters in runner target: $runner_target" >&2
      return 1
      ;;
  esac
  # RS-V4 #400 (M1b), #406 (RSale rebrand), RS #484: /usr/bin/rsale is the POSIX sh launcher (rsale-launcher.sh): malloc arena
  # limits, the one-time data-dir migration rustsale-v4 -> rsale, then exec of the real runner (/proc/self/exe stays /opt/rsale/RSale).
  rm -f "$root/usr/bin/$BIN_NAME" "$root/usr/bin/$LEGACY_PKG_NAME"
  sed "s#@RUNNER@#$runner_target#" "$HERE/rsale-launcher.sh" > "$root/usr/bin/$BIN_NAME"
  chmod 0755 "$root/usr/bin/$BIN_NAME"
  # Compat: the old GUI command name still starts the app (shortcuts, scripts).
  ln -s "$BIN_NAME" "$root/usr/bin/$LEGACY_PKG_NAME"
  # RS-V4 #188: the Rul worker sits next to the runner; /usr/bin makes the bare command name resolve through PATH.
  if [[ -f "$src/rsale-rul-worker" ]]; then
    chmod 0755 "$root$INSTALL_DIR/rsale-rul-worker"
    ln -s "$INSTALL_DIR/rsale-rul-worker" "$root/usr/bin/rsale-rul-worker"
  fi
  # RS #742: in-process RLFX v1 worker shared library sits next to the runner in /opt/rsale/librsale_worker.so
  # (never symlinked into /usr/bin; rsale-rul-worker above stays for rsale-daemon/rsale-cli/rsale-mcp).
  if [[ -f "$src/librsale_worker.so" ]]; then
    assert_worker_lib "$src/librsale_worker.so"
    chmod 0755 "$root$INSTALL_DIR/librsale_worker.so"
  fi
  # RS #743: in-process RLFX v1 media & util shared libraries sit next to the runner in /opt/rsale/
  # (never symlinked into /usr/bin; standalone rsale-media-worker & rsale-util-worker stay for headless/CLI).
  if [[ -f "$src/librsale_media.so" ]]; then
    assert_media_lib "$src/librsale_media.so"
    chmod 0755 "$root$INSTALL_DIR/librsale_media.so"
  fi
  if [[ -f "$src/librsale_util.so" ]]; then
    assert_util_lib "$src/librsale_util.so"
    chmod 0755 "$root$INSTALL_DIR/librsale_util.so"
  fi
  # RS #744: in-process RLFX v1 campaigns, fb_poller & license shared libraries sit next to the runner in /opt/rsale/
  # (never symlinked into /usr/bin; standalone rsale-campaign-scheduler, rsale-fb-poller & rsale-license-worker stay for headless/CLI).
  if [[ -f "$src/librsale_campaigns.so" ]]; then
    assert_campaigns_lib "$src/librsale_campaigns.so"
    chmod 0755 "$root$INSTALL_DIR/librsale_campaigns.so"
  fi
  if [[ -f "$src/librsale_fb_poller.so" ]]; then
    assert_fb_poller_lib "$src/librsale_fb_poller.so"
    chmod 0755 "$root$INSTALL_DIR/librsale_fb_poller.so"
  fi
  if [[ -f "$src/librsale_license.so" ]]; then
    assert_license_lib "$src/librsale_license.so"
    chmod 0755 "$root$INSTALL_DIR/librsale_license.so"
  fi
  # RS-V4 #385: pure-Rul WhatsApp worker (wa-rl, 0 Rust, 0 GTK4/X11) sits next to the runner and links into /usr/bin.
  if [[ -f "$src/rsale-wa-worker" ]]; then
    chmod 0755 "$root$INSTALL_DIR/rsale-wa-worker"
    ln -s "$INSTALL_DIR/rsale-wa-worker" "$root/usr/bin/rsale-wa-worker"
  fi
  # RS-V4 #499: pure-Rul Telegram worker (tg-rl, 0 Rust, 0 GTK4/X11, links libsqlite3 + libcrypto + libz) sits next to the runner and links into /usr/bin.
  if [[ -f "$src/rsale-tg-worker" ]]; then
    chmod 0755 "$root$INSTALL_DIR/rsale-tg-worker"
    ln -s "$INSTALL_DIR/rsale-tg-worker" "$root/usr/bin/rsale-tg-worker"
  fi
  # RS #571: pure-Rul Email worker (IMAP/SMTP, 0 Rust, 0 GTK4/X11, links libsqlite3 + libssl + libcrypto) sits next to the runner and links into /usr/bin.
  if [[ -f "$src/rsale-email-worker" ]]; then
    chmod 0755 "$root$INSTALL_DIR/rsale-email-worker"
    ln -s "$INSTALL_DIR/rsale-email-worker" "$root/usr/bin/rsale-email-worker"
  fi
  # RS #732: pure-Rul Outbound Webhook sidecar (0 Rust, 0 GTK4/X11, links libsqlite3 + libssl + libcrypto) sits next to the runner and links into /usr/bin.
  if [[ -f "$src/rsale-webhook-worker" ]]; then
    chmod 0755 "$root$INSTALL_DIR/rsale-webhook-worker"
    ln -s "$INSTALL_DIR/rsale-webhook-worker" "$root/usr/bin/rsale-webhook-worker"
  fi
  # RS-V4 #348 / RS #457: the pure-Rul CLI (`rsale-cli`), daemon and MCP (`rsale-mcp`) binaries sit next to the GUI runner
  # in /opt/rsale/ and never collide with /opt/rsale/RSale or /usr/bin/rsale (find_runner()).
  # Desktop packages: /usr/bin/rsale is the GUI launcher created above (checked by verify-os-shell-e2e.sh) and is
  # NOT touched here; the CLI is reached as `rsale-cli`.
  # Headless container (Containerfile.headless, no GUI): it links /usr/bin/rsale to rsale-cli itself, not this function.
  # Compat aliases kept for old scripts (RS #484; all resolve to rsale-cli / rsale-mcp / the GUI launcher): /usr/bin/rustsale,
  # /usr/bin/rustsale-cli, /usr/bin/rustsale-mcp, /usr/bin/rustsale-v4. No other rustsale-* name is installed.
  if [[ -f "$src/rsale-cli" ]]; then
    chmod 0755 "$root$INSTALL_DIR/rsale-cli"
    ln -s "$INSTALL_DIR/rsale-cli" "$root/usr/bin/rsale-cli"
    ln -s "$INSTALL_DIR/rsale-cli" "$root/usr/bin/rustsale"
    ln -s "$INSTALL_DIR/rsale-cli" "$root/usr/bin/rustsale-cli"
  fi
  if [[ -f "$src/rsale-daemon" ]]; then
    chmod 0755 "$root$INSTALL_DIR/rsale-daemon"
    ln -s "$INSTALL_DIR/rsale-daemon" "$root/usr/bin/rsale-daemon"
  fi
  if [[ -f "$src/rsale-mcp" ]]; then
    chmod 0755 "$root$INSTALL_DIR/rsale-mcp"
    ln -s "$INSTALL_DIR/rsale-mcp" "$root/usr/bin/rsale-mcp"
    ln -s "$INSTALL_DIR/rsale-mcp" "$root/usr/bin/rustsale-mcp"
  fi
  # RS-V4 #356: pure-Rul Facebook Comment Automation poller (0 GTK4/X11, invoked by desktop Shell and headless container).
  if [[ -f "$src/rsale-fb-poller" ]]; then
    chmod 0755 "$root$INSTALL_DIR/rsale-fb-poller"
    ln -s "$INSTALL_DIR/rsale-fb-poller" "$root/usr/bin/rsale-fb-poller"
  fi
  # RS-V4 #355: pure-Rul Unified Multi-Step Campaign Scheduler (0 GTK4/X11, invoked by desktop Shell and CLI/headless).
  if [[ -f "$src/rsale-campaign-scheduler" ]]; then
    chmod 0755 "$root$INSTALL_DIR/rsale-campaign-scheduler"
    ln -s "$INSTALL_DIR/rsale-campaign-scheduler" "$root/usr/bin/rsale-campaign-scheduler"
  fi
  # RS-V4 #370 (Epic #366): pure-Rul Zalo worker (0 GTK4/X11, invoked by desktop Shell and rsale-daemon).
  if [[ -f "$src/rsale-zalo-worker" ]]; then
    chmod 0755 "$root$INSTALL_DIR/rsale-zalo-worker"
    ln -s "$INSTALL_DIR/rsale-zalo-worker" "$root/usr/bin/rsale-zalo-worker"
  fi
  # RS-V4 #380 (Epic #131): pure-Rul license, util, scraper, and media workers (0 GTK4/X11).
  for wbin in rsale-license-worker rsale-util-worker rsale-scraper-worker rsale-media-worker; do
    if [[ -f "$src/$wbin" ]]; then
      chmod 0755 "$root$INSTALL_DIR/$wbin"
      ln -s "$INSTALL_DIR/$wbin" "$root/usr/bin/$wbin"
    fi
  done
  # RS #565 (built in RS #549): standalone pure-Rul RSale -> KELVOT ERP CRM sync CLI (0 Rust, 0 GTK4/X11, no legacy rustsale-* alias).
  if [[ -f "$src/rsale-kelvot-sync" ]]; then
    chmod 0755 "$root$INSTALL_DIR/rsale-kelvot-sync"
    ln -s "$INSTALL_DIR/rsale-kelvot-sync" "$root/usr/bin/rsale-kelvot-sync"
  fi
  install -m 0644 "$HERE/$APP_ID.desktop" "$root/usr/share/applications/$APP_ID.desktop"
  install -m 0644 "$HERE/$ICON_NAME.png" "$root/usr/share/icons/hicolor/512x512/apps/$ICON_NAME.png"
  stage_skill "$root"
  chmod -R u+rwX,go+rX,go-w "$root"
}

# The newest glibc symbol version the runner needs, e.g. 2.39 (empty when it cannot be read).
min_glibc() {
  readelf -V "$1" 2>/dev/null | grep -o 'GLIBC_[0-9.]*' | sed 's/GLIBC_//' | sort -V | tail -n1
}

# Refuses a runner that carries the demo exports: a release has no Demo.seed.
assert_no_demo() {
  if grep -aq 'Demo\.seed\|Demo\.prepare' "$1"; then
    echo "refusing to package: the runner contains Demo.seed / Demo.prepare (built with RUSTSALE_DEMO or the demo feature)" >&2
    return 1
  fi
}

# Says which libraries the runner needs that the declared packages do not obviously bring along. The runner
# is built on the build machine's libraries, so an OpenSSL 4 soname means it only runs where OpenSSL 4 exists.
warn_needed() {
  local lib
  for lib in $(readelf -d "$1" 2>/dev/null | sed -n 's/.*NEEDED.*\[\(.*\)\]/\1/p' | grep -E '^lib(ssl|crypto)\.so'); do
    echo "warning: the runner needs $lib; Debian 13 and Ubuntu 24.04 ship OpenSSL 3 (libssl.so.3), so this build runs only on OpenSSL-4 systems" >&2
  done
  echo "note: the runner needs glibc >= $(min_glibc "$1"); build on the oldest distro you support" >&2
}

# The Depends line dpkg-shlibdeps works out for the runner, from the shlibs data of the distro it is built on.
# Fails when it finds nothing: an empty Depends would let apt install a package that cannot start.
shlibs_depends() {
  local runner="$1" work="$2" out extra=() f
  shift 2
  # Further executables shipped in the package (Rul worker/daemon/mcp/cli link libsqlite3 dynamically); their libs join Depends.
  for f in "$@"; do
    if [[ -f "$f" && -x "$f" ]]; then extra+=("-e$f"); fi
  done
  mkdir -p "$work/shlibdeps/debian"
  printf 'Source: %s\n\nPackage: %s\nArchitecture: any\n' "$PKG_NAME" "$PKG_NAME" > "$work/shlibdeps/debian/control"
  out="$(cd "$work/shlibdeps" && dpkg-shlibdeps -O -e"$runner" "${extra[@]}" 2>/dev/null | sed -n 's/^shlibs:Depends=//p')"
  [[ -n "$out" ]] || { echo "dpkg-shlibdeps found no dependencies for $runner" >&2; return 1; }
  printf '%s\n' "$out"
}

# ---- Supabase build settings (issue #88): a release package must be able to log in. ----
# The value of VITE_SUPABASE_* in the same order as scripts/v4/build-config/build-config.ts: the environment wins,
# then app/.env, then repo-root .env (KEY=value, optional `export `, optional quotes, # comments). The file is parsed,
# never sourced. Values are only ever compared, never printed.
supabase_value() {
  local key="$1" v="${!1:-}" f files=()
  if ! supabase_is_real "$v"; then
    for f in "$REPO/app/.env" "$REPO/.env"; do [[ -f "$f" ]] && files+=("$f"); done
    v=""
    if (( ${#files[@]} )); then
      v="$(awk -v k="$key" '
        { sub(/\r$/, "") }
        /^[[:space:]]*#/ { next }
        { sub(/^[[:space:]]*export[[:space:]]+/, "") }
        { i = index($0, "="); if (i == 0) next
          name = substr($0, 1, i - 1); gsub(/^[[:space:]]+|[[:space:]]+$/, "", name)
          if (name != k) next
          val = substr($0, i + 1); gsub(/^[[:space:]]+|[[:space:]]+$/, "", val)
          if (val ~ /^"[^"]*"([[:space:]]*(#.*)?)?$/) {
            sub(/^"/, "", val); sub(/"([[:space:]]*(#.*)?)?$/, "", val)
          } else if (val ~ /^\047[^\047]*\047([[:space:]]*(#.*)?)?$/) {
            sub(/^\047/, "", val); sub(/\047([[:space:]]*(#.*)?)?$/, "", val)
          } else if (val ~ /^#/) {
            val = ""
          } else {
            sub(/[[:space:]]+#.*$/, "", val)
          }
          print val; exit }' "${files[@]}")"
    fi
    supabase_is_real "$v" || v=""
  fi
  printf '%s' "$v"
}

# build_env::is_real: not blank (spaces only count as blank) and not a .env.example placeholder.
supabase_is_real() {
  [[ -n "${1//[[:space:]]/}" ]] || return 1
  case "$1" in *your-project-ref*|*your_supabase*|*xyzcompany*) return 1 ;; esac
}

# True when the release may go out without login: RUSTSALE_DEV_BUILD=1 (demo artifacts only).
dev_build() { [[ "${RUSTSALE_DEV_BUILD:-}" == "1" ]]; }

# Fails before the long nsh build when either setting is missing or not usable (names only in the message).
assert_supabase_settings() {
  local url key bad=0
  url="$(supabase_value VITE_SUPABASE_URL)"
  key="$(supabase_value VITE_SUPABASE_ANON_KEY)"
  if [[ -z "$url" ]]; then echo "  - VITE_SUPABASE_URL is missing, empty or the .env.example placeholder" >&2; bad=1
  elif [[ "$url" != https://* ]]; then echo "  - VITE_SUPABASE_URL is not an https:// URL" >&2; bad=1; fi
  if [[ -z "$key" ]]; then echo "  - VITE_SUPABASE_ANON_KEY is missing, empty or the .env.example placeholder" >&2; bad=1; fi
  if (( bad )); then
    if dev_build; then
      echo "warning: RUSTSALE_DEV_BUILD=1: packaging WITHOUT Supabase settings; this package cannot log in (demo only)" >&2
      return 0
    fi
    echo "refusing to package: the Supabase settings are not usable (issue #88). Put them in the environment or the" >&2
    echo "repo-root .env (mode 0600, git-ignored); for a deliberate demo package set RUSTSALE_DEV_BUILD=1" >&2
    return 1
  fi
  echo "supabase settings: url and anon key present (values not shown)" >&2
}

# Fails when the target binary does not carry the exact URL and anon key that the build was given: proves they were baked
# in at build time. The patterns go through a file descriptor, so they appear in no command line or log.
assert_supabase_baked() {
  local target="$1" key v
  if dev_build; then
    echo "warning: RUSTSALE_DEV_BUILD=1: not checking the Supabase settings in $target" >&2
    return 0
  fi
  for key in VITE_SUPABASE_URL VITE_SUPABASE_ANON_KEY; do
    v="$(supabase_value "$key")"
    if [[ -z "$v" ]] || ! grep -aqF -f <(printf '%s\n' "$v") "$target"; then
      echo "refusing to package: $target does not contain the build's $key (issue #88)" >&2
      return 1
    fi
  done
  echo "supabase settings: baked into $(basename "$target") (url + anon key found, values not shown)" >&2
}

# Exports validated Supabase settings for downstream build steps without copying `.env` into containers:
# - VITE_SUPABASE_* for assert_supabase_baked inside build-deb.sh/build-tarball.sh/build-rpm.sh;
# - RSALE_SUPABASE_* (and legacy RUSTSALE_SUPABASE_*) for rsale-license-worker & librsale_license.so build-time config.
# Always call after assert_supabase_settings and generate_build_config so a non-public key can never be exported.
export_supabase_env() {
  local url key
  url="$(supabase_value VITE_SUPABASE_URL)"
  key="$(supabase_value VITE_SUPABASE_ANON_KEY)"
  if [[ -n "$url" && -n "$key" ]]; then
    export VITE_SUPABASE_URL="$url"
    export VITE_SUPABASE_ANON_KEY="$key"
    export RSALE_SUPABASE_URL="$url"
    export RSALE_SUPABASE_ANON_KEY="$key"
    export RUSTSALE_SUPABASE_URL="$url"
    export RUSTSALE_SUPABASE_ANON_KEY="$key"
  else
    unset VITE_SUPABASE_URL VITE_SUPABASE_ANON_KEY RSALE_SUPABASE_URL RSALE_SUPABASE_ANON_KEY RUSTSALE_SUPABASE_URL RUSTSALE_SUPABASE_ANON_KEY
  fi
}

# RS-V4 W0-cfg (#169): writes app/stores/buildConfig.generated.ts, which the TSX imports statically. This is the key guard of the
# new build path (an sb_secret_ key or a non-anon JWT stops the build; a release without usable settings stops unless
# RUSTSALE_DEV_BUILD=1) and it deletes a stale module on failure, so `nsh package` must never run without it having passed.
# Usage: generate_build_config [--out <file>]
generate_build_config() {
  command -v bun >/dev/null 2>&1 || { echo "bun is needed to generate the build-time config (scripts/v4/build-config)" >&2; return 1; }
  bun "$REPO/scripts/v4/build-config/build-config.ts" --release --root "$REPO" "$@"
}

# RS-V4 #348 (Phase 3): stages rsale-daemon, rsale-mcp, and rsale-cli into $1.
# For each binary:
#   1. If RUSTSALE_{DAEMON,MCP,CLI} env var is set, validates it is executable and installs it.
#   2. Otherwise, if scripts/v4/build-rul-{daemon,mcp,cli}.sh exists and `rul` is available, compiles it
#      outside the repo with RUL_TARGET=${RUL_TARGET:-x86_64} and installs it.
#   3. Otherwise the binary is skipped (a package without it still builds; the install block above only links what exists).
stage_p3_rul_binaries() {
  local dest="$1" rul_bin="${RUL_BIN:-rul}" spec env_var legacy_var script_rel bin_name prebuilt script tmp_out built src_bin
  mkdir -p "$dest"
  for spec in \
    "RUSTSALE_DAEMON:scripts/v4/build-rul-daemon.sh:rsale-daemon" \
    "RUSTSALE_MCP:scripts/v4/build-rul-mcp.sh:rsale-mcp" \
    "RUSTSALE_CLI:scripts/v4/build-rul-cli.sh:rsale-cli" \
    "RUSTSALE_FB_POLLER:scripts/v4/build-rul-fb-poller.sh:rsale-fb-poller" \
    "RUSTSALE_CAMPAIGN_SCHEDULER:scripts/v4/build-rul-campaign-scheduler.sh:rsale-campaign-scheduler" \
    "RUSTSALE_ZALO_WORKER:scripts/v4/build-rul-zalo-worker.sh:rsale-zalo-worker" \
    "RUSTSALE_LICENSE_WORKER:scripts/v4/build-rul-license-worker.sh:rsale-license-worker" \
    "RUSTSALE_UTIL_WORKER:scripts/v4/build-rul-util-worker.sh:rsale-util-worker" \
    "RUSTSALE_SCRAPER_WORKER:scripts/v4/build-rul-scraper-worker.sh:rsale-scraper-worker" \
    "RUSTSALE_MEDIA_WORKER:scripts/v4/build-rul-media-worker.sh:rsale-media-worker" \
    "RUSTSALE_WA_WORKER:scripts/v4/build-rul-wa-worker.sh:rsale-wa-worker" \
    "RUSTSALE_TG_WORKER:scripts/v4/build-rul-tg-worker.sh:rsale-tg-worker" \
    "RSALE_EMAIL_WORKER:scripts/v4/build-rul-email-worker.sh:rsale-email-worker" \
    "RSALE_WEBHOOK_WORKER:scripts/v4/build-rul-webhook-worker.sh:rsale-webhook-worker" \
    "RSALE_KELVOT_SYNC:scripts/v4/build-rul-kelvot-sync.sh:rsale-kelvot-sync"; do
    IFS=':' read -r env_var script_rel bin_name <<< "$spec"
    prebuilt="${!env_var:-}"
    if [[ -z "$prebuilt" && "$env_var" == RSALE_* ]]; then
      legacy_var="RUSTSALE_${env_var#RSALE_}"
      prebuilt="${!legacy_var:-}"
    fi
    if [[ -n "$prebuilt" ]]; then
      [[ -f "$prebuilt" && -x "$prebuilt" ]] || { echo "$env_var=$prebuilt is not an executable file" >&2; return 1; }
      install -m 0755 "$prebuilt" "$dest/$bin_name"
      continue
    fi
    script="$REPO/$script_rel"
    if [[ -x "$script" ]]; then
      command -v "$rul_bin" >/dev/null 2>&1 || { echo "rul not found (needed to run $script_rel; set RUL_BIN or $env_var)" >&2; return 1; }
      tmp_out="$(mktemp -d)"
      built="$(RUL_BIN="$rul_bin" RUL_TARGET="${RUL_TARGET:-x86_64}" "$script" "$tmp_out" | tail -n 1)"
      if [[ -n "$built" && -f "$built" && -x "$built" ]]; then
        src_bin="$built"
      elif [[ -f "$tmp_out/$bin_name" && -x "$tmp_out/$bin_name" ]]; then
        src_bin="$tmp_out/$bin_name"
      else
        rm -rf "$tmp_out"
        echo "error: $script_rel did not produce executable $bin_name in $tmp_out" >&2
        return 1
      fi
      install -m 0755 "$src_bin" "$dest/$bin_name"
      rm -rf "$tmp_out"
    fi
  done

  # RS #742: stage in-process RLFX v1 shared library librsale_worker.so next to the runner.
  # Supports RSALE_WORKER_LIB (silent fallback RUSTSALE_WORKER_LIB) or builds via scripts/v4/build-rul-worker-lib.sh.
  local worker_lib="${RSALE_WORKER_LIB:-${RUSTSALE_WORKER_LIB:-}}"
  if [[ -n "$worker_lib" ]]; then
    [[ -f "$worker_lib" ]] || { echo "RSALE_WORKER_LIB=$worker_lib is not a readable file" >&2; return 1; }
    assert_worker_lib "$worker_lib"
    install -m 0755 "$worker_lib" "$dest/librsale_worker.so"
  elif [[ -x "$REPO/scripts/v4/build-rul-worker-lib.sh" ]]; then
    command -v "$rul_bin" >/dev/null 2>&1 || { echo "rul not found (needed to run scripts/v4/build-rul-worker-lib.sh; set RUL_BIN or RSALE_WORKER_LIB)" >&2; return 1; }
    tmp_out="$(mktemp -d)"
    built="$(RUL_BIN="$rul_bin" RUL_TARGET="${RUL_TARGET:-x86_64}" "$REPO/scripts/v4/build-rul-worker-lib.sh" "$tmp_out" | tail -n 1)"
    if [[ -n "$built" && -f "$built" ]]; then
      src_bin="$built"
    elif [[ -f "$tmp_out/librsale_worker.so" ]]; then
      src_bin="$tmp_out/librsale_worker.so"
    else
      rm -rf "$tmp_out"
      echo "error: scripts/v4/build-rul-worker-lib.sh did not produce librsale_worker.so in $tmp_out" >&2
      return 1
    fi
    assert_worker_lib "$src_bin"
    install -m 0755 "$src_bin" "$dest/librsale_worker.so"
    rm -rf "$tmp_out"
  fi

  # RS #743: stage in-process RLFX v1 media & util shared libraries next to the runner.
  # Supports RSALE_MEDIA_LIB / RSALE_UTIL_LIB (silent fallback RUSTSALE_MEDIA_LIB / RUSTSALE_UTIL_LIB)
  # or builds via scripts/v4/build-rul-{media,util}-lib.sh.
  local media_lib="${RSALE_MEDIA_LIB:-${RUSTSALE_MEDIA_LIB:-}}"
  if [[ -n "$media_lib" ]]; then
    [[ -f "$media_lib" ]] || { echo "RSALE_MEDIA_LIB=$media_lib is not a readable file" >&2; return 1; }
    assert_media_lib "$media_lib"
    install -m 0755 "$media_lib" "$dest/librsale_media.so"
  elif [[ -x "$REPO/scripts/v4/build-rul-media-lib.sh" ]]; then
    command -v "$rul_bin" >/dev/null 2>&1 || { echo "rul not found (needed to run scripts/v4/build-rul-media-lib.sh; set RUL_BIN or RSALE_MEDIA_LIB)" >&2; return 1; }
    tmp_out="$(mktemp -d)"
    built="$(RUL_BIN="$rul_bin" RUL_TARGET="${RUL_TARGET:-x86_64}" "$REPO/scripts/v4/build-rul-media-lib.sh" "$tmp_out" | tail -n 1)"
    if [[ -n "$built" && -f "$built" ]]; then
      src_bin="$built"
    elif [[ -f "$tmp_out/librsale_media.so" ]]; then
      src_bin="$tmp_out/librsale_media.so"
    else
      rm -rf "$tmp_out"
      echo "error: scripts/v4/build-rul-media-lib.sh did not produce librsale_media.so in $tmp_out" >&2
      return 1
    fi
    assert_media_lib "$src_bin"
    install -m 0755 "$src_bin" "$dest/librsale_media.so"
    rm -rf "$tmp_out"
  fi

  local util_lib="${RSALE_UTIL_LIB:-${RUSTSALE_UTIL_LIB:-}}"
  if [[ -n "$util_lib" ]]; then
    [[ -f "$util_lib" ]] || { echo "RSALE_UTIL_LIB=$util_lib is not a readable file" >&2; return 1; }
    assert_util_lib "$util_lib"
    install -m 0755 "$util_lib" "$dest/librsale_util.so"
  elif [[ -x "$REPO/scripts/v4/build-rul-util-lib.sh" ]]; then
    command -v "$rul_bin" >/dev/null 2>&1 || { echo "rul not found (needed to run scripts/v4/build-rul-util-lib.sh; set RUL_BIN or RSALE_UTIL_LIB)" >&2; return 1; }
    tmp_out="$(mktemp -d)"
    built="$(RUL_BIN="$rul_bin" RUL_TARGET="${RUL_TARGET:-x86_64}" "$REPO/scripts/v4/build-rul-util-lib.sh" "$tmp_out" | tail -n 1)"
    if [[ -n "$built" && -f "$built" ]]; then
      src_bin="$built"
    elif [[ -f "$tmp_out/librsale_util.so" ]]; then
      src_bin="$tmp_out/librsale_util.so"
    else
      rm -rf "$tmp_out"
      echo "error: scripts/v4/build-rul-util-lib.sh did not produce librsale_util.so in $tmp_out" >&2
      return 1
    fi
    assert_util_lib "$src_bin"
    install -m 0755 "$src_bin" "$dest/librsale_util.so"
    rm -rf "$tmp_out"
  fi

  # RS #744: stage in-process RLFX v1 campaigns, fb_poller & license shared libraries next to the runner.
  # Supports RSALE_{CAMPAIGNS,FB_POLLER,LICENSE}_LIB (silent fallback RUSTSALE_{CAMPAIGNS,FB_POLLER,LICENSE}_LIB)
  # or builds via scripts/v4/build-rul-{campaigns,fb-poller,license}-lib.sh.
  local w3_spec w3_env w3_legacy w3_script w3_so w3_assert w3_val
  for w3_spec in \
    "RSALE_CAMPAIGNS_LIB:RUSTSALE_CAMPAIGNS_LIB:scripts/v4/build-rul-campaigns-lib.sh:librsale_campaigns.so:assert_campaigns_lib" \
    "RSALE_FB_POLLER_LIB:RUSTSALE_FB_POLLER_LIB:scripts/v4/build-rul-fb-poller-lib.sh:librsale_fb_poller.so:assert_fb_poller_lib" \
    "RSALE_LICENSE_LIB:RUSTSALE_LICENSE_LIB:scripts/v4/build-rul-license-lib.sh:librsale_license.so:assert_license_lib"; do
    IFS=':' read -r w3_env w3_legacy w3_script w3_so w3_assert <<< "$w3_spec"
    w3_val="${!w3_env:-${!w3_legacy:-}}"
    if [[ -n "$w3_val" ]]; then
      [[ -f "$w3_val" ]] || { echo "${w3_env}=${w3_val} is not a readable file" >&2; return 1; }
      "$w3_assert" "$w3_val"
      install -m 0755 "$w3_val" "$dest/$w3_so"
    elif [[ -x "$REPO/$w3_script" ]]; then
      command -v "$rul_bin" >/dev/null 2>&1 || { echo "rul not found (needed to run $w3_script; set RUL_BIN or $w3_env)" >&2; return 1; }
      tmp_out="$(mktemp -d)"
      built="$(RUL_BIN="$rul_bin" RUL_TARGET="${RUL_TARGET:-x86_64}" "$REPO/$w3_script" "$tmp_out" | tail -n 1)"
      if [[ -n "$built" && -f "$built" ]]; then
        src_bin="$built"
      elif [[ -f "$tmp_out/$w3_so" ]]; then
        src_bin="$tmp_out/$w3_so"
      else
        rm -rf "$tmp_out"
        echo "error: $w3_script did not produce $w3_so in $tmp_out" >&2
        return 1
      fi
      "$w3_assert" "$src_bin"
      install -m 0755 "$src_bin" "$dest/$w3_so"
      rm -rf "$tmp_out"
    fi
  done
}
