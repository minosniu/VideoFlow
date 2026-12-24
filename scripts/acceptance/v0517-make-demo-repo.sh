#!/usr/bin/env bash
set -euo pipefail

# Creates a synthetic Git/LFS demo repository for v0.5.17 Unified Commit Graph acceptance:
#   - Uses Git LFS for *.mp4 assets; uses ffmpeg (distinct color/duration) when available,
#     with placeholder fallback when ffmpeg is absent.
#   - Same commit carrying 2 annotated release tags: r1.0 and r1.0-alt
#   - Unpublished intermediate commits between releases
#   - Feature branch (feat/broll) with merge commit at r2.0
#   - Cross-version reuse manifest (.videoflow/sources.json) linking r1.0 -> r2.0
#   - Unpublished HEAD commit on main after r2.0
#
# Usage:
#   bash scripts/acceptance/v0517-make-demo-repo.sh [output-dir]
#   node dist/cli.js serve --repo "$DEMO_DIR" --port 4173

OUT_DIR="${1:-$(mktemp -d -t vf-v0517-demo-XXXXXX)}"
REPO="$OUT_DIR/repo"
rm -rf "$REPO"
mkdir -p "$REPO/clips" "$REPO/.videoflow"

git -C "$REPO" init -b main >/dev/null
git -C "$REPO" config user.name "VideoFlow Demo"
git -C "$REPO" config user.email "demo@example.com"
git -C "$REPO" lfs install --local >/dev/null

printf '*.mp4 filter=lfs diff=lfs merge=lfs -text\n' > "$REPO/.gitattributes"
git -C "$REPO" add .gitattributes
git -C "$REPO" commit -m "chore: configure git-lfs" >/dev/null

make_clip() {
  local out="$1"
  local color="$2"
  local duration="$3"
  local label="$4"
  if command -v ffmpeg >/dev/null 2>&1; then
    if ffmpeg -y -f lavfi -i "color=c=${color}:s=320x180:d=${duration}" \
      -vf "drawtext=text='${label}':fontcolor=white:fontsize=20:x=(w-text_w)/2:y=(h-text_h)/2" \
      -pix_fmt yuv420p -movflags +faststart "$out" >/dev/null 2>&1; then
      return 0
    fi
    if ffmpeg -y -f lavfi -i "color=c=${color}:s=320x180:d=${duration}" \
      -pix_fmt yuv420p -movflags +faststart "$out" >/dev/null 2>&1; then
      return 0
    fi
  fi
  printf 'synthetic-video-%s-%ss-%s\n' "$color" "$duration" "$label" > "$out"
}

# r1: initial release with 2 annotated tags on the same commit
make_clip "$REPO/clips/intro.mp4" "0x1e88e5" "1" "R1 Intro"
make_clip "$REPO/clips/main.mp4" "0x43a047" "2" "R1 Main"
git -C "$REPO" add clips/intro.mp4 clips/main.mp4
git -C "$REPO" commit -m "r1 initial release" >/dev/null
R1_SHA="$(git -C "$REPO" rev-parse HEAD)"
git -C "$REPO" tag -a r1.0 -m "Release r1.0"
git -C "$REPO" tag -a r1.0-alt -m "Alternate tag on r1.0"

# Unpublished intermediate commit on main
make_clip "$REPO/clips/main.mp4" "0xfb8c00" "3" "WIP Intermediate"
git -C "$REPO" add clips/main.mp4
git -C "$REPO" commit -m "wip: unpublished intermediate" >/dev/null

# Feature branch developed from r1.0
git -C "$REPO" checkout -b feat/broll "$R1_SHA" >/dev/null
make_clip "$REPO/clips/broll.mp4" "0x8e24aa" "2" "B-Roll Branch"
git -C "$REPO" add clips/broll.mp4
git -C "$REPO" commit -m "feat: add b-roll clip" >/dev/null

# Merge back to main and tag r2.0, recording cross-version reuse from r1.0
git -C "$REPO" checkout main >/dev/null
git -C "$REPO" merge --no-ff feat/broll -m "merge: feat/broll into main" >/dev/null

# Capture intro.mp4 OID from r1.0 for .videoflow/sources.json
INTRO_OID="$(git -C "$REPO" show "${R1_SHA}:clips/intro.mp4" | awk '/^oid sha256:/ {print $2}' | sed 's/^sha256://')"
INTRO_SIZE="$(git -C "$REPO" show "${R1_SHA}:clips/intro.mp4" | awk '/^size / {print $2}')"
cat > "$REPO/.videoflow/sources.json" <<EOF
{
  "version": 1,
  "items": [
    {
      "target": "clips/intro.mp4",
      "sourceSha": "${R1_SHA}",
      "sourcePath": "clips/intro.mp4",
      "sourceTag": "r1.0",
      "oid": "${INTRO_OID}",
      "size": ${INTRO_SIZE},
      "kind": "video"
    }
  ]
}
EOF
git -C "$REPO" add .videoflow/sources.json
git -C "$REPO" commit --amend --no-edit >/dev/null
R2_SHA="$(git -C "$REPO" rev-parse HEAD)"
git -C "$REPO" tag -a r2.0 -m "Release r2.0 (merged b-roll, reused r1.0 intro)"

# Unpublished HEAD commit after r2.0
make_clip "$REPO/clips/outro.mp4" "0xe53935" "1" "WIP HEAD Outro"
git -C "$REPO" add clips/outro.mp4
git -C "$REPO" commit -m "wip: unpublished HEAD" >/dev/null

echo "DEMO_DIR=$REPO"
echo "  r1.0, r1.0-alt -> $(git -C "$REPO" rev-parse --short "$R1_SHA")"
echo "  r2.0           -> $(git -C "$REPO" rev-parse --short "$R2_SHA")"
echo "  HEAD           -> $(git -C "$REPO" rev-parse --short HEAD) ($(git -C "$REPO" branch --show-current), unpublished)"
git -C "$REPO" log --all --oneline --decorate --graph
