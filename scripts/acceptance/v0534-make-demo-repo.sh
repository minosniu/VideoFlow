#!/usr/bin/env bash
set -euo pipefail

# Build acceptance fixture repositories for v0.5.34:
#   $REPO        — healthy LFS repo with short.mp4 (3s), mid.mp4 (6s), long.mp4 (10s)
#   $REPO-broken — copy with 2 MB raw assets/raw.bin, missing LFS object, truncated LFS object, and lock file

BASE_DIR="${1:-$(mktemp -d "${TMPDIR:-/tmp}/vf-v0534-demo.XXXXXX")}"
REPO="$BASE_DIR/demo"
BROKEN="$BASE_DIR/demo-broken"

mkdir -p "$REPO/videos" "$REPO/assets"
git -C "$REPO" init -b main >/dev/null
git -C "$REPO" config user.name "VideoFlow Demo"
git -C "$REPO" config user.email "demo@example.com"
git -C "$REPO" lfs install --local >/dev/null

cat > "$REPO/.gitattributes" <<'EOF'
*.mp4 filter=lfs diff=lfs merge=lfs -text
EOF

for spec in "short:3" "mid:6" "long:10"; do
  name="${spec%%:*}"
  dur="${spec##*:}"
  ffmpeg -y -loglevel error -f lavfi -i "testsrc=d=${dur}:s=320x180:r=30" \
    -c:v libx264 -pix_fmt yuv420p -movflags +faststart \
    "$REPO/videos/${name}.mp4"
done

git -C "$REPO" add .gitattributes videos/*.mp4
git -C "$REPO" commit -m "seed v0.5.34 demo videos" >/dev/null

cp -R "$REPO" "$BROKEN"

# Add a raw 2 MB binary committed without LFS
dd if=/dev/zero of="$BROKEN/assets/raw.bin" bs=1024 count=2048 2>/dev/null
git -C "$BROKEN" add assets/raw.bin
git -C "$BROKEN" commit -m "add raw 2MB asset without LFS" >/dev/null

# Corrupt one LFS object (truncate) and remove another
OBJECTS=()
while IFS= read -r obj; do
  OBJECTS+=("$obj")
done < <(find "$BROKEN/.git/lfs/objects" -type f | sort)

if [ "${#OBJECTS[@]}" -ge 2 ]; then
  rm -f "${OBJECTS[0]}"
  : > "${OBJECTS[1]}"
fi

# Add empty write lock file
: > "$BROKEN/.git/videoflow-write.lock"

echo "REPO=$REPO"
echo "BROKEN=$BROKEN"
