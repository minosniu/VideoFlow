#!/usr/bin/env bash
# Read-only V5 acceptance: rebuild a new root from Git/LFS only and list the sample.
# Does not create a release, start production, or read the original worktree after parking.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
WORKDIR="$(cd "$ROOT/.." && pwd)"
GIT_LFS_DIR="${GIT_LFS_DIR:-$WORKDIR/p0-0/tools/git-lfs-3.8.1}"
VF_BIN="${VF_BIN:-$ROOT/dist/cli.js}"

usage() {
  echo "Usage: scripts/acceptance/v5-readonly.sh <repo> <releaseId> <empty-new-root>" >&2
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
NEWROOT="$3"

if [[ ! -d "$REPO/.git" ]]; then
  echo "ACCEPTANCE_FAIL: $REPO is not a Git repository" >&2
  exit 2
fi
if [[ ! "$RELEASE" =~ ^V[1-9][0-9]*$ ]]; then
  echo "ACCEPTANCE_FAIL: release ID must match ^V[1-9][0-9]*$" >&2
  exit 2
fi
if [[ -e "$NEWROOT" && -n "$(ls -A "$NEWROOT" 2>/dev/null || true)" ]]; then
  echo "ACCEPTANCE_FAIL: new root is not empty: $NEWROOT" >&2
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

fail() {
  echo "ACCEPTANCE_FAIL: $*" >&2
  exit 1
}

PARKED=""
PARENT="$(dirname "$REPO")"
PROJECT_ID="$(basename "$REPO")"
restore_parked() {
  if [[ -n "$PARKED" && -d "$PARKED" && ! -e "$REPO" ]]; then
    mv "$PARKED" "$REPO"
  fi
}
trap restore_parked EXIT

if [[ "$(basename "$PARENT")" == "projects" ]]; then
  PARKED="$PARENT/${PROJECT_ID}.parked"
  if [[ -e "$PARKED" ]]; then
    fail "parked path already exists: $PARKED"
  fi
  mv "$REPO" "$PARKED"
  SOURCE="$PARKED"
else
  SOURCE="$REPO"
fi

HOME_DIR="$(mktemp -d "${TMPDIR:-/tmp}/vf-v5-home.XXXXXX")"
export VIDEOFLOW_HOME="$HOME_DIR"
SCRATCH="$(mktemp -d "${TMPDIR:-/tmp}/vf-v5-scratch.XXXXXX")"
BARE="$SCRATCH/mirror.git"

git clone --mirror "$SOURCE" "$BARE" >/dev/null 2>"$SCRATCH/clone-mirror.log"
if [[ -d "$SOURCE/.git/lfs" ]]; then
  mkdir -p "$BARE/lfs"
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
  ' "$SOURCE/.git/lfs" "$BARE/lfs"
fi

if [[ -e "$NEWROOT" ]]; then
  rmdir "$NEWROOT" 2>/dev/null || true
fi
git clone "$BARE" "$NEWROOT" >/dev/null 2>"$SCRATCH/clone-root.log"
if [[ -d "$BARE/lfs" ]]; then
  mkdir -p "$NEWROOT/.git/lfs"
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
  ' "$BARE/lfs" "$NEWROOT/.git/lfs"
fi
git -C "$NEWROOT" lfs install --local >/dev/null
git -C "$NEWROOT" lfs pull >/dev/null
git -C "$NEWROOT" lfs checkout >/dev/null

vf() {
  node "$VF_BIN" "$@"
}

VERIFY_JSON="$SCRATCH/release-verify.json"
if ! vf release verify --repo "$NEWROOT" --release "$RELEASE" --json >"$VERIFY_JSON"; then
  fail "release verify failed for $RELEASE in the new root"
fi
SNAPSHOT="$(node -e 'const j=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")); if(!j.snapshotSha) process.exit(1); process.stdout.write(j.snapshotSha)' "$VERIFY_JSON")" \
  || fail "release verify JSON missing snapshotSha"
FINAL_REL="$(node -e 'const j=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")); const p=j.body&&j.body.finalPath; if(!p) process.exit(1); process.stdout.write(p)' "$VERIFY_JSON")" \
  || fail "release verify JSON missing finalPath"

git -C "$NEWROOT" checkout --detach "$SNAPSHOT" >/dev/null 2>"$SCRATCH/checkout.log"
git -C "$NEWROOT" lfs pull >/dev/null
git -C "$NEWROOT" lfs checkout >/dev/null

RESTORE_DEST="$SCRATCH/restore"
if ! vf restore-check --repo "$NEWROOT" --at "$SNAPSHOT" --dest "$RESTORE_DEST" --json >"$SCRATCH/restore.json"; then
  fail "restore-check failed in the new root"
fi

REPORT="$SCRATCH/v5-report.json"
node -e '
const fs=require("fs");
const path=require("path");
const {spawnSync}=require("child_process");
const root=process.argv[1];
const restore=process.argv[2];
const releaseId=process.argv[3];
const snapshot=process.argv[4];
const finalRel=process.argv[5];
function readJson(rel, base=root){
  return JSON.parse(fs.readFileSync(path.join(base, rel),"utf8"));
}
function exists(rel, base=root){
  return fs.existsSync(path.join(base, rel));
}
function durationOf(abs){
  const result=spawnSync("ffprobe",["-v","error","-show_entries","format=duration","-of","csv=p=0",abs],{encoding:"utf8"});
  if(result.status!==0) return null;
  const value=Number(String(result.stdout).trim());
  return Number.isFinite(value)?value:null;
}
function git(args){
  const result=spawnSync("git",["-C",root,...args],{encoding:"utf8"});
  if(result.status!==0) process.exit(1);
  return result.stdout;
}
const scenePlan=readJson("artifacts/scene_plan.json");
const manifest=readJson("artifacts/asset_manifest.json");
const edit=readJson("artifacts/edit_decisions.json");
const script=readJson("artifacts/script.json");
const decisions=readJson("decision_log.json");
const scenes=scenePlan.scenes||[];
if(scenes.length!==3) process.exit(1);
const assets=manifest.assets||[];
const shots=scenes.map((scene, index)=>{
  const visual=assets.find((asset)=>asset.scene_id===scene.id && ["image","video","animation","diagram"].includes(asset.type));
  const narration=assets.find((asset)=>asset.scene_id===scene.id && asset.type==="narration");
  if(!visual || !narration) process.exit(1);
  if(!exists(visual.path) || !exists(narration.path)) process.exit(1);
  const window=Number(scene.end_seconds)-Number(scene.start_seconds);
  return {
    index:index+1,
    sceneId:scene.id,
    scriptSectionId:scene.script_section_id,
    windowSeconds:window,
    startSeconds:Number(scene.start_seconds),
    endSeconds:Number(scene.end_seconds),
    visual:{id:visual.id, path:visual.path, type:visual.type},
    narration:{
      id:narration.id,
      path:narration.path,
      durationSeconds:durationOf(path.join(root, narration.path)),
    },
  };
});
const music=assets.find((asset)=>asset.type==="music");
const subtitle=assets.find((asset)=>asset.type==="subtitle");
if(!music || !exists(music.path)) process.exit(1);
if(!subtitle || !exists(subtitle.path)) process.exit(1);
const subtitleText=fs.readFileSync(path.join(root, subtitle.path),"utf8");
if(!/[\u4e00-\u9fff]/.test(subtitleText)) process.exit(1);
const identityNames=git(["ls-tree","-r","--name-only",snapshot,"--","videoflow/identity"]).trim().split("\n").filter(Boolean);
if(identityNames.length===0) process.exit(1);
const identity=JSON.parse(git(["show",`${snapshot}:${identityNames[identityNames.length-1]}`]));
const mappings=identity.mappings||[];
if(mappings.length!==3) process.exit(1);
const checkpoints=["script","scene_plan","assets","edit","compose","publish"].map((stage)=>{
  const rel=`checkpoint_${stage}.json`;
  if(!exists(rel) || !exists(rel, restore)) process.exit(1);
  const body=readJson(rel);
  if(body.status!=="completed") process.exit(1);
  const artifacts=body.artifacts||{};
  for (const value of Object.values(artifacts)) {
    const ref=typeof value==="string"?value:(value && value.path);
    if(ref && !exists(ref) && !exists(ref, restore)) process.exit(1);
  }
  return {stage, path:rel, status:body.status, humanApproved:body.human_approved===true};
});
const decision=(decisions.decisions||[]).find((item)=>item.category==="approval_policy");
if(!decision || !decision.decision_id) process.exit(1);
if(!exists("decision_log.json", restore)) process.exit(1);
const expected=[9,9.5,11.5];
for (const [index, shot] of shots.entries()) {
  if(Math.abs(shot.windowSeconds-expected[index])>0.05) process.exit(1);
  if(shot.narration.durationSeconds===null || Math.abs(shot.narration.durationSeconds-expected[index])>0.25) process.exit(1);
}
if(Math.abs(shots[2].endSeconds-30)>0.05) process.exit(1);
const finalDuration=durationOf(path.join(restore, finalRel));
if(finalDuration===null || Math.abs(finalDuration-30)>0.35) process.exit(1);
const evidence=shots.map((shot)=>({
  logicalSceneId:(mappings.find((item)=>item.sceneId===shot.sceneId)||{}).logicalSceneId,
  visualPath:shot.visual.path,
  narrationPath:shot.narration.path,
  scriptPointer:`artifacts/script.json#/sections/${shot.index-1}`,
}));
if(evidence.some((item)=>!item.logicalSceneId)) process.exit(1);
const out={
  ok:true,
  releaseId,
  snapshotSha:snapshot,
  newRoot:root,
  parkedOriginal:process.argv[7]==="1",
  shots,
  music:{id:music.id, path:music.path, durationSeconds:durationOf(path.join(root, music.path))},
  subtitles:{id:subtitle.id, path:subtitle.path, chinese:true},
  logicalIdentities:mappings.map((item)=>({
    logicalSceneId:item.logicalSceneId,
    sceneId:item.sceneId,
    sectionId:item.sectionId,
  })),
  native:{
    scriptTitle:script.title,
    sceneCount:scenes.length,
    editSubtitleSource:(edit.subtitles||{}).source||null,
    decisionId:decision.decision_id,
  },
  checkpoints,
  evidence,
  final:{path:finalRel, durationSeconds:finalDuration},
};
fs.writeFileSync(process.argv[6], JSON.stringify(out,null,2)+"\n");
process.stdout.write(JSON.stringify(out,null,2)+"\n");
' "$NEWROOT" "$RESTORE_DEST" "$RELEASE" "$SNAPSHOT" "$FINAL_REL" "$REPORT" "$([[ -n "$PARKED" ]] && echo 1 || echo 0)" \
  || fail "V5 read-only listing or checkpoint checks failed"

# Confirm the original worktree was not required after the Git/LFS rebuild.
if [[ -n "$PARKED" && -e "$REPO" ]]; then
  fail "original project was visible during V5 listing"
fi
