#!/usr/bin/env bash
set -euo pipefail

DURATION=6
OUT_DIR=""
KEEP=0

while [[ $# -gt 0 ]]; do
  case "$1" in
    --duration)
      DURATION="${2:-}"
      shift 2
      ;;
    --out)
      OUT_DIR="${2:-}"
      shift 2
      ;;
    --keep)
      KEEP=1
      shift
      ;;
    *)
      echo "ERROR: unknown argument: $1" >&2
      exit 2
      ;;
  esac
done

# Preflight: check required tools BEFORE creating anything under --out
for tool in git git-lfs node curl ffmpeg ffprobe; do
  if ! command -v "$tool" >/dev/null 2>&1; then
    echo "ERROR: missing $tool" >&2
    exit 2
  fi
done

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"
CLI="node"
CLI_ENTRY="$ROOT/dist/cli.js"

if [[ -n "$OUT_DIR" ]]; then
  mkdir -p "$OUT_DIR"
  REPO="$(cd "$OUT_DIR" && pwd)"
else
  REPO="$(mktemp -d "${TMPDIR:-/tmp}/vf-v0519-XXXXXX")"
fi

SERVER_PID=""
SERVER_LOG="$(mktemp "${TMPDIR:-/tmp}/vf-v0519-srv-XXXXXX.log")"
cleanup() {
  if [[ -n "$SERVER_PID" ]]; then
    kill "$SERVER_PID" >/dev/null 2>&1 || true
    wait "$SERVER_PID" >/dev/null 2>&1 || true
  fi
  rm -f "$SERVER_LOG"
  if [[ "$KEEP" -eq 0 && -z "$OUT_DIR" ]]; then
    rm -rf "$REPO"
  fi
}
trap cleanup EXIT

cd "$REPO"

# S0: cold-start repository initialization (no vf init)
git init -b main >/dev/null
git config user.name "VideoFlow Agent"
git config user.email "agent@videoflow.local"
git lfs install --local >/dev/null

cat > .gitattributes <<'EOF'
*.mp4 filter=lfs diff=lfs merge=lfs -text
*.mov filter=lfs diff=lfs merge=lfs -text
*.webm filter=lfs diff=lfs merge=lfs -text
*.wav filter=lfs diff=lfs merge=lfs -text
*.mp3 filter=lfs diff=lfs merge=lfs -text
*.m4a filter=lfs diff=lfs merge=lfs -text
*.ogg filter=lfs diff=lfs merge=lfs -text
*.flac filter=lfs diff=lfs merge=lfs -text
*.png filter=lfs diff=lfs merge=lfs -text
*.jpg filter=lfs diff=lfs merge=lfs -text
*.jpeg filter=lfs diff=lfs merge=lfs -text
*.webp filter=lfs diff=lfs merge=lfs -text
*.svg filter=lfs diff=lfs merge=lfs -text
EOF

cat > .gitignore <<'EOF'
renders/proxy-*.mp4
.cache/
tmp/
*.tmp
.env
.env.*
.DS_Store
EOF

mkdir -p .multica
cat > .multica/environments.toml <<'EOF'
[environments.videoflow]
label = "VideoFlow GUI"
start = "vf serve --repo . --port $MULTICA_PORT"
url = "http://localhost:$MULTICA_PORT"
ttl = "24h"
EOF

# Start vf serve on ephemeral port and read URL from line 1
"$CLI" "$CLI_ENTRY" serve --repo "$REPO" --port 0 >"$SERVER_LOG" 2>&1 &
SERVER_PID=$!

URL=""
for _ in $(seq 1 50); do
  if [[ -s "$SERVER_LOG" ]]; then
    LINE="$(head -n 1 "$SERVER_LOG" || true)"
    if [[ "$LINE" =~ ^http:// ]]; then
      URL="$LINE"
      break
    fi
  fi
  sleep 0.1
done
if [[ -z "$URL" ]]; then
  echo "ERROR: vf serve failed to print URL" >&2
  cat "$SERVER_LOG" >&2 || true
  exit 1
fi

# Assert S0 /api/snapshots and /api/revision match with headSha:null
SNAP_S0="$(curl -sf "$URL/api/snapshots")"
REV_S0="$(curl -sf "$URL/api/revision")"
node -e '
  const snap = JSON.parse(process.argv[1]);
  const rev = JSON.parse(process.argv[2]);
  if (snap.headSha !== null || !Array.isArray(snap.snapshots) || snap.snapshots.length !== 0) {
    console.error("S0 snapshots invalid:", snap);
    process.exit(1);
  }
  if (snap.headSha !== rev.headSha) {
    console.error("S0 headSha mismatch:", snap.headSha, rev.headSha);
    process.exit(1);
  }
' "$SNAP_S0" "$REV_S0"

mkdir -p artifacts assets/images assets/video assets/audio renders

write_placeholders() {
  local label="$1"
  local dur="$2"
  for name in script scene_plan asset_manifest edit_decisions render_report; do
    printf '{"stage":"%s","cut":"%s","duration":%s}\n' "$name" "$label" "$dur" > "artifacts/${name}.json"
  done
  printf '{"sources":[{"title":"Clinical stroke rehab note","cut":"%s"}]}\n' "$label" > artifacts/research-sources.json
  cat > artifacts/subtitles.srt <<'EOF'
1
00:00:00,000 --> 00:00:01,500
脑卒中后为什么需要及时做康复？

2
00:00:01,500 --> 00:00:03,000
早期康复有助于激活神经可塑性。

3
00:00:03,000 --> 00:00:04,500
在专业医师指导下循序渐进训练。

4
00:00:04,500 --> 00:00:06,000
本片仅供健康科普，具体康复时机与方案请遵从神经科及康复医学科医师评估
EOF
  printf '{"cut":"%s","stage":"edit"}\n' "$label" > checkpoint_edit.json
  printf '{"cut":"%s","stage":"compose"}\n' "$label" > checkpoint_compose.json
}

HALF_DUR="$(node -e 'process.stdout.write(String(Math.max(1, Number(process.argv[1]) / 2)))' "$DURATION")"

# S1: V1 (cold colour 0x1e3a5f + 440 Hz)
ffmpeg -y -v error \
  -f lavfi -i "color=c=0x1e3a5f:s=1920x1080:d=${DURATION}:r=24" \
  -f lavfi -i "sine=frequency=440:duration=${DURATION}" \
  -c:v libx264 -preset ultrafast -pix_fmt yuv420p -c:a aac -shortest \
  renders/output.mp4

ffmpeg -y -v error \
  -f lavfi -i "color=c=0x1e3a5f:s=1280x720:d=${HALF_DUR}:r=24" \
  -f lavfi -i "sine=frequency=440:duration=${HALF_DUR}" \
  -c:v libx264 -preset ultrafast -pix_fmt yuv420p -c:a aac -shortest \
  assets/video/neuro_clip.mp4

ffmpeg -y -v error -f lavfi -i "color=c=0x1e3a5f:s=640x360:d=1" -frames:v 1 assets/images/neuro_diagram.png
ffmpeg -y -v error -f lavfi -i "color=c=0x1e3a5f:s=640x360:d=1" -frames:v 1 assets/images/title_card.png
ffmpeg -y -v error -f lavfi -i "sine=frequency=440:duration=${DURATION}" assets/audio/narration.wav
write_placeholders "V1" "$DURATION"

K1_JSON="$("$CLI" "$CLI_ENTRY" save --repo . --paths .gitattributes .gitignore .multica/environments.toml artifacts assets renders/output.mp4 checkpoint_edit.json checkpoint_compose.json -m "feat: V1 documentary cut (clinical style A)" --json)"
K1="$(node -e 'console.log(JSON.parse(process.argv[1]).sha)' "$K1_JSON")"
"$CLI" "$CLI_ENTRY" release --repo . --sha "$K1" --tag V1 -m "V1 release" --json >/dev/null

# S2: V2 (warm colour 0xd98c4a + 587 Hz)
ffmpeg -y -v error \
  -f lavfi -i "color=c=0xd98c4a:s=1920x1080:d=${DURATION}:r=24" \
  -f lavfi -i "sine=frequency=587:duration=${DURATION}" \
  -c:v libx264 -preset ultrafast -pix_fmt yuv420p -c:a aac -shortest \
  renders/output.mp4

ffmpeg -y -v error -f lavfi -i "color=c=0xd98c4a:s=640x360:d=1" -frames:v 1 assets/images/title_card.png
ffmpeg -y -v error -f lavfi -i "sine=frequency=587:duration=${DURATION}" assets/audio/narration.wav
write_placeholders "V2" "$DURATION"

K2_JSON="$("$CLI" "$CLI_ENTRY" save --repo . --paths artifacts assets renders/output.mp4 checkpoint_edit.json checkpoint_compose.json --expect-head "$K1" --expect-ref refs/heads/main -m "feat: V2 documentary cut (warm rehab style B)" --json)"
K2="$(node -e 'console.log(JSON.parse(process.argv[1]).sha)' "$K2_JSON")"
"$CLI" "$CLI_ENTRY" release --repo . --sha "$K2" --tag V2 -m "V2 release" --json >/dev/null

# Short --expect-head must exit 4
set +e
"$CLI" "$CLI_ENTRY" save --repo . --paths artifacts/script.json --expect-head "${K2:0:7}" --expect-ref refs/heads/main -m "should fail" --json >/dev/null 2>&1
SHORT_RC=$?
set -e
if [[ "$SHORT_RC" -ne 4 ]]; then
  echo "ERROR: expected exit 4 for short --expect-head, got $SHORT_RC" >&2
  exit 1
fi

# S3: GUI-style POST /api/save/plan + POST /api/save/commit selecting K1 assets/**
WORKSPACE_ID="$(curl -sf "$URL/api/snapshots" | node -e 'const d = JSON.parse(require("fs").readFileSync(0,"utf8")); console.log(d.workspaceId);')"
SHOW_K1="$(curl -sf "$URL/api/show?sha=$K1")"
PLAN_REQ="$(node -e '
  const ws = process.argv[1];
  const k1 = process.argv[2];
  const show = JSON.parse(process.argv[3]);
  const list = show.items || show.allAssets || [];
  const items = list
    .filter((a) => a.path.startsWith("assets/"))
    .map((a) => ({ sourceSha: k1, sourcePath: a.path, oid: a.oid }));
  console.log(JSON.stringify({ workspaceId: ws, items }));
' "$WORKSPACE_ID" "$K1" "$SHOW_K1")"

PLAN_RESP="$(curl -sf -X POST "$URL/api/save/plan" \
  -H "Origin: $URL" \
  -H "Content-Type: application/json" \
  -d "$PLAN_REQ")"

COMMIT_REQ="$(node -e '
  const crypto = require("node:crypto");
  const plan = JSON.parse(process.argv[1]);
  console.log(JSON.stringify({
    requestId: crypto.randomUUID(),
    message: "feat: K3 cross-commit selection from V1",
    planHash: plan.planHash,
    plan,
  }));
' "$PLAN_RESP")"

COMMIT_RESP="$(curl -sf -X POST "$URL/api/save/commit" \
  -H "Origin: $URL" \
  -H "Content-Type: application/json" \
  -d "$COMMIT_REQ")"

K3="$(node -e '
  const res = JSON.parse(process.argv[1]);
  if (!res.sha) { console.error("save/commit failed:", res); process.exit(1); }
  console.log(res.sha);
' "$COMMIT_RESP")"

# Validate K3 manifest and renamed target
RENAMED_TARGET="$(node -e '
  const fs = require("node:fs");
  const m = JSON.parse(fs.readFileSync(".videoflow/sources.json", "utf8"));
  if (m.version !== 1 || !Array.isArray(m.items) || m.items.length === 0) {
    console.error("Invalid manifest:", m);
    process.exit(1);
  }
  const required = ["sourceSha", "sourcePath", "oid", "target", "kind", "size"];
  for (const it of m.items) {
    for (const k of required) {
      if (!(k in it)) { console.error("Missing field", k, it); process.exit(1); }
    }
  }
  const tc = m.items.find((it) => it.sourcePath === "assets/images/title_card.png");
  if (!tc || tc.target === "assets/images/title_card.png") {
    console.error("Expected renamed title_card.png, got:", tc);
    process.exit(1);
  }
  console.log(tc.target);
' )"

# S4: build V3 output.mp4 (first half warm 587 Hz, second half cold 440 Hz)
K3_CLIP="$(node -e '
  const fs = require("node:fs");
  const m = JSON.parse(fs.readFileSync(".videoflow/sources.json", "utf8"));
  const it = m.items.find((x) => x.sourcePath === "assets/video/neuro_clip.mp4");
  console.log(it ? it.target : "assets/video/neuro_clip.mp4");
')"

ffmpeg -y -v error \
  -f lavfi -i "color=c=0xd98c4a:s=1920x1080:d=${HALF_DUR}:r=24" \
  -f lavfi -i "sine=frequency=587:duration=${HALF_DUR}" \
  -i "$K3_CLIP" \
  -filter_complex "[2:v]scale=1920:1080,fps=24,trim=0:${HALF_DUR},setpts=PTS-STARTPTS[v2];[2:a]atrim=0:${HALF_DUR},asetpts=PTS-STARTPTS[a2];[0:v][1:a][v2][a2]concat=n=2:v=1:a=1[v][a]" \
  -map "[v]" -map "[a]" \
  -c:v libx264 -preset ultrafast -pix_fmt yuv420p -c:a aac \
  renders/output.mp4

ACTUAL_DUR="$(ffprobe -v error -show_entries format=duration -of default=noprint_wrappers=1:nokey=1 renders/output.mp4)"
MIN_DUR=5
MAX_DUR=7
if [[ "$DURATION" -eq 60 ]]; then
  MIN_DUR=57
  MAX_DUR=63
fi
node -e '
  const d = Number(process.argv[1]);
  const lo = Number(process.argv[2]);
  const hi = Number(process.argv[3]);
  if (!(d >= lo && d <= hi)) {
    console.error(`Duration ${d} out of range [${lo}, ${hi}]`);
    process.exit(1);
  }
' "$ACTUAL_DUR" "$MIN_DUR" "$MAX_DUR"

# Proxy video must be ignored by git
ffmpeg -y -v error -i renders/output.mp4 -vf scale=1280:720 -c:v libx264 -preset ultrafast -c:a aac renders/proxy-k4.mp4
git check-ignore -q renders/proxy-k4.mp4

write_placeholders "V3" "$DURATION"
K3_MANIFEST_BLOB="$(git rev-parse "${K3}:.videoflow/sources.json")"
K4_JSON="$("$CLI" "$CLI_ENTRY" save --repo . --paths artifacts renders/output.mp4 checkpoint_edit.json checkpoint_compose.json --expect-head "$K3" --expect-ref refs/heads/main -m "feat: V3 hybrid cut (V1 neuroplasticity + V2 narration/warm visuals)" --json)"
K4="$(node -e 'console.log(JSON.parse(process.argv[1]).sha)' "$K4_JSON")"
K4_MANIFEST_BLOB="$(git rev-parse "${K4}:.videoflow/sources.json")"
if [[ "$K3_MANIFEST_BLOB" != "$K4_MANIFEST_BLOB" ]]; then
  echo "ERROR: K4 did not preserve K3 sources.json blob" >&2
  exit 1
fi
"$CLI" "$CLI_ENTRY" release --repo . --sha "$K4" --tag V3 -m "V3 release" --json >/dev/null

# S5: releases graph check
REL_JSON="$("$CLI" "$CLI_ENTRY" releases --repo . --json)"
node -e '
  const g = JSON.parse(process.argv[1]);
  if (!Array.isArray(g.diagnostics) || g.diagnostics.length !== 0) {
    console.error("Expected empty diagnostics, got:", g.diagnostics);
    process.exit(1);
  }
  const tagById = new Map((g.nodes || []).map((n) => [n.id, n.tag]));
  const hasEdge = (edges, from, to) => (edges || []).some((e) => tagById.get(e.from) === from && tagById.get(e.to) === to);
  if (!hasEdge(g.ancestryEdges, "V1", "V2") || !hasEdge(g.ancestryEdges, "V2", "V3")) {
    console.error("Missing ancestry edges:", g.ancestryEdges);
    process.exit(1);
  }
  if (!hasEdge(g.reuseEdges, "V1", "V3")) {
    console.error("Missing V1->V3 reuse edge:", g.reuseEdges);
    process.exit(1);
  }
' "$REL_JSON"

MERMAID_ERR="$(mktemp "${TMPDIR:-/tmp}/vf-v0519-mmd-XXXXXX.err")"
MERMAID_OUT="$("$CLI" "$CLI_ENTRY" releases --repo . --mermaid 2>"$MERMAID_ERR")"
if [[ -s "$MERMAID_ERR" ]]; then
  echo "ERROR: releases --mermaid wrote to stderr:" >&2
  cat "$MERMAID_ERR" >&2
  rm -f "$MERMAID_ERR"
  exit 1
fi
rm -f "$MERMAID_ERR"
if ! printf '%s' "$MERMAID_OUT" | grep -q -- '-.->'; then
  echo "ERROR: releases --mermaid missing dashed reuse edge" >&2
  exit 1
fi

node -e '
  console.log(JSON.stringify({
    ok: true,
    repo: process.argv[1],
    K1: process.argv[2],
    K2: process.argv[3],
    K3: process.argv[4],
    K4: process.argv[5],
    renamedTarget: process.argv[6],
    durationSec: Number(Number(process.argv[7]).toFixed(2)),
  }));
' "$REPO" "$K1" "$K2" "$K3" "$K4" "$RENAMED_TARGET" "$ACTUAL_DUR"
