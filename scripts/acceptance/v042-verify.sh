#!/usr/bin/env bash
# Read-only v0.4.2 acceptance checks. Does not create a release or start production.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
WORKDIR="$(cd "$ROOT/.." && pwd)"
GIT_LFS_DIR="${GIT_LFS_DIR:-$WORKDIR/p0-0/tools/git-lfs-3.8.1}"
VF_BIN="${VF_BIN:-$ROOT/dist/cli.js}"

usage() {
  echo "Usage: scripts/acceptance/v042-verify.sh [--scene-order <N>] <repo> <releaseId> <empty-dir>" >&2
  exit 2
}

SCENE_ORDER=2
while [[ $# -gt 0 ]]; do
  case "$1" in
    --scene-order)
      if [[ $# -lt 2 || ! "$2" =~ ^[1-9][0-9]*$ ]]; then
        usage
      fi
      SCENE_ORDER="$2"
      shift 2
      ;;
    --)
      shift
      break
      ;;
    -*)
      usage
      ;;
    *)
      break
      ;;
  esac
done

if [[ $# -ne 3 ]]; then
  usage
fi

if [[ ! -d "$1" ]]; then
  echo "ACCEPTANCE_FAIL: repo is missing: $1" >&2
  exit 2
fi
REPO="$(cd "$1" && pwd)"
RELEASE="$2"
DEST="$3"

if [[ ! -d "$REPO/.git" ]]; then
  echo "ACCEPTANCE_FAIL: $REPO is not a Git repository" >&2
  exit 2
fi
if [[ ! "$RELEASE" =~ ^V[1-9][0-9]*$ ]]; then
  echo "ACCEPTANCE_FAIL: release ID must match ^V[1-9][0-9]*$" >&2
  exit 2
fi
if [[ -e "$DEST" && -n "$(ls -A "$DEST" 2>/dev/null || true)" ]]; then
  echo "ACCEPTANCE_FAIL: restore destination is not empty: $DEST" >&2
  exit 2
fi
if [[ ! -f "$VF_BIN" ]]; then
  echo "ACCEPTANCE_FAIL: built CLI is missing: $VF_BIN" >&2
  exit 2
fi
if [[ -x "$GIT_LFS_DIR/git-lfs" ]]; then
  export PATH="$GIT_LFS_DIR:$PATH"
fi
if ! command -v git-lfs >/dev/null 2>&1; then
  echo "ACCEPTANCE_FAIL: git-lfs is required" >&2
  exit 2
fi
if ! command -v ffprobe >/dev/null 2>&1; then
  echo "ACCEPTANCE_FAIL: ffprobe is required" >&2
  exit 2
fi
if ! command -v ffmpeg >/dev/null 2>&1; then
  echo "ACCEPTANCE_FAIL: ffmpeg is required" >&2
  exit 2
fi

HOME_DIR="${VIDEOFLOW_HOME:-$(mktemp -d "${TMPDIR:-/tmp}/vf-accept-home.XXXXXX")}"
export VIDEOFLOW_HOME="$HOME_DIR"
WORKDIR_JSON="$(mktemp -d "${TMPDIR:-/tmp}/vf-accept-json.XXXXXX")"
FRAME_DIR="$WORKDIR_JSON/frames"
mkdir -p "$FRAME_DIR"

vf() {
  node "$VF_BIN" "$@"
}

fail() {
  echo "ACCEPTANCE_FAIL: $*" >&2
  exit 1
}

sha256_file() {
  node -e 'const {createHash}=require("crypto"); const fs=require("fs"); process.stdout.write(createHash("sha256").update(fs.readFileSync(process.argv[1])).digest("hex"))' "$1"
}

VERIFY_JSON="$WORKDIR_JSON/release-verify.json"
if ! vf release verify --repo "$REPO" --release "$RELEASE" --json >"$VERIFY_JSON"; then
  fail "release verify failed for $RELEASE"
fi
SNAPSHOT="$(node -e 'const j=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")); if(!j.snapshotSha) process.exit(1); process.stdout.write(j.snapshotSha)' "$VERIFY_JSON")" \
  || fail "release verify JSON missing snapshotSha"
FINAL_REL="$(node -e 'const j=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")); const p=j.body&&j.body.finalPath; if(!p) process.exit(1); process.stdout.write(p)' "$VERIFY_JSON")" \
  || fail "release verify JSON missing finalPath"

RESTORE_JSON="$WORKDIR_JSON/restore.json"
if ! vf restore-check --repo "$REPO" --at "$SNAPSHOT" --dest "$DEST" --json >"$RESTORE_JSON"; then
  fail "restore-check failed"
fi
node -e '
const j=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));
if (Array.isArray(j.missing) && j.missing.length) process.exit(1);
' "$RESTORE_JSON" || fail "restore-check reported missing media"

COVERAGE_JSON="$WORKDIR_JSON/coverage.json"
if ! vf assets --repo "$REPO" --at "$RELEASE" --coverage --json >"$COVERAGE_JSON"; then
  fail "coverage is incomplete"
fi
node -e '
const j=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));
if (j.ratio !== 1) process.exit(1);
' "$COVERAGE_JSON" || fail "coverage ratio is not 1"

ASSETS_JSON="$WORKDIR_JSON/assets.json"
if ! vf assets --repo "$REPO" --at "$RELEASE" --json >"$ASSETS_JSON"; then
  fail "asset listing failed"
fi
SCENE2_LOGICAL_ID="$(node -e '
const { execFileSync } = require("child_process");
const repo = process.argv[1];
const snapshot = process.argv[2];
const order = Number(process.argv[3]);
const list = execFileSync("git", ["-C", repo, "ls-tree", "-r", "--name-only", snapshot, "videoflow/identity"], { encoding: "utf8" })
  .trim().split("\n").filter((p) => p.endsWith(".json"));
for (const file of list) {
  const raw = execFileSync("git", ["-C", repo, "show", `${snapshot}:${file}`], { encoding: "utf8" });
  const doc = JSON.parse(raw);
  const rows = doc.mappings || doc.scenes || [];
  const match = rows.find((s) => Number(s.order) === order) || rows[order - 1];
  if (match && match.logicalSceneId) {
    process.stdout.write(match.logicalSceneId);
    process.exit(0);
  }
}
process.exit(1);
' "$REPO" "$SNAPSHOT" "$SCENE_ORDER")" || fail "could not resolve logicalSceneId for scene order $SCENE_ORDER from identity records"

SCENE2_PATH="$(node -e '
const j=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));
const logicalId=process.argv[2];
const item=(j.items||[]).find((row)=>row.logicalSceneId===logicalId && (row.role==="narration" || row.kind==="narration") && row.path);
if(!item) process.exit(1);
process.stdout.write(item.path);
' "$ASSETS_JSON" "$SCENE2_LOGICAL_ID")" || fail "could not resolve scene-$SCENE_ORDER narration from $SCENE2_LOGICAL_ID"

TRACE_JSON="$WORKDIR_JSON/trace.json"
if ! vf trace --repo "$REPO" --at "$RELEASE" --path "$SCENE2_PATH" --json >"$TRACE_JSON"; then
  fail "scene-$SCENE_ORDER narration trace failed"
fi
node -e '
const j=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));
const scene2=process.argv[2];
const finalRel=process.argv[3];
const logicalId=process.argv[4];
const items=j.items||[];
const paths=new Set(items.map((item)=>item.path));
const pointers=(j.relations||[]).map((item)=>item.evidencePointer);
if (![...paths].some((p)=>p===scene2)) process.exit(1);
if (![...paths].some((p)=>p==="artifacts/script.json")) process.exit(1);
if (![...paths].some((p)=>p===finalRel)) process.exit(1);
if (![...paths].some((p)=>p==="exports/run-01/video/output.mp4")) process.exit(1);
if (!items.some((item)=>item.path===scene2 && item.logicalSceneId===logicalId)) process.exit(1);
if (!pointers.includes("/audio/narration/segments/1/asset_id")) process.exit(1);
' "$TRACE_JSON" "$SCENE2_PATH" "$FINAL_REL" "$SCENE2_LOGICAL_ID" || fail "scene-$SCENE_ORDER narration chain is incomplete"

REVERSE_JSON="$WORKDIR_JSON/reverse.json"
if ! vf assets --repo "$REPO" --at "$RELEASE" --stage edit --relation used --json >"$REVERSE_JSON"; then
  fail "reverse edit query failed"
fi
node -e '
const j=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));
const scene2=process.argv[2];
const logicalId=process.argv[3];
if (!(j.items||[]).some((item)=>item.path===scene2 && item.logicalSceneId===logicalId)) process.exit(1);
if (!(j.relations||[]).some((item)=>item.evidencePointer==="/audio/narration/segments/1/asset_id")) process.exit(1);
' "$REVERSE_JSON" "$SCENE2_PATH" "$SCENE2_LOGICAL_ID" || fail "reverse query did not find scene-$SCENE_ORDER narration"

FINAL="$DEST/$FINAL_REL"
if [[ ! -f "$FINAL" ]]; then
  fail "restored final is missing: $FINAL_REL"
fi
if head -c 64 "$FINAL" | grep -q 'version https://git-lfs.github.com/spec/v1'; then
  fail "restored final is an LFS pointer, not media: $FINAL_REL"
fi
PROBE="$(ffprobe -v error -show_entries stream=codec_type -of csv=p=0 "$FINAL" || true)"
echo "$PROBE" | grep -qx video || fail "ffprobe found no video stream"
echo "$PROBE" | grep -qx audio || fail "ffprobe found no audio stream"

DECODE_LOG="$WORKDIR_JSON/decode.log"
if ! ffmpeg -v error -xerror -i "$FINAL" -f null - >"$DECODE_LOG" 2>&1; then
  fail "full decode failed for $FINAL_REL"
fi
if [[ -s "$DECODE_LOG" ]]; then
  fail "full decode produced error output for $FINAL_REL"
fi

SCENE_PLAN="$DEST/artifacts/scene_plan.json"
EDIT_JSON="$DEST/artifacts/edit_decisions.json"
MANIFEST="$DEST/artifacts/asset_manifest.json"
[[ -f "$SCENE_PLAN" ]] || fail "restored scene_plan.json is missing"
[[ -f "$EDIT_JSON" ]] || fail "restored edit_decisions.json is missing"
[[ -f "$MANIFEST" ]] || fail "restored asset_manifest.json is missing"

MEDIA_JSON="$WORKDIR_JSON/media-check.json"
node -e '
const fs=require("fs");
const {spawnSync}=require("child_process");
const dest=process.argv[1];
const finalPath=process.argv[2];
const frameDir=process.argv[3];
const scenePlan=JSON.parse(fs.readFileSync(process.argv[4],"utf8"));
const edit=JSON.parse(fs.readFileSync(process.argv[5],"utf8"));
const manifest=JSON.parse(fs.readFileSync(process.argv[6],"utf8"));
function durationOf(file){
  const result=spawnSync("ffprobe",["-v","error","-show_entries","format=duration","-of","csv=p=0",file],{encoding:"utf8"});
  if(result.status!==0) process.exit(1);
  const value=Number(String(result.stdout).trim());
  if(!Number.isFinite(value)) process.exit(1);
  return value;
}
function near(a,b,eps=0.25){ return Math.abs(a-b)<=eps; }
const scenes=scenePlan.scenes||[];
if(scenes.length!==3) process.exit(1);
const windows=scenes.map((scene)=>({
  id:scene.id,
  start:Number(scene.start_seconds),
  end:Number(scene.end_seconds),
  duration:Number(scene.end_seconds)-Number(scene.start_seconds),
}));
if(!near(windows[0].duration,9,0.05) || !near(windows[1].duration,9.5,0.05) || !near(windows[2].duration,11.5,0.05)) process.exit(1);
if(!near(windows[2].end,30,0.05)) process.exit(1);
const finalDuration=durationOf(finalPath);
if(!near(finalDuration,30,0.35)) process.exit(1);
const frames=[];
for (const [index, window] of windows.entries()) {
  const mid=(window.start+window.end)/2;
  const out=`${frameDir}/shot-${index+1}.png`;
  const extracted=spawnSync("ffmpeg",["-y","-ss",String(mid),"-i",finalPath,"-frames:v","1",out],{encoding:"utf8"});
  if(extracted.status!==0 || !fs.existsSync(out) || fs.statSync(out).size<32) process.exit(1);
  frames.push({shot:index+1, midpoint:mid, path:out});
}
const audioOut=`${frameDir}/final-audio.wav`;
const extractedAudio=spawnSync("ffmpeg",["-y","-i",finalPath,"-vn",audioOut],{encoding:"utf8"});
if(extractedAudio.status!==0 || !fs.existsSync(audioOut)) process.exit(1);
const volume=spawnSync("ffmpeg",["-i",audioOut,"-af","volumedetect","-f","null","-"],{encoding:"utf8"});
const volumeText=`${volume.stdout||""}${volume.stderr||""}`;
const maxMatch=volumeText.match(/max_volume:\s*(-?[0-9.]+)\s*dB/);
if(!maxMatch) process.exit(1);
const maxVolume=Number(maxMatch[1]);
if(!(maxVolume > -50)) process.exit(1);
const assets=manifest.assets||[];
const narration=assets.filter((asset)=>asset.type==="narration");
if(narration.length!==3) process.exit(1);
const expected=[9,9.5,11.5];
const narrationDurations=[];
for (const [index, asset] of narration.entries()) {
  const abs=`${dest}/${asset.path}`;
  if(!fs.existsSync(abs)) process.exit(1);
  const measured=durationOf(abs);
  if(!near(measured, expected[index])) process.exit(1);
  narrationDurations.push({path:asset.path, duration:measured, window:expected[index]});
}
const segments=(((edit.audio||{}).narration)||{}).segments||[];
if(segments.length!==3) process.exit(1);
const cuts=edit.cuts||[];
const raw=JSON.stringify(edit);
if(/atempo/i.test(raw)) process.exit(1);
for (const segment of segments) {
  if(segment.speed!==undefined && Number(segment.speed)!==1) process.exit(1);
  if(segment.atempo!==undefined && Number(segment.atempo)!==1) process.exit(1);
}
for (const cut of cuts) {
  if(cut.speed!==undefined && Number(cut.speed)!==1) process.exit(1);
  const source=assets.find((asset)=>asset.id===cut.source);
  if(!source) continue;
  if(source.type!=="narration") continue;
  const measured=durationOf(`${dest}/${source.path}`);
  if(Number(cut.in_seconds||0)>0.05) process.exit(1);
  if(!near(Number(cut.out_seconds), measured)) process.exit(1);
}
for (const [index, segment] of segments.entries()) {
  const window=expected[index];
  const span=Number(segment.end_seconds)-Number(segment.start_seconds);
  if(!near(span, window, 0.05)) process.exit(1);
}
fs.writeFileSync(process.argv[7], JSON.stringify({
  finalDuration,
  windows,
  frames: frames.map((frame)=>({shot:frame.shot, midpoint:frame.midpoint})),
  maxVolumeDb: maxVolume,
  narrationDurations,
},null,2)+"\n");
' "$DEST" "$FINAL" "$FRAME_DIR" "$SCENE_PLAN" "$EDIT_JSON" "$MANIFEST" "$MEDIA_JSON" \
  || fail "duration, frame, audio, or narration checks failed"

SHA_JSON="$WORKDIR_JSON/sha-list.json"
node -e '
const {spawnSync}=require("child_process");
const fs=require("fs");
const repo=process.argv[1];
const snapshot=process.argv[2];
const releaseId=process.argv[3];
function git(args){
  const result=spawnSync("git",["-C",repo,...args],{encoding:"utf8"});
  if(result.status!==0){
    process.stderr.write(result.stderr||"git failed\n");
    process.exit(1);
  }
  return result.stdout;
}
const names=git(["ls-tree","-r","--name-only",snapshot,"--","videoflow/stages"]).trim().split("\n").filter(Boolean).sort();
const stages=names.map((rel)=>{
  const body=JSON.parse(git(["show",`${snapshot}:${rel}`]));
  const introduced=git(["log","--diff-filter=A","--format=%H","-1",snapshot,"--",rel]).trim();
  if(!/^[0-9a-f]{40}$/.test(introduced)) process.exit(1);
  return {path:rel,stage:body.stage,runId:body.runId,baseSha:body.baseSha,snapshotSha:introduced};
});
const out={
  releaseId,
  snapshotSha:snapshot,
  stages,
};
fs.writeFileSync(process.argv[4], JSON.stringify(out,null,2)+"\n");
' "$REPO" "$SNAPSHOT" "$RELEASE" "$SHA_JSON" || fail "could not collect snapshot SHA list"

restore_stage() {
  local stage="$1"
  local sha
  sha="$(node -e '
const j=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));
const stage=process.argv[2];
const row=(j.stages||[]).find((item)=>item.stage===stage);
if(!row) process.exit(1);
process.stdout.write(row.snapshotSha);
' "$SHA_JSON" "$stage")" || fail "missing $stage snapshot"
  local stage_dest
  stage_dest="$(mktemp -d "${TMPDIR:-/tmp}/vf-accept-${stage}.XXXXXX")"
  rmdir "$stage_dest"
  if ! vf restore-check --repo "$REPO" --at "$sha" --dest "$stage_dest" --json >"$WORKDIR_JSON/restore-${stage}.json"; then
    fail "independent restore failed for $stage"
  fi
  printf '%s' "$stage_dest"
}

SCRIPT_DEST="$(restore_stage script)"
ASSETS_DEST="$(restore_stage assets)"
FINAL_DEST="$(restore_stage compose)"
[[ -f "$SCRIPT_DEST/artifacts/script.json" ]] || fail "script snapshot restore missing artifacts/script.json"
[[ -f "$ASSETS_DEST/$SCENE2_PATH" ]] || fail "assets snapshot restore missing scene-2 narration"
[[ -f "$FINAL_DEST/$FINAL_REL" ]] || fail "final-stage snapshot restore missing $FINAL_REL"
FINAL_SHA="$(sha256_file "$FINAL")"
STAGE_FINAL_SHA="$(sha256_file "$FINAL_DEST/$FINAL_REL")"
[[ "$FINAL_SHA" == "$STAGE_FINAL_SHA" ]] || fail "final file sha256 is not byte-equal across restores"

NEG_ROOT="$(mktemp -d "${TMPDIR:-/tmp}/vf-accept-lfs-neg.XXXXXX")"
NEG_REPO="$NEG_ROOT/repo"
git clone --no-local "$REPO" "$NEG_REPO" >/dev/null 2>"$WORKDIR_JSON/lfs-clone.log"
if [[ -d "$REPO/.git/lfs" ]]; then
  mkdir -p "$NEG_REPO/.git/lfs"
  node -e '
    const fs = require("fs");
    const path = require("path");
    const [src, dst] = process.argv.slice(1);
    function copyMissing(from, to) {
      fs.mkdirSync(to, { recursive: true });
      for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
        const s = path.join(from, entry.name);
        const d = path.join(to, entry.name);
        if (entry.isDirectory()) copyMissing(s, d);
        else if (!fs.existsSync(d)) fs.copyFileSync(s, d);
      }
    }
    copyMissing(src, dst);
  ' "$REPO/.git/lfs" "$NEG_REPO/.git/lfs"
fi
git -C "$NEG_REPO" lfs install --local >/dev/null
OID="$(node -e '
const {spawnSync}=require("child_process");
const repo=process.argv[1];
const rel=process.argv[2];
const shown=spawnSync("git",["-C",repo,"show",`${process.argv[3]}:${rel}`],{encoding:"utf8"});
if(shown.status!==0) process.exit(1);
const match=String(shown.stdout).match(/oid sha256:([0-9a-f]{64})/);
if(!match) process.exit(1);
process.stdout.write(match[1]);
' "$NEG_REPO" "$FINAL_REL" "$SNAPSHOT")" || fail "could not read LFS pointer for missing-object test"
OBJ="$(find "$NEG_REPO/.git/lfs/objects" -type f -name "$OID" | head -n 1)"
[[ -n "$OBJ" && -f "$OBJ" ]] || fail "throwaway clone is missing the LFS object before the negative test"
rm -f "$OBJ"
NEG_DEST="$NEG_ROOT/restore"
if vf restore-check --repo "$NEG_REPO" --at "$SNAPSHOT" --dest "$NEG_DEST" --json >"$WORKDIR_JSON/lfs-missing.json" 2>"$WORKDIR_JSON/lfs-missing.err"; then
  fail "missing LFS object was not reported"
fi
if ! grep -q 'RESTORE_MISSING\|missing' "$WORKDIR_JSON/lfs-missing.err"; then
  fail "missing LFS object did not report missing media"
fi
if ! grep -qF "$FINAL_REL" "$WORKDIR_JSON/lfs-missing.err" \
  && ! grep -qF "$FINAL_REL" "$WORKDIR_JSON/lfs-missing.json" \
  && ! grep -qF "$OID" "$WORKDIR_JSON/lfs-missing.err"; then
  fail "missing LFS object did not identify the missing path or OID: $FINAL_REL ($OID)"
fi
if [[ -f "$NEG_DEST/$FINAL_REL" ]]; then
  if head -c 80 "$NEG_DEST/$FINAL_REL" | grep -q 'version https://git-lfs.github.com/spec/v1'; then
    : # pointer left in place is acceptable only if restore-check already failed
  fi
  if ffprobe -v error -show_entries stream=codec_type -of csv=p=0 "$NEG_DEST/$FINAL_REL" >/dev/null 2>&1; then
    fail "missing LFS object was treated as media"
  fi
fi

REPORT_JSON="$WORKDIR_JSON/report.json"
node -e '
const fs=require("fs");
const verify=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));
const coverage=JSON.parse(fs.readFileSync(process.argv[2],"utf8"));
const shaList=JSON.parse(fs.readFileSync(process.argv[3],"utf8"));
const media=JSON.parse(fs.readFileSync(process.argv[4],"utf8"));
const simulation=process.env.VF_ACCEPTANCE_SIMULATION === "1";
const realV1=verify.releaseId === "V1" && !simulation;
const out={
  ok:true,
  releaseId:verify.releaseId,
  snapshotSha:verify.snapshotSha,
  coverageRatio:coverage.ratio,
  scene2Path:process.argv[5],
  scene2Pointer:"/audio/narration/segments/1/asset_id",
  restoredFinal:process.argv[6],
  ffprobe:{video:true,audio:true},
  decode:{ok:true},
  durationSeconds:media.finalDuration,
  frames:media.frames,
  audio:{maxVolumeDb:media.maxVolumeDb, silent:false},
  narration:media.narrationDurations,
  stageRestores:{script:true,assets:true,final:true,finalSha256:process.argv[7]},
  lfsMissingObject:{reported:true, treatedAsMedia:false},
  shaList,
  simulation,
  countsTowardR18:realV1
};
fs.writeFileSync(process.argv[8], JSON.stringify(out,null,2)+"\n");
process.stdout.write(JSON.stringify(out,null,2)+"\n");
' "$VERIFY_JSON" "$COVERAGE_JSON" "$SHA_JSON" "$MEDIA_JSON" "$SCENE2_PATH" "$FINAL_REL" "$FINAL_SHA" "$REPORT_JSON"

if [[ -n "${VF_ACCEPTANCE_DIR:-}" ]]; then
  mkdir -p "$VF_ACCEPTANCE_DIR"
  cp "$SHA_JSON" "$VF_ACCEPTANCE_DIR/sha-list.json"
  cp "$REPORT_JSON" "$VF_ACCEPTANCE_DIR/verify-report.json"
  node -e '
const fs=require("fs");
const report=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));
const lines=[
  "# Redacted acceptance transcript",
  "",
  "This transcript records a read-only verification. It contains no provider credentials or paid-service receipts.",
  "",
  `- Release: ${report.releaseId}`,
  `- Snapshot: ${report.snapshotSha}`,
  `- Coverage ratio: ${report.coverageRatio}`,
  `- Scene-2 narration: ${report.scene2Path}`,
  `- Scene-2 pointer: ${report.scene2Pointer}`,
  `- Restored final: ${report.restoredFinal}`,
  `- ffprobe video/audio: ${report.ffprobe.video && report.ffprobe.audio}`,
  `- Simulation: ${report.simulation}`,
  `- Counts toward R18: ${report.countsTowardR18}`,
  "",
  "Stage snapshots:",
];
for (const stage of report.shaList.stages) {
  lines.push(`- ${stage.stage} ${stage.runId}: ${stage.snapshotSha}`);
}
lines.push("");
if (report.simulation) {
  lines.push("This run used a temporary local fixture. It is not Multica scheduling and it is not a real V1.");
} else {
  lines.push("Issue transcript body is omitted. Keep only redacted stage outcomes and snapshot SHAs.");
}
fs.writeFileSync(process.argv[2], lines.join("\n")+"\n");
' "$REPORT_JSON" "$VF_ACCEPTANCE_DIR/issue-transcript.md"
fi
