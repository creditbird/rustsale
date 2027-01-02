#!/usr/bin/env bash
# RS #740: tests ensure_linux_data_dir() and stage_tree() in packaging/linux/common.sh on throwaway files under /tmp
# (never touches ~/.local/share/rsale or any real install).
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=packaging/linux/common.sh
source "$HERE/common.sh"

T="$(mktemp -d /tmp/rs-740-stage-test-XXXXXX)"
trap 'rm -rf "$T"' EXIT
fail=0
ok() { echo "PASS: $*"; }
bad() { echo "FAIL: $*" >&2; fail=1; }

EXPECTED_DD='${homeDir}/.local/share/rsale'
SAMPLE_NO_DD='{"name":"RSale","id":"com.rsale.crm","version":"0.1.0","window":{"title":"RSale","defaultSize":{"width":1280,"height":800}},"singleInstance":true}'

assert_json_data_dir() {
  local file="$1" expected="$2" label="$3"
  if python3 -I - "$file" "$expected" <<'PYEOF'
import json
import sys

path, expected = sys.argv[1], sys.argv[2]
with open(path, "r", encoding="utf-8") as f:
    data = json.load(f)
assert isinstance(data, dict), f"expected dict, got {type(data)}"
assert data.get("dataDir") == expected, f"dataDir mismatch: {data.get('dataDir')!r} != {expected!r}"
if "name" in data:
    assert data["name"] == "RSale"
    assert data["id"] == "com.rsale.crm"
    assert data["singleInstance"] is True
PYEOF
  then
    ok "$label"
  else
    bad "$label (content: $(cat "$file"))"
  fi
}

# 1. Test ensure_linux_data_dir() across available backends (python3, awk, and jq if installed).
tools=(python3 awk)
if command -v jq >/dev/null 2>&1; then
  tools+=(jq)
fi

for tool in "${tools[@]}"; do
  f="$T/app-$tool.json"
  printf '%s\n' "$SAMPLE_NO_DD" > "$f"
  RSALE_JSON_TOOL="$tool" ensure_linux_data_dir "$f"
  assert_json_data_dir "$f" "$EXPECTED_DD" "1.$tool injects dataDir when absent"

  # Idempotent: running again keeps exact same valid JSON and dataDir.
  before="$(cat "$f")"
  RSALE_JSON_TOOL="$tool" ensure_linux_data_dir "$f"
  after="$(cat "$f")"
  [[ "$before" == "$after" ]] && ok "1.$tool idempotent when dataDir already set" || bad "1.$tool not idempotent"

  # Preserves an existing custom dataDir (never overwrites).
  f_custom="$T/app-custom-$tool.json"
  printf '{"name":"RSale","id":"com.rsale.crm","dataDir":"/custom/rsale","singleInstance":true}\n' > "$f_custom"
  RSALE_JSON_TOOL="$tool" ensure_linux_data_dir "$f_custom"
  assert_json_data_dir "$f_custom" "/custom/rsale" "1.$tool preserves existing custom dataDir"

  # Replaces empty string or null dataDir.
  f_empty="$T/app-empty-$tool.json"
  printf '{"name":"RSale","id":"com.rsale.crm","dataDir":"","singleInstance":true}\n' > "$f_empty"
  RSALE_JSON_TOOL="$tool" ensure_linux_data_dir "$f_empty"
  assert_json_data_dir "$f_empty" "$EXPECTED_DD" "1.$tool fills empty dataDir"

  f_null="$T/app-null-$tool.json"
  printf '{"name":"RSale","id":"com.rsale.crm","dataDir":null,"singleInstance":true}\n' > "$f_null"
  RSALE_JSON_TOOL="$tool" ensure_linux_data_dir "$f_null"
  assert_json_data_dir "$f_null" "$EXPECTED_DD" "1.$tool fills null dataDir"

  # Rejects invalid JSON (does not corrupt file).
  f_bad="$T/app-bad-$tool.json"
  printf 'not-json\n' > "$f_bad"
  if RSALE_JSON_TOOL="$tool" ensure_linux_data_dir "$f_bad" 2>/dev/null; then
    bad "1.$tool accepted invalid JSON"
  else
    ok "1.$tool rejects invalid JSON"
  fi
done

# 2. End-to-end stage_tree() with nsh/app.json lacking dataDir.
mkdir -p "$T/src/nsh" "$T/root"
printf 'stand-in\n' > "$T/src/RSale"
printf '\177ELF' > "$T/src/cloak-runtime"
truncate -s 11000000 "$T/src/cloak-runtime"
chmod 0755 "$T/src/RSale" "$T/src/cloak-runtime"
printf '%s\n' "$SAMPLE_NO_DD" > "$T/src/nsh/app.json"

stage_tree "$T/src" "$T/root"
assert_json_data_dir "$T/root/opt/rsale/nsh/app.json" "$EXPECTED_DD" "2 stage_tree injects dataDir into staged /opt/rsale/nsh/app.json"
[[ "$(stat -c %a "$T/root/opt/rsale/nsh/app.json")" == "644" ]] && ok "2 staged app.json mode is 0644" || bad "2 staged app.json mode"
# Source file in $T/src was not modified.
if grep -q '"dataDir"' "$T/src/nsh/app.json"; then
  bad "2 stage_tree mutated source nsh/app.json"
else
  ok "2 stage_tree leaves source nsh/app.json untouched"
fi

# 3. stage_tree() succeeds when nsh/app.json is absent.
mkdir -p "$T/src-nojson" "$T/root-nojson"
printf 'stand-in\n' > "$T/src-nojson/RSale"
printf '\177ELF' > "$T/src-nojson/cloak-runtime"
truncate -s 11000000 "$T/src-nojson/cloak-runtime"
chmod 0755 "$T/src-nojson/RSale" "$T/src-nojson/cloak-runtime"
stage_tree "$T/src-nojson" "$T/root-nojson"
[[ ! -e "$T/root-nojson/opt/rsale/nsh/app.json" ]] && ok "3 stage_tree succeeds when nsh/app.json is absent" || bad "3 unexpected app.json created"

exit "$fail"
