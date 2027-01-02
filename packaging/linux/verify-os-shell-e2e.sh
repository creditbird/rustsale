#!/usr/bin/env bash
# Molecular-level OS/Shell E2E verifier for RSale (rsale) Linux packages (RS #335, #385, #394, #400, #406, #409).
#
# Isolation guarantees (never touches the user's real data dir, autostart, keyring, or desktop):
#   - Creates a fresh throwaway HOME under /tmp/rs-os-e2e-XXXXXX with private XDG_DATA_HOME,
#     XDG_CONFIG_HOME, XDG_CACHE_HOME, and XDG_RUNTIME_DIR (mode 0700).
#   - Runs inside an isolated `dbus-run-session` bus (real OS keyring is unreachable).
#   - Uses `xvfb-run -a` (preferred, mandatory in CI via --require-xvfb) or falls back to an
#     isolated off-screen `gtk4-broadwayd` session when xvfb-run is absent on a dev machine.
#   - Cleans up the entire child process tree, FUSE mounts (gvfs/doc), and temp HOME on EXIT.
#
# Checks:
#   (a) D-Bus System Tray & Notifications watcher:
#       Registers `org.kde.StatusNotifierWatcher` (/StatusNotifierWatcher) and
#       `org.freedesktop.Notifications` (/org/freedesktop/Notifications) on the isolated session
#       bus, launches RSale, verifies `RegisterStatusNotifierItem`, reads
#       `org.kde.StatusNotifierItem` properties (retrying boundedly and listening for `NewIcon`
#       until `IconPixmap` publishes `count > 0` with non-black visible pixels) and
#       `com.canonical.dbusmenu.GetLayout` items ("Mở RSale", "Không làm phiền (DND)", "Thoát RSale").
#   (b) Core child environment `/proc/<child_pid>/environ` & lazy-wa-worker guard (#385, #392, #394):
#       Verifies a core cold-boot child spawned by RSale (`rsale-rul-worker` preferred;
#       fallback `rsale-zalo-worker` / `rsale-wa-worker`) inherits `DISPLAY=` and
#       `DBUS_SESSION_BUS_ADDRESS=`, verifies `rsale-wa-worker` is NOT eagerly spawned on
#       a clean isolated HOME with 0 WhatsApp accounts, and verifies the packaged
#       `/opt/rsale/rsale-wa-worker` binary exists, is executable, links 0 GUI libs (`ldd`),
#       and answers `engine.info` with `"name":"rsale-wa-worker"`.
#   (c) `cloak-runtime` headless & no-display guard:
#       Verifies `runtime_status` under `env -i`, verifies `launch(headless:false)` without
#       DISPLAY/WAYLAND_DISPLAY returns PR #339's typed `browser_startup` Vietnamese error, and
#       (when `--cache-dir` / `$CLOAKBROWSER_CACHE_DIR` has Chromium cached) verifies
#       `launch(headless:true)` succeeds under both `env -i` (no DISPLAY) and `DISPLAY=:99`.
#   (d) `/usr/bin/rsale` POSIX launcher wrapper guard (#400, #406, RS #484):
#       When `/usr/bin/rsale` (or a wrapper passed via `--app-bin`) is present, verifies it
#       is an executable `#!/bin/sh` regular file (not a symlink) passing `sh -n`, exports
#       `MALLOC_ARENA_MAX` (default 2) and `MALLOC_TRIM_THRESHOLD_` (default 131072) with override
#       support, and `exec`s `/opt/rsale/RSale` in-place (same PID, no surviving parent
#       shell process), plus desktop entry `Name=RSale` / `Exec=/usr/bin/rsale` and
#       the compat link `/usr/bin/rustsale-v4 -> rsale` when installed. Works identically with
#       `--app-bin /opt/rsale/RSale`, `--app-bin /usr/bin/rustsale-v4` (compat), or `--app-bin /usr/bin/rsale`.
#
# Usage:
#   packaging/linux/verify-os-shell-e2e.sh [options]
#     --app-bin <path>         Path to RSale runner or POSIX wrapper (default: /opt/rsale/RSale, fallback /opt/rsale/RustSale)
#     --cloak-bin <path>       Path to cloak-runtime (default: <runner dir>/cloak-runtime)
#     --wa-worker-bin <path>   Path to rsale-wa-worker (default: <runner dir>/rsale-wa-worker)
#     --cache-dir <dir>        Optional CloakBrowser Chromium cache dir for live headless tests
#     --startup-wait <sec>     Seconds to wait for core child + tray registration (default: 12)
#     --expect-tray            Fail unless StatusNotifierItem + 3 DbusMenu labels + non-empty non-black IconPixmap are verified
#     --expect-child-env       Fail unless the core child inherits DISPLAY + DBUS_SESSION_BUS_ADDRESS
#     --expect-headed-guard    Fail unless cloak-runtime headless:false without DISPLAY returns
#                              typed browser_startup Vietnamese error (PR #339)
#     --strict-0-1-0-3         Enable --expect-tray --expect-child-env --expect-headed-guard
#     --require-xvfb           Fail if xvfb-run is not installed (no broadwayd fallback)
#     -h, --help               Show this help
set -euo pipefail

APP_BIN=""
CLOAK_BIN=""
WA_WORKER_BIN=""
CACHE_DIR="${CLOAKBROWSER_CACHE_DIR:-}"
STARTUP_WAIT=12
EXPECT_TRAY=0
EXPECT_CHILD_ENV=0
EXPECT_HEADED_GUARD=0
REQUIRE_XVFB=0

usage() {
  sed -n '2,/^set -euo pipefail$/{ /^set -euo pipefail$/d; s/^# \{0,1\}//; p; }' "${BASH_SOURCE[0]}"
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --app-bin) APP_BIN="${2:?missing value for --app-bin}"; shift 2 ;;
    --cloak-bin) CLOAK_BIN="${2:?missing value for --cloak-bin}"; shift 2 ;;
    --wa-worker-bin) WA_WORKER_BIN="${2:?missing value for --wa-worker-bin}"; shift 2 ;;
    --cache-dir) CACHE_DIR="${2:?missing value for --cache-dir}"; shift 2 ;;
    --startup-wait) STARTUP_WAIT="${2:?missing value for --startup-wait}"; shift 2 ;;
    --expect-tray) EXPECT_TRAY=1; shift ;;
    --expect-child-env) EXPECT_CHILD_ENV=1; shift ;;
    --expect-headed-guard) EXPECT_HEADED_GUARD=1; shift ;;
    --strict-0-1-0-3)
      EXPECT_TRAY=1
      EXPECT_CHILD_ENV=1
      EXPECT_HEADED_GUARD=1
      shift
      ;;
    --require-xvfb) REQUIRE_XVFB=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "Unknown option: $1" >&2; usage >&2; exit 2 ;;
  esac
done

if [[ -z "$APP_BIN" ]]; then
  if [[ -x "/opt/rsale/RSale" || ! -x "/opt/rsale/RustSale" ]]; then
    APP_BIN="/opt/rsale/RSale"
  else
    APP_BIN="/opt/rsale/RustSale"
  fi
fi

resolve_runner_dir() {
  local bin="$1" resolved="$1" target=""
  if [[ -L "$resolved" ]]; then
    resolved="$(readlink -f "$resolved" 2>/dev/null || echo "$resolved")"
  fi
  if [[ -f "$resolved" ]] && head -n1 "$resolved" 2>/dev/null | grep -q '^#!'; then
    target="$(awk '/^[[:space:]]*exec[[:space:]]+/{t=$2; gsub(/^["'\'']|["'\'']$/, "", t); print t; exit}' "$resolved" 2>/dev/null || true)"
  elif [[ "$resolved" != "$bin" ]]; then
    target="$resolved"
  fi
  if [[ -n "$target" && -e "$target" ]]; then
    dirname "$target"
  else
    dirname "$resolved"
  fi
}

RUNNER_DIR="$(resolve_runner_dir "$APP_BIN")"
if [[ -z "$CLOAK_BIN" ]]; then
  CLOAK_BIN="$RUNNER_DIR/cloak-runtime"
fi
if [[ -z "$WA_WORKER_BIN" ]]; then
  WA_WORKER_BIN="$RUNNER_DIR/rsale-wa-worker"
fi

APP_IS_WRAPPER=0
WRAPPER_BIN=""
APP_RESOLVED="$APP_BIN"
if [[ -L "$APP_RESOLVED" ]]; then
  APP_RESOLVED="$(readlink -f "$APP_RESOLVED" 2>/dev/null || echo "$APP_RESOLVED")"
fi
if [[ -f "$APP_RESOLVED" && ! -L "$APP_RESOLVED" ]] && head -n1 "$APP_RESOLVED" 2>/dev/null | grep -q '^#!'; then
  APP_IS_WRAPPER=1
  WRAPPER_BIN="$APP_RESOLVED"
elif [[ "$APP_BIN" == /opt/rsale/* || "$APP_BIN" == /usr/bin/rustsale-v4 || "$APP_BIN" == /usr/bin/rsale ]]; then
  if [[ -e "/usr/bin/rsale" || -L "/usr/bin/rsale" ]]; then
    WRAPPER_BIN="/usr/bin/rsale"
  fi
else
  STAGE_WRAPPER_CANDIDATE="$(dirname "$(dirname "$(dirname "$APP_BIN")")")/usr/bin/rsale"
  if [[ -e "$STAGE_WRAPPER_CANDIDATE" || -L "$STAGE_WRAPPER_CANDIDATE" ]]; then
    WRAPPER_BIN="$STAGE_WRAPPER_CANDIDATE"
  fi
fi

# ---- Pre-flight checks ----
[[ -x "$APP_BIN" ]] || { echo "FAIL: app binary not executable: $APP_BIN" >&2; exit 1; }
[[ -x "$CLOAK_BIN" ]] || { echo "FAIL: cloak-runtime binary not executable: $CLOAK_BIN" >&2; exit 1; }
[[ -x "$WA_WORKER_BIN" ]] || { echo "FAIL: rsale-wa-worker binary not executable: $WA_WORKER_BIN" >&2; exit 1; }
command -v dbus-run-session >/dev/null 2>&1 || { echo "FAIL: dbus-run-session not found" >&2; exit 1; }
command -v python3 >/dev/null 2>&1 || { echo "FAIL: python3 not found" >&2; exit 1; }
python3 -c 'import gi; gi.require_version("Gio", "2.0"); from gi.repository import Gio, GLib' 2>/dev/null || {
  echo "FAIL: python3 gi.repository.Gio/GLib not available (install python3-gi / python-gobject)" >&2
  exit 1
}

DISPLAY_BACKEND=""
if command -v xvfb-run >/dev/null 2>&1; then
  DISPLAY_BACKEND="xvfb"
elif [[ "$REQUIRE_XVFB" == "1" ]]; then
  echo "FAIL: --require-xvfb set, but xvfb-run is not installed" >&2
  exit 1
elif command -v gtk4-broadwayd >/dev/null 2>&1; then
  DISPLAY_BACKEND="broadway"
else
  echo "FAIL: neither xvfb-run nor gtk4-broadwayd is available" >&2
  exit 1
fi

SAFE_PATH="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
FAKE_HOME="$(mktemp -d /tmp/rs-os-e2e-XXXXXX)"
BW_PID=""

cleanup() {
  local rc=$?
  if [[ -n "$BW_PID" ]]; then
    kill "$BW_PID" 2>/dev/null || true
    wait "$BW_PID" 2>/dev/null || true
  fi
  if [[ -n "${FAKE_HOME:-}" && -d "$FAKE_HOME" ]]; then
    local m
    for m in "$FAKE_HOME/runtime/gvfs" "$FAKE_HOME/runtime/doc"; do
      if command -v mountpoint >/dev/null 2>&1 && mountpoint -q "$m" 2>/dev/null; then
        fusermount3 -uz "$m" 2>/dev/null || fusermount -uz "$m" 2>/dev/null || umount -l "$m" 2>/dev/null || true
      fi
    done
    rm -rf "$FAKE_HOME" 2>/dev/null || true
  fi
  exit "$rc"
}
trap cleanup EXIT

mkdir -p "$FAKE_HOME/.local/share" "$FAKE_HOME/.config" "$FAKE_HOME/.cache" "$FAKE_HOME/runtime"
chmod 0700 "$FAKE_HOME/runtime"

# Write isolated D-Bus StatusNotifierWatcher + Notifications server helper.
cat > "$FAKE_HOME/dbus_watcher.py" <<'PYEOF'
#!/usr/bin/env python3
import json
import os
import signal
import sys
import time
import gi

gi.require_version("Gio", "2.0")
gi.require_version("GLib", "2.0")
from gi.repository import Gio, GLib

SNW_XML = """
<node>
  <interface name="org.kde.StatusNotifierWatcher">
    <method name="RegisterStatusNotifierItem">
      <arg name="service" type="s" direction="in"/>
    </method>
    <method name="RegisterStatusNotifierHost">
      <arg name="service" type="s" direction="in"/>
    </method>
    <property name="RegisteredStatusNotifierItems" type="as" access="read"/>
    <property name="IsStatusNotifierHostRegistered" type="b" access="read"/>
    <property name="ProtocolVersion" type="i" access="read"/>
    <signal name="StatusNotifierItemRegistered">
      <arg type="s"/>
    </signal>
    <signal name="StatusNotifierItemUnregistered">
      <arg type="s"/>
    </signal>
    <signal name="StatusNotifierHostRegistered"/>
  </interface>
</node>
"""

NOTIF_XML = """
<node>
  <interface name="org.freedesktop.Notifications">
    <method name="GetCapabilities">
      <arg name="capabilities" type="as" direction="out"/>
    </method>
    <method name="GetServerInformation">
      <arg name="name" type="s" direction="out"/>
      <arg name="vendor" type="s" direction="out"/>
      <arg name="version" type="s" direction="out"/>
      <arg name="spec_version" type="s" direction="out"/>
    </method>
    <method name="Notify">
      <arg name="app_name" type="s" direction="in"/>
      <arg name="replaces_id" type="u" direction="in"/>
      <arg name="app_icon" type="s" direction="in"/>
      <arg name="summary" type="s" direction="in"/>
      <arg name="body" type="s" direction="in"/>
      <arg name="actions" type="as" direction="in"/>
      <arg name="hints" type="a{sv}" direction="in"/>
      <arg name="expire_timeout" type="i" direction="in"/>
      <arg name="id" type="u" direction="out"/>
    </method>
    <method name="CloseNotification">
      <arg name="id" type="u" direction="in"/>
    </method>
  </interface>
</node>
"""


def sanitize_value(v):
    if isinstance(v, (str, int, float, bool)) or v is None:
        return v
    if isinstance(v, (bytes, bytearray)):
        return f"<bytes:{len(v)}>"
    if isinstance(v, dict):
        out = {}
        for k, val in v.items():
            if k in ("IconPixmap", "OverlayIconPixmap", "AttentionIconPixmap", "icon-data"):
                out[str(k)] = f"<pixmap:{len(val) if hasattr(val, '__len__') else 1}>"
            else:
                out[str(k)] = sanitize_value(val)
        return out
    if isinstance(v, (list, tuple)):
        if len(v) > 32:
            return f"<seq:{len(v)}>"
        return [sanitize_value(x) for x in v]
    return str(v)


def extract_menu_nodes(node, out):
    if not isinstance(node, (list, tuple)) or len(node) < 3:
        return
    item_id, props, children = node[0], node[1], node[2]
    if isinstance(props, dict) and item_id != 0:
        entry = {
            "id": item_id,
            "label": props.get("label"),
            "type": props.get("type", "standard"),
            "toggle_type": props.get("toggle-type"),
            "toggle_state": props.get("toggle-state"),
            "enabled": props.get("enabled", True),
            "visible": props.get("visible", True),
        }
        out.append(entry)
    for child in children or []:
        extract_menu_nodes(child, out)


def main():
    ready_file = sys.argv[1]
    state_file = sys.argv[2]

    conn = Gio.bus_get_sync(Gio.BusType.SESSION, None)
    SNI_INITIAL_DELAY_MS = max(10, int(os.environ.get("RS_SNI_INITIAL_DELAY_MS", "150")))
    SNI_RETRY_INTERVAL_MS = max(20, int(os.environ.get("RS_SNI_RETRY_INTERVAL_MS", "150")))
    SNI_MAX_WAIT_SEC = max(0.1, float(os.environ.get("RS_SNI_MAX_WAIT_MS", "5000")) / 1000.0)

    state = {
        "bus_address": os.environ.get("DBUS_SESSION_BUS_ADDRESS", ""),
        "watcher_owned": False,
        "notifications_owned": False,
        "registered_items": [],
        "inspected_items": [],
        "notifications": [],
        "sni_bus_names_seen": [],
        "new_icon_signals": 0,
        "sni_retry_config": {
            "initial_delay_ms": SNI_INITIAL_DELAY_MS,
            "retry_interval_ms": SNI_RETRY_INTERVAL_MS,
            "max_wait_ms": int(round(SNI_MAX_WAIT_SEC * 1000)),
        },
        "errors": [],
    }
    next_notif_id = [1]
    sni_trackers = {}

    def flush():
        tmp = state_file + ".tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(state, f, ensure_ascii=False, indent=2)
        os.replace(tmp, state_file)

    def resolve_sni_target(sender, service):
        if service.startswith("/"):
            return sender, service
        if "/" in service:
            bus_name, rest = service.split("/", 1)
            return bus_name, "/" + rest
        return service, "/StatusNotifierItem"

    def ensure_tracker(sender, service):
        key = (sender, service)
        tr = sni_trackers.get(key)
        if tr is None:
            bus_name, obj_path = resolve_sni_target(sender, service)
            tr = {
                "sender": sender,
                "service": service,
                "bus_name": bus_name,
                "object_path": obj_path,
                "started_at": time.monotonic(),
                "attempts": 0,
                "new_icon_signals": 0,
                "timer_id": None,
                "complete": False,
                "ready": False,
            }
            sni_trackers[key] = tr
        return tr

    def inspect_sni(sender, service, trigger="poll"):
        tr = ensure_tracker(sender, service)
        if trigger == "poll":
            tr["timer_id"] = None
        tr["attempts"] += 1
        bus_name = tr["bus_name"]
        obj_path = tr["object_path"]

        record = {
            "sender": sender,
            "service": service,
            "bus_name": bus_name,
            "object_path": obj_path,
            "timestamp": time.time(),
            "attempts": tr["attempts"],
            "wait_ms": int(round((time.monotonic() - tr["started_at"]) * 1000)),
            "new_icon_signals": tr["new_icon_signals"],
            "last_trigger": trigger,
            "inspection_complete": False,
            "complete_reason": None,
            "properties": {},
            "icon_pixmap_info": {
                "count": 0,
                "sizes": [],
                "non_black_visible_pixels": 0,
            },
            "menu_path": None,
            "menu_items": [],
            "menu_labels": [],
            "error": None,
        }
        try:
            res = conn.call_sync(
                bus_name,
                obj_path,
                "org.freedesktop.DBus.Properties",
                "GetAll",
                GLib.Variant("(s)", ("org.kde.StatusNotifierItem",)),
                GLib.VariantType("(a{sv})"),
                Gio.DBusCallFlags.NONE,
                3000,
                None,
            )
            props = res.unpack()[0]
            record["properties"] = sanitize_value(props)
            pixmap_entries = props.get("IconPixmap")
            pixmap_sizes = []
            non_black_visible = 0
            if isinstance(pixmap_entries, (list, tuple)):
                for pm in pixmap_entries:
                    if isinstance(pm, (list, tuple)) and len(pm) >= 3:
                        w, h, raw = pm[0], pm[1], pm[2]
                        pixmap_sizes.append([w, h])
                        if isinstance(raw, (bytes, bytearray, list, tuple)):
                            for idx in range(0, len(raw) - 3, 4):
                                a, r, g, b = raw[idx], raw[idx + 1], raw[idx + 2], raw[idx + 3]
                                if a > 0 and (r > 0 or g > 0 or b > 0):
                                    non_black_visible += 1
            record["icon_pixmap_info"] = {
                "count": len(pixmap_sizes),
                "sizes": pixmap_sizes,
                "non_black_visible_pixels": non_black_visible,
            }
            menu_path = props.get("Menu") or "/MenuBar"
            record["menu_path"] = menu_path
            if menu_path:
                mres = conn.call_sync(
                    bus_name,
                    menu_path,
                    "com.canonical.dbusmenu",
                    "GetLayout",
                    GLib.Variant("(iias)", (0, -1, [])),
                    GLib.VariantType("(u(ia{sv}av))"),
                    Gio.DBusCallFlags.NONE,
                    3000,
                    None,
                )
                _rev, root = mres.unpack()
                items = []
                extract_menu_nodes(root, items)
                record["menu_items"] = items
                record["menu_labels"] = [
                    it["label"] for it in items if isinstance(it.get("label"), str) and it["label"]
                ]
        except Exception as exc:
            record["error"] = str(exc)

        elapsed = time.monotonic() - tr["started_at"]
        record["wait_ms"] = int(round(elapsed * 1000))
        pm_info = record["icon_pixmap_info"]
        has_pixmap = (pm_info.get("count") or 0) > 0
        has_visible_pixmap = has_pixmap and (pm_info.get("non_black_visible_pixels") or 0) > 0
        has_menu = len(record["menu_labels"]) > 0
        ready = (record["error"] is None) and has_visible_pixmap and has_menu

        if ready:
            tr["ready"] = True
            tr["complete"] = True
            if tr["timer_id"] is not None:
                GLib.source_remove(tr["timer_id"])
                tr["timer_id"] = None
            record["inspection_complete"] = True
            record["complete_reason"] = "ready"
        elif elapsed < SNI_MAX_WAIT_SEC:
            record["inspection_complete"] = False
            record["complete_reason"] = None
            if tr["timer_id"] is None:
                remaining_ms = max(20, int(round((SNI_MAX_WAIT_SEC - elapsed) * 1000)))
                delay_ms = min(SNI_RETRY_INTERVAL_MS, remaining_ms)
                tr["timer_id"] = GLib.timeout_add(delay_ms, inspect_sni, sender, service, "poll")
        else:
            tr["complete"] = True
            record["inspection_complete"] = True
            if record["error"]:
                record["complete_reason"] = "timeout_error"
            elif not has_pixmap:
                record["complete_reason"] = "timeout_pixmap_missing"
            elif not has_visible_pixmap:
                record["complete_reason"] = "timeout_pixmap_all_black"
            elif not has_menu:
                record["complete_reason"] = "timeout_menu_missing"
            else:
                record["complete_reason"] = "timeout"

        # Replace any earlier inspection of the same sender+service
        state["inspected_items"] = [
            it for it in state["inspected_items"]
            if not (it.get("sender") == sender and it.get("service") == service)
        ]
        state["inspected_items"].append(record)
        flush()
        return False

    def on_new_icon(_conn, sig_sender, _obj_path, _iface, _signal_name, _params, *_extra):
        state["new_icon_signals"] = state.get("new_icon_signals", 0) + 1
        for tr in list(sni_trackers.values()):
            if tr["sender"] == sig_sender or tr["bus_name"] == sig_sender:
                tr["new_icon_signals"] += 1
                if not tr["ready"]:
                    if tr["timer_id"] is not None:
                        GLib.source_remove(tr["timer_id"])
                        tr["timer_id"] = None
                    GLib.idle_add(inspect_sni, tr["sender"], tr["service"], "NewIcon")
        flush()

    def handle_snw_method(_conn, sender, _path, _iface, method, params, invocation):
        if method == "RegisterStatusNotifierItem":
            service = params.unpack()[0]
            entry = f"{sender}:{service}"
            if entry not in state["registered_items"]:
                state["registered_items"].append(entry)
            tr = ensure_tracker(sender, service)
            if tr["timer_id"] is not None:
                GLib.source_remove(tr["timer_id"])
                tr["timer_id"] = None
            invocation.return_value(None)
            conn.emit_signal(
                None,
                "/StatusNotifierWatcher",
                "org.kde.StatusNotifierWatcher",
                "StatusNotifierItemRegistered",
                GLib.Variant("(s)", (service,)),
            )
            flush()
            tr["timer_id"] = GLib.timeout_add(SNI_INITIAL_DELAY_MS, inspect_sni, sender, service, "poll")
        elif method == "RegisterStatusNotifierHost":
            invocation.return_value(None)
            conn.emit_signal(
                None,
                "/StatusNotifierWatcher",
                "org.kde.StatusNotifierWatcher",
                "StatusNotifierHostRegistered",
                None,
            )
        else:
            invocation.return_dbus_error("org.freedesktop.DBus.Error.UnknownMethod", method)

    def handle_snw_get_prop(_conn, _sender, _path, _iface, prop):
        if prop == "RegisteredStatusNotifierItems":
            return GLib.Variant("as", state["registered_items"])
        if prop == "IsStatusNotifierHostRegistered":
            return GLib.Variant("b", True)
        if prop == "ProtocolVersion":
            return GLib.Variant("i", 0)
        return None

    def handle_notif_method(_conn, sender, _path, _iface, method, params, invocation):
        if method == "GetCapabilities":
            invocation.return_value(GLib.Variant("(as)", (["body", "actions", "persistence"],)))
        elif method == "GetServerInformation":
            invocation.return_value(GLib.Variant("(ssss)", ("rs-os-e2e-watcher", "rustsale", "1.0", "1.2")))
        elif method == "Notify":
            app_name, replaces_id, app_icon, summary, body, actions, hints, timeout = params.unpack()
            nid = replaces_id if replaces_id > 0 else next_notif_id[0]
            next_notif_id[0] = max(next_notif_id[0] + 1, nid + 1)
            state["notifications"].append({
                "id": nid,
                "sender": sender,
                "app_name": app_name,
                "app_icon": app_icon,
                "summary": summary,
                "body": body,
                "actions": list(actions),
                "hints": sanitize_value(hints),
                "timeout": timeout,
                "timestamp": time.time(),
            })
            flush()
            invocation.return_value(GLib.Variant("(u)", (nid,)))
        elif method == "CloseNotification":
            invocation.return_value(None)
        else:
            invocation.return_dbus_error("org.freedesktop.DBus.Error.UnknownMethod", method)

    snw_info = Gio.DBusNodeInfo.new_for_xml(SNW_XML).interfaces[0]
    notif_info = Gio.DBusNodeInfo.new_for_xml(NOTIF_XML).interfaces[0]

    conn.register_object(
        "/StatusNotifierWatcher",
        snw_info,
        handle_snw_method,
        handle_snw_get_prop,
        None,
    )
    conn.register_object(
        "/org/freedesktop/Notifications",
        notif_info,
        handle_notif_method,
        None,
        None,
    )

    conn.signal_subscribe(
        None,
        "org.kde.StatusNotifierItem",
        "NewIcon",
        None,
        None,
        Gio.DBusSignalFlags.NONE,
        on_new_icon,
        None,
    )

    for bus_name, key in (
        ("org.kde.StatusNotifierWatcher", "watcher_owned"),
        ("org.freedesktop.Notifications", "notifications_owned"),
    ):
        res = conn.call_sync(
            "org.freedesktop.DBus",
            "/org/freedesktop/DBus",
            "org.freedesktop.DBus",
            "RequestName",
            GLib.Variant("(su)", (bus_name, 0)),
            GLib.VariantType("(u)"),
            Gio.DBusCallFlags.NONE,
            3000,
            None,
        )
        code = res.unpack()[0]
        state[key] = code in (1, 4)  # PRIMARY_OWNER or ALREADY_OWNER

    # Track any org.kde.StatusNotifierItem-* names on the bus even if RegisterStatusNotifierItem wasn't called.
    def snapshot_sni_names():
        try:
            res = conn.call_sync(
                "org.freedesktop.DBus",
                "/org/freedesktop/DBus",
                "org.freedesktop.DBus",
                "ListNames",
                None,
                GLib.VariantType("(as)"),
                Gio.DBusCallFlags.NONE,
                2000,
                None,
            )
            names = [n for n in res.unpack()[0] if "StatusNotifierItem" in n]
            for n in names:
                if n not in state["sni_bus_names_seen"]:
                    state["sni_bus_names_seen"].append(n)
            flush()
        except Exception as exc:
            state["errors"].append(f"ListNames: {exc}")
        return True

    flush()
    with open(ready_file, "w", encoding="utf-8") as f:
        f.write("ready\n")

    loop = GLib.MainLoop()
    GLib.timeout_add(500, snapshot_sni_names)

    def stop(_signum, _frame):
        snapshot_sni_names()
        flush()
        loop.quit()

    signal.signal(signal.SIGTERM, stop)
    signal.signal(signal.SIGINT, stop)
    loop.run()


if __name__ == "__main__":
    main()
PYEOF
chmod 0755 "$FAKE_HOME/dbus_watcher.py"

# Write pure-/proc descendant probe & process-tree cleanup helper (no procps dependency in minimal containers).
cat > "$FAKE_HOME/proc_probe.py" <<'PYEOF'
#!/usr/bin/env python3
import json
import os
import signal
import sys
import time

CORE_CHILD_PRIORITY = (
    "rsale-daemon",
    "rsale-rul-worker",
    "rsale-zalo-worker",
    "rsale-wa-worker",
)
INTERPRETERS = ("sh", "bash", "dash", "zsh", "env", "python", "python3", "node", "bun")


def read_proc_info(pid):
    try:
        with open(f"/proc/{pid}/stat", "r", encoding="utf-8", errors="replace") as f:
            stat = f.read()
        rparen = stat.rfind(")")
        if rparen < 0:
            return None
        fields = stat[rparen + 2:].split()
        if len(fields) < 20:
            return None
        state = fields[0]
        ppid = int(fields[1])
        starttime = fields[19]
    except (OSError, ValueError):
        return None

    argv = []
    try:
        with open(f"/proc/{pid}/cmdline", "rb") as f:
            raw = f.read()
        if raw:
            argv = [tok.decode("utf-8", errors="replace") for tok in raw.split(b"\x00") if tok]
    except OSError:
        pass

    exe = ""
    try:
        exe = os.readlink(f"/proc/{pid}/exe")
    except OSError:
        pass

    return {
        "pid": pid,
        "ppid": ppid,
        "state": state,
        "starttime": starttime,
        "argv": argv,
        "exe": exe,
    }


def extract_bin_names(argv, exe):
    names = []
    if exe:
        clean = exe[:-10] if exe.endswith(" (deleted)") else exe
        b = os.path.basename(clean)
        if b and b not in names:
            names.append(b)
    if argv:
        b0 = os.path.basename(argv[0])
        if b0 and b0 not in names:
            names.append(b0)
        if b0 in INTERPRETERS:
            for tok in argv[1:]:
                if not tok or tok.startswith("-"):
                    continue
                if "=" in tok and os.path.sep not in tok.split("=", 1)[0]:
                    continue
                bs = os.path.basename(tok)
                if bs and bs not in names:
                    names.append(bs)
                break
    return names


def snapshot_proc_table():
    children = {}
    infos = {}
    for entry in os.listdir("/proc"):
        if not entry.isdigit():
            continue
        pid = int(entry)
        info = read_proc_info(pid)
        if info is None:
            continue
        infos[pid] = info
        children.setdefault(info["ppid"], []).append(pid)
    return infos, children


def bfs_descendants(roots, children):
    ordered = []
    seen = set()
    queue = []
    for r in roots:
        queue.extend(children.get(r, []))
    while queue:
        p = queue.pop(0)
        if p in seen:
            continue
        seen.add(p)
        ordered.append(p)
        queue.extend(children.get(p, []))
    return ordered


def load_tracked(path):
    if not path or not os.path.exists(path):
        return {}
    try:
        with open(path, "r", encoding="utf-8") as f:
            data = json.load(f)
        return data if isinstance(data, dict) else {}
    except Exception:
        return {}


def save_tracked(path, data):
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(data, f, ensure_ascii=False, indent=2)
    os.replace(tmp, path)


def is_live_process(pid, expected_starttime=None):
    info = read_proc_info(pid)
    if info is None:
        return False
    if info["state"] in ("Z", "X", "x"):
        return False
    if expected_starttime is not None and info["starttime"] != expected_starttime:
        return False
    return True


def has_fake_home(pid, fake_home):
    needle = f"HOME={fake_home}".encode("utf-8")
    try:
        with open(f"/proc/{pid}/environ", "rb") as f:
            raw = f.read()
        return needle in raw.split(b"\x00")
    except OSError:
        return False


def ancestor_pids(pid, infos):
    anc = {pid}
    cur = pid
    for _ in range(64):
        info = infos.get(cur)
        if info is None or info["ppid"] <= 1 or info["ppid"] in anc:
            break
        cur = info["ppid"]
        anc.add(cur)
    return anc


def record_descendants(root_pids, tracked, infos, children):
    desc = bfs_descendants(root_pids, children)
    for pid in desc:
        info = infos.get(pid)
        if info is None:
            continue
        bins = extract_bin_names(info["argv"], info["exe"])
        key = str(pid)
        existing = tracked.get(key)
        if existing and existing.get("starttime") == info["starttime"] and not bins:
            bins = existing.get("bins") or []
        tracked[key] = {
            "pid": pid,
            "starttime": info["starttime"],
            "bins": bins,
        }
    return desc


def cmd_scan(app_pid, track_file):
    infos, children = snapshot_proc_table()
    tracked = load_tracked(track_file)
    desc = record_descendants([app_pid], tracked, infos, children)
    save_tracked(track_file, tracked)

    # Match descendants by priority for core cold-boot child and independently check for rsale-wa-worker.
    matched_by_name = {}
    wa_worker_pid = None
    observed_bins = set()

    for pid in desc:
        info = infos.get(pid)
        if info is None or info["state"] in ("Z", "X", "x"):
            continue
        bins = extract_bin_names(info["argv"], info["exe"])
        for b in bins:
            if b.startswith(("rsale-", "rustsale-")) or b == "cloak-runtime":
                observed_bins.add(b)
            if b in CORE_CHILD_PRIORITY and b not in matched_by_name:
                matched_by_name[b] = pid
            if b == "rsale-wa-worker" and wa_worker_pid is None:
                wa_worker_pid = pid

    child_pid = None
    child_bin = None
    for candidate in CORE_CHILD_PRIORITY:
        if candidate in matched_by_name:
            child_pid = matched_by_name[candidate]
            child_bin = candidate
            break

    # Include any historically tracked rustsale-* binaries in observed_bins for diagnostics.
    for entry in tracked.values():
        for b in entry.get("bins") or []:
            if b.startswith(("rsale-", "rustsale-")) or b == "cloak-runtime":
                observed_bins.add(b)

    print(
        json.dumps(
            {
                "child_pid": child_pid,
                "child_bin": child_bin,
                "wa_worker_pid": wa_worker_pid,
                "descendant_bins": sorted(observed_bins),
            }
        )
    )


def collect_cleanup_targets(app_pid, tracked, fake_home, protected_pids):
    infos, children = snapshot_proc_table()
    # Expand from app_pid plus any already-tracked live PIDs so grandchildren spawned mid-shutdown are caught.
    roots = [app_pid]
    for entry in list(tracked.values()):
        p = entry.get("pid")
        st = entry.get("starttime")
        if p and p in infos and infos[p]["starttime"] == st:
            roots.append(p)
    record_descendants(roots, tracked, infos, children)

    targets = {}
    for entry in tracked.values():
        p = entry.get("pid")
        st = entry.get("starttime")
        if not p or p in protected_pids or p == app_pid:
            continue
        info = infos.get(p)
        if info is not None and info["starttime"] == st and info["state"] not in ("Z", "X", "x"):
            targets[p] = st

    # Belt-and-suspenders sweep: catch any reparented rustsale-* or cloak-runtime worker still carrying HOME=FAKE_HOME.
    if fake_home:
        for p, info in infos.items():
            if p in protected_pids or p == app_pid or p in targets:
                continue
            if info["state"] in ("Z", "X", "x"):
                continue
            bins = extract_bin_names(info["argv"], info["exe"])
            if not any(b.startswith(("rsale-", "rustsale-")) or b == "cloak-runtime" for b in bins):
                continue
            if has_fake_home(p, fake_home):
                targets[p] = info["starttime"]

    return targets


def signal_targets(targets, sig):
    for pid, st in list(targets.items()):
        if not is_live_process(pid, st):
            continue
        try:
            os.kill(pid, sig)
        except OSError:
            pass


def cmd_cleanup(app_pid, track_file, fake_home, watcher_pid):
    infos, children = snapshot_proc_table()
    protected = ancestor_pids(os.getpid(), infos)
    if watcher_pid > 0:
        protected.add(watcher_pid)

    tracked = load_tracked(track_file)
    # Snapshot descendants while APP_PID is still alive (before reparenting to PID 1 can happen).
    record_descendants([app_pid], tracked, infos, children)

    app_info = infos.get(app_pid)
    app_st = app_info["starttime"] if app_info is not None else None

    if app_st is not None and is_live_process(app_pid, app_st):
        try:
            os.kill(app_pid, signal.SIGTERM)
        except OSError:
            pass
        for _ in range(20):
            if not is_live_process(app_pid, app_st):
                break
            time.sleep(0.1)
        if is_live_process(app_pid, app_st):
            # Capture any late descendants before SIGKILL.
            infos2, children2 = snapshot_proc_table()
            record_descendants([app_pid], tracked, infos2, children2)
            try:
                os.kill(app_pid, signal.SIGKILL)
            except OSError:
                pass
            for _ in range(10):
                if not is_live_process(app_pid, app_st):
                    break
                time.sleep(0.05)

    # Terminate any surviving descendants (rsale-rul-worker, rsale-zalo-worker, etc.).
    targets = collect_cleanup_targets(app_pid, tracked, fake_home, protected)
    if targets:
        signal_targets(targets, signal.SIGTERM)
        for _ in range(10):
            if not any(is_live_process(p, st) for p, st in targets.items()):
                break
            time.sleep(0.1)
        # Re-scan once more before SIGKILL in case a dying child spawned a helper.
        targets.update(collect_cleanup_targets(app_pid, tracked, fake_home, protected))
        signal_targets(targets, signal.SIGKILL)

    save_tracked(track_file, tracked)


def main():
    action = sys.argv[1]
    if action == "scan":
        cmd_scan(int(sys.argv[2]), sys.argv[3])
    elif action == "cleanup":
        cmd_cleanup(int(sys.argv[2]), sys.argv[3], sys.argv[4], int(sys.argv[5]))
    else:
        raise SystemExit(f"unknown action: {action}")


if __name__ == "__main__":
    main()
PYEOF
chmod 0755 "$FAKE_HOME/proc_probe.py"

# Write inner runner executed inside (xvfb-run|broadwayd) + dbus-run-session.
cat > "$FAKE_HOME/run_shell_probe.sh" <<'SHEOF'
#!/usr/bin/env bash
set -euo pipefail

FAKE_HOME="$1"
APP_BIN="$2"
STARTUP_WAIT="$3"

READY_FILE="$FAKE_HOME/watcher.ready"
STATE_FILE="$FAKE_HOME/dbus_state.json"
ENV_FILE="$FAKE_HOME/child_environ.txt"
META_FILE="$FAKE_HOME/shell_meta.json"
TRACK_FILE="$FAKE_HOME/tracked_descendants.json"
APP_LOG="$FAKE_HOME/app.log"
WATCHER_LOG="$FAKE_HOME/watcher.log"

APP_PID=""
WATCHER_PID=""
CLEANED_UP=0

cleanup_probe() {
  if [[ "$CLEANED_UP" == "1" ]]; then
    return
  fi
  CLEANED_UP=1
  if [[ -n "$APP_PID" ]]; then
    python3 "$FAKE_HOME/proc_probe.py" cleanup "$APP_PID" "$TRACK_FILE" "$FAKE_HOME" "${WATCHER_PID:-0}" >/dev/null 2>&1 || true
    wait "$APP_PID" 2>/dev/null || true
  fi
  if [[ -n "$WATCHER_PID" ]]; then
    kill -TERM "$WATCHER_PID" 2>/dev/null || true
    wait "$WATCHER_PID" 2>/dev/null || true
  fi
}
trap cleanup_probe EXIT

python3 "$FAKE_HOME/dbus_watcher.py" "$READY_FILE" "$STATE_FILE" >"$WATCHER_LOG" 2>&1 &
WATCHER_PID=$!

for _ in $(seq 1 50); do
  [[ -f "$READY_FILE" ]] && break
  sleep 0.1
done
if [[ ! -f "$READY_FILE" ]]; then
  echo "ERROR: D-Bus watcher failed to initialize" >&2
  cat "$WATCHER_LOG" >&2 || true
  exit 1
fi

"$APP_BIN" >"$APP_LOG" 2>&1 &
APP_PID=$!

CHILD_PID=""
CHILD_BIN=""
WA_PID=""
DESC_BINS_JSON="[]"
CAPTURED_ENV=0
SNI_READY=0
SETTLE_TICKS=0
# Allow a short settle window (4 * 0.5s = 2.0s) after core child env, SNI tray menu,
# and rsale-zalo-worker are ready (checkEnabledWhatsapp() runs after startZaloWorker())
# so any delayed cold-boot spawn (e.g. an accidental eager rsale-wa-worker regression) is caught.
SETTLE_TARGET=4
APP_ALIVE_AT_END="no"
STEPS=$(( STARTUP_WAIT * 2 ))

run_scan() {
  local scan_json
  scan_json="$(python3 "$FAKE_HOME/proc_probe.py" scan "$APP_PID" "$TRACK_FILE" 2>/dev/null || true)"
  [[ -n "$scan_json" ]] || return 0
  local parsed
  parsed="$(python3 - "$scan_json" <<'PYPARSE'
import json, sys
d = json.loads(sys.argv[1])
print(d.get("child_pid") or "")
print(d.get("child_bin") or "")
print(d.get("wa_worker_pid") or "")
print(json.dumps(d.get("descendant_bins") or []))
PYPARSE
  )"
  [[ -n "$parsed" ]] || return 0
  local s_child_pid="" s_child_bin="" s_wa_pid="" s_desc_bins=""
  {
    IFS= read -r s_child_pid || true
    IFS= read -r s_child_bin || true
    IFS= read -r s_wa_pid || true
    IFS= read -r s_desc_bins || true
  } <<< "$parsed"

  if [[ -n "$s_desc_bins" ]]; then
    DESC_BINS_JSON="$s_desc_bins"
  fi
  if [[ -z "$WA_PID" && -n "$s_wa_pid" ]]; then
    WA_PID="$s_wa_pid"
  fi
  if [[ -n "$s_child_pid" ]]; then
    if [[ -z "$CHILD_PID" ]] \
      || [[ "$CHILD_BIN" != "rsale-daemon" && "$CHILD_BIN" != "rsale-rul-worker" && ( "$s_child_bin" == "rsale-daemon" || "$s_child_bin" == "rsale-rul-worker" ) ]] \
      || [[ "$CAPTURED_ENV" == "0" && ! -r "/proc/$CHILD_PID/environ" ]]; then
      CHILD_PID="$s_child_pid"
      CHILD_BIN="$s_child_bin"
      rm -f "$ENV_FILE"
      CAPTURED_ENV=0
      SETTLE_TICKS=0
    fi
  fi
}

capture_child_env() {
  if [[ -n "$CHILD_PID" && "$CAPTURED_ENV" == "0" && -r "/proc/$CHILD_PID/environ" ]]; then
    tr '\0' '\n' < "/proc/$CHILD_PID/environ" | sort > "$ENV_FILE.tmp" 2>/dev/null || true
    if [[ -s "$ENV_FILE.tmp" ]]; then
      mv -f "$ENV_FILE.tmp" "$ENV_FILE"
      CAPTURED_ENV=1
    else
      rm -f "$ENV_FILE.tmp"
    fi
  fi
}

for _ in $(seq 1 "$STEPS"); do
  run_scan
  capture_child_env
  if [[ "$SNI_READY" == "0" && -f "$STATE_FILE" ]]; then
    if python3 - "$STATE_FILE" <<'PYCHK'
import json, sys
d = json.load(open(sys.argv[1], encoding="utf-8"))
items = d.get("inspected_items") or []
sys.exit(0 if any(
    it.get("menu_labels")
    and isinstance(it.get("icon_pixmap_info"), dict)
    and (it["icon_pixmap_info"].get("count") or 0) > 0
    and (it["icon_pixmap_info"].get("non_black_visible_pixels") or 0) > 0
    for it in items
) else 1)
PYCHK
    then
      SNI_READY=1
    fi
  fi
  # Early exit once preferred core child (rsale-daemon or rsale-rul-worker) environ + SNI menu + IconPixmap
  # inspection succeed, rsale-zalo-worker has been observed (checkEnabledWhatsapp() runs after startZaloWorker()),
  # and the 2.0s settle window passes. If rsale-zalo-worker has not been seen yet (or is absent),
  # keep polling until STARTUP_WAIT so late spawns are caught without causing a false failure.
  if [[ ( "$CHILD_BIN" == "rsale-daemon" || "$CHILD_BIN" == "rsale-rul-worker" ) \
     && "$CAPTURED_ENV" == "1" \
     && "$SNI_READY" == "1" \
     && "$DESC_BINS_JSON" == *'"rsale-zalo-worker"'* ]]; then
    SETTLE_TICKS=$(( SETTLE_TICKS + 1 ))
    if [[ "$SETTLE_TICKS" -ge "$SETTLE_TARGET" ]]; then
      break
    fi
  fi
  if ! kill -0 "$APP_PID" 2>/dev/null; then
    break
  fi
  sleep 0.5
done

# If RSale registered an SNI item late in STARTUP_WAIT and dbus_watcher.py is still inside its
# bounded IconPixmap retry window, keep APP_PID alive briefly (max 6.0s) until inspection completes.
if [[ "$SNI_READY" == "0" && -f "$STATE_FILE" ]] && kill -0 "$APP_PID" 2>/dev/null; then
  for _ in $(seq 1 24); do
    if python3 - "$STATE_FILE" <<'PYWAIT'
import json, sys
d = json.load(open(sys.argv[1], encoding="utf-8"))
regs = d.get("registered_items") or []
if not regs:
    sys.exit(0)
items = d.get("inspected_items") or []
by_key = {f"{it.get('sender')}:{it.get('service')}": it for it in items}
all_done = all(
    (entry in by_key) and bool(by_key[entry].get("inspection_complete"))
    for entry in regs
)
sys.exit(0 if all_done else 1)
PYWAIT
    then
      break
    fi
    if ! kill -0 "$APP_PID" 2>/dev/null; then
      break
    fi
    sleep 0.25
  done
fi

APP_EXE=""
APP_MALLOC_ARENA_MAX=""
APP_MALLOC_TRIM_THRESHOLD=""
if kill -0 "$APP_PID" 2>/dev/null; then
  APP_ALIVE_AT_END="yes"
  APP_EXE="$(readlink "/proc/$APP_PID/exe" 2>/dev/null || true)"
  if [[ -r "/proc/$APP_PID/environ" ]]; then
    APP_MALLOC_ARENA_MAX="$(tr '\0' '\n' < "/proc/$APP_PID/environ" 2>/dev/null | sed -n 's/^MALLOC_ARENA_MAX=//p' | head -n1 || true)"
    APP_MALLOC_TRIM_THRESHOLD="$(tr '\0' '\n' < "/proc/$APP_PID/environ" 2>/dev/null | sed -n 's/^MALLOC_TRIM_THRESHOLD_=//p' | head -n1 || true)"
  fi
fi

# Final descendant scan right before shutdown to capture any late-spawning processes
# and refresh child environ if CHILD_PID was discovered or upgraded on this final scan.
run_scan
capture_child_env

# Clean shutdown of APP_PID, its entire descendant tree, and the D-Bus watcher.
cleanup_probe

python3 - \
  "$META_FILE" \
  "$APP_PID" \
  "$APP_ALIVE_AT_END" \
  "${CHILD_PID:-}" \
  "${CHILD_BIN:-}" \
  "${WA_PID:-}" \
  "$DESC_BINS_JSON" \
  "${DISPLAY:-}" \
  "${DBUS_SESSION_BUS_ADDRESS:-}" \
  "$APP_EXE" \
  "$APP_MALLOC_ARENA_MAX" \
  "$APP_MALLOC_TRIM_THRESHOLD" <<'PYMETA'
import json, sys
out = {
    "app_pid": int(sys.argv[2]),
    "app_alive_at_end": sys.argv[3] == "yes",
    "child_pid": int(sys.argv[4]) if sys.argv[4] else None,
    "child_bin": sys.argv[5] or None,
    "wa_worker_pid": int(sys.argv[6]) if sys.argv[6] else None,
    "descendant_bins": json.loads(sys.argv[7]) if sys.argv[7] else [],
    "parent_display": sys.argv[8],
    "parent_dbus": sys.argv[9],
    "app_exe": sys.argv[10] or None,
    "app_malloc_arena_max": sys.argv[11] or None,
    "app_malloc_trim_threshold": sys.argv[12] or None,
}
with open(sys.argv[1], "w", encoding="utf-8") as f:
    json.dump(out, f, ensure_ascii=False, indent=2)
PYMETA
SHEOF
chmod 0755 "$FAKE_HOME/run_shell_probe.sh"

echo "=== RSale (rsale) Molecular OS/Shell E2E Verification ==="
echo "app_bin        : $APP_BIN"
echo "wrapper_bin    : ${WRAPPER_BIN:-<none>}"
echo "cloak_bin      : $CLOAK_BIN"
echo "wa_worker_bin  : $WA_WORKER_BIN"
echo "isolated_home  : $FAKE_HOME"
echo "display_backend: $DISPLAY_BACKEND"
echo "strict_gates   : expect_tray=$EXPECT_TRAY expect_child_env=$EXPECT_CHILD_ENV expect_headed_guard=$EXPECT_HEADED_GUARD"
echo ""

# ---- Phase 1: Launch RSale inside isolated HOME + dbus-run-session + display ----
PHASE1_RC=0
if [[ "$DISPLAY_BACKEND" == "xvfb" ]]; then
  env -i \
    PATH="$SAFE_PATH" \
    HOME="$FAKE_HOME" \
    XDG_DATA_HOME="$FAKE_HOME/.local/share" \
    XDG_CONFIG_HOME="$FAKE_HOME/.config" \
    XDG_CACHE_HOME="$FAKE_HOME/.cache" \
    XDG_RUNTIME_DIR="$FAKE_HOME/runtime" \
    GIO_USE_VFS=local \
    xvfb-run -a -- \
    dbus-run-session -- \
    "$FAKE_HOME/run_shell_probe.sh" "$FAKE_HOME" "$APP_BIN" "$STARTUP_WAIT" \
    2>"$FAKE_HOME/dbus.log" || PHASE1_RC=$?
else
  # Pick an unused local TCP port in 8120..8240 for gtk4-broadwayd (port = 8080 + display_num).
  BW_NUM="$(python3 - <<'PYPORT'
import socket
for num in range(40, 160):
    port = 8080 + num
    s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    try:
        s.bind(("127.0.0.1", port))
        print(num)
        break
    except OSError:
        pass
    finally:
        s.close()
PYPORT
  )"
  [[ -n "$BW_NUM" ]] || { echo "FAIL: could not allocate free broadway display port" >&2; exit 1; }
  XDG_RUNTIME_DIR="$FAKE_HOME/runtime" \
    gtk4-broadwayd --address=127.0.0.1 ":$BW_NUM" >"$FAKE_HOME/broadway.log" 2>&1 &
  BW_PID=$!
  for _ in $(seq 1 30); do
    if [[ -S "$FAKE_HOME/runtime/broadway${BW_NUM}.socket" || -S "$FAKE_HOME/runtime/broadway$((BW_NUM + 1)).socket" ]]; then
      break
    fi
    sleep 0.1
  done
  if [[ ! -S "$FAKE_HOME/runtime/broadway${BW_NUM}.socket" && ! -S "$FAKE_HOME/runtime/broadway$((BW_NUM + 1)).socket" ]]; then
    echo "FAIL: gtk4-broadwayd socket not ready" >&2
    cat "$FAKE_HOME/broadway.log" >&2 || true
    exit 1
  fi
  env -i \
    PATH="$SAFE_PATH" \
    HOME="$FAKE_HOME" \
    XDG_DATA_HOME="$FAKE_HOME/.local/share" \
    XDG_CONFIG_HOME="$FAKE_HOME/.config" \
    XDG_CACHE_HOME="$FAKE_HOME/.cache" \
    XDG_RUNTIME_DIR="$FAKE_HOME/runtime" \
    GIO_USE_VFS=local \
    GDK_BACKEND=broadway \
    BROADWAY_DISPLAY=":$BW_NUM" \
    DISPLAY=":99" \
    dbus-run-session -- \
    "$FAKE_HOME/run_shell_probe.sh" "$FAKE_HOME" "$APP_BIN" "$STARTUP_WAIT" \
    2>"$FAKE_HOME/dbus.log" || PHASE1_RC=$?
fi

if [[ "$PHASE1_RC" != "0" ]]; then
  echo "FAIL: isolated shell probe exited with rc=$PHASE1_RC" >&2
  cat "$FAKE_HOME/dbus.log" >&2 || true
  cat "$FAKE_HOME/watcher.log" >&2 || true
  cat "$FAKE_HOME/app.log" >&2 || true
  exit 1
fi

# ---- Phase 2: cloak-runtime checks (isolated env -i, no DISPLAY/WAYLAND_DISPLAY) ----
mkdir -p "$FAKE_HOME/cloak-headed" "$FAKE_HOME/cloak-hl-nodisp" "$FAKE_HOME/cloak-hl-d99"

CLOAK_STATUS_OUT="$(
  printf '{"id":"e2e-status","command":"runtime_status","payload":{}}\n' \
    | timeout 15 env -i PATH="$SAFE_PATH" HOME="$FAKE_HOME" "$CLOAK_BIN" 2>"$FAKE_HOME/cloak-status.err" \
    | head -n1 || true
)"

CLOAK_HEADED_ENV=(env -i "PATH=$SAFE_PATH" "HOME=$FAKE_HOME")
if [[ -n "$CACHE_DIR" && -d "$CACHE_DIR" ]]; then
  CLOAK_HEADED_ENV+=("CLOAKBROWSER_CACHE_DIR=$CACHE_DIR")
fi
CLOAK_HEADED_OUT="$(
  printf '{"id":"e2e-headed","command":"launch","payload":{"profileDir":"%s","headless":false}}\n{"id":"e2e-headed-stop","command":"shutdown","payload":{}}\n' "$FAKE_HOME/cloak-headed" \
    | timeout 25 "${CLOAK_HEADED_ENV[@]}" "$CLOAK_BIN" 2>"$FAKE_HOME/cloak-headed.err" \
    | head -n1 || true
)"

CLOAK_HL_NODISP_OUT=""
CLOAK_HL_D99_OUT=""
HAS_CHROMIUM_CACHE=0
if [[ -n "$CACHE_DIR" && -d "$CACHE_DIR" ]] && find "$CACHE_DIR" -maxdepth 3 -name chrome -type f 2>/dev/null | grep -q .; then
  HAS_CHROMIUM_CACHE=1
  CLOAK_HL_NODISP_OUT="$(
    printf '{"id":"e2e-hl-nodisp","command":"launch","payload":{"profileDir":"%s","headless":true}}\n{"id":"e2e-hl-nodisp-hc","command":"health_check","payload":{}}\n{"id":"e2e-hl-nodisp-stop","command":"shutdown","payload":{}}\n' "$FAKE_HOME/cloak-hl-nodisp" \
      | timeout 45 env -i "PATH=$SAFE_PATH" "HOME=$FAKE_HOME" "CLOAKBROWSER_CACHE_DIR=$CACHE_DIR" "$CLOAK_BIN" 2>"$FAKE_HOME/cloak-hl-nodisp.err" || true
  )"
  CLOAK_HL_D99_OUT="$(
    printf '{"id":"e2e-hl-d99","command":"launch","payload":{"profileDir":"%s","headless":true}}\n{"id":"e2e-hl-d99-stop","command":"shutdown","payload":{}}\n' "$FAKE_HOME/cloak-hl-d99" \
      | timeout 45 env -i "PATH=$SAFE_PATH" "HOME=$FAKE_HOME" "CLOAKBROWSER_CACHE_DIR=$CACHE_DIR" "DISPLAY=:99" "$CLOAK_BIN" 2>"$FAKE_HOME/cloak-hl-d99.err" || true
  )"
fi

# ---- Phase 2b: rsale-wa-worker binary check (ldd 0 GUI libs + engine.info -> name=rsale-wa-worker) ----
mkdir -p "$FAKE_HOME/wa-worker-probe"
WA_LDD_OUT="$(ldd "$WA_WORKER_BIN" 2>&1 || true)"
WA_INFO_OUT="$(
  env -i PATH="$SAFE_PATH" HOME="$FAKE_HOME" WA_WORKER_BIN="$WA_WORKER_BIN" WA_DATA_DIR="$FAKE_HOME/wa-worker-probe" \
    timeout 15 python3 -I - <<'PYWA' 2>"$FAKE_HOME/wa-worker.err" || true
import json, os, subprocess, sys
p = subprocess.Popen(
    [os.environ["WA_WORKER_BIN"], "--data-dir", os.environ["WA_DATA_DIR"]],
    stdin=subprocess.PIPE,
    stdout=subprocess.PIPE,
    stderr=subprocess.PIPE,
    text=True,
)
try:
    assert p.stdin is not None and p.stdout is not None
    p.stdin.write('{"id":"e2e-wa-info","op":"engine.info"}\n')
    p.stdin.flush()
    for _ in range(32):
        line = p.stdout.readline()
        if not line:
            break
        print(line.rstrip("\r\n"))
        try:
            msg = json.loads(line)
        except Exception:
            break
        if isinstance(msg, dict) and msg.get("id") == "e2e-wa-info":
            break
    p.stdin.close()
    p.wait(timeout=5)
finally:
    if p.poll() is None:
        p.kill()
        p.wait(timeout=5)
PYWA
)"

# ---- Phase 2c: /usr/bin/rsale POSIX launcher wrapper check (#400) ----
WRAPPER_PROBE_JSON="$FAKE_HOME/wrapper_probe.json"
python3 - "$WRAPPER_BIN" "$FAKE_HOME" "$SAFE_PATH" "$WRAPPER_PROBE_JSON" <<'PYWRAP'
import json
import os
import re
import subprocess
import sys

wrapper_path, fake_home, safe_path, out_path = sys.argv[1:5]
result = {
    "checked": bool(wrapper_path),
    "wrapper_path": wrapper_path or None,
    "ok": False,
    "errors": [],
    "exec_target": None,
    "default_env": {},
    "override_env": {},
    "exec_same_pid_default": False,
    "exec_same_pid_override": False,
    "desktop_checked": False,
    "desktop_exec_ok": True,
    "desktop_name_ok": True,
    "rsale_symlink_checked": False,
    "rsale_symlink_ok": True,
    "rsale_symlink_target": None,
}

if not wrapper_path:
    with open(out_path, "w", encoding="utf-8") as f:
        json.dump(result, f, ensure_ascii=False, indent=2)
    sys.exit(0)

if os.path.islink(wrapper_path):
    result["errors"].append("wrapper must be a regular file, not a symlink")
elif not os.path.isfile(wrapper_path):
    result["errors"].append("wrapper is not a regular file")
if not os.access(wrapper_path, os.X_OK):
    result["errors"].append("wrapper is not executable")

content = ""
lines = []
if not result["errors"]:
    with open(wrapper_path, "r", encoding="utf-8", errors="replace") as f:
        content = f.read()
    lines = content.splitlines()
    if not lines or lines[0].strip() != "#!/bin/sh":
        result["errors"].append(f"expected #!/bin/sh shebang, got {lines[0]!r}" if lines else "empty wrapper")

    syn = subprocess.run(["/bin/sh", "-n", wrapper_path], capture_output=True, text=True)
    if syn.returncode != 0:
        result["errors"].append(f"sh -n failed: {syn.stderr.strip()}")

    non_empty = [ln.strip() for ln in lines if ln.strip() and not ln.strip().startswith("#")]
    if not any("MALLOC_ARENA_MAX" in ln for ln in non_empty):
        result["errors"].append("wrapper does not set MALLOC_ARENA_MAX")
    if not any("MALLOC_TRIM_THRESHOLD_" in ln for ln in non_empty):
        result["errors"].append("wrapper does not set MALLOC_TRIM_THRESHOLD_")

    exec_match = None
    exec_idx = -1
    for idx, ln in enumerate(non_empty):
        m = re.match(r'^exec\s+["\']?(/opt/rsale/RSale)["\']?\s+"\$@"$', ln)
        if m:
            exec_match = m
            exec_idx = idx
            break
    if not exec_match:
        result["errors"].append('wrapper must end with `exec /opt/rsale/RSale "$@"`')
    else:
        result["exec_target"] = exec_match.group(1)
        if exec_idx != len(non_empty) - 1:
            result["errors"].append("unexpected statements after exec line")

    if not result["errors"]:
        probe_target = os.path.join(fake_home, "wrapper_exec_probe.sh")
        probe_wrapper = os.path.join(fake_home, "wrapper_exec_copy.sh")
        with open(probe_target, "w", encoding="utf-8") as f:
            f.write(
                "#!/bin/sh\n"
                "printf 'pid=%s\\narena=%s\\ntrim=%s\\nargc=%s\\narg1=%s\\n' "
                '"$$" "${MALLOC_ARENA_MAX:-}" "${MALLOC_TRIM_THRESHOLD_:-}" "$#" "${1:-}"\n'
            )
        os.chmod(probe_target, 0o755)
        rewritten = content.replace(result["exec_target"], probe_target)
        with open(probe_wrapper, "w", encoding="utf-8") as f:
            f.write(rewritten)
        os.chmod(probe_wrapper, 0o755)

        def run_probe(extra_env):
            env = {"PATH": safe_path}
            env.update(extra_env)
            proc = subprocess.Popen(
                [probe_wrapper, "hello world"],
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
                env=env,
            )
            out, err = proc.communicate(timeout=10)
            kv = {}
            for ln in out.splitlines():
                if "=" in ln:
                    k, v = ln.split("=", 1)
                    kv[k] = v
            return proc.pid, proc.returncode, kv, err.strip()

        pid_d, rc_d, kv_d, err_d = run_probe({})
        result["default_env"] = kv_d
        result["exec_same_pid_default"] = kv_d.get("pid") == str(pid_d)
        if rc_d != 0:
            result["errors"].append(f"default wrapper probe rc={rc_d} err={err_d}")
        if not result["exec_same_pid_default"]:
            result["errors"].append(
                f"wrapper did not exec in-place (spawned pid={pid_d}, target pid={kv_d.get('pid')})"
            )
        if kv_d.get("arena") != "2":
            result["errors"].append(f"expected default MALLOC_ARENA_MAX=2, got {kv_d.get('arena')!r}")
        if kv_d.get("trim") != "131072":
            result["errors"].append(f"expected default MALLOC_TRIM_THRESHOLD_=131072, got {kv_d.get('trim')!r}")
        if kv_d.get("argc") != "1" or kv_d.get("arg1") != "hello world":
            result["errors"].append(f"wrapper did not preserve argv quoting: {kv_d!r}")

        pid_o, rc_o, kv_o, err_o = run_probe({"MALLOC_ARENA_MAX": "4", "MALLOC_TRIM_THRESHOLD_": "65536"})
        result["override_env"] = kv_o
        result["exec_same_pid_override"] = kv_o.get("pid") == str(pid_o)
        if rc_o != 0:
            result["errors"].append(f"override wrapper probe rc={rc_o} err={err_o}")
        if not result["exec_same_pid_override"]:
            result["errors"].append(
                f"override wrapper probe did not exec in-place (spawned pid={pid_o}, target pid={kv_o.get('pid')})"
            )
        if kv_o.get("arena") != "4" or kv_o.get("trim") != "65536":
            result["errors"].append(f"wrapper did not honor env overrides: {kv_o!r}")

    if wrapper_path == "/usr/bin/rsale":
        desktop_file = "/usr/share/applications/com.rsale.crm.desktop"
        if os.path.isfile(desktop_file):
            result["desktop_checked"] = True
            with open(desktop_file, "r", encoding="utf-8", errors="replace") as f:
                d_lines = [ln.strip() for ln in f.read().splitlines()]
            if "Exec=/usr/bin/rsale" not in d_lines:
                result["desktop_exec_ok"] = False
                result["errors"].append("desktop entry Exec= is not /usr/bin/rsale")
            if "Name=RSale" not in d_lines:
                result["desktop_name_ok"] = False
                result["errors"].append("desktop entry Name= is not RSale")
        # RS #484: the retired GUI command name stays as a compat symlink to the launcher (rsale-migration lives in the launcher).
        compat_link = "/usr/bin/rustsale-v4"
        if os.path.lexists(compat_link):
            result["rsale_symlink_checked"] = True
            if not os.path.islink(compat_link):
                result["rsale_symlink_ok"] = False
                result["errors"].append("/usr/bin/rustsale-v4 exists but is not a symlink")
            else:
                compat_target = os.readlink(compat_link)
                result["rsale_symlink_target"] = compat_target
                if compat_target not in ("rsale", "/usr/bin/rsale"):
                    result["rsale_symlink_ok"] = False
                    result["errors"].append(
                        f"/usr/bin/rustsale-v4 symlink target is {compat_target!r}, expected 'rsale'"
                    )

result["ok"] = len(result["errors"]) == 0
with open(out_path, "w", encoding="utf-8") as f:
    json.dump(result, f, ensure_ascii=False, indent=2)
PYWRAP

# ---- Phase 3: Evaluate all assertions & print structured evidence ----
python3 - \
  "$FAKE_HOME/shell_meta.json" \
  "$FAKE_HOME/dbus_state.json" \
  "$FAKE_HOME/child_environ.txt" \
  "$EXPECT_TRAY" \
  "$EXPECT_CHILD_ENV" \
  "$EXPECT_HEADED_GUARD" \
  "$CLOAK_STATUS_OUT" \
  "$CLOAK_HEADED_OUT" \
  "$HAS_CHROMIUM_CACHE" \
  "$CLOAK_HL_NODISP_OUT" \
  "$CLOAK_HL_D99_OUT" \
  "$WA_WORKER_BIN" \
  "$WA_LDD_OUT" \
  "$WA_INFO_OUT" \
  "$WRAPPER_PROBE_JSON" \
  "$APP_IS_WRAPPER" <<'PYEVAL'
import json
import os
import re
import sys

(
    meta_path,
    dbus_path,
    env_path,
    expect_tray_s,
    expect_env_s,
    expect_guard_s,
    cloak_status_raw,
    cloak_headed_raw,
    has_cache_s,
    cloak_hl_nodisp_raw,
    cloak_hl_d99_raw,
    wa_worker_bin,
    wa_ldd_out,
    wa_info_raw,
    wrapper_probe_path,
    app_is_wrapper_s,
) = sys.argv[1:17]

expect_tray = expect_tray_s == "1"
expect_env = expect_env_s == "1"
expect_guard = expect_guard_s == "1"
has_cache = has_cache_s == "1"
app_is_wrapper = app_is_wrapper_s == "1"

meta = json.load(open(meta_path, encoding="utf-8"))
dbus = json.load(open(dbus_path, encoding="utf-8"))
wrapper_probe = json.load(open(wrapper_probe_path, encoding="utf-8")) if os.path.exists(wrapper_probe_path) else {"checked": False}
env_lines = []
if os.path.exists(env_path):
    env_lines = [ln for ln in open(env_path, encoding="utf-8").read().splitlines() if ln]
env_map = {}
for ln in env_lines:
    if "=" in ln:
        k, v = ln.split("=", 1)
        env_map[k] = v

failures = []

def report(check_id, status, detail, hard_fail=False):
    print(f"[{status:13s}] {check_id}: {detail}")
    if hard_fail:
        failures.append(f"{check_id}: {detail}")

# 1. App launch & core cold-boot child spawn (rsale-rul-worker preferred; fallback rsale-zalo-worker / rsale-wa-worker)
child_pid = meta.get("child_pid")
child_bin = meta.get("child_bin")
wa_worker_pid = meta.get("wa_worker_pid")
desc_bins = meta.get("descendant_bins") or []
app_ok = bool(meta.get("app_alive_at_end")) and child_pid is not None
if app_ok:
    report(
        "shell.launch_and_core_child",
        "PASS",
        f"RSale pid={meta['app_pid']} stayed alive and spawned {child_bin} pid={child_pid} (descendants={desc_bins})",
    )
else:
    report(
        "shell.launch_and_core_child",
        "FAIL",
        f"app_alive_at_end={meta.get('app_alive_at_end')} child_bin={child_bin} child_pid={child_pid} descendants={desc_bins}",
        hard_fail=True,
    )

# 1b. Lazy-wa-worker cold-boot regression guard (#385, #392, #394): isolated clean HOME has 0 WhatsApp accounts,
# so rsale-wa-worker (and legacy rsale-engine) must NOT be eagerly spawned at startup.
if not app_ok:
    report(
        "shell.lazy_wa_worker_cold_boot",
        "SKIP",
        "skipped because app/core child did not reach steady state",
    )
elif wa_worker_pid is None and "rsale-wa-worker" not in desc_bins and "rsale-engine" not in desc_bins:
    report(
        "shell.lazy_wa_worker_cold_boot",
        "PASS",
        "rsale-wa-worker was not eagerly spawned on clean isolated HOME (0 WhatsApp accounts; #385/#392/#394 verified)",
    )
else:
    report(
        "shell.lazy_wa_worker_cold_boot",
        "FAIL",
        f"rsale-wa-worker was eagerly spawned (pid={wa_worker_pid}, descendants={desc_bins}) on clean isolated HOME (regression of #392/#394)",
        hard_fail=True,
    )

# 1c. Packaged rsale-wa-worker binary verification (#385): executable, 0 missing libs, 0 GUI libs, engine.info -> name=rsale-wa-worker
wa_missing_libs = [ln.strip() for ln in wa_ldd_out.splitlines() if "not found" in ln]
wa_gui_libs = [ln.strip() for ln in wa_ldd_out.splitlines() if re.search(r"libgtk-4|libwebkit|libX11", ln, re.I)]
wa_info_reply = None
for ln in (wa_info_raw or "").splitlines():
    ln = ln.strip()
    if not ln:
        continue
    try:
        obj = json.loads(ln)
    except Exception:
        continue
    if obj.get("id") == "e2e-wa-info":
        wa_info_reply = obj
        break
wa_info_ok_payload = wa_info_reply.get("ok") if isinstance(wa_info_reply, dict) else None
wa_info_ok = (
    isinstance(wa_info_ok_payload, dict)
    and wa_info_ok_payload.get("name") == "rsale-wa-worker"
)
wa_bin_ok = os.access(wa_worker_bin, os.X_OK) and not wa_missing_libs and not wa_gui_libs and wa_info_ok
report(
    "wa_worker.binary_ldd_and_info",
    "PASS" if wa_bin_ok else "FAIL",
    f"bin={wa_worker_bin} missing_libs={wa_missing_libs} gui_libs={wa_gui_libs} engine_info={wa_info_reply!r}",
    hard_fail=not wa_bin_ok,
)

# 1d. RS #742: Packaged in-process RLFX v1 worker shared library (/opt/rsale/librsale_worker.so) when bundled:
# readable ELF shared object, not symlinked into /usr/bin, 0 missing libs, 0 GUI libs.
worker_lib_path = os.path.join(os.path.dirname(wa_worker_bin), "librsale_worker.so")
if os.path.exists(worker_lib_path):
    import subprocess
    wl_ldd = subprocess.run(["ldd", worker_lib_path], capture_output=True, text=True, check=False)
    wl_out = (wl_ldd.stdout or "") + "\n" + (wl_ldd.stderr or "")
    wl_missing = [ln.strip() for ln in wl_out.splitlines() if "not found" in ln]
    wl_gui = [ln.strip() for ln in wl_out.splitlines() if re.search(r"libgtk-4|libwebkit|libX11", ln, re.I)]
    wl_no_usr_bin = not os.path.exists("/usr/bin/librsale_worker.so")
    wl_ok = os.path.isfile(worker_lib_path) and wl_no_usr_bin and not wl_missing and not wl_gui
    report(
        "worker_lib.shared_library_ldd",
        "PASS" if wl_ok else "FAIL",
        f"lib={worker_lib_path} no_usr_bin={wl_no_usr_bin} missing_libs={wl_missing} gui_libs={wl_gui}",
        hard_fail=not wl_ok,
    )
else:
    report(
        "worker_lib.shared_library_ldd",
        "SKIP",
        f"{worker_lib_path} not bundled in this package",
    )

# 1e. RS #743/#744: Packaged in-process RLFX v1 media, util, campaigns, fb_poller & license shared libraries
# (/opt/rsale/librsale_{media,util,campaigns,fb_poller,license}.so) when bundled: readable ELF shared objects,
# not symlinked into /usr/bin, 0 missing libs, ldd policy, 0 fork sym.
def _check_rlfx_no_fork(lib_path):
    import shutil, subprocess
    hits = []
    for cmd in (["nm", "-D", lib_path], ["readelf", "--dyn-syms", "-W", lib_path]):
        if not shutil.which(cmd[0]):
            continue
        res = subprocess.run(cmd, capture_output=True, text=True, check=False)
        for ln in (res.stdout or "").splitlines():
            if re.search(r"\bfork(@|$)", ln):
                hits.append(ln.strip())
                break
    return hits

_STRICT_RLFX_FORBIDDEN_RE = r"libgtk|libgdk|libglib|libgobject|libgio|libwebkit|libcairo|libpango|libx11|libxcb|libwayland|libqt|libgl\.|libglx|libvulkan|libpulse|libalsa|libasound|libdbus"

for lib_key, lib_name, forbidden_re in (
    (
        "media_lib",
        "librsale_media.so",
        r"libgtk|libgdk-4|libgdk-3|libwebkit|libcairo|libpango|libx11|libxcb|libwayland|libqt|libgl\.|libglx|libvulkan|libpulse|libalsa|libasound|libdbus",
    ),
    (
        "util_lib",
        "librsale_util.so",
        _STRICT_RLFX_FORBIDDEN_RE,
    ),
    (
        "campaigns_lib",
        "librsale_campaigns.so",
        _STRICT_RLFX_FORBIDDEN_RE,
    ),
    (
        "fb_poller_lib",
        "librsale_fb_poller.so",
        _STRICT_RLFX_FORBIDDEN_RE,
    ),
    (
        "license_lib",
        "librsale_license.so",
        _STRICT_RLFX_FORBIDDEN_RE,
    ),
):
    lib_path = os.path.join(os.path.dirname(wa_worker_bin), lib_name)
    if os.path.exists(lib_path):
        import subprocess
        lib_ldd = subprocess.run(["ldd", lib_path], capture_output=True, text=True, check=False)
        lib_out = (lib_ldd.stdout or "") + "\n" + (lib_ldd.stderr or "")
        lib_missing = [ln.strip() for ln in lib_out.splitlines() if "not found" in ln]
        lib_bad = [ln.strip() for ln in lib_out.splitlines() if re.search(forbidden_re, ln, re.I)]
        lib_fork = _check_rlfx_no_fork(lib_path)
        lib_no_usr_bin = not os.path.exists(os.path.join("/usr/bin", lib_name))
        lib_ok = os.path.isfile(lib_path) and lib_no_usr_bin and not lib_missing and not lib_bad and not lib_fork
        report(
            f"{lib_key}.shared_library_ldd",
            "PASS" if lib_ok else "FAIL",
            f"lib={lib_path} no_usr_bin={lib_no_usr_bin} missing_libs={lib_missing} forbidden_libs={lib_bad} fork_syms={lib_fork}",
            hard_fail=not lib_ok,
        )
    else:
        report(
            f"{lib_key}.shared_library_ldd",
            "SKIP",
            f"{lib_path} not bundled in this package",
        )

# 2. D-Bus watcher & notifications availability
watcher_ok = bool(dbus.get("watcher_owned")) and bool(dbus.get("notifications_owned"))
report(
    "dbus.session_services",
    "PASS" if watcher_ok else "FAIL",
    f"StatusNotifierWatcher={dbus.get('watcher_owned')} Notifications={dbus.get('notifications_owned')} bus={dbus.get('bus_address')}",
    hard_fail=not watcher_ok,
)

# 3. D-Bus System Tray registration + DbusMenu labels + fail-closed non-black IconPixmap (tray-icon.png guard #385, #409)
expected_labels = ["Mở RSale", "Không làm phiền (DND)", "Thoát RSale"]
reg_items = dbus.get("registered_items") or []
inspected = dbus.get("inspected_items") or []
all_labels = []
pixmap_infos = []
sni_probes = []
for it in inspected:
    for lbl in it.get("menu_labels") or []:
        if lbl not in all_labels:
            all_labels.append(lbl)
    pm = it.get("icon_pixmap_info")
    if isinstance(pm, dict):
        pixmap_infos.append(pm)
    sni_probes.append({
        "service": it.get("service"),
        "attempts": it.get("attempts"),
        "wait_ms": it.get("wait_ms"),
        "new_icon_signals": it.get("new_icon_signals"),
        "complete_reason": it.get("complete_reason"),
    })
missing_labels = [lbl for lbl in expected_labels if lbl not in all_labels]
pixmap_missing = len(pixmap_infos) == 0 or not any(
    (pm.get("count") or 0) > 0 for pm in pixmap_infos
)
pixmap_all_black = (not pixmap_missing) and any(
    (pm.get("count") or 0) > 0 and (pm.get("non_black_visible_pixels") or 0) == 0
    for pm in pixmap_infos
)
tray_ok = (
    len(reg_items) > 0
    and len(missing_labels) == 0
    and not pixmap_missing
    and not pixmap_all_black
)

if tray_ok:
    report(
        "dbus.tray_sni_and_menu",
        "PASS",
        f"registered={reg_items} menu_labels={all_labels} icon_pixmap={pixmap_infos} sni_probe={sni_probes}",
    )
else:
    tray_reasons = []
    if len(reg_items) == 0:
        tray_reasons.append("sni_not_registered")
    if missing_labels:
        tray_reasons.append("menu_labels_missing")
    if pixmap_missing:
        tray_reasons.append("pixmap_missing")
    if pixmap_all_black:
        tray_reasons.append("pixmap_all_black")
    status = "FAIL" if expect_tray else "OBSERVED-FAIL"
    report(
        "dbus.tray_sni_and_menu",
        status,
        f"reasons={tray_reasons} registered={len(reg_items)} sni_names={dbus.get('sni_bus_names_seen')} menu_labels={all_labels} missing={missing_labels} icon_pixmap={pixmap_infos} pixmap_missing={pixmap_missing} pixmap_all_black={pixmap_all_black} sni_probe={sni_probes}",
        hard_fail=expect_tray,
    )

# 4. Child /proc/<child_pid>/environ check
parent_display = meta.get("parent_display", "")
parent_dbus = meta.get("parent_dbus", "")
got_display = env_map.get("DISPLAY")
got_dbus = env_map.get("DBUS_SESSION_BUS_ADDRESS")
env_keys = sorted(env_map.keys())
child_env_ok = (
    child_pid is not None
    and bool(got_display)
    and got_display == parent_display
    and bool(got_dbus)
    and got_dbus == parent_dbus
)
if child_env_ok:
    report(
        "proc.child_environ",
        "PASS",
        f"child={child_bin}({child_pid}) DISPLAY={got_display!r} DBUS_SESSION_BUS_ADDRESS={got_dbus!r} keys={env_keys}",
    )
else:
    status = "FAIL" if expect_env else "OBSERVED-FAIL"
    report(
        "proc.child_environ",
        status,
        f"child={child_bin}({child_pid}) DISPLAY={got_display!r} (expected {parent_display!r}), DBUS_SESSION_BUS_ADDRESS={got_dbus!r} (expected {parent_dbus!r}), actual_keys={env_keys}",
        hard_fail=expect_env,
    )

# 5. cloak-runtime runtime_status (env -i, no DISPLAY)
def parse_json_lines(raw):
    out = []
    for ln in (raw or "").splitlines():
        ln = ln.strip()
        if not ln:
            continue
        try:
            out.append(json.loads(ln))
        except Exception:
            pass
    return out

st_objs = parse_json_lines(cloak_status_raw)
st = st_objs[0] if st_objs else {}
st_ok = st.get("ok") is True and bool((st.get("result") or {}).get("version"))
report(
    "cloak.runtime_status",
    "PASS" if st_ok else "FAIL",
    f"ok={st.get('ok')} version={(st.get('result') or {}).get('version')} platform={(st.get('result') or {}).get('platform')}",
    hard_fail=not st_ok,
)

# 6. cloak-runtime headed launch without DISPLAY/WAYLAND_DISPLAY
hd_objs = parse_json_lines(cloak_headed_raw)
hd = hd_objs[0] if hd_objs else {}
hd_err = hd.get("error") or {}
hd_kind = hd_err.get("kind")
hd_msg = hd_err.get("message") or ""
hd_retryable = hd_err.get("retryable")
guard_ok = (
    hd.get("ok") is False
    and hd_kind == "browser_startup"
    and hd_retryable is False
    and "DISPLAY" in hd_msg
    and "headless" in hd_msg
)
if guard_ok:
    report(
        "cloak.headed_no_display",
        "PASS",
        f"kind={hd_kind!r} retryable={hd_retryable} message={hd_msg!r}",
    )
else:
    status = "FAIL" if expect_guard else "OBSERVED-FAIL"
    short_msg = hd_msg.splitlines()[0] if hd_msg else ""
    report(
        "cloak.headed_no_display",
        status,
        f"ok={hd.get('ok')} kind={hd_kind!r} retryable={hd_retryable} first_line={short_msg!r}",
        hard_fail=expect_guard,
    )

# 7. cloak-runtime live headless launch (only when Chromium cache is available)
if has_cache:
    hl1 = parse_json_lines(cloak_hl_nodisp_raw)
    hl1_launch = next((o for o in hl1 if o.get("id") == "e2e-hl-nodisp"), {})
    hl1_hc = next((o for o in hl1 if o.get("id") == "e2e-hl-nodisp-hc"), {})
    hl1_ok = (
        hl1_launch.get("ok") is True
        and (hl1_launch.get("result") or {}).get("launched") is True
        and hl1_hc.get("ok") is True
    )
    report(
        "cloak.headless_no_display",
        "PASS" if hl1_ok else "FAIL",
        f"launch={hl1_launch.get('result') or hl1_launch.get('error')} health_check_ok={hl1_hc.get('ok')}",
        hard_fail=not hl1_ok,
    )

    hl2 = parse_json_lines(cloak_hl_d99_raw)
    hl2_launch = next((o for o in hl2 if o.get("id") == "e2e-hl-d99"), {})
    hl2_ok = (
        hl2_launch.get("ok") is True
        and (hl2_launch.get("result") or {}).get("launched") is True
    )
    report(
        "cloak.headless_display_99",
        "PASS" if hl2_ok else "FAIL",
        f"launch={hl2_launch.get('result') or hl2_launch.get('error')}",
        hard_fail=not hl2_ok,
    )
else:
    report(
        "cloak.headless_live_cache",
        "SKIP",
        "no pre-populated CloakBrowser Chromium cache supplied (clean-room mode)",
    )

# 8. POSIX launcher wrapper check (/usr/bin/rsale, #400)
if not wrapper_probe.get("checked"):
    report(
        "launcher.posix_wrapper",
        "SKIP",
        "no /usr/bin/rsale wrapper present for this app_bin",
    )
else:
    w_errors = list(wrapper_probe.get("errors") or [])
    live_detail = ""
    if app_is_wrapper and app_ok:
        app_exe = meta.get("app_exe") or ""
        expected_target = wrapper_probe.get("exec_target") or "/opt/rsale/RSale"
        resolved_target = os.path.realpath(expected_target) if os.path.exists(expected_target) else expected_target
        if app_exe != resolved_target and app_exe != expected_target:
            w_errors.append(
                f"live /proc/{meta['app_pid']}/exe={app_exe!r} != {expected_target!r} (wrapper shell may still be alive)"
            )
        if meta.get("app_malloc_arena_max") != "2":
            w_errors.append(f"live MALLOC_ARENA_MAX={meta.get('app_malloc_arena_max')!r} != '2'")
        if meta.get("app_malloc_trim_threshold") != "131072":
            w_errors.append(f"live MALLOC_TRIM_THRESHOLD_={meta.get('app_malloc_trim_threshold')!r} != '131072'")
        live_detail = (
            f" live_exe={app_exe!r}"
            f" live_arena={meta.get('app_malloc_arena_max')!r}"
            f" live_trim={meta.get('app_malloc_trim_threshold')!r}"
        )
    w_ok = bool(wrapper_probe.get("ok")) and len(w_errors) == 0
    if w_ok:
        report(
            "launcher.posix_wrapper",
            "PASS",
            f"wrapper={wrapper_probe.get('wrapper_path')} shebang=#!/bin/sh exec={wrapper_probe.get('exec_target')} "
            f"same_pid={wrapper_probe.get('exec_same_pid_default')}/{wrapper_probe.get('exec_same_pid_override')} "
            f"defaults=(arena=2,trim=131072) overrides=(4,65536) desktop_exec_ok={wrapper_probe.get('desktop_exec_ok')} "
            f"desktop_name_ok={wrapper_probe.get('desktop_name_ok')} rsale_symlink_ok={wrapper_probe.get('rsale_symlink_ok')}{live_detail}",
        )
    else:
        report(
            "launcher.posix_wrapper",
            "FAIL",
            f"wrapper={wrapper_probe.get('wrapper_path')} errors={w_errors}{live_detail}",
            hard_fail=True,
        )

print("")
if failures:
    print(f"RESULT: FAIL ({len(failures)} hard gate(s) failed)")
    for f in failures:
        print(f"  - {f}")
    sys.exit(1)
print("RESULT: PASS (all enabled gates passed)")
PYEVAL
