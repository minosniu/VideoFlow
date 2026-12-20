#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$ROOT"

echo "[v051-verify] Running typecheck..."
npm run typecheck

echo "[v051-verify] Running build..."
npm run build

echo "[v051-verify] Running v0.5.1 test suites..."
npx tsc -p tsconfig.test.json
node --test \
  dist-test/test/v051-phase1.test.js \
  dist-test/test/v051-phase2.test.js \
  dist-test/test/v051-phase3.test.js \
  dist-test/test/v051-t7-acceptance.test.js \
  dist-test/test/v050-remix.test.js \
  dist-test/test/v050-e2e.test.js

echo "[v051-verify] PASS"
