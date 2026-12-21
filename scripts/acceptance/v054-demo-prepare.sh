#!/usr/bin/env bash
set -euo pipefail

# Step 1 of v0.5.4 acceptance demo: PREPARE ONLY.
# Creates an isolated repo with a real playable MP4 (via ffmpeg), a real production remix task,
# runs `vf pipeline prepare`, and stops at `awaiting_approval` (NO approval stub, NO release).

OPENMONTAGE_DIR="${OPENMONTAGE_DIR:-/Users/labuser/VideoFlowProjects/OpenMontage}"
DEMO_ROOT="${DEMO_ROOT:-$(mktemp -d /tmp/vf-v054-demo-XXXXXX)}"
HOME_DIR="${DEMO_ROOT}/home"
REPO_DIR="${DEMO_ROOT}/proj-demo"
VF_BIN="${VF_BIN:-$(pwd)/dist/cli.js}"

export OPENMONTAGE_DIR
export VIDEOFLOW_HOME="${HOME_DIR}"
export VF_MANAGED_MODE=1

mkdir -p "${HOME_DIR}/projects/proj-demo/remix-tasks" \
  "${REPO_DIR}/artifacts" "${REPO_DIR}/exports" \
  "${REPO_DIR}/videoflow/authorizations" "${REPO_DIR}/videoflow/changes" \
  "${REPO_DIR}/videoflow/receipts/run-demo"

cat > "${HOME_DIR}/config.json" <<'JSON'
{ "approval": { "mode": "direct" } }
JSON

git -C "${REPO_DIR}" init -b attempt/att-demo >/dev/null
git -C "${REPO_DIR}" config user.email "demo@example.com"
git -C "${REPO_DIR}" config user.name "VideoFlow Demo"
git -C "${REPO_DIR}" lfs install --local >/dev/null
git -C "${REPO_DIR}" lfs track "*.mp4" >/dev/null

# Generate a real playable 2-second H.264/AAC MP4
ffmpeg -y -f lavfi -i testsrc=duration=2:size=320x240:rate=24 \
  -f lavfi -i sine=frequency=440:duration=2 \
  -c:v libx264 -pix_fmt yuv420p -c:a aac -shortest \
  "${REPO_DIR}/exports/final.mp4" >/dev/null 2>&1

echo "=== ffprobe ==="
ffprobe -v error -show_entries format=duration,size,format_name -show_entries stream=codec_name,codec_type,width,height -of json "${REPO_DIR}/exports/final.mp4"

FINAL_SHA="$(shasum -a 256 "${REPO_DIR}/exports/final.mp4" | awk '{print $1}')"

cat > "${REPO_DIR}/artifacts/publish_log.json" <<'JSON'
{
  "version": "1.0",
  "entries": [
    {
      "platform": "local",
      "status": "exported",
      "export_path": "exports",
      "timestamp": "2026-12-21T00:00:00Z"
    }
  ]
}
JSON

cat > "${REPO_DIR}/decision_log.json" <<'JSON'
{ "decisions": [{ "category": "approval_policy", "selected": "preauth" }] }
JSON

cat > "${REPO_DIR}/checkpoint_publish.json" <<'JSON'
{ "stage": "publish", "status": "awaiting_human", "human_approved": false }
JSON

cat > "${REPO_DIR}/videoflow/authorizations/auth-001.json" <<'JSON'
{
  "format": 1,
  "authorizationId": "auth-001",
  "projectId": "proj-demo",
  "issueRef": "ISSUE-118",
  "scope": ["release", "publish"],
  "authorizedBy": "demo-member",
  "authorizedAt": "2026-12-21T00:00:00Z",
  "planVersion": "1",
  "providers": ["local"],
  "localRelease": true,
  "externalPublish": false,
  "createdAt": "2026-12-21T00:00:00Z",
  "budgetUsd": 100
}
JSON

cat > "${REPO_DIR}/videoflow/changes/chg-demo.json" <<'JSON'
{
  "format": 1,
  "projectId": "proj-demo",
  "changeId": "chg-demo",
  "attemptId": "att-demo",
  "requestId": "req-chg-demo",
  "baseRef": "attempt/att-demo",
  "summary": "v0.5.4 demo change",
  "touchedStages": ["publish"],
  "reusableStages": [],
  "todo": [],
  "createdAt": "2026-12-21T00:00:00Z"
}
JSON

cat > "${REPO_DIR}/videoflow/receipts/run-demo/r1.json" <<JSON
{
  "format": 1,
  "projectId": "proj-demo",
  "runId": "run-demo",
  "opId": "op-demo-1",
  "provider": "local",
  "tool": "ffmpeg",
  "status": "succeeded",
  "inputs": [],
  "outputs": [{ "path": "exports/final.mp4", "contentId": "sha256:${FINAL_SHA}" }]
}
JSON

git -C "${REPO_DIR}" add . >/dev/null
git -C "${REPO_DIR}" commit -m "demo: init playable video project" >/dev/null
BASE_SHA="$(git -C "${REPO_DIR}" rev-parse HEAD)"

# Real production remix task (to be handed off to engineering by prepare)
cat > "${HOME_DIR}/projects/proj-demo/remix-tasks/task-demo.json" <<'JSON'
{
  "format": 1,
  "projectId": "proj-demo",
  "taskId": "task-demo",
  "issueRef": "ISSUE-118",
  "owner": "production",
  "stage": "publish",
  "handoffSeq": 1,
  "executionEpoch": 1,
  "generation": 1,
  "ops": []
}
JSON

SPEC_PATH="${DEMO_ROOT}/handoff.json"
cat > "${SPEC_PATH}" <<JSON
{
  "format": 1,
  "projectId": "proj-demo",
  "issue": "ISSUE-118",
  "taskId": "task-demo",
  "attemptId": "att-demo",
  "changeId": "chg-demo",
  "authorizationId": "auth-001",
  "seq": 1,
  "baseSha": "${BASE_SHA}",
  "finalPath": "exports/final.mp4",
  "stages": [
    {
      "stage": "publish",
      "runId": "run-demo",
      "files": [{ "path": "exports/final.mp4", "sha256": "${FINAL_SHA}" }]
    }
  ]
}
JSON

echo "=== pipeline prepare ==="
PREP_JSON="$(node "${VF_BIN}" pipeline prepare --repo "${REPO_DIR}" --project proj-demo --file "${SPEC_PATH}" --json)"
echo "${PREP_JSON}"
CANDIDATE="$(printf '%s' "${PREP_JSON}" | node -e "const d = JSON.parse(require('fs').readFileSync(0,'utf8')); console.log(d.candidate);")"
echo "DEMO_ROOT=${DEMO_ROOT}"
echo "VIDEO_PATH=${REPO_DIR}/exports/final.mp4"
echo "CANDIDATE=${CANDIDATE}"
echo "Next (only AFTER real human approval): DEMO_ROOT='${DEMO_ROOT}' CANDIDATE='${CANDIDATE}' VF_AUTHORIZED_AUTHORS='<real-member-id>' MULTICA_CLI_PATH='<real-multica-cli>' ./scripts/acceptance/v054-demo-release.sh"
