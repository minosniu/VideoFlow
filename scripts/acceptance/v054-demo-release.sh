#!/usr/bin/env bash
set -euo pipefail

# Step 2 of v0.5.4 acceptance demo: RELEASE ONLY.
# Reads DEMO_ROOT and CANDIDATE from saved prepare state (demo-state.env) or environment.
# Requires a REAL approval comment via MULTICA_CLI_PATH from an authorized author in VF_AUTHORIZED_AUTHORS.
# Does NOT stub or fabricate approvals.

DEMO_ROOT="${DEMO_ROOT:-/tmp/vf-v054-demo-IFV4pf}"
if [[ -f "${DEMO_ROOT}/demo-state.env" ]]; then
  # shellcheck disable=SC1090
  source "${DEMO_ROOT}/demo-state.env"
fi
CANDIDATE="${CANDIDATE:-C1}"
OPENMONTAGE_DIR="${OPENMONTAGE_DIR:-/Users/labuser/VideoFlowProjects/OpenMontage}"
VF_BIN="${VF_BIN:-$(pwd)/dist/cli.js}"
HOME_DIR="${DEMO_ROOT}/home"
REPO_DIR="${DEMO_ROOT}/proj-demo"

: "${VF_AUTHORIZED_AUTHORS:?Set VF_AUTHORIZED_AUTHORS to Minos member ID}"
: "${MULTICA_CLI_PATH:?Set MULTICA_CLI_PATH to the real multica CLI executable}"

export OPENMONTAGE_DIR
export VIDEOFLOW_HOME="${HOME_DIR}"
export VF_MANAGED_MODE=1
export VF_AUTHORIZED_AUTHORS
export MULTICA_CLI_PATH

echo "=== pipeline release (DEMO_ROOT=${DEMO_ROOT}, CANDIDATE=${CANDIDATE}) ==="
node "${VF_BIN}" pipeline release --repo "${REPO_DIR}" --project proj-demo --candidate "${CANDIDATE}" --json
