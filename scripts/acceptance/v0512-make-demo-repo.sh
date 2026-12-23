#!/usr/bin/env bash
set -euo pipefail

# Creates a demo repository with real Git LFS tracking for v0.5.12 acceptance:
#   - main with annotated tags V1, V2, V3 and LFS-tracked .bin assets (clip1.bin, clip2.bin)
#   - .gitignore entry (ignored-local) for DIRTY_WORKTREE acceptance checks
DEST="${1:-/tmp/vf-v0512-demo}"
rm -rf "$DEST"
mkdir -p "$DEST"

git -C "$DEST" init -b main
git -C "$DEST" config user.name "VideoFlow Demo"
git -C "$DEST" config user.email "demo@videoflow.local"
git -C "$DEST" lfs install --local

printf '*.bin filter=lfs diff=lfs merge=lfs -text\n' > "$DEST/.gitattributes"
printf 'ignored-local\n' > "$DEST/.gitignore"
git -C "$DEST" add .gitattributes .gitignore
git -C "$DEST" commit -m "chore: init lfs and gitignore"

# V1: commit clip1.bin (LFS) and old.txt
printf 'clip1-v1-content\n' > "$DEST/clip1.bin"
printf 'only-in-v1\n' > "$DEST/old.txt"
git -C "$DEST" add clip1.bin old.txt
git -C "$DEST" commit -m "Release V1"
git -C "$DEST" tag -a V1 -m "V1"

# V2: modify clip1.bin (LFS) and add clip2.bin (LFS)
printf 'clip1-v2-modified-content\n' > "$DEST/clip1.bin"
printf 'clip2-v2-content\n' > "$DEST/clip2.bin"
git -C "$DEST" add clip1.bin clip2.bin
git -C "$DEST" commit -m "Release V2"
git -C "$DEST" tag -a V2 -m "V2"

# V3: remove old.txt, update clip1.bin (LFS), add fresh.txt
rm -f "$DEST/old.txt"
printf 'clip1-v3-content\n' > "$DEST/clip1.bin"
printf 'new-in-v3\n' > "$DEST/fresh.txt"
git -C "$DEST" add -A
git -C "$DEST" commit -m "Release V3"
git -C "$DEST" tag -a V3 -m "V3"

echo "Demo repo created at $DEST"
echo "  V1 -> $(git -C "$DEST" rev-parse --short V1^{commit}) (clip1.bin, old.txt)"
echo "  V2 -> $(git -C "$DEST" rev-parse --short V2^{commit}) (clip1.bin, clip2.bin)"
echo "  V3 -> $(git -C "$DEST" rev-parse --short V3^{commit}) (clip1.bin, clip2.bin, fresh.txt)"
echo "  HEAD -> $(git -C "$DEST" rev-parse --short HEAD) ($(git -C "$DEST" branch --show-current))"
