#!/usr/bin/env bash
# Molecular-level OS/Shell E2E verifier for RustSale v4 Linux packages (RS #335).
#
# Isolation guarantees (never touches the user's real data dir, autostart, keyring, or desktop):
#   - Creates a fresh throwaway HOME under /tmp/rs-os-e2e-XXXXXX with private XDG_DATA_HOME,
#     XDG_CONFIG_HOME, XDG_CACHE_HOME, and XDG_RUNTIME_DIR (mode 0700).
#   - Runs inside an isolated `dbus-run-session` bus (real OS keyring is unreachable).
#   - Uses `xvfb-run -a` (preferred, mandatory in CI via --require-xvfb) or falls back to an
#     isolated off-screen `gtk4-broadwayd` session when xvfb-run is absent on a dev machine.
#   - Cleans up child processes, FUSE mounts (gvfs/doc), and the temp HOME on EXIT.
#
# Checks:
#   (a) D-Bus System Tray & Notifications watcher:
#       Registers `org.kde.StatusNotifierWatcher` (/StatusNotifierWatcher) and
#       `org.freedesktop.Notifications` (/org/freedesktop/Notifications) on the isolated session
#       bus, launches RustSale, verifies `RegisterStatusNotifierItem`, reads
#       `org.kde.StatusNotifierItem` properties and `com.canonical.dbusmenu.GetLayout` items
#       ("Mở RustSale", "Không làm phiền (DND)", "Thoát RustSale").
#   (b) Child environment `/proc/<engine_pid>/environ`:
#       Verifies the `rustsale-engine` child spawned by RustSale inherits `DISPLAY=` and
#       `DBUS_SESSION_BUS_ADDRESS=`.
#   (c) `cloak-runtime` headless & no-display guard:
#       Verifies `runtime_status` under `env -i`, verifies `launch(headless:false)` without
#       DISPLAY/WAYLAND_DISPLAY returns PR #339's typed `browser_startup` Vietnamese error, and
#       (when `--cache-dir` / `$CLOAKBROWSER_CACHE_DIR` has Chromium cached) verifies
#       `launch(headless:true)` succeeds under both `env -i` (no DISPLAY) and `DISPLAY=:99`.
#
# Usage:
#   packaging/linux/verify-os-shell-e2e.sh [options]
#     --app-bin <path>         Path to RustSale runner (default: /opt/rustsale-v4/RustSale)
#     --cloak-bin <path>       Path to cloak-runtime (default: <dir of app-bin>/cloak-runtime)
#     --cache-dir <dir>        Optional CloakBrowser Chromium cache dir for live headless tests
#     --startup-wait <sec>     Seconds to wait for engine + tray registration (default: 12)
#     --expect-tray            Fail unless StatusNotifierItem + 3 DbusMenu labels are verified
#     --expect-child-env       Fail unless rustsale-engine inherits DISPLAY + DBUS_SESSION_BUS_ADDRESS
#     --expect-headed-guard    Fail unless cloak-runtime headless:false without DISPLAY returns
#                              typed browser_startup Vietnamese error (PR #339)
#     --strict-0-1-0-3         Enable --expect-tray --expect-child-env --expect-headed-guard
#     --require-xvfb           Fail if xvfb-run is not installed (no broadwayd fallback)
#     -h, --help               Show this help
set -euo pipefail

APP_BIN="/opt/rustsale-v4/RustSale"
CLOAK_BIN=""
CACHE_DIR="${CLOAKBROWSER_CACHE_DIR:-}"
STARTUP_WAIT=12
EXPECT_TRAY=0
EXPECT_CHILD_ENV=0
EXPECT_HEADED_GUARD=0
REQUIRE_XVFB=0

usage() {
  sed -n '2,40p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --app-bin) APP_BIN="${2:?missing value for --app-bin}"; shift 2 ;;
    --cloak-bin) CLOAK_BIN="${2:?missing value for --cloak-bin}"; shift 2 ;;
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

if [[ -z "$CLOAK_BIN" ]]; then
  CLOAK_BIN="$(dirname "$APP_BIN")/cloak-runtime"
fi

# ---- Pre-flight checks ----
[[ -x "$APP_BIN" ]] || { echo "FAIL: app binary not executable: $APP_BIN" >&2; exit 1; }
[[ -x "$CLOAK_BIN" ]] || { echo "FAIL: cloak-runtime binary not executable: $CLOAK_BIN" >&2; exit 1; }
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
    state = {
        "bus_address": os.environ.get("DBUS_SESSION_BUS_ADDRESS", ""),
        "watcher_owned": False,
        "notifications_owned": False,
        "registered_items": [],
        "inspected_items": [],
        "notifications": [],
        "sni_bus_names_seen": [],
        "errors": [],
    }
    next_notif_id = [1]

    def flush():
        tmp = state_file + ".tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(state, f, ensure_ascii=False, indent=2)
        os.replace(tmp, state_file)

    def inspect_sni(sender, service, attempt=1):
        if service.startswith("/"):
            bus_name = sender
            obj_path = service
        elif "/" in service:
            bus_name, rest = service.split("/", 1)
            obj_path = "/" + rest
        else:
            bus_name = service
            obj_path = "/StatusNotifierItem"

        record = {
            "sender": sender,
            "service": service,
            "bus_name": bus_name,
            "object_path": obj_path,
            "timestamp": time.time(),
            "properties": {},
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
            if attempt < 3:
                GLib.timeout_add(300, inspect_sni, sender, service, attempt + 1)
                return False

        # Replace any earlier inspection of the same sender+service
        state["inspected_items"] = [
            it for it in state["inspected_items"]
            if not (it.get("sender") == sender and it.get("service") == service)
        ]
        state["inspected_items"].append(record)
        flush()
        return False

    def handle_snw_method(_conn, sender, _path, _iface, method, params, invocation):
        if method == "RegisterStatusNotifierItem":
            service = params.unpack()[0]
            entry = f"{sender}:{service}"
            if entry not in state["registered_items"]:
                state["registered_items"].append(entry)
            invocation.return_value(None)
            conn.emit_signal(
                None,
                "/StatusNotifierWatcher",
                "org.kde.StatusNotifierWatcher",
                "StatusNotifierItemRegistered",
                GLib.Variant("(s)", (service,)),
            )
            flush()
            GLib.timeout_add(150, inspect_sni, sender, service, 1)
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

# Write inner runner executed inside (xvfb-run|broadwayd) + dbus-run-session.
cat > "$FAKE_HOME/run_shell_probe.sh" <<'SHEOF'
#!/usr/bin/env bash
set -euo pipefail

FAKE_HOME="$1"
APP_BIN="$2"
STARTUP_WAIT="$3"

READY_FILE="$FAKE_HOME/watcher.ready"
STATE_FILE="$FAKE_HOME/dbus_state.json"
ENV_FILE="$FAKE_HOME/engine_environ.txt"
META_FILE="$FAKE_HOME/shell_meta.json"
APP_LOG="$FAKE_HOME/app.log"
WATCHER_LOG="$FAKE_HOME/watcher.log"

python3 "$FAKE_HOME/dbus_watcher.py" "$READY_FILE" "$STATE_FILE" >"$WATCHER_LOG" 2>&1 &
WATCHER_PID=$!

for _ in $(seq 1 50); do
  [[ -f "$READY_FILE" ]] && break
  sleep 0.1
done
if [[ ! -f "$READY_FILE" ]]; then
  echo "ERROR: D-Bus watcher failed to initialize" >&2
  cat "$WATCHER_LOG" >&2 || true
  kill "$WATCHER_PID" 2>/dev/null || true
  exit 1
fi

"$APP_BIN" >"$APP_LOG" 2>&1 &
APP_PID=$!

# Find descendant rustsale-engine PID of APP_PID via pure /proc scan (no procps dependency in minimal containers).
find_engine_pid() {
  python3 - "$1" <<'PYFIND'
import os, sys
root = int(sys.argv[1])
children = {}
cmd_map = {}
for entry in os.listdir("/proc"):
    if not entry.isdigit():
        continue
    pid = int(entry)
    try:
        stat = open(f"/proc/{pid}/stat", "r", encoding="utf-8", errors="replace").read()
        rparen = stat.rfind(")")
        if rparen < 0:
            continue
        fields = stat[rparen + 2:].split()
        ppid = int(fields[1])
        cmdline = open(f"/proc/{pid}/cmdline", "rb").read().replace(b"\x00", b" ").decode("utf-8", errors="replace")
    except OSError:
        continue
    children.setdefault(ppid, []).append(pid)
    cmd_map[pid] = cmdline
stack = list(children.get(root, []))
seen = set()
while stack:
    p = stack.pop(0)
    if p in seen:
        continue
    seen.add(p)
    if "rustsale-engine" in cmd_map.get(p, ""):
        print(p)
        sys.exit(0)
    stack.extend(children.get(p, []))
PYFIND
}

ENG_PID=""
CAPTURED_ENV=0
APP_ALIVE_AT_END="no"
STEPS=$(( STARTUP_WAIT * 2 ))

for _ in $(seq 1 "$STEPS"); do
  if [[ -z "$ENG_PID" ]]; then
    ENG_PID="$(find_engine_pid "$APP_PID" || true)"
  fi
  if [[ -n "$ENG_PID" && "$CAPTURED_ENV" == "0" && -r "/proc/$ENG_PID/environ" ]]; then
    tr '\0' '\n' < "/proc/$ENG_PID/environ" | sort > "$ENV_FILE" || true
    if [[ -s "$ENV_FILE" ]]; then
      CAPTURED_ENV=1
    fi
  fi
  # Early exit once BOTH engine environ AND at least one SNI menu inspection succeeded.
  if [[ "$CAPTURED_ENV" == "1" && -f "$STATE_FILE" ]]; then
    if python3 - "$STATE_FILE" <<'PYCHK'
import json, sys
d = json.load(open(sys.argv[1], encoding="utf-8"))
items = d.get("inspected_items") or []
sys.exit(0 if any(it.get("menu_labels") for it in items) else 1)
PYCHK
    then
      break
    fi
  fi
  if ! kill -0 "$APP_PID" 2>/dev/null; then
    break
  fi
  sleep 0.5
done

if kill -0 "$APP_PID" 2>/dev/null; then
  APP_ALIVE_AT_END="yes"
fi

# Clean shutdown of app + engine children + watcher.
kill -TERM "$APP_PID" 2>/dev/null || true
for _ in $(seq 1 20); do
  kill -0 "$APP_PID" 2>/dev/null || break
  sleep 0.1
done
kill -KILL "$APP_PID" 2>/dev/null || true
wait "$APP_PID" 2>/dev/null || true

if [[ -n "$ENG_PID" ]] && kill -0 "$ENG_PID" 2>/dev/null; then
  kill -TERM "$ENG_PID" 2>/dev/null || true
  sleep 0.2
  kill -KILL "$ENG_PID" 2>/dev/null || true
fi

kill -TERM "$WATCHER_PID" 2>/dev/null || true
wait "$WATCHER_PID" 2>/dev/null || true

python3 - "$META_FILE" "$APP_PID" "$APP_ALIVE_AT_END" "${ENG_PID:-}" "${DISPLAY:-}" "${DBUS_SESSION_BUS_ADDRESS:-}" <<'PYMETA'
import json, sys
out = {
    "app_pid": int(sys.argv[2]),
    "app_alive_at_end": sys.argv[3] == "yes",
    "engine_pid": int(sys.argv[4]) if sys.argv[4] else None,
    "parent_display": sys.argv[5],
    "parent_dbus": sys.argv[6],
}
with open(sys.argv[1], "w", encoding="utf-8") as f:
    json.dump(out, f, ensure_ascii=False, indent=2)
PYMETA
SHEOF
chmod 0755 "$FAKE_HOME/run_shell_probe.sh"

echo "=== RustSale v4 Molecular OS/Shell E2E Verification ==="
echo "app_bin        : $APP_BIN"
echo "cloak_bin      : $CLOAK_BIN"
echo "isolated_home  : $FAKE_HOME"
echo "display_backend: $DISPLAY_BACKEND"
echo "strict_gates   : expect_tray=$EXPECT_TRAY expect_child_env=$EXPECT_CHILD_ENV expect_headed_guard=$EXPECT_HEADED_GUARD"
echo ""

# ---- Phase 1: Launch RustSale inside isolated HOME + dbus-run-session + display ----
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

# ---- Phase 3: Evaluate all assertions & print structured evidence ----
python3 - \
  "$FAKE_HOME/shell_meta.json" \
  "$FAKE_HOME/dbus_state.json" \
  "$FAKE_HOME/engine_environ.txt" \
  "$EXPECT_TRAY" \
  "$EXPECT_CHILD_ENV" \
  "$EXPECT_HEADED_GUARD" \
  "$CLOAK_STATUS_OUT" \
  "$CLOAK_HEADED_OUT" \
  "$HAS_CHROMIUM_CACHE" \
  "$CLOAK_HL_NODISP_OUT" \
  "$CLOAK_HL_D99_OUT" <<'PYEVAL'
import json
import os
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
) = sys.argv[1:12]

expect_tray = expect_tray_s == "1"
expect_env = expect_env_s == "1"
expect_guard = expect_guard_s == "1"
has_cache = has_cache_s == "1"

meta = json.load(open(meta_path, encoding="utf-8"))
dbus = json.load(open(dbus_path, encoding="utf-8"))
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

# 1. App launch & engine spawn
app_ok = bool(meta.get("app_alive_at_end")) and meta.get("engine_pid") is not None
if app_ok:
    report(
        "shell.launch_and_engine",
        "PASS",
        f"RustSale pid={meta['app_pid']} stayed alive and spawned rustsale-engine pid={meta['engine_pid']}",
    )
else:
    report(
        "shell.launch_and_engine",
        "FAIL",
        f"app_alive_at_end={meta.get('app_alive_at_end')} engine_pid={meta.get('engine_pid')}",
        hard_fail=True,
    )

# 2. D-Bus watcher & notifications availability
watcher_ok = bool(dbus.get("watcher_owned")) and bool(dbus.get("notifications_owned"))
report(
    "dbus.session_services",
    "PASS" if watcher_ok else "FAIL",
    f"StatusNotifierWatcher={dbus.get('watcher_owned')} Notifications={dbus.get('notifications_owned')} bus={dbus.get('bus_address')}",
    hard_fail=not watcher_ok,
)

# 3. D-Bus System Tray registration + DbusMenu labels
expected_labels = ["Mở RustSale", "Không làm phiền (DND)", "Thoát RustSale"]
reg_items = dbus.get("registered_items") or []
inspected = dbus.get("inspected_items") or []
all_labels = []
for it in inspected:
    for lbl in it.get("menu_labels") or []:
        if lbl not in all_labels:
            all_labels.append(lbl)
missing_labels = [lbl for lbl in expected_labels if lbl not in all_labels]
tray_ok = len(reg_items) > 0 and len(missing_labels) == 0

if tray_ok:
    report(
        "dbus.tray_sni_and_menu",
        "PASS",
        f"registered={reg_items} menu_labels={all_labels}",
    )
else:
    status = "FAIL" if expect_tray else "OBSERVED-FAIL"
    report(
        "dbus.tray_sni_and_menu",
        status,
        f"registered={len(reg_items)} sni_names={dbus.get('sni_bus_names_seen')} menu_labels={all_labels} missing={missing_labels}",
        hard_fail=expect_tray,
    )

# 4. Child /proc/<engine_pid>/environ check
parent_display = meta.get("parent_display", "")
parent_dbus = meta.get("parent_dbus", "")
got_display = env_map.get("DISPLAY")
got_dbus = env_map.get("DBUS_SESSION_BUS_ADDRESS")
env_keys = sorted(env_map.keys())
child_env_ok = (
    bool(got_display)
    and got_display == parent_display
    and bool(got_dbus)
    and got_dbus == parent_dbus
)
if child_env_ok:
    report(
        "proc.engine_environ",
        "PASS",
        f"DISPLAY={got_display!r} DBUS_SESSION_BUS_ADDRESS={got_dbus!r} keys={env_keys}",
    )
else:
    status = "FAIL" if expect_env else "OBSERVED-FAIL"
    report(
        "proc.engine_environ",
        status,
        f"DISPLAY={got_display!r} (expected {parent_display!r}), DBUS_SESSION_BUS_ADDRESS={got_dbus!r} (expected {parent_dbus!r}), actual_keys={env_keys}",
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

print("")
if failures:
    print(f"RESULT: FAIL ({len(failures)} hard gate(s) failed)")
    for f in failures:
        print(f"  - {f}")
    sys.exit(1)
print("RESULT: PASS (all enabled gates passed)")
PYEVAL
