#!/usr/bin/env bash
set -euo pipefail

npm run build
./node_modules/.bin/tsc -p tsconfig.test.json
node --test 'dist-test/test/v057-*.test.js'
