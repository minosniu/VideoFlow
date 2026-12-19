#!/usr/bin/env bash
# Native P0-0 round-trip. Sets OpenMontage and Git LFS only in this process.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
WORKDIR="$(cd "$ROOT/.." && pwd)"

OPENMONTAGE_DIR="${OPENMONTAGE_DIR:-$WORKDIR/p0-0/OpenMontage}"
OPENMONTAGE_PROJECTS_DIR="${OPENMONTAGE_PROJECTS_DIR:-$WORKDIR/p0-0/projects}"
PYTHON_BIN="${PYTHON_BIN:-$WORKDIR/p0-0/.venv/bin/python}"
GIT_LFS_DIR="${GIT_LFS_DIR:-$WORKDIR/p0-0/tools/git-lfs-3.8.1}"
P0_EVIDENCE_PATH="${P0_EVIDENCE_PATH:-$WORKDIR/p0-0/evidence/p0-0-roundtrip.json}"
P0_RUN_ID="${P0_RUN_ID:-p0-0-$(date -u +%Y%m%dT%H%M%SZ)}"

if [[ ! -x "$PYTHON_BIN" ]]; then
  echo "isolated Python is missing: $PYTHON_BIN" >&2
  exit 2
fi
if [[ ! -x "$GIT_LFS_DIR/git-lfs" ]]; then
  echo "verified Git LFS binary is missing: $GIT_LFS_DIR/git-lfs" >&2
  exit 2
fi
if [[ ! -d "$OPENMONTAGE_DIR" ]]; then
  echo "OPENMONTAGE_DIR is missing: $OPENMONTAGE_DIR" >&2
  exit 2
fi

export OPENMONTAGE_DIR OPENMONTAGE_PROJECTS_DIR P0_EVIDENCE_PATH P0_RUN_ID
export PATH="$GIT_LFS_DIR:$PATH"
export PYTHONPATH="$OPENMONTAGE_DIR${PYTHONPATH:+:$PYTHONPATH}"

mkdir -p "$OPENMONTAGE_PROJECTS_DIR" "$(dirname "$P0_EVIDENCE_PATH")"
exec "$PYTHON_BIN" "$ROOT/scripts/preflight/om_roundtrip.py"
