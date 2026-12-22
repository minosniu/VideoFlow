#!/usr/bin/env bash
set -euo pipefail

# Complete v0.5.6 API verification script.
# Usage: VF_URL=http://127.0.0.1:<port> REPO=<path> PROJECT_ID=<id> bash scripts/acceptance/v056-verify.sh

: "${VF_URL:?VF_URL is required}"
: "${REPO:?REPO is required}"
: "${PROJECT_ID:?PROJECT_ID is required}"

VF_CLI="${VF_CLI:-node dist/cli.js}"

TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT

BEFORE_BRANCH="$(git -C "$REPO" branch --show-current)"
BEFORE_HEAD="$(git -C "$REPO" rev-parse HEAD)"
BEFORE_STATUS="$(git -C "$REPO" status --short)"
BEFORE_REFS="$(git -C "$REPO" show-ref)"
${VF_CLI} releases --repo "$REPO" --project "$PROJECT_ID" --mermaid > "$TMP_DIR/before.mmd"

GRAPH_JSON="$(curl -fsS "${VF_URL}/api/releases/graph")"
node -e '
const fs = require("fs");
const g = JSON.parse(process.argv[1]);
const cliMermaid = fs.readFileSync(process.argv[2], "utf8");
if (!Array.isArray(g.nodes) || g.nodes.length !== 5) {
  throw new Error(`expected 5 nodes, got ${g.nodes?.length}`);
}
const solid = (g.mermaid.match(/-->/g) || []).length;
const dashed = (g.mermaid.match(/-\.->/g) || []).length;
if (solid !== 4 || dashed !== 4) {
  throw new Error(`expected solid=4 dashed=4, got solid=${solid} dashed=${dashed}`);
}
if (g.mermaid !== cliMermaid) {
  throw new Error("API mermaid output is not byte-identical to vf releases --mermaid");
}
console.log(`graph ok: nodes=${g.nodes.length} solid=${solid} dashed=${dashed}`);
' "$GRAPH_JSON" "$TMP_DIR/before.mmd"

V2_SHA="$(git -C "$REPO" rev-parse 'V2^{commit}')"
V5_SHA="$(git -C "$REPO" rev-parse 'V5^{commit}')"
GEN="$(node -e 'console.log(JSON.parse(process.argv[1]).generation)' "$GRAPH_JSON")"

SW_V2="$(curl -fsS -X POST "${VF_URL}/api/releases/switch" \
  -H "Content-Type: application/json" \
  -H "Origin: ${VF_URL}" \
  -d "{\"releaseId\":\"V2\",\"expectedSnapshotSha\":\"${V2_SHA}\",\"expectedGeneration\":${GEN}}")"

WT_V2="$(node -e '
const r = JSON.parse(process.argv[1]);
const expected = process.argv[2];
if (r.snapshotSha !== expected) throw new Error(`active.snapshotSha ${r.snapshotSha} != ${expected}`);
console.log(r.worktreeDir);
' "$SW_V2" "$V2_SHA")"

test "$(git -C "$WT_V2" rev-parse HEAD)" = "$V2_SHA"

ASSETS_V2="$(curl -fsS "${VF_URL}/api/assets?at=${V2_SHA}")"
node -e '
const a = JSON.parse(process.argv[1]);
const expected = process.argv[2];
if (a.snapshotSha !== expected) throw new Error(`assets V2 snapshotSha ${a.snapshotSha} != ${expected}`);
const items = Array.isArray(a.assets) ? a.assets : (Array.isArray(a.items) ? a.items : []);
if (items.length !== 0) throw new Error(`expected 0 assets at V2, got ${items.length}`);
console.log(`V2 ok: head=${expected} assets=${items.length}`);
' "$ASSETS_V2" "$V2_SHA"

SW_V5="$(curl -fsS -X POST "${VF_URL}/api/releases/switch" \
  -H "Content-Type: application/json" \
  -H "Origin: ${VF_URL}" \
  -d "{\"releaseId\":\"V5\",\"expectedSnapshotSha\":\"${V5_SHA}\",\"expectedGeneration\":${GEN}}")"

WT_V5_1="$(node -e 'console.log(JSON.parse(process.argv[1]).worktreeDir)' "$SW_V5")"
test "$(git -C "$WT_V5_1" rev-parse HEAD)" = "$V5_SHA"

ASSETS_V5="$(curl -fsS "${VF_URL}/api/assets?at=${V5_SHA}")"
node -e '
const a = JSON.parse(process.argv[1]);
const expected = process.argv[2];
if (a.snapshotSha !== expected) throw new Error(`assets V5 snapshotSha ${a.snapshotSha} != ${expected}`);
const items = Array.isArray(a.assets) ? a.assets : (Array.isArray(a.items) ? a.items : []);
if (items.length !== 5) throw new Error(`expected 5 assets at V5, got ${items.length}`);
console.log(`V5 ok: head=${expected} assets=${items.length}`);
' "$ASSETS_V5" "$V5_SHA"

# Switch back to V5 and verify readonly-<sha12> worktree reuse
SW_V5_2="$(curl -fsS -X POST "${VF_URL}/api/releases/switch" \
  -H "Content-Type: application/json" \
  -H "Origin: ${VF_URL}" \
  -d "{\"releaseId\":\"V5\",\"expectedSnapshotSha\":\"${V5_SHA}\",\"expectedGeneration\":${GEN}}")"
WT_V5_2="$(node -e 'console.log(JSON.parse(process.argv[1]).worktreeDir)' "$SW_V5_2")"
test "$WT_V5_2" = "$WT_V5_1"
test "$(basename "$WT_V5_2")" = "readonly-${V5_SHA:0:12}"

# Production directory and Mermaid output unchanged
test "$(git -C "$REPO" branch --show-current)" = "$BEFORE_BRANCH"
test "$(git -C "$REPO" rev-parse HEAD)" = "$BEFORE_HEAD"
test "$(git -C "$REPO" status --short)" = "$BEFORE_STATUS"
test "$(git -C "$REPO" show-ref)" = "$BEFORE_REFS"
${VF_CLI} releases --repo "$REPO" --project "$PROJECT_ID" --mermaid > "$TMP_DIR/after.mmd"
cmp -s "$TMP_DIR/before.mmd" "$TMP_DIR/after.mmd"

echo "ALL v0.5.6 API ACCEPTANCE CHECKS PASSED"
