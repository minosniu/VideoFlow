#!/usr/bin/env bash
set -euo pipefail

DIR="${1:-}"
if [ -z "$DIR" ]; then
  echo "Usage: $0 <target-dir>" >&2
  exit 2
fi

command -v ffmpeg >/dev/null || { echo "ffmpeg is required" >&2; exit 2; }
command -v git-lfs >/dev/null || { echo "git-lfs is required" >&2; exit 2; }

rm -rf "$DIR"
mkdir -p "$DIR"
cd "$DIR"

git init -b main >/dev/null
git config user.name "VideoFlow Fixture"
git config user.email "fixture@example.invalid"
git lfs install --local >/dev/null
git lfs track '*.mp4' '*.m4a' '*.png' '*.webm' >/dev/null

mkdir -p shots audio img cmp bad fault

make_intro() {
  local label="$1"
  local out="$2"
  ffmpeg -y -loglevel error -f lavfi -i "testsrc2=size=1280x720:rate=30:duration=60" \
    -c:v libx264 -preset ultrafast -pix_fmt yuv420p -movflags +faststart \
    -metadata "title=${label}" "$out"
}

write_invalid_ptr() {
  local rel="$1"
  local h
  h=$(printf 'not-a-valid-lfs-pointer\n' | git hash-object -w --stdin)
  git update-index --add --cacheinfo "100644,${h},${rel}"
}

# C1: base media
make_intro C1 shots/intro.mp4
ffmpeg -y -loglevel error -f lavfi -i "testsrc2=size=640x360:rate=30:duration=12" -c:v libx264 -preset ultrafast -pix_fmt yuv420p -movflags +faststart shots/a12.mp4
ffmpeg -y -loglevel error -f lavfi -i "testsrc2=size=640x360:rate=30:duration=20" -c:v libx264 -preset ultrafast -pix_fmt yuv420p -movflags +faststart shots/b20.mp4
ffmpeg -y -loglevel error -f lavfi -i "sine=frequency=440:duration=20" -c:a aac audio/vo.m4a
ffmpeg -y -loglevel error -f lavfi -i "color=c=navy:s=640x360:d=1" -frames:v 1 img/still.png
git add .
git commit -q -m "C1"
git tag c1

# C2
make_intro C2 shots/intro.mp4
git add shots/intro.mp4
git commit -q -m "C2"
git tag c2

# C3 (A side for G1)
make_intro C3 shots/intro.mp4
printf 'same-v1' > cmp/same.mp4
printf 'mod-v1' > cmp/modified.mp4
printf 'del-v1' > cmp/deleted.mp4
printf 'bad-b-valid-in-a' > bad/b-side.mp4
git add .
write_invalid_ptr bad/a-side.mp4
git commit -q -m "C3"
git tag c3

# C4 (B side for G1)
make_intro C4 shots/intro.mp4
rm -f cmp/deleted.mp4
printf 'mod-v2' > cmp/modified.mp4
printf 'add-v2' > cmp/added.mp4
printf 'bad-a-valid-in-b' > bad/a-side.mp4
git add -A
write_invalid_ptr bad/b-side.mp4
git commit -q -m "C4"
git tag c4

# C5 (HEAD with faults)
make_intro C5 shots/intro.mp4
printf 'missing-content' > fault/missing.mp4
dd if=/dev/urandom bs=1024 count=4 of=fault/broken.mp4 2>/dev/null
ffmpeg -y -loglevel error -f lavfi -i "testsrc2=size=320x180:rate=15:duration=3" -c:v libvpx -f webm pipe:1 > fault/nodur.webm || printf 'broken-webm' > fault/nodur.webm
git add .
git commit -q -m "C5"
git tag c5

# Remove local LFS object for fault/missing.mp4
MISSING_OID=$(git show c5:fault/missing.mp4 | awk '/^oid/{sub("sha256:","",$2);print $2}')
if [ -n "${MISSING_OID:-}" ]; then
  rm -f ".git/lfs/objects/${MISSING_OID:0:2}/${MISSING_OID:2:2}/${MISSING_OID}"
fi

echo "Tag   SHA"
for t in c1 c2 c3 c4 c5; do
  printf "%-5s %s\n" "$t" "$(git rev-parse "$t")"
done
