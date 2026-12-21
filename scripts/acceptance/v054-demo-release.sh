#!/usr/bin/env bash
set -euo pipefail

# Step 2 of v0.5.4 acceptance demo: RELEASE ONLY.
# Requires a REAL approval comment via MULTICA_CLI_PATH from an author in VF_AUTHORIZED_AUTHORS.
# Does NOT stub or fabricate approvals.

: "${DEMO_ROOT:?Set DEMO_ROOT from v054-demo-prepare.sh output}"
: "${CANDIDATE:?Set CANDIDATE from v054-demo-prepare.sh output}"
: "${VF_AUTHORIZED_AUTHORS:?Set VF_AUTHORIZED_AUTHORS to the authorized human member ID}"
: "${MULTICA_CLI_PATH:?Set MULTICA_CLI_PATH to the real multica CLI executable}"

OPENMONTAGE_DIR="${OPENMONTAGE_DIR:-/Users/labuser/VideoFlowProjects/OpenMontage}"
VF_BIN="${VF_BIN:-$(pwd)/dist/cli.js}"
HOME_DIR="${DEMO_ROOT}/home"
REPO_DIR="${DEMO_ROOT}/proj-demo"

export OPENMONTAGE_DIR
export VIDEOFLOW_HOME="${HOME_DIR}"
export VF_MANAGED_MODE=1
export VF_AUTHORIZED_AUTHORS
export MULTICA_CLI_PATH

echo "=== pipeline release ==="
node "${VF_BIN}" pipeline release --repo "${REPO_DIR}" --project proj-demo --candidate "${CANDIDATE}" --json
