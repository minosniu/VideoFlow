#!/usr/bin/env bash
set -euo pipefail

# Runnable, zero-placeholder demo for v0.5.4 deterministic pipeline + direct approval mode.
# NOTE: Uses a local stubbed MULTICA_CLI_PATH to simulate a member approval comment ("批准 C1").
# All Git, LFS, archive, coverage, restore-check, native OpenMontage write_checkpoint, and tagging steps are real.

OPENMONTAGE_DIR="${OPENMONTAGE_DIR:-/Users/labuser/VideoFlowProjects/OpenMontage}"
DEMO_ROOT="${DEMO_ROOT:-$(mktemp -d /tmp/vf-v054-demo-XXXXXX)}"
HOME_DIR="${DEMO_ROOT}/home"
REPO_DIR="${DEMO_ROOT}/proj-demo"
VF_BIN="${VF_BIN:-$(pwd)/dist/cli.js}"

export OPENMONTAGE_DIR
export VIDEOFLOW_HOME="${HOME_DIR}"
export VF_MANAGED_MODE=1
export VF_AUTHORIZED_AUTHORS="demo-member"

mkdir -p "${HOME_DIR}" "${REPO_DIR}/artifacts" "${REPO_DIR}/exports" \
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

printf 'demo-mp4-bytes' > "${REPO_DIR}/exports/final.mp4"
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

cat > "${REPO_DIR}/videoflow/authorizations/auth-001.json" <<JSON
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

# Build all 7 native OpenMontage prerequisite checkpoints
"${OPENMONTAGE_DIR}/.venv/bin/python" - <<PY
import sys, types
from pathlib import Path
sys.path.insert(0, "${OPENMONTAGE_DIR}")
sys.modules.setdefault("pytest", types.ModuleType("pytest"))
from lib.checkpoint import CANONICAL_STAGE_ARTIFACTS, write_checkpoint
from tests.contracts.test_phase0_contracts import sample_artifact
pipeline_dir = Path("${DEMO_ROOT}")
for st in ["research", "proposal", "script", "scene_plan", "assets", "edit", "compose"]:
    name = CANONICAL_STAGE_ARTIFACTS[st]
    art = sample_artifact(name)
    if name == "edit_decisions":
        art.setdefault("render_runtime", "remotion")
    write_checkpoint(pipeline_dir, "proj-demo", st, "completed", artifacts={name: art}, pipeline_type="animated-explainer", human_approved=True)
PY

cat > "${REPO_DIR}/checkpoint_publish.json" <<'JSON'
{
  "project_id": "proj-demo",
  "pipeline_type": "animated-explainer",
  "stage": "publish",
  "status": "awaiting_human",
  "human_approved": false,
  "artifacts": {
    "publish_log": {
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
  },
  "timestamp": "2026-12-21T00:00:00Z"
}
JSON

git -C "${REPO_DIR}" add .
git -C "${REPO_DIR}" commit -m "demo init" >/dev/null
BASE_SHA="$(git -C "${REPO_DIR}" rev-parse HEAD)"

cat > "${DEMO_ROOT}/handoff.json" <<JSON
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
  "result": { "planId": "plan-demo", "resultId": "res-demo", "entries": [{ "target": "scene-01", "kind": "reuse" }] },
  "stages": [{ "stage": "publish", "runId": "run-demo", "files": [{ "path": "exports/final.mp4", "sha256": "${FINAL_SHA}" }] }]
}
JSON

echo "DEMO_ROOT=${DEMO_ROOT}"
echo "=== 1. vf pipeline prepare ==="
PREP_OUT="$(node "${VF_BIN}" pipeline prepare --repo "${REPO_DIR}" --project proj-demo --file "${DEMO_ROOT}/handoff.json" --json)"
echo "${PREP_OUT}"
CAND="$(node -e 'console.log(JSON.parse(process.argv[1]).candidate)' "${PREP_OUT}")"

echo "=== 2. simulated member approval (stubbed MULTICA_CLI_PATH) ==="
cat > "${DEMO_ROOT}/comments.json" <<JSON
[{"id":"cmt-demo-1","author_id":"demo-member","author_type":"member","content":"批准 ${CAND}","revision":1,"created_at":"$(date -u +%Y-%m-%dT%H:%M:%SZ)"}]
JSON
cat > "${DEMO_ROOT}/multica-stub.sh" <<SH
#!/usr/bin/env bash
cat "${DEMO_ROOT}/comments.json"
SH
chmod +x "${DEMO_ROOT}/multica-stub.sh"
export MULTICA_CLI_PATH="${DEMO_ROOT}/multica-stub.sh"

echo "=== 3. vf pipeline release ==="
node "${VF_BIN}" pipeline release --repo "${REPO_DIR}" --project proj-demo --candidate "${CAND}" --json

echo "=== 4. vf pipeline release (idempotent retry) ==="
node "${VF_BIN}" pipeline release --repo "${REPO_DIR}" --project proj-demo --candidate "${CAND}" --json

echo "=== 5. inspect tags ==="
git -C "${REPO_DIR}" tag -l
