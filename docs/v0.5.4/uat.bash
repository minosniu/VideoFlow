# Source in Bash on the Multica runtime. This file never sends comments or grants approval.
set -euo pipefail
umask 077
export PATH="/Users/minosniu/.nvm/versions/node/v26.15.0/bin:/opt/homebrew/bin:$PATH"
export VF_ROOT=/Users/minosniu/Code/VideoFlow
export VF_BIN="$VF_ROOT/dist/cli.js"
export OPENMONTAGE_DIR=/Users/minosniu/Code/OpenMontage
export OPENMONTAGE_PYTHON="$OPENMONTAGE_DIR/.venv/bin/python"
export OPENMONTAGE_PROJECTS_DIR="$VF_ROOT/projects"
export MULTICA_CLI_PATH=/Applications/Multica.app/Contents/Resources/app.asar.unpacked/resources/bin/multica
export VF_MANAGED_MODE=1
: "${ISSUE_REF:?Set ISSUE_REF to the new issue identifier}"
: "${VF_AUTHORIZED_AUTHORS:?Set the creator member ID in the runtime}"
[[ "$ISSUE_REF" =~ ^[A-Za-z0-9]+-[0-9]+$ && "$VF_AUTHORIZED_AUTHORS" != *,* ]]
export VF_AUTHORIZED_AUTHORS ISSUE_REF
export U="/Users/minosniu/.videoflow/uat/$ISSUE_REF"
export VIDEOFLOW_HOME="$U/state"
export P="om-$(echo "$ISSUE_REF" | tr '[:upper:]' '[:lower:]')"
export R="$OPENMONTAGE_PROJECTS_DIR/$P"
export F="$U/fixture/sky-ideal-050"
export TASK=remix-01 ATT=remix-01
export W="$VIDEOFLOW_HOME/workspaces/$P/$ATT/$P"
export FINAL=exports/local/output.mp4
[[ -z "${VF_APPROVAL_MODE:-}" && -z "${VF_TEST_FAULT:-}" ]]
vf() { timeout 300 node "$VF_BIN" "$@" --json; }
uat_comments() {
  timeout 15 "$MULTICA_CLI_PATH" issue comment list "$ISSUE_REF" --full --compact --output json
}
uat_approval_id() {
  uat_comments | jq -er --arg author "$VF_AUTHORIZED_AUTHORS" --arg code "$1" '
    [.[] | select(.author_type=="member" and .author_id==$author and
      .deleted_at==null and (.revision // 1)==1 and .content==("批准 "+$code))]
    | if length==1 then .[0].id else error("expected one unedited approval") end'
}
# One existing stage at a time. Input is a reviewed list of relative paths, one per line.
uat_archive() {
  local repo=$1 attempt=$2 change=$3 stage=$4 run=$5 list paths
  list="$U/$run.paths"
  test -s "$list"
  paths=$(paste -sd, "$list")
  vf archive --repo "$repo" --project "$P" --attempt "$attempt" --change "$change" \
    --stage "$stage" --task "$run" --archive-task "archive-$run" --run "$run" \
    --issue "$ISSUE_REF" --base "$(git -C "$repo" rev-parse HEAD)" --paths "$paths" \
    | tee "$U/$run.archive.json" | jq -e '{ok,snapshotSha,reused,stageRecordPath}'
  test "$(jq -er .snapshotSha "$U/$run.archive.json")" = "$(git -C "$repo" rev-parse HEAD)"
}
# Use only for local, zero-cost commands, with one new output per operation.
# Arguments: repo, run ID, op ID, provider, output relative path, input paths JSON, command and argv.
uat_local() (
  local repo=$1 run=$2 op=$3 provider=$4 out=$5 inputs=$6
  shift 6
  cd "$repo"
  [[ "$out" != /* && "$out" != *..* && ! -L "$out" ]]
  local file="$U/$run-$op" rc=0 state=succeeded digest=''
  test ! -e "$repo/videoflow/receipts/$run/$op.json"
  jq -n --arg p "$P" --arg r "$run" --arg o "$op" --arg pr "$provider" \
    --arg tool "${1##*/}" --argjson inputs "$inputs" \
    '{format:1,projectId:$p,runId:$r,opId:$o,provider:$pr,tool:$tool,status:"started",
      cost:{status:"known",amountMillionths:0,currency:"USD"},inputs:$inputs,outputs:[]}' > "$file.begin.json"
  vf receipt begin --repo "$repo" --project "$P" --file "$file.begin.json"
  timeout 180 "$@" || rc=$?
  if [[ "$rc" == 0 && -s "$out" ]]; then
    digest=$(shasum -a 256 "$out" | awk '{print $1}')
  else
    state=failed
    if [[ "$rc" == 124 ]]; then state=timeout; fi
    if [[ "$rc" == 0 ]]; then rc=1; fi
  fi
  jq --arg s "$state" --arg path "$out" --arg sha "$digest" \
    '.status=$s | if $s=="succeeded" then .outputs=[{path:$path,contentId:("sha256:"+$sha)}] else . end' \
    "$file.begin.json" > "$file.end.json"
  vf receipt end --repo "$repo" --project "$P" --file "$file.end.json"
  exit "$rc"
)
# Preview stage files. The caller reviews the list before invoking uat_archive.
uat_list() (
  local repo=$1 run=$2
  cd "$repo"
  git diff --cached --quiet
  git -c core.quotePath=false ls-files -m -o --exclude-standard |
    LC_ALL=C sort -u > "$U/$run.paths"
  while IFS= read -r rel; do
    [[ -f "$rel" && ! -L "$rel" && "$rel" != *,* ]] || exit 1
    case "$rel" in
      artifacts/*.json|assets/*|edit/*|renders/*|exports/*|checkpoint_*.json|decision_log.json|project.json|history/*|events.jsonl|videoflow/changes/*.json|videoflow/authorizations/*.json|videoflow/receipts/"$run"/*.json) ;;
      *) echo "Unexpected file: $rel" >&2; exit 1 ;;
    esac
  done < "$U/$run.paths"
  head -50 "$U/$run.paths"
)
uat_verify_media() (
  local repo=$1 sha=$2 label=$3 dest
  dest=$(mktemp -d "$U/$label.XXXXXX")
  vf assets --repo "$repo" --at "$sha" --coverage > "$dest.coverage.json"
  jq -e '.ratio==1 and (.denominator|length)>0 and .missing==[]' "$dest.coverage.json"
  vf restore-check --repo "$repo" --at "$sha" --dest "$dest" > "$dest.restore.json"
  jq -e '.ok and all(.items[]; .availability=="present")' "$dest.restore.json"
  shasum -a 256 "$dest/$FINAL"
  ffprobe -v error -show_entries format=duration:stream=codec_type,width,height -of json "$dest/$FINAL"
  timeout 90 ffmpeg -nostdin -v error -xerror -i "$dest/$FINAL" -f null -
  printf '%s\n' "$dest" > "$U/$label.dest"
)
