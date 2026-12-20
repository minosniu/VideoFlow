#!/usr/bin/env bash
# Read-only v0.4.3 acceptance checks for release chain ancestry, tag invariance, digests, and durations.
set -euo pipefail

if [[ $# -lt 2 || $# -gt 3 ]]; then
  echo "Usage: scripts/acceptance/v043-verify.sh <repo> <out-dir> [--restore-drill]" >&2
  exit 2
fi

REPO="$(cd "$1" && pwd)"
OUT="$2"
DO_RESTORE="${3:-}"
mkdir -p "$OUT"

if [[ ! -d "$REPO/.git" ]]; then
  echo "ACCEPTANCE_FAIL: $REPO is not a Git repository" >&2
  exit 2
fi

BEFORE="$OUT/refs.before"
AFTER="$OUT/refs.after"
git -C "$REPO" for-each-ref >"$BEFORE"

ALL_TAGS="$(git -C "$REPO" tag -l | sort -V || true)"
INVALID_TAGS="$(echo "$ALL_TAGS" | grep -vE '^V[1-9][0-9]*$' | grep -v '^$' || true)"
if [[ -n "$INVALID_TAGS" ]]; then
  echo "ACCEPTANCE_FAIL: unexpected non-release tags found: $INVALID_TAGS" >&2
  exit 1
fi

TAGS="$(echo "$ALL_TAGS" | grep -E '^V[1-9][0-9]*$' | sort -V || true)"
if [[ -z "$TAGS" ]]; then
  echo "ACCEPTANCE_FAIL: no release tags (V1..Vn) found in $REPO" >&2
  exit 1
fi

echo "Release tags:" >"$OUT/summary.txt"
echo "$TAGS" >>"$OUT/summary.txt"
echo "releaseId,snapshotSha,finalPath,finalSha256,durationSec" >"$OUT/digests.csv"

PREV_TAG=""
PREV_SHA=""
for TAG in $TAGS; do
  SHA="$(git -C "$REPO" rev-parse "${TAG}^{commit}")"
  echo "$TAG -> $SHA" >>"$OUT/summary.txt"
  BODY="$(git -C "$REPO" tag -l --format='%(contents)' "$TAG")"
  FINAL_PATH="$(node -e 'const s=process.argv[1]; const i=s.indexOf("{"); if(i<0) process.exit(1); const j=JSON.parse(s.slice(i)); process.stdout.write(j.finalPath||"");' "$BODY" 2>/dev/null || true)"
  FINAL_SHA="$(node -e 'const s=process.argv[1]; const i=s.indexOf("{"); if(i<0) process.exit(1); const j=JSON.parse(s.slice(i)); process.stdout.write(j.finalSha256||"");' "$BODY" 2>/dev/null || true)"
  if ! command -v ffprobe >/dev/null 2>&1; then
    echo "ACCEPTANCE_FAIL: ffprobe is required to measure duration for $TAG" >&2
    exit 1
  fi
  DURATION="unknown"
  if [[ -n "$FINAL_PATH" && -f "$REPO/$FINAL_PATH" ]]; then
    DURATION="$(ffprobe -v error -show_entries format=duration -of csv=p=0 "$REPO/$FINAL_PATH")" || {
      echo "ACCEPTANCE_FAIL: ffprobe failed for $FINAL_PATH" >&2
      exit 1
    }
  fi
  echo "${TAG},${SHA},${FINAL_PATH},${FINAL_SHA},${DURATION}" >>"$OUT/digests.csv"

  if [[ -n "$PREV_TAG" ]]; then
    if ! git -C "$REPO" merge-base --is-ancestor "$PREV_SHA" "$SHA"; then
      echo "ACCEPTANCE_FAIL: $PREV_TAG ($PREV_SHA) is not an ancestor of $TAG ($SHA)" >&2
      exit 1
    fi
    # C2: Verify startSha == prev.snapshotSha from the matching attempt record reachable at $SHA (or tag annotation).
    START_SHA="$(node -e '
      const { execFileSync } = require("node:child_process");
      const [repo, sha, tag, body] = process.argv.slice(1);
      let tagMeta = {};
      const i = body.indexOf("{");
      if (i >= 0) tagMeta = JSON.parse(body.slice(i));
      const files = execFileSync("git", ["-C", repo, "ls-tree", "-r", "--name-only", sha], { encoding: "utf8" })
        .split(/\r?\n/)
        .filter((f) => f.startsWith("videoflow/attempts/") && f.endsWith(".json"));
      const matched = [];
      for (const f of files) {
        const raw = execFileSync("git", ["-C", repo, "show", `${sha}:${f}`], { encoding: "utf8" });
        const j = JSON.parse(raw);
        const matchesRelease = j.releaseId === tag || f === `videoflow/attempts/${tag}.json`;
        const matchesAttempt = typeof tagMeta.attemptId === "string" && j.attemptId === tagMeta.attemptId;
        if ((matchesRelease || matchesAttempt) && typeof j.startSha === "string" && j.startSha) {
          matched.push(j.startSha);
        }
      }
      if (matched.length === 1) {
        process.stdout.write(matched[0]);
      } else if (typeof tagMeta.startSha === "string" && tagMeta.startSha) {
        process.stdout.write(tagMeta.startSha);
      }
    ' "$REPO" "$SHA" "$TAG" "$BODY")" || {
      echo "ACCEPTANCE_FAIL: failed to inspect startSha for $TAG" >&2
      exit 1
    }
    if [[ -z "$START_SHA" ]]; then
      echo "ACCEPTANCE_FAIL: $TAG is missing startSha in attempt records and tag annotation" >&2
      exit 1
    fi
    if [[ "$START_SHA" != "$PREV_SHA" ]]; then
      echo "ACCEPTANCE_FAIL: $TAG startSha ($START_SHA) != $PREV_TAG snapshotSha ($PREV_SHA)" >&2
      exit 1
    fi
  fi
  PREV_TAG="$TAG"
  PREV_SHA="$SHA"
done

if [[ "$DO_RESTORE" == "--restore-drill" ]]; then
  for TAG in $TAGS; do
    DEST="$OUT/restore-$TAG"
    rm -rf "$DEST"
    node "$(cd "$(dirname "$0")/../.." && pwd)/dist/cli.js" restore --repo "$REPO" --project "verify" --at "$TAG" --dest "$DEST" --json >"$OUT/restore-$TAG.json"
  done
fi

git -C "$REPO" for-each-ref >"$AFTER"
if ! diff -u "$BEFORE" "$AFTER" >"$OUT/refs.diff"; then
  echo "ACCEPTANCE_FAIL: refs changed during read-only verification" >&2
  exit 1
fi

echo "v043-verify: PASS ($(echo "$TAGS" | wc -l | tr -d ' ') releases checked, refs unchanged)"
