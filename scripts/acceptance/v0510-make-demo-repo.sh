#!/usr/bin/env bash
set -euo pipefail

# Build a synthetic Git/LFS demo repository for v0.5.10 §8.2 acceptance testing.
# Usage: ./scripts/acceptance/v0510-make-demo-repo.sh [target-dir]

TARGET_DIR="${1:-./vf-v0510-demo}"
if [ -e "$TARGET_DIR" ]; then
  echo "Error: target directory already exists: $TARGET_DIR" >&2
  exit 1
fi

mkdir -p "$TARGET_DIR"
cd "$TARGET_DIR"

git init -b main
git config user.name "VideoFlow Demo"
git config user.email "demo@example.com"
git lfs install --local

cat > .gitattributes <<'EOF'
*.mp4 filter=lfs diff=lfs merge=lfs -text
*.wav filter=lfs diff=lfs merge=lfs -text
*.mp3 filter=lfs diff=lfs merge=lfs -text
EOF

git add .gitattributes
git commit -m "chore: configure git-lfs"

mkdir -p clips audio

make_clip() {
  local out="$1"
  local color="$2"
  if command -v ffmpeg >/dev/null 2>&1; then
    ffmpeg -y -f lavfi -i "color=c=${color}:s=320x180:d=1" -pix_fmt yuv420p "$out" >/dev/null 2>&1
  else
    printf 'synthetic-video-%s\n' "$color" > "$out"
  fi
}

make_audio() {
  local out="$1"
  local label="$2"
  if command -v ffmpeg >/dev/null 2>&1; then
    ffmpeg -y -f lavfi -i "sine=frequency=440:duration=1" "$out" >/dev/null 2>&1
  else
    printf 'synthetic-audio-%s\n' "$label" > "$out"
  fi
}

# V3: narration + sunset A
make_audio "audio/narration.wav" "v3-narration"
make_clip "clips/sunset.mp4" "orange"
git add audio/narration.wav clips/sunset.mp4
git commit -m "feat: V3 narration and sunset A"
git tag -a V3 -m "Release V3 (narration + sunset A)"

# V5: music + sunset B (base cut)
make_audio "audio/music.wav" "v5-music"
make_clip "clips/sunset.mp4" "red"
git add audio/music.wav clips/sunset.mp4
git commit -m "feat: V5 base cut with sunset B"
git tag -a V5 -m "Release V5 (base cut + sunset B)"

echo "Created demo repo at: $(pwd)"
git log --oneline --decorate
