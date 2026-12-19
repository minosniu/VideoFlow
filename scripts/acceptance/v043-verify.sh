#!/usr/bin/env bash
# Read-only v0.4.3 acceptance checks for release chain ancestry and tag invariance.
set -euo pipefail

if [[ $# -ne 2 ]]; then
  echo "Usage: scripts/acceptance/v043-verify.sh <repo> <out-dir>" >&2
  exit 2
fi

REPO="$(cd "$1" && pwd)"
OUT="$2"
mkdir -p "$OUT"

if [[ ! -d "$REPO/.git" ]]; then
  echo "ACCEPTANCE_FAIL: $REPO is not a Git repository" >&2
  exit 2
fi

BEFORE="$OUT/refs.before"
AFTER="$OUT/refs.after"
git -C "$REPO" for-each-ref >"$BEFORE"

TAGS="$(git -C "$REPO" tag -l | grep -E '^V[1-9][0-9]*$' | sort -V || true)"
if [[ -z "$TAGS" ]]; then
  echo "ACCEPTANCE_FAIL: no release tags (V1..Vn) found in $REPO" >&2
  exit 1
fi

echo "Release tags:" >"$OUT/summary.txt"
echo "$TAGS" >>"$OUT/summary.txt"

PREV_TAG=""
for TAG in $TAGS; do
  SHA="$(git -C "$REPO" rev-parse "${TAG}^{commit}")"
  echo "$TAG -> $SHA" >>"$OUT/summary.txt"
  if [[ -n "$PREV_TAG" ]]; then
    PREV_SHA="$(git -C "$REPO" rev-parse "${PREV_TAG}^{commit}")"
    if ! git -C "$REPO" merge-base --is-ancestor "$PREV_SHA" "$SHA"; then
      echo "ACCEPTANCE_FAIL: $PREV_TAG ($PREV_SHA) is not an ancestor of $TAG ($SHA)" >&2
      exit 1
    fi
  fi
  PREV_TAG="$TAG"
done

git -C "$REPO" for-each-ref >"$AFTER"
if ! diff -u "$BEFORE" "$AFTER" >"$OUT/refs.diff"; then
  echo "ACCEPTANCE_FAIL: refs changed during read-only verification" >&2
  exit 1
fi

echo "v043-verify: PASS ($(echo "$TAGS" | wc -l | tr -d ' ') releases checked, refs unchanged)"
