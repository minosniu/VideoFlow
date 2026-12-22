#!/usr/bin/env bash
set -euo pipefail

# Minimal v0.5.6 API verification script.
# Usage: VF_URL=http://127.0.0.1:<port> REPO=<path> bash scripts/acceptance/v056-verify.sh

: "${VF_URL:?VF_URL is required}"
: "${REPO:?REPO is required}"

GRAPH_JSON="$(curl -fsS "${VF_URL}/api/releases/graph")"
node -e '
const g = JSON.parse(process.argv[1]);
if (!Array.isArray(g.nodes) || g.nodes.length !== 5) {
  throw new Error(`expected 5 nodes, got ${g.nodes?.length}`);
}
const solid = (g.mermaid.match(/-->/g) || []).length;
const dashed = (g.mermaid.match(/-\.->/g) || []).length;
console.log(`graph ok: nodes=${g.nodes.length} solid=${solid} dashed=${dashed}`);
' "$GRAPH_JSON"

V2_SHA="$(git -C "$REPO" rev-parse 'V2^{commit}')"
GEN="$(node -e 'console.log(JSON.parse(process.argv[1]).generation)' "$GRAPH_JSON")"

SW_V2="$(curl -fsS -X POST "${VF_URL}/api/releases/switch" \
  -H "Content-Type: application/json" \
  -H "Origin: ${VF_URL}" \
  -d "{\"releaseId\":\"V2\",\"expectedSnapshotSha\":\"${V2_SHA}\",\"expectedGeneration\":${GEN}}")"

WT_DIR="$(node -e 'const r = JSON.parse(process.argv[1]); console.log(r.worktreeDir);' "$SW_V2")"
WT_HEAD="$(git -C "$WT_DIR" rev-parse HEAD)"
test "$WT_HEAD" = "$V2_SHA"

ASSETS_V2="$(curl -fsS "${VF_URL}/api/assets?at=${V2_SHA}")"
echo "V2 ok: head=${WT_HEAD} assets_bytes=${#ASSETS_V2}"
