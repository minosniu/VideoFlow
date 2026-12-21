#!/usr/bin/env bash
set -euo pipefail

npm run build
./node_modules/.bin/tsc -p tsconfig.test.json
node --test \
  dist-test/test/v053-full-cli-e2e.test.js \
  dist-test/test/v054-approval.test.js \
  dist-test/test/v054-direct-mode.test.js \
  dist-test/test/v054-archive.test.js \
  dist-test/test/v054-pipeline.test.js \
  dist-test/test/v054-checkpoint.test.js \
  dist-test/test/v054-round3-repro.test.js \
  dist-test/test/v054-b6-release-create.test.js \
  dist-test/test/v054-b6-b8-cli.test.js \
  dist-test/test/v054-fault-json.test.js \
  dist-test/test/v054-round4-repro.test.js \
  dist-test/test/v054-cross-attempt-matrix.test.js \
  dist-test/test/v054-release-create-matrix.test.js \
  dist-test/test/v054-error-steps.test.js
