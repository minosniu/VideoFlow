#!/usr/bin/env bash
set -euo pipefail

# Creates demo repositories illustrating v0.5.11 release relation graphs:
#   1) linear/ (V1..V5)
#   2) branch-merge/ (V1, V2, V3)
OUT_DIR="${1:-$(mktemp -d -t vf-v0511-demo-XXXXXX)}"
mkdir -p "$OUT_DIR"

make_base_repo() {
  local dir="$1"
  mkdir -p "$dir"
  git -C "$dir" init -b main
  git -C "$dir" config user.name "Demo User"
  git -C "$dir" config user.email "demo@example.com"
  git -C "$dir" lfs install --local
  printf '*.bin filter=lfs diff=lfs merge=lfs -text\n' > "$dir/.gitattributes"
  git -C "$dir" add .gitattributes
  git -C "$dir" commit -m "chore: init lfs"
}

LINEAR="$OUT_DIR/linear"
make_base_repo "$LINEAR"
for i in 1 2 3 4; do
  printf 'asset-%s' "$i" > "$LINEAR/clip${i}.bin"
  git -C "$LINEAR" add "clip${i}.bin"
  git -C "$LINEAR" commit -m "feat: add clip${i}"
  git -C "$LINEAR" tag -a "V${i}" -m "V${i}"
done
printf 'final-cut' > "$LINEAR/final.bin"
git -C "$LINEAR" add final.bin
git -C "$LINEAR" commit -m "feat: V5 final"
git -C "$LINEAR" tag -a "V5" -m "V5"

BM="$OUT_DIR/branch-merge"
make_base_repo "$BM"
printf 'base' > "$BM/base.bin"
git -C "$BM" add base.bin
git -C "$BM" commit -m "feat: V1"
git -C "$BM" tag -a "V1" -m "V1"

git -C "$BM" checkout -b feat/side
printf 'side' > "$BM/side.bin"
git -C "$BM" add side.bin
git -C "$BM" commit -m "feat: V2"
git -C "$BM" tag -a "V2" -m "V2"

git -C "$BM" checkout main
git -C "$BM" merge --no-ff feat/side -m "merge: V3"
git -C "$BM" tag -a "V3" -m "V3"

echo "Demo repos created in: $OUT_DIR"
