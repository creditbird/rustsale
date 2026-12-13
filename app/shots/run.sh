#!/usr/bin/env bash
# Screenshot rig (nsh 0.8.1, GPUI): all 15 screens, 3 dialogs and the N2 focus rings, Daylight/Midnight at
# 1280x800 and 960x600, demo data only.
#   cd app && heavy-job <bot> "<ticket>" -- timeout 2400 shots/run.sh /path/to/out
# Narrow it with SCHEMES ("light dark"), SIZES ("1280x800 960x600") and ONLY (comma list of screen ids, e.g. "dashboard,leads":
# only those screens, no dialogs or focus shots).
# How it works:
#   * shotsRunner.ts opens ShotsApp with `openTestApp({ entry, width, height, colorScheme })` (the `open` options), which is what sets the GPUI
#     window's viewport (`setViewport` and resizing the X11 window do not), then takes the shots with `app.screenshot`.
#   * `nsh test --target gpui` runs the test file outside the GPUI host (no native module or host `process.env`),
#     so run.sh writes a temporary `shots/_run.test.tsx` that enables the suite with `${ONLY:-}` and removes it on exit.
#   * With `xvfb-run` on PATH the whole run is re-executed on its own virtual display (`xvfb-run -a`, 1920x1080), so the GPUI
#     window never touches the desktop; without it the run uses the current DISPLAY.
#   * The demo data is seeded by the test driver (`startTestCore` + `Demo`, in memory) and ShotsApp reaches it over the test RPC
#     bridge, so no env switch, `fs` grant or native module is needed; every `nsh test` is wrapped in `timeout`.
set -uo pipefail
# Resolve output and script paths before changing directory so relative paths work from repo root too.
out_arg="${1:-/tmp/rustsale-shots}"
out="$(mkdir -p "$out_arg" && cd "$out_arg" && pwd)" || exit 1
self="$(cd "$(dirname "$0")" && pwd)/$(basename "$0")"
if [ -z "${RS_SHOTS_XVFB:-}" ] && command -v xvfb-run >/dev/null 2>&1; then
  RS_SHOTS_XVFB=1 exec xvfb-run -a -s "-screen 0 1920x1080x24" "$self" "$out"
fi
cd "$(dirname "$self")/.." || exit 1
sizes="${SIZES:-1280x800 960x600}"
schemes="${SCHEMES:-light dark}"
: "${DISPLAY:?run.sh needs a display: install xvfb-run or set DISPLAY}"
: "${TMPDIR:=/tmp}"
export TMPDIR
# license.ts imports the generated build config statically (W0-cfg #169); a dev-profile run writes a null config without Supabase settings.
bun "$(dirname "$self")/../../scripts/v4/build-config/build-config.ts" || exit 1
ln -sfn "$out" shots/out # the test file writes to shots/out
run_test="shots/_run.test.tsx"
trap 'rm -f shots/out "$run_test"' EXIT
python3 -I - "$run_test" "${ONLY:-}" <<'PY' || exit 1
import json, sys
path, only_raw = sys.argv[1], sys.argv[2]
with open(path, "w", encoding="utf-8") as fh:
    fh.write('import { registerShots } from "./shotsRunner";\n')
    fh.write(f"registerShots(true, {json.dumps(only_raw)});\n")
PY
unset WAYLAND_DISPLAY

fail=0
for scheme in $schemes; do
  for size in $sizes; do
    echo "== $scheme $size"
    timeout 2400 nsh test "$run_test" --target gpui --filter "shots $scheme $size" || fail=1
  done
done

# Verify expected shot count and pixel size of every shot against its filename; fail on missing shots or size mismatches.
python3 -I - "$out" "$schemes" "$sizes" "${ONLY:-}" <<'PY' || fail=1
import glob, os, re, struct, sys

out_dir, schemes_raw, sizes_raw, only_raw = sys.argv[1:5]
schemes = schemes_raw.split()
sizes = sizes_raw.split()
wanted = list(dict.fromkeys(x for x in only_raw.split(",") if x))

nav_ids = [
    "dashboard", "scraper", "leads", "categories", "conversation", "campaign_center", "template_center",
    "ai_approval", "facebook_hub", "outreach", "whatsapp_outreach", "email_outreach", "pipeline", "contacts", "settings",
]
dialogs = ["dialog-new-chat", "dialog-license", "dialog-lead-import"]
focus_screens = ["leads", "contacts", "conversation", "scraper"]

expected = []
for scheme in schemes:
    for size in sizes:
        if wanted:
            for name in wanted:
                expected.append(f"{name}-{scheme}-{size}.png")
            continue
        for nav_id in nav_ids:
            expected.append(f"{nav_id}-{scheme}-{size}.png")
        for dialog in dialogs:
            expected.append(f"{dialog}-{scheme}-{size}.png")
        m_size = re.fullmatch(r"(\d+)x(\d+)", size)
        if m_size and int(m_size.group(1)) == 1280:
            for nav_id in focus_screens:
                for tab in (3, 6):
                    expected.append(f"focus-{nav_id}-tab{tab}-{scheme}-{size}.png")

actual_paths = [
    f for f in sorted(glob.glob(os.path.join(out_dir, "*.png")))
    if not os.path.basename(f).startswith(".")
]
actual_names = {os.path.basename(f) for f in actual_paths}

bad = 0
for f in actual_paths:
    name = os.path.basename(f)
    with open(f, "rb") as fh:
        header = fh.read(24)
    if len(header) < 24 or header[:8] != b"\x89PNG\r\n\x1a\n":
        bad += 1
        print("SIZE ", name, "invalid-png")
        continue
    w, h = struct.unpack(">II", header[16:24])
    m = re.search(r"-(\d+)x(\d+)\.png$", name)
    ok = bool(m) and (int(m.group(1)), int(m.group(2))) == (w, h)
    bad += 0 if ok else 1
    print(("ok   " if ok else "SIZE "), name, f"{w}x{h}")

missing = [name for name in expected if name not in actual_names]
for name in missing:
    print("MISS ", name)

print(f"shots: {len(expected) - len(missing)}/{len(expected)} (found: {len(actual_paths)}, missing: {len(missing)})")
print(f"size mismatches: {bad}")
if not expected or missing or bad > 0 or (not wanted and len(actual_paths) != len(expected)):
    sys.exit(1)
PY
exit $fail
