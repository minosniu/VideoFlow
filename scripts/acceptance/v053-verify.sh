#!/usr/bin/env bash
set -euo pipefail

# v0.5.3 local acceptance verification script (simulation: true)
echo "[v053-verify] simulation: true"
npm run typecheck
npx tsc -p tsconfig.test.json
node --test \
  dist-test/test/v053-t1-t3.test.js \
  dist-test/test/v053-t4-task-lock.test.js \
  dist-test/test/v053-t4-cli.test.js \
  dist-test/test/v053-t5-approval.test.js \
  dist-test/test/v053-t5-t6-cli.test.js \
  dist-test/test/v053-t6-candidate.test.js \
  dist-test/test/v053-l1-l6-e2e.test.js \
  dist-test/test/v053-l6-native.test.js \
  dist-test/test/v053-adapter.test.js \
  dist-test/test/v053-full-cli-e2e.test.js \
  dist-test/test/v053-a1-a9.test.js \
  dist-test/test/terminology-lint.test.js
echo "[v053-verify] PASS"
