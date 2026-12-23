#!/usr/bin/env bash
set -euo pipefail

DEST="${1:-/tmp/vf-v0512-demo}"
rm -rf "$DEST"
mkdir -p "$DEST"
cd "$DEST"

git init -b main
git config user.name "VideoFlow Demo"
git config user.email "demo@videoflow.local"

printf 'ignored-local\n' > .gitignore
printf 'v1\n' > clip.txt
printf 'only-in-v1\n' > old.txt
git add .
git commit -m "Release V1"
git tag -a V1 -m "V1"

printf 'v2\n' > clip.txt
git add clip.txt
git commit -m "Release V2"
git tag -a V2 -m "V2"

rm -f old.txt
printf 'v3\n' > clip.txt
printf 'new-in-v3\n' > fresh.txt
git add -A
git commit -m "Release V3"
git tag -a V3 -m "V3"

echo "Demo repo created at $DEST"
git log --oneline --decorate
