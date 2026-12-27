#!/usr/bin/env bash
set -euo pipefail

for cmd in git ffmpeg; do
  command -v "$cmd" >/dev/null || { echo "缺少依赖: $cmd"; exit 1; }
done
git lfs version >/dev/null || { echo "缺少依赖: git-lfs"; exit 1; }

REPO="$(mktemp -d /tmp/videoflow-v0526-XXXXXX)"
echo "创建临时仓库: $REPO"

cd "$REPO"
git init -b main
git config user.name "Acceptance Test"
git config user.email "test@example.com"
git lfs install --local
git lfs track "*.mp4"
git add .gitattributes

mkdir -p videos

# 生成 3 秒纯色 MP4（不同颜色便于区分历史版本与当前版本）
make_video() {
  local out="$1" color="$2"
  ffmpeg -y -hide_banner -loglevel error \
    -f lavfi -i "color=c=${color}:s=320x180:d=3:r=24" \
    -f lavfi -i "sine=frequency=440:duration=3" \
    -c:v libx264 -pix_fmt yuv420p -c:a aac -shortest "$out"
}

# 快照 1（历史快照）：scene1（蓝色）+ scene2/3/4
make_video videos/scene1.mp4 blue
make_video videos/scene2.mp4 green
make_video videos/scene3.mp4 yellow
make_video videos/scene4.mp4 purple
git add videos/
git commit -m "snapshot 1: initial videos"
S1="$(git rev-parse --short HEAD)"

# 快照 2（当前 HEAD）：修改 scene1（改为红色）
make_video videos/scene1.mp4 red
git add videos/scene1.mp4
git commit -m "snapshot 2: modify scene1 to red"
S2="$(git rev-parse --short HEAD)"

echo ""
echo "✅ 临时仓库已就绪"
echo "REPO=$REPO"
echo "历史快照 (scene1=蓝色): $S1"
echo "当前 HEAD (scene1=红色): $S2"
echo ""
echo "启动命令（在 VideoFlow 仓库目录执行）："
echo "  gh pr checkout 59 && npm run build && node ./dist/cli.js serve --repo \"$REPO\""
