#!/usr/bin/env bash
# RS-V4 #188 (P2-4) / RS #742: checks a packaged worker directory (output of package-rul-worker.sh).
#   scripts/v4/verify-rul-worker.sh WORKER_DIR
# 1. `sha256sum -c SHA256SUMS`, and every manifest.json entry matches BOTH binary and shared lib files.
# 2. Linux host: checks `ldd` on `librsale_worker.so` for 0 GUI libs and 0 missing deps.
# 3. Smoke (stdio): spawns `rsale-rul-worker`, sends `ping`, expects `pong`, closes stdin -> exit 0.
# 4. Smoke (RLFX): `dlopen`s `librsale_worker.{so,dylib}`, calls `rsale_worker_abi_version` (== 1)
#    and `rsale_worker_call` with a real RWF1 `ping` frame -> verifies RWR1 `pong` response.
set -euo pipefail
dir="${1:?usage: verify-rul-worker.sh WORKER_DIR}"
cd "$dir"
sha256sum -c SHA256SUMS >&2
python3 -I - <<'PY'
import hashlib, json, sys
m = json.load(open("manifest.json"))
assert m["schema"] == 1 and m["name"] == "rsale-rul-worker", "bad manifest header"
for p, e in m["platforms"].items():
    d = open(e["file"], "rb").read()
    assert hashlib.sha256(d).hexdigest() == e["sha256"], f"{p}: bin sha256 mismatch"
    assert len(d) == e["size"], f"{p}: bin size mismatch"
    assert "lib_file" in e and "lib_size" in e and "lib_sha256" in e, f"{p}: missing lib metadata"
    ld = open(e["lib_file"], "rb").read()
    assert hashlib.sha256(ld).hexdigest() == e["lib_sha256"], f"{p}: lib sha256 mismatch"
    assert len(ld) == e["lib_size"], f"{p}: lib size mismatch"
print(f"manifest ok (bin+lib): {', '.join(sorted(m['platforms']))}", file=sys.stderr)
PY

case "$(uname -s)-$(uname -m)" in
  Linux-x86_64)  host=linux-x86_64;  libext=so ;;
  Linux-aarch64) host=linux-aarch64; libext=so ;;
  Darwin-arm64)  host=macos-aarch64; libext=dylib ;;
  *) echo "no smoke for this host; hash check only" >&2; exit 0 ;;
esac

bin="$host/rsale-rul-worker"
lib="$host/librsale_worker.$libext"

if [ -x "$bin" ]; then
  reply="$(printf '{"id":1,"op":"ping"}\n' | (cd "$(mktemp -d)" && timeout 10 "$OLDPWD/$bin" 2>/dev/null))" || { echo "worker exited non-zero on EOF" >&2; exit 1; }
  case "$reply" in *pong*) echo "smoke stdio ok ($host): $reply" >&2 ;; *) echo "bad ping reply: $reply" >&2; exit 1 ;; esac
else
  echo "no $host stdio binary in $dir; skipping stdio smoke" >&2
fi

if [ -f "$lib" ]; then
  if [ "$libext" = "so" ] && command -v ldd >/dev/null; then
    ldd_out="$(ldd "$lib" 2>&1)"
    if printf '%s\n' "$ldd_out" | grep -qi 'not found'; then
      echo "verify-rul-worker: missing shared library dependency in $lib:" >&2
      printf '%s\n' "$ldd_out" >&2
      exit 1
    fi
    if printf '%s\n' "$ldd_out" | grep -qiE 'lib(gtk|gdk|webkit|glib|gio|cairo|pango|x11|xcb|wayland|qt|sdl|gl|egl|vulkan|mesa|pulse|alsa|dbus)'; then
      echo "verify-rul-worker: forbidden GUI/desktop library linked in $lib:" >&2
      printf '%s\n' "$ldd_out" >&2
      exit 1
    fi
    echo "ldd ok ($host): 0 GUI libs, 0 missing" >&2
  fi

  python3 -I - "$PWD/$lib" <<'PY'
import ctypes, json, struct, sys

class RulSlice(ctypes.Structure):
    _fields_ = [("ptr", ctypes.c_void_p), ("byte_len", ctypes.c_size_t)]

class RulAbiResult(ctypes.Structure):
    _fields_ = [("status", ctypes.c_int32), ("reserved", ctypes.c_uint32), ("bits", ctypes.c_uint64)]

lib = ctypes.CDLL(sys.argv[1])
abi_ver = lib.rsale_worker_abi_version
abi_ver.argtypes = []
abi_ver.restype = RulAbiResult

res_v = abi_ver()
assert res_v.status == 0 and res_v.reserved == 0 and res_v.bits == 1, f"bad abi_version: {res_v.status}, {res_v.reserved}, {res_v.bits}"

wcall = lib.rsale_worker_call
wcall.argtypes = [ctypes.POINTER(RulSlice), ctypes.POINTER(RulSlice)]
wcall.restype = RulAbiResult

req_json = b'{"id":1,"op":"ping"}'
req_frame = struct.pack("<IIqqII", 0x31465752, 0, 0, 0, 0, len(req_json)) + req_json
in_buf = ctypes.create_string_buffer(req_frame, len(req_frame))
out_cap = 4096
out_buf = ctypes.create_string_buffer(out_cap)

in_sl = RulSlice(ctypes.addressof(in_buf), len(req_frame))
out_sl = RulSlice(ctypes.addressof(out_buf), out_cap)
res = wcall(ctypes.byref(in_sl), ctypes.byref(out_sl))
assert res.status == 0 and res.reserved == 0, f"bad call status: {res.status}, {res.reserved}"
written = res.bits
assert 24 <= written <= out_cap, f"bad written len: {written}"

raw = out_buf.raw[:written]
magic, resp_flags, out_db_ptr, full_len, reserved = struct.unpack("<IIqII", raw[:24])
assert magic == 0x31525752, f"bad RWR1 magic: {magic:#x}"
assert resp_flags == 0, f"expected OK_COMPLETE (0), got {resp_flags}"
assert out_db_ptr == 0, f"expected out_db_ptr == 0, got {out_db_ptr}"
assert reserved == 0, f"expected reserved == 0, got {reserved}"
assert full_len == written - 24, f"len mismatch: {full_len} vs {written - 24}"
payload = raw[24:24 + full_len].decode("utf-8")
parsed = json.loads(payload)
assert parsed.get("id") == 1 and parsed.get("ok") == "pong", f"bad ping payload: {parsed!r}"
print(f"smoke rlfx ok (abi=1): {payload.strip()}", file=sys.stderr)
PY
else
  echo "no $host shared lib in $dir; skipping RLFX smoke" >&2
fi
