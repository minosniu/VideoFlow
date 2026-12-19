#!/usr/bin/env bash
# Read-only v0.4.2 acceptance checks. Does not create a release or start production.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
WORKDIR="$(cd "$ROOT/.." && pwd)"
GIT_LFS_DIR="${GIT_LFS_DIR:-$WORKDIR/p0-0/tools/git-lfs-3.8.1}"
VF_BIN="${VF_BIN:-$ROOT/dist/cli.js}"

usage() {
  echo "Usage: scripts/acceptance/v042-verify.sh <repo> <releaseId> <empty-dir>" >&2
  exit 2
}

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

HOME_DIR="${VIDEOFLOW_HOME:-$(mktemp -d "${TMPDIR:-/tmp}/vf-accept-home.XXXXXX")}"
export VIDEOFLOW_HOME="$HOME_DIR"
WORKDIR_JSON="$(mktemp -d "${TMPDIR:-/tmp}/vf-accept-json.XXXXXX")"

vf() {
  node "$VF_BIN" "$@"
}

fail() {
  echo "ACCEPTANCE_FAIL: $*" >&2
  exit 1
}

VERIFY_JSON="$WORKDIR_JSON/release-verify.json"
if ! vf release verify --repo "$REPO" --release "$RELEASE" --json >"$VERIFY_JSON"; then
  fail "release verify failed for $RELEASE"
fi
SNAPSHOT="$(node -e 'const j=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")); if(!j.snapshotSha) process.exit(1); process.stdout.write(j.snapshotSha)' "$VERIFY_JSON")" \
  || fail "release verify JSON missing snapshotSha"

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

TRACE_JSON="$WORKDIR_JSON/trace.json"
if ! vf trace --repo "$REPO" --at "$RELEASE" --path assets/audio/voice_02.wav --json >"$TRACE_JSON"; then
  fail "scene-2 narration trace failed"
fi
node -e '
const j=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));
const items=j.items||[];
const paths=new Set(items.map((item)=>item.path));
const pointers=(j.relations||[]).map((item)=>item.evidencePointer);
if (![...paths].some((p)=>p==="assets/audio/voice_02.wav")) process.exit(1);
if (![...paths].some((p)=>p==="artifacts/script.json")) process.exit(1);
if (![...paths].some((p)=>p==="renders/output.mp4")) process.exit(1);
if (![...paths].some((p)=>p==="exports/run-01/video/output.mp4")) process.exit(1);
if (!items.some((item)=>item.path==="assets/audio/voice_02.wav" && item.logicalSceneId==="logical-sec_02")) process.exit(1);
if (!pointers.includes("/audio/narration/segments/1/asset_id")) process.exit(1);
' "$TRACE_JSON" || fail "scene-2 narration chain is incomplete"

REVERSE_JSON="$WORKDIR_JSON/reverse.json"
if ! vf assets --repo "$REPO" --at "$RELEASE" --stage edit --relation used --json >"$REVERSE_JSON"; then
  fail "reverse edit query failed"
fi
node -e '
const j=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));
if (!(j.items||[]).some((item)=>item.path==="assets/audio/voice_02.wav" && item.logicalSceneId==="logical-sec_02")) process.exit(1);
if (!(j.relations||[]).some((item)=>item.evidencePointer==="/audio/narration/segments/1/asset_id")) process.exit(1);
' "$REVERSE_JSON" || fail "reverse query did not find scene-2 narration"

FINAL="$DEST/renders/output.mp4"
if [[ ! -f "$FINAL" ]]; then
  fail "restored final is missing: renders/output.mp4"
fi
PROBE="$(ffprobe -v error -show_entries stream=codec_type -of csv=p=0 "$FINAL" || true)"
echo "$PROBE" | grep -qx video || fail "ffprobe found no video stream"
echo "$PROBE" | grep -qx audio || fail "ffprobe found no audio stream"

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

REPORT_JSON="$WORKDIR_JSON/report.json"
node -e '
const fs=require("fs");
const verify=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));
const coverage=JSON.parse(fs.readFileSync(process.argv[2],"utf8"));
const shaList=JSON.parse(fs.readFileSync(process.argv[3],"utf8"));
const simulation=process.env.VF_ACCEPTANCE_SIMULATION === "1";
const out={
  ok:true,
  releaseId:verify.releaseId,
  snapshotSha:verify.snapshotSha,
  coverageRatio:coverage.ratio,
  scene2Path:"assets/audio/voice_02.wav",
  scene2Pointer:"/audio/narration/segments/1/asset_id",
  restoredFinal:"renders/output.mp4",
  ffprobe:{video:true,audio:true},
  shaList,
  simulation,
  countsTowardR18:false
};
fs.writeFileSync(process.argv[4], JSON.stringify(out,null,2)+"\n");
process.stdout.write(JSON.stringify(out,null,2)+"\n");
' "$VERIFY_JSON" "$COVERAGE_JSON" "$SHA_JSON" "$REPORT_JSON"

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
