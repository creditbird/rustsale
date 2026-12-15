#!/usr/bin/env bash
# Capture the 3 UI baseline screens (Conversation, Contacts, Rule AI = AiApproval) in Daylight and Midnight at 1280x800.
# Reuses the GPUI screenshot rig (app/shots/run.sh): demo data only, data dir never `rustsale-v4`.
#   docs/v4/ui-baseline/capture.sh [out-dir]          # default out-dir: /tmp/rsv4-ui-shots
# On the shared dev box wrap it in the heavy-job queue (it builds the GPUI host, ~5-30 min):
#   CARGO_TARGET_DIR=<shared target> heavy-job <bot> "<ticket>" -- timeout 2400 docs/v4/ui-baseline/capture.sh /tmp/out
# Compare a run against the committed baseline with `compare.sh <out-dir>`.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
repo="$(cd "$here/../../.." && pwd)"
out="${1:-/tmp/rsv4-ui-shots}"
rm -rf "$out"
cd "$repo/app"
RUSTSALE_DEMO=1 SIZES=1280x800 SCHEMES="light dark" ONLY=conversation,contacts,ai_approval \
  shots/run.sh "$out"
