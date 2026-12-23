#!/usr/bin/env bash
set -euo pipefail

# Creates a demo repository with real Git LFS tracking for v0.5.11 acceptance:
#   - V1: commits clip1.bin (LFS)
#   - V2 (from V1, on branch v2): modifies clip1.bin, adds clip2.bin (LFS)
#   - V3 (from V1, on main): keeps clip1.bin from V1, adds clip2.bin (LFS)
#   - HEAD is placed at V3 (main)
OUT_DIR="${1:-$(mktemp -d -t vf-v0511-demo-XXXXXX)}"
REPO="$OUT_DIR/repo"
rm -rf "$REPO"
mkdir -p "$REPO"

git -C "$REPO" init -b main
git -C "$REPO" config user.name "Demo User"
git -C "$REPO" config user.email "demo@example.com"
git -C "$REPO" lfs install --local

printf '*.bin filter=lfs diff=lfs merge=lfs -text\n' > "$REPO/.gitattributes"
git -C "$REPO" add .gitattributes
git -C "$REPO" commit -m "chore: init lfs"

# V1: commit clip1.bin
printf 'clip1-v1-content\n' > "$REPO/clip1.bin"
git -C "$REPO" add clip1.bin
git -C "$REPO" commit -m "V1: add clip1.bin"
git -C "$REPO" tag -a V1 -m "V1"

# V2: branch from V1, modify clip1.bin, add clip2.bin
git -C "$REPO" checkout -b feat-v2 V1
printf 'clip1-v2-modified-content\n' > "$REPO/clip1.bin"
printf 'clip2-v2-content\n' > "$REPO/clip2.bin"
git -C "$REPO" add clip1.bin clip2.bin
git -C "$REPO" commit -m "V2: modify clip1.bin and add clip2.bin"
git -C "$REPO" tag -a V2 -m "V2"

# V3: branch from V1 on main, keep clip1.bin from V1, add clip2.bin
git -C "$REPO" checkout -B main V1
printf 'clip2-v3-content\n' > "$REPO/clip2.bin"
git -C "$REPO" add clip2.bin
git -C "$REPO" commit -m "V3: keep clip1.bin and add clip2.bin"
git -C "$REPO" tag -a V3 -m "V3"

echo "Demo repo created at: $REPO"
echo "  V1 -> $(git -C "$REPO" rev-parse --short V1^{commit})"
echo "  V2 -> $(git -C "$REPO" rev-parse --short V2^{commit}) (parent: V1, modified clip1.bin + added clip2.bin)"
echo "  V3 -> $(git -C "$REPO" rev-parse --short V3^{commit}) (parent: V1, kept clip1.bin + added clip2.bin)"
echo "  HEAD -> $(git -C "$REPO" rev-parse --short HEAD) ($(git -C "$REPO" branch --show-current))"
