#!/usr/bin/env bash
set -euo pipefail

# Step 2 of v0.5.4 acceptance demo: RELEASE ONLY.
# Requires DEMO_ROOT containing demo-state.env written by v054-demo-prepare.sh.
# Refuses to run if CANDIDATE or VF_AUTHORIZED_AUTHORS differs from saved state.
# Requires a REAL approval comment via MULTICA_CLI_PATH (no stubs).

: "${DEMO_ROOT:?Set DEMO_ROOT to the directory printed by v054-demo-prepare.sh}"
STATE_FILE="${DEMO_ROOT}/demo-state.env"
if [[ ! -f "${STATE_FILE}" ]]; then
  echo "ERROR: ${STATE_FILE} not found; run v054-demo-prepare.sh first." >&2
  exit 1
fi

CALLER_CANDIDATE="${CANDIDATE:-}"
CALLER_AUTHORS="${VF_AUTHORIZED_AUTHORS:-}"
# shellcheck disable=SC1090
source "${STATE_FILE}"

: "${SAVED_DEMO_ROOT:?demo-state.env missing SAVED_DEMO_ROOT}"
: "${SAVED_CANDIDATE:?demo-state.env missing SAVED_CANDIDATE}"
: "${SAVED_ISSUE:?demo-state.env missing SAVED_ISSUE}"
: "${SAVED_AUTHORIZED_AUTHOR:?demo-state.env missing SAVED_AUTHORIZED_AUTHOR}"
: "${MULTICA_CLI_PATH:?Set MULTICA_CLI_PATH to the real multica CLI executable}"

if [[ "${DEMO_ROOT}" != "${SAVED_DEMO_ROOT}" ]]; then
  echo "ERROR: DEMO_ROOT (${DEMO_ROOT}) does not match saved state (${SAVED_DEMO_ROOT})." >&2
  exit 1
fi
if [[ -n "${CALLER_CANDIDATE}" && "${CALLER_CANDIDATE}" != "${SAVED_CANDIDATE}" ]]; then
  echo "ERROR: CANDIDATE (${CALLER_CANDIDATE}) does not match saved state (${SAVED_CANDIDATE})." >&2
  exit 1
fi
if [[ -n "${CALLER_AUTHORS}" && "${CALLER_AUTHORS}" != "${SAVED_AUTHORIZED_AUTHOR}" ]]; then
  echo "ERROR: VF_AUTHORIZED_AUTHORS (${CALLER_AUTHORS}) does not match saved state (${SAVED_AUTHORIZED_AUTHOR})." >&2
  exit 1
fi

OPENMONTAGE_DIR="${OPENMONTAGE_DIR:-/Users/labuser/VideoFlowProjects/OpenMontage}"
VF_BIN="${VF_BIN:-$(pwd)/dist/cli.js}"
HOME_DIR="${DEMO_ROOT}/home"
REPO_DIR="${DEMO_ROOT}/proj-demo"

CAND_FILE="${REPO_DIR}/videoflow/candidates/${SAVED_CANDIDATE}.json"
if [[ ! -f "${CAND_FILE}" ]]; then
  echo "ERROR: candidate file ${CAND_FILE} not found." >&2
  exit 1
fi
ACTUAL_SNAP="$(node -e "console.log(JSON.parse(require('fs').readFileSync('${CAND_FILE}','utf8')).snapshotSha || '')")"
ACTUAL_ISSUE="$(node -e "console.log(JSON.parse(require('fs').readFileSync('${CAND_FILE}','utf8')).issue || '')")"
if [[ -n "${SAVED_SNAPSHOT_SHA:-}" && "${ACTUAL_SNAP}" != "${SAVED_SNAPSHOT_SHA}" ]]; then
  echo "ERROR: candidate snapshotSha (${ACTUAL_SNAP}) does not match saved state (${SAVED_SNAPSHOT_SHA})." >&2
  exit 1
fi
if [[ "${ACTUAL_ISSUE}" != "${SAVED_ISSUE}" ]]; then
  echo "ERROR: candidate issue (${ACTUAL_ISSUE}) does not match saved state (${SAVED_ISSUE})." >&2
  exit 1
fi

export OPENMONTAGE_DIR
export VIDEOFLOW_HOME="${HOME_DIR}"
export VF_MANAGED_MODE=1
export VF_AUTHORIZED_AUTHORS="${SAVED_AUTHORIZED_AUTHOR}"
export MULTICA_CLI_PATH

echo "=== pipeline release (DEMO_ROOT=${DEMO_ROOT}, ISSUE=${SAVED_ISSUE}, CANDIDATE=${SAVED_CANDIDATE}) ==="
node "${VF_BIN}" pipeline release --repo "${REPO_DIR}" --project proj-demo --candidate "${SAVED_CANDIDATE}" --json
