#!/usr/bin/env bash
# VideoFlow v0.5.0 acceptance verification runner (AC-F1..F8).
set -euo pipefail

if [[ $# -lt 1 ]]; then
  echo "Usage: scripts/acceptance/v050-verify.sh <fixture-repo>" >&2
  exit 2
fi

REPO="$(cd "$1" && pwd)"
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
OUT="$(mktemp -d "${TMPDIR:-/tmp}/vf-v050-verify.XXXXXX")"

echo "==> 0/3 Building CLI and tests"
(cd "$ROOT" && npm run build && npx tsc -p tsconfig.test.json)

echo "==> 1/3 Checking v0.4.3 release chain (C2 startSha + ancestry)"
bash "$ROOT/scripts/acceptance/v043-verify.sh" "$REPO" "$OUT/v043"

echo "==> 2/3 Checking V1 read-only acceptance (AC-F1)"
bash "$ROOT/scripts/acceptance/v5-readonly.sh" "$REPO" V1 "$OUT/v5-newroot" >/dev/null
echo "v5-readonly (V1): PASS"

echo "==> 3/3 Running v0.5.0 unit/integration suite"
node --test \
  "$ROOT/dist-test/test/v050-identity.test.js" \
  "$ROOT/dist-test/test/v050-index-switch.test.js" \
  "$ROOT/dist-test/test/v050-remix.test.js" \
  "$ROOT/dist-test/test/v050-serve.test.js"

echo "v050-verify: PASS"
