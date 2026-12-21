# 在 Multica 用一个智能体验收 VideoFlow 0.5.4

适用版本为 VideoFlow `131998e` 和 OpenMontage `f8caaff`。操作人只需在 Multica 创建和分配 Issue、查看证据、审片、发审批评论。下面标有 Bash 的命令都交给同一个本地智能体。人工也可在同一台 Mac 用 Bash 独立复核。验收目标为所有媒体仅在本机处理，新增媒体费用上限为 0 美元，禁止推送和外发。

**通过的含义**　先用仓库的 V1–V4 样例检查跨发布选择、网页和缺证据拦截。再从零做一个原生项目，留四个可恢复快照 S1–S4，从 S4 开新尝试，跨快照组合，经真人两次审批完成本地发布。S1–S4 是证据文件名，内容是完整提交 SHA。它们没有 V 标签。若需证明四个真实发布也能组合，执行第 16 步。只有演示或测试日志时不能签署真机验收。

**人工操作索引**　1 开单、给出制作授权并分派 → 4 看网页 → 6、8 看四次导出 → 9 发 Remix 需求 → 10 批 P → 12 看候选 → 13 批 C → 14、15 核对证据和回归。每次要求回复时，智能体应先给出可直接复制的原文。批准仅在本人满意时发出。机器没有拿到人审结论就保持等待。

**执行约定**　每一步都继承第 2 步环境。新会话重新载入相同变量和 [uat.bash](uat.bash)。每段按顺序执行。read 命令供交互式 Bash 使用，非交互式 Run 直接按本步已知的阶段、轮次设置同名变量，除明确预期的拒绝外，任意命令失败、超时、原生校验失败、证据不符都停下并报告。不要重置账本或编辑旧审批。大于 6 KB 的文件按标题和行范围读取，只回传必要字段。每步在原 Issue 留下步骤号、通过/阻塞、命令退出码、证据绝对路径和关键 SHA。不要粘贴密钥、完整环境或整份评论列表。

<a id="multica-setup"></a>

## 1　固定一个本机智能体和一个 Issue

**Given**　Mac 上有 `/Applications/Multica.app`，运行时以 `minosniu` 访问本机文件。打开 [Multica](https://multica.ai/) 或桌面应用，进入目标 Workspace。选一台在线的本地 Runtime，授予读取两个 checkout、构建 VideoFlow、写其 projects 和 `/Users/minosniu/.videoflow/uat`、运行 git-lfs/ffmpeg 及读取当前 Issue 评论的权限。不要使用临时远程容器。

**When**　在项目 Default 工作流新建一个未分配 Issue，复制[快速启动中的标题和描述](quickstart.md)。由创作者在该 Issue 单独发第一条顶层评论 `同意本次本地验收，按描述执行`。已按快速启动完成开单和评论的，直接沿用原 Issue 和授权评论。记下实际编号与链接。

在本人已登录桌面应用的终端执行以下命令。按提示输入新 Issue 的编号和 Workspace UUID，从返回的本人授权评论核对 `author_id`。若同一评论有多条，优先在 UI 对照评论 ID 核实。没有读取权限先恢复本人登录和 Workspace 选择。

```bash
M=/Applications/Multica.app/Contents/Resources/app.asar.unpacked/resources/bin/multica
timeout 15 "$M" --profile desktop-api.multica.ai workspace list --full-id
read -rp 'Workspace UUID > ' MULTICA_WORKSPACE_ID
read -rp 'Issue > ' ISSUE_REF
export MULTICA_WORKSPACE_ID ISSUE_REF
timeout 15 "$M" --profile desktop-api.multica.ai issue comment list "$ISSUE_REF" --full --compact --output json |
  jq '.[]|select(.author_type=="member" and .content=="同意本次本地验收，按描述执行")|{id,author_id,revision}'
```

在上面的 Bash 中继续执行以下命令，复制输出的三行到本次 Agent 的 Bash 会话启动配置。仅使用已核对的真人 ID。不要把桌面个人身份凭据交给智能体。

```bash
read -rp '本人 author_id > ' VF_AUTHORIZED_AUTHORS
export VF_AUTHORIZED_AUTHORS
printf 'export MULTICA_WORKSPACE_ID=%q\nexport ISSUE_REF=%q\nexport VF_AUTHORIZED_AUTHORS=%q\n' \
  "$MULTICA_WORKSPACE_ID" "$ISSUE_REF" "$VF_AUTHORIZED_AUTHORS"
```

由操作者在该智能体的运行环境中设置 `MULTICA_WORKSPACE_ID`、`ISSUE_REF`、`VF_AUTHORIZED_AUTHORS`，分别为上述 UUID、新编号和核对过的单个 author_id。智能体使用自身的 Multica 运行凭据。无需复制桌面 token。若运行时不支持自定义变量，把三个非密钥值写入仅该验收使用的启动配置，并在每次启动 Bash 前导出。然后在 Issue 的 Assignee 选该 Agent，Confirm assignment。参见 [Multica 分派操作](https://multica.ai/docs/assigning-issues)。

**Then**　Issue 中出现该 Agent 的实际 Run，执行机器正确。只有一个智能体身份，可有多次 Run。后续的 engineering、production 是 vf 的任务状态。真人作者白名单由操作者确定，不取评论列表里随便一位成员。只有本地 shell 输出、没有 Multica Run，计为未调度。

## 2　预检和隔离账本

**Given**　第 1 步三个值已注入。打开 Bash。以下命令使用当前 Mac 的固定路径，和 Multica 临时任务目录无关。

**When**　第一次运行执行整段。后续新 Bash 先执行首行，恢复变量和函数。`uat.bash` 给 vf 设置 300 秒超时，给评论读取设置 15 秒超时。禁止用 `VF_APPROVAL_MODE=direct`，直接模式从隔离配置文件读取。

```bash
source /Users/minosniu/Code/VideoFlow/docs/v0.5.4/uat.bash
cd "$VF_ROOT"
printf '%s\n' "$VF_ROOT" "$OPENMONTAGE_DIR" "$OPENMONTAGE_PROJECTS_DIR" "$VIDEOFLOW_HOME" "$P" "$R" "$W" "$U"
git rev-parse HEAD
git -C "$OPENMONTAGE_DIR" rev-parse HEAD
node -v
git lfs version
command -v ffmpeg ffprobe jq timeout
test -x "$OPENMONTAGE_PYTHON"
test -x "$MULTICA_CLI_PATH"
test ! -e "$R" && test ! -e "$U" || { echo '已有验收记录，先查进度'; exit 1; }
mkdir -p "$OPENMONTAGE_PROJECTS_DIR" "$VIDEOFLOW_HOME"
printf '%s\n' '{"approval":{"mode":"direct"}}' > "$VIDEOFLOW_HOME/config.json"
uat_comments | jq -er --arg a "$VF_AUTHORIZED_AUTHORS" '
  [.[] | select(.author_type=="member" and .author_id==$a and .deleted_at==null and
  .content=="同意本次本地验收，按描述执行")] | if length==1 then .[0].id else error("授权不唯一") end' > "$U/request.id"
if [ ! -x node_modules/.bin/tsc ]; then timeout 180 npm ci; fi
timeout 120 npm run build
timeout 10 node "$VF_BIN" --version
vf preflight | tee "$U/preflight.json"
jq -e '.ok and .pipelineName=="animated-explainer" and (.omRevision|startswith("f8caaff"))' "$U/preflight.json"
```

**Then**　Node ≥ 22.13、vf 0.5.4、原生 Python 和 schema 可用，预检显示正确目录、Git LFS、ffmpeg、ffprobe 和 manifestDigest。$R 在 `/Users/minosniu/Code/VideoFlow/projects/` 下，账本在 `/Users/minosniu/.videoflow/uat/实际编号/state`。必须能用与 vf 相同的 CLI 无额外参数读到本人评论。若只有桌面 profile 能读，请先修好 Agent 的 Multica 身份；`MULTICA_CLI_PATH` 必须指向可执行文件，不能含命令参数。

## 3　只读核验跨发布样例和预期拦截

**Given**　`$F=$U/fixture/sky-ideal-050` 尚不存在，`$VF_ROOT/scripts/acceptance/make-remix-ideal.mjs` 为仓库样例生成器。样例是色块和正弦音，独立于真实项目。

**When**　运行以下命令。先按常规发布读取，再做覆盖率反例。

```bash
test ! -e "$F"
timeout 180 node "$VF_ROOT/scripts/acceptance/make-remix-ideal.mjs" "$U/fixture" > "$U/fixture.json"
vf releases --repo "$F" --project sky-ideal-050 | jq '.items|map({releaseId,snapshotSha})'
for v in V1 V2 V3 V4; do
  vf release verify --repo "$F" --release "$v" | jq -e '.ok'
done
vf switch --repo "$F" --project sky-ideal-050 --at V2 | jq -e '.mode=="readonly"'
vf restore-check --repo "$F" --at "$(git -C "$F" rev-parse 'V2^{commit}')" --dest "$U/check-v2" > "$U/check-v2.json"
ffprobe -v error -show_entries stream=codec_type,width,height -of json "$U/check-v2/assets/B2.mp4"
if vf assets --repo "$F" --at V4 --coverage > "$U/gap.json" 2>"$U/gap.err"; then exit 1; fi
grep -o COVERAGE_INCOMPLETE "$U/gap.err"
jq -e '.ratio==0 and (.missing|length)>0' "$U/gap.json"
```

**Then**　四个标签各自验证通过，V2 只读工作树可查看，恢复的 B2 可解码。V4 缺完整阶段事件，必须报告 COVERAGE_INCOMPLETE。此处的 0% 是预期拒绝。不得把这套样例当成已通过素材管理的真实发布库，也不要在它的只读状态下继续写。

## 4　验收网页、历史媒体和跨发布计划

**Given**　`$F` 有四个样例发布。浏览器和服务在同一台 Mac。端口 41754 空闲。

**When**　用独立 Bash 加载第 2 步首行后在前台运行第一条命令。若运行时任务结束会杀进程，让服务在本机终端保活。第二个 Bash 同样载入环境后运行其余命令。

```bash
timeout 900 node "$VF_BIN" serve --repo "$F" --project sky-ideal-050 --port 41754
```

```bash
curl -fsS --max-time 10 http://127.0.0.1:41754/api/health | jq .
curl -fsS --max-time 10 -D "$U/range.headers" -r 0-1023 -o "$U/range.bin" \
  'http://127.0.0.1:41754/api/media?at=V2&path=assets%2FB2.mp4'
grep -Ei '^HTTP/|^Content-Range' "$U/range.headers"
wc -c "$U/range.bin"
cmp "$U/range.bin" <(head -c 1024 "$U/check-v2/assets/B2.mp4")
cat > "$U/fixture-intent.json" <<'JSON'
{
  "format":1,"projectId":"sky-ideal-050","baseRef":"V4",
  "selections":[
    {"kind":"shotClip","target":"scene-01","sourceRef":"V4","sourceSelector":{"ordinal":1}},
    {"kind":"shotClip","target":"scene-02","sourceRef":"V2","sourceSelector":{"ordinal":2}},
    {"kind":"shotClip","target":"scene-03","sourceRef":"V3","sourceSelector":{"ordinal":3}},
    {"kind":"fullNarration","target":"narration","sourceRef":"V1"},
    {"kind":"music","target":"music","sourceRef":"V4"}
  ],
  "resolutions":{"AV_OVERRUN:scene-03":"extend_still","SUBTITLES":"reuse_source_subtitles","TEXT_CHANGE":"keep_source_text"}
}
JSON
vf remix plan --repo "$F" --file "$U/fixture-intent.json" > "$U/fixture-plan.json"
jq '{planId,blockers,decisions,sources:[.selections[]|{target,sourceRef,sourcePath,inherited}]}' "$U/fixture-plan.json"
```

打开 [本地 VideoFlow](http://127.0.0.1:41754/) → Snapshot Tree → Remix Grid。Base Release、Shot 1、Shot 2、Shot 3、Narration、Music 依次选 **V4、V4、V2、V3、V1、V4**，点 Refresh Plan。检查历史预览，再选择 `extend_still`、`reuse_source_subtitles`、`keep_source_text`，必要时重刷计划。暂不点击 Confirm Remix 或 Execute Remix。记录网页后 Ctrl+C 停服务。

**Then**　health 为本项目，Range 响应 206，1024 字节和恢复对象一致。页面能读四个发布，有来源、预览、决策选项。未解决的多选决策须挡住确认。CLI 计划 blockers 为空，镜头实际为 A1、B2、C3，旁白取 V1 三段，音乐取 M4。第三镜 AV_OVERRUN 为 1.5 秒，选择延帧后预期总时长 31.5 秒。只看文件名不能证明来源。网页标题可能仍写 v0.5.1，用第 2 步构建结果判版。网页按钮没有替代下文的 Multica 评论核验。

## 5　初始化真实项目，验证授权与预算

**Given**　`$R` 尚未创建，`$U/request.id` 记录了真人授权。仅使用 `$OPENMONTAGE_DIR/pipeline_defs/animated-explainer.yaml` 和原生 `$OPENMONTAGE_DIR/schemas/`。不复制 schema。

**When**　智能体执行。`project init` 已经创建 auth-001 和 initial-production。按第 1 步真实授权更新当前项目的授权，保留所有八个阶段，不创建第二份冲突的授权文件。

```bash
vf project init --repo "$R" --project "$P" --issue "$ISSUE_REF" | tee "$U/init.json"
a=videoflow/authorizations/auth-001.json
jq --arg who "$VF_AUTHORIZED_AUTHORS" --arg issue "$ISSUE_REF" '
  .authorizedBy=$who | .issueRef=$issue | .providers=["local-ffmpeg","local-say"] |
  .budgetUsd=0 | .localRelease=true | .externalPublish=false | .scope|=unique' \
  "$R/$a" > "$U/auth.json"
cp "$U/auth.json" "$R/$a"
vf contract check --repo "$R"
git -C "$R" status --short --branch
git -C "$R" lfs env | grep LocalMediaDir
jq -n --arg p "$P" '{format:1,projectId:$p,runId:"negative",opId:"forbidden",
 provider:"unlisted",tool:"noop",status:"started",inputs:[],outputs:[],
 cost:{status:"known",amountMillionths:0,currency:"USD"}}' > "$U/deny.json"
if vf receipt begin --repo "$R" --project "$P" --file "$U/deny.json" > "$U/deny.log" 2>&1; then exit 1; fi
head -c 500 "$U/deny.log"
grep -q PROVIDER_UNAUTHORIZED "$U/deny.log"
test ! -e "$R/videoflow/receipts/negative/forbidden.json"
```

**Then**　分支为 `attempt/first-cut`，Git/LFS 属于内层项目。授权记录和 Issue 一致。未在白名单内的零价 provider 也应被拒绝，日志明确指向 provider 授权且没有写入回执。缺凭据、JSON 语法错误等其他失败不算通过。

## 6　逐阶段生产首版并归档 S1

**Given**　`$R` 在 first-cut 分支，`$U/auth.json` 已核对。让该智能体分段读取 `$OPENMONTAGE_DIR/AGENTS.md`、`AGENT_GUIDE.md`、原生流水线清单和 `$VF_ROOT/integrations/multica/production.md`。Issue 同时授权它执行制作与归档。工具函数 `uat_local` 只适用于本地零价单输出命令。

**When**　按表格从上到下，每行单独完成并验证、归档后才进入下一行。给智能体以下生产指令。

> 在原生 animated-explainer 项目内制作原创三镜动画，依次为种子、发芽、长叶，每镜 10 秒，24 fps，旁白逐镜分轨，音乐单独保存，字幕与旁白对齐。三镜 ID 为 scene-01/02/03，script_section_id 分别为 sec-01/02/03。每镜只有一条主视频和一段旁白。使用独立可识别的画面、可听人声和本地制作的配乐。不能用纯色测试片替代。用原生 lib.checkpoint.write_checkpoint 写检查点，项目根参数指向项目的父目录，project_id 为目录名。需要人审时以 Issue 授权和原生规则为准，遇到未授权的决定停止。结果与临时文件分开，工作文件放在 $U。每阶段给我看摘要和快照 SHA。

| stage | 必查文件和操作 | 通过依据 |
|---|---|---|
| research | artifacts/research_brief.json | 明确三镜主题、受众、时长 |
| proposal | artifacts/proposal_packet.json、根目录 decision_log.json | 记录真实 approval_policy 选择 preauth、理由和选项，方案获准，预算 0 |
| script | artifacts/script.json | 三个 section 唯一，旁白可在各自镜内说完 |
| scene_plan | artifacts/scene_plan.json | 三个时间段无缝衔接，关联三个不同剧本段落 |
| assets | artifacts/asset_manifest.json、assets/ | 视频用 assets/a1.mp4、b1.mp4、c1.mp4，旁白用 n1-1.wav 至 n1-3.wav，配乐 m1.wav。清单含 id、type、scene_id、source_tool 和相对路径 |
| edit | artifacts/edit_decisions.json、edit/mix.wav、edit/subtitles.srt | cuts.source 用真实路径，三段 narration.segments 由 asset_id 关联，起点 0/10/20 秒，music.asset_id 指向独立音乐，metadata.mix_path 指向混音 |
| compose | artifacts/render_report.json、artifacts/final_review.json、renders/output.mp4 | 报告 outputs 包含实际渲染文件，完成审看，有声有画 |
| publish | artifacts/publish_log.json、exports/local/output.mp4 | entries[0].export_path 为目录 exports/local，状态 exported，仅本地导出。保留 awaiting_human，不打标签 |

每轮使用 s1、s2、s3、s4、s5 的递增 runId 前缀。当前版本在相同路径存在多条产出记录时按阶段记录的读取顺序找最近产出，乱序命名可能让覆盖率核对到旧文件。

每个媒体调用前后执行 `vf receipt begin/end`。本手册提供的 `uat_local` 在实际命令外包这两步，记录成功、失败或超时及实际输出 SHA-256。runId 固定为小写轮次加阶段，如 `s1-assets`，opId 在该 run 内唯一，素材尽量等于清单 id。以下是**实际可用**的导出操作，在 publish 执行一次。其他调用由同一智能体依据各阶段真实输入填写，不得事后伪造回执。

```bash
mkdir -p "$R/exports/local"
uat_local "$R" s1-publish export local-ffmpeg "$FINAL" \
  '[{"path":"renders/output.mp4"}]' ffmpeg -nostdin -v error -y \
  -i renders/output.mp4 -map 0 -c copy "$FINAL"
jq '{status,provider,cost,outputs}' "$R/videoflow/receipts/s1-publish/export.json"
```

以下为**每行共用的归档命令**。填写当前 stage 名。核对路径清单只包含本阶段产物、检查点、决策、原生历史、授权或当前回执。原生项目如产生其他必要元数据，明确核对后再列入清单。清单不得混入其他阶段或秘密文件。`uat_archive` 内部直接调用 `vf archive`，详见相邻脚本。

```bash
read -rp 'stage > ' STAGE
RUN="s1-$STAGE"
uat_list "$R" "$RUN"
git -C "$R" status --short
jq '{stage,status,human_approved}' "$R/checkpoint_$STAGE.json"
timeout 30 "$OPENMONTAGE_PYTHON" - "$OPENMONTAGE_DIR" "$R" "$STAGE" <<'PY'
import json,sys,pathlib
sys.path.insert(0,sys.argv[1])
from lib.checkpoint import validate_checkpoint
from schemas.artifacts import validate_artifact
r=pathlib.Path(sys.argv[2])
stage=sys.argv[3]
ck=json.loads((r/f'checkpoint_{stage}.json').read_text())
assert ck['stage']==stage and ck['status']==('awaiting_human' if stage=='publish' else 'completed')
validate_checkpoint(ck)
for name in {'research':['research_brief'],'proposal':['proposal_packet','decision_log'],
 'script':['script'],'scene_plan':['scene_plan'],'assets':['asset_manifest'],
 'edit':['edit_decisions'],'compose':['render_report','final_review'],'publish':['publish_log']}[stage]:
    f=(r if name=='decision_log' else r/'artifacts')/(name+'.json')
    value=json.loads(f.read_text())
    validate_artifact(name,value)
    if name in ck['artifacts']: assert ck['artifacts'][name]==value, name
print(stage,'native OK')
PY
uat_archive "$R" first-cut initial-production "$STAGE" "$RUN"
vf status --repo "$R" --project "$P" --task "$RUN" --run "$RUN" > "$U/$RUN.status.json"
git -C "$R" show --stat -1 | sed -n '1,35p'
```

全部完成后执行。

```bash
git -C "$R" rev-parse HEAD > "$U/S1"
git -C "$R" log --format='%h %s' -10
git -C "$R" lfs ls-files
jq -s -e 'length==8 and (map(.stage)|unique|length)==8' "$R"/videoflow/stages/s1-*.json
jq -s -e 'length>0 and all(.[]; .status=="succeeded" and .cost.status=="known" and .cost.amountMillionths==0)' "$R"/videoflow/receipts/s1-*/*.json
uat_verify_media "$R" "$(cat "$U/S1")" S1
```

**Then**　每行满足表中标准且有独立快照、stage record、真实原生检查点。回执已提交，媒体在 LFS。S1 非空覆盖率为 1，missing 为空，空目录恢复后整片能解码。用 Finder 的“前往文件夹”打开 `$U/S1.dest` 记录的目录，播放 exports/local/output.mp4，检查三镜顺序、字幕和声音。这里仅保存制作快照。

## 7　核验素材列表、正反向关系与索引

**Given**　`$U/S1` 是完整 SHA。`$R/videoflow/identity/initial-production/s1-scene_plan.json` 已生成。

**When**　执行命令，并在独立 Bash 通过 `timeout 900 node "$VF_BIN" serve --repo "$R" --project "$P" --port 41754` 重新打开 [Snapshot Tree 和 Asset Relations](http://127.0.0.1:41754/)。先核对 [health](http://127.0.0.1:41754/api/health) 返回真实项目 ID。

```bash
S=$(cat "$U/S1")
vf snapshots --repo "$R" --project "$P" > "$U/tree.json"
jq '.snapshots[:10][]|{sha,parents,subject}' "$U/tree.json"
jq '.mappings' "$R/videoflow/identity/initial-production/s1-scene_plan.json"
for rel in produced imported used derived; do
  vf assets --repo "$R" --at "$S" --relation "$rel" > "$U/$rel.json"
  jq '.items[:4]|map({stage,path,contentId,logicalSceneId,availability})' "$U/$rel.json"
done
vf assets --repo "$R" --at "$S" --stage assets | jq '.items[:4]'
for file in assets/b1.mp4 edit/mix.wav "$FINAL"; do
  vf trace --repo "$R" --at "$S" --path "$file" > "$U/trace-$(basename "$file").json"
  jq '{items:.items[:4],relations:.relations[:4],issues}' "$U/trace-$(basename "$file").json"
done
vf index rebuild --repo "$R" --project "$P" > "$U/index.json"
vf assets --repo "$R" --at "$S" --relation used > "$U/reindexed.json"
diff -u <(jq -S '.items|sort_by(.path,.eventId)' "$U/used.json") <(jq -S '.items|sort_by(.path,.eventId)' "$U/reindexed.json")
```

**Then**　真实页面和 CLI 对得上。能从第二镜查到源文件、内容 ID 和引用，从导出物反查 compose、edit 及输入，混音能追到音轨。独立音乐不归到某一镜。相同快照重建索引前后结果一致。无导入事件时 imported 可以为空，但不能全部关系为空。记录三个逻辑镜头 ID。

## 8　连续修改三次，保留 S2、S3、S4

**Given**　`$R` 仍为 first-cut，S1 已恢复。每轮在同一 Issue 留下需求和差异。为复现跨版本选择，给每次新生成的源素材独立路径，保持 scene_id 和原有 script_section_id。旧素材留在历史快照，可保留原文件。

**When**　按下表每次只做一轮。每轮先执行第一段。智能体从 Issue 取轮次，可直接把 read 行换成 `N=2`、`N=3` 或 `N=4`。

| N | 本轮实际制作 | 须核对的复用 |
|---|---|---|
| 2 | 第二镜改成雨中发芽 b2.mp4 | 第一、三镜和音乐不变 |
| 3 | 第三镜改成逆光长叶 c3.mp4 | b2 和其他音轨不变 |
| 4 | 第二镜改成晴天 b4.mp4、第三镜改成俯拍 c4.mp4，换同文不同语速的三段 n4 及 m4.wav | 第一镜仍为 a1.mp4，所有单镜时长仍为 10 秒 |

```bash
read -rp '2 / 3 / 4 > ' N
case "$N" in 2|3|4) ;; *) exit 1 ;; esac
ROUND="s$N"
PREV=$(cat "$U/S$((N-1))")
test "$(git -C "$R" rev-parse HEAD)" = "$PREV"
jq -n --arg n "$N" '{edits:(
 if $n=="2" then [{scene:"logical-sec-02",role:"visual",kind:"reselect"}]
 elif $n=="3" then [{scene:"logical-sec-03",role:"visual",kind:"reselect"}]
 else ([{scene:"logical-sec-02",role:"visual",kind:"reselect"},{scene:"logical-sec-03",role:"visual",kind:"reselect"},
 {scene:"global",role:"music",kind:"replace-music"}]+(["01","02","03"]|map({scene:("logical-sec-"+.),role:"narration",kind:"revoice"}))) end)}' > "$U/$ROUND.request.json"
vf impact --repo "$R" --project "$P" --at "$PREV" --request "$U/$ROUND.request.json" > "$U/$ROUND.impact.json"
jq '{modify,rebuild,widenedReason}' "$U/$ROUND.impact.json" | cut -c 1-180 | sed -n '1,28p'
jq --arg n "$N" '{planSummary:("Issue local revision "+$n),authorizationId:"auth-001",
 todo:(.todo+[{stage:"publish",action:"rebuild",reason:"refresh local export"}])}' "$U/$ROUND.impact.json" > "$U/$ROUND.change.json"
vf change begin --repo "$R" --project "$P" --attempt first-cut --change "$ROUND" \
  --task "change-$ROUND" --plan-file "$U/$ROUND.change.json" > "$U/$ROUND.begin.json"
vf rework next --repo "$R" --change "$ROUND" | jq .next
```

审核 impact，尤其是范围扩大、音轨替换和预算。若预估有付费调用，先核实确实能全程使用授权的本地工具，无法满足则停止。按 next 逐阶段实际制作，沿用第 6 步要求，先生成本轮清单、回执与原生检查点。每次运行以下命令，直到 next 为空。`modify/rebuild` 必须真实归档，不得用 reverify 消单。仅 `reverify` 可使用有证据的 `vf rework reverify`。若原生 checkpoint 含 metadata.vf_change_id，必须为本轮 ID。

```bash
STAGE=$(vf rework next --repo "$R" --change "$ROUND" | jq -er '.next.stage')
RUN="$ROUND-$STAGE"
uat_list "$R" "$RUN"
uat_archive "$R" first-cut "$ROUND" "$STAGE" "$RUN"
vf rework next --repo "$R" --change "$ROUND" | jq .next
```

每轮末尾执行。

```bash
vf rework next --repo "$R" --change "$ROUND" | jq -e '.next==null'
git -C "$R" rev-parse HEAD > "$U/S$N"
NOW=$(cat "$U/S$N")
git -C "$R" merge-base --is-ancestor "$PREV" "$NOW"
vf diff --repo "$R" --project "$P" --from "$PREV" --to "$NOW" > "$U/$ROUND.diff.json"
jq '{items:.items[:6],issues}' "$U/$ROUND.diff.json"
git -C "$R" diff --name-status "$PREV" "$NOW" -- assets artifacts edit renders exports
uat_verify_media "$R" "$NOW" "S$N"
```

**Then**　四个不同的完整 SHA 构成连续历史，均能恢复并独立播放。差异与表格一致，未改动素材的 LFS OID 不变，当前引用指向正确的新素材。S4 即使留着 b2、c3 的文件，当前剪辑也必须使用 b4 和 c4。未解决待办、缺少收据、媒体损坏、旧检查点被冒用均不得继续。

## 9　从 S4 开独立尝试，生成绑定任务的 P 码

**Given**　`$R` 是真实项目，`$U/S1` 到 `$U/S4` 均已验过。`$W` 是新 worktree，`$TASK=$ATT=remix-01`。请创作者在同一 Issue 新发以下评论，智能体按第 1 步方法确认作者。若未自动启动 Run，另发一条 @ 同一智能体的评论请它继续，不修改审批正文。

> 按 S4 时间线，第一镜和音乐用 S4，第二镜用 S2，第三镜用 S3。整段旁白和字幕回到 S1，重新混音，不做任何新生成。请先给方案，等我批准。

**When**　以真实需求评论 ID 初始化状态。计划只读，重复两次检查确定性。`$U/fixture-intent.json` 只提供选择结构，实际所有引用替换成真实项目 SHA。

```bash
REQ=$(uat_comments | jq -er --arg a "$VF_AUTHORIZED_AUTHORS" '
 [.[]|select(.author_type=="member" and .author_id==$a and .deleted_at==null and
 (.content|startswith("按 S4 时间线")))]|if length==1 then .[0].id else error("核对需求评论") end')
BASE=$(cat "$U/S4")
vf attempt start --repo "$R" --project "$P" --from "$BASE" --attempt "$ATT" --task "$TASK" \
  --issue "$ISSUE_REF" > "$U/attempt.json"
test "$(jq -er .attempt.worktreePath "$U/attempt.json")" = "$W"
test "$(git -C "$W" rev-parse HEAD)" = "$BASE"
test "$(git -C "$W" branch --show-current)" = "attempt/$ATT"
vf remix task-init --repo "$W" --project "$P" --issue "$ISSUE_REF" --task "$TASK" \
  --request "$REQ" --to engineering --stage plan --at "$BASE" --attempt "$ATT" > "$U/task.json"
jq --arg p "$P" --arg a "$(cat "$U/S1")" --arg b "$(cat "$U/S2")" \
   --arg c "$(cat "$U/S3")" --arg d "$BASE" '
   .projectId=$p | .baseRef=$d | .selections[0].sourceRef=$d | .selections[1].sourceRef=$b |
   .selections[2].sourceRef=$c | .selections[3].sourceRef=$a | .selections[4].sourceRef=$d' \
   "$U/fixture-intent.json" > "$U/intent.json"
vf remix plan --repo "$W" --file "$U/intent.json" > "$U/plan.json"
vf remix plan --repo "$W" --file "$U/intent.json" > "$U/replan.json"
diff <(jq '[.planId,.planDigest]' "$U/plan.json") <(jq '[.planId,.planDigest]' "$U/replan.json")
jq '{planId,planDigest,blockers,decisions,rebuildScope,
 sources:[.selections[]|{target,sourceSha,sourcePath,mediaOid,inherited,narrationSegments}]}' "$U/plan.json"
jq -e '.blockers==[] and (.selections|length)==5 and all(.decisions[];(.choices|length)<2 or .chosen!=null)' "$U/plan.json"
test "$(git -C "$W" rev-parse HEAD)" = "$BASE"
test -z "$(git -C "$W" status --porcelain)"
test ! -e "$U/p.json"
vf remix code-alloc --repo "$W" --project "$P" --issue "$ISSUE_REF" --prefix P \
  --task "$TASK" --plan-file "$U/plan.json" > "$U/p.json"
test "$(jq -r .digest "$U/p.json")" = "$(jq -r .planDigest "$U/plan.json")"
jq -r '"批准 "+.code' "$U/p.json"
```

**Then**　Issue 收到五项来源、三个旁白分段、预计媒体费用 $0、计划摘要、实际 P 码和待重做阶段。b2 来自 S2、c3 来自 S3，不能仅按同名文件推断。确认无未决项。此时不允许 apply、渲染或发布。`code-alloc` 必须同时传任务和计划，单独取号不能证明绑定。重复会话直接读 p.json，不能重复取号。

## 10　第一次真人审批，确认并应用计划

**Given**　`$U/p.json` 与 `$U/plan.json` 绑定。`$W` HEAD 仍为 S4。智能体已停止等待。

**When**　创作者检查五项来源，在原 Issue **新发一条仅含上一步输出**的评论，例如 `批准 P1`。不编辑旧评论，不追加说明。智能体重新载入第 2 步首行，核验真实评论并执行。

```bash
PC=$(jq -er .code "$U/p.json")
PID_COMMENT=$(uat_approval_id "$PC")
vf remix confirm --repo "$W" --plan-file "$U/plan.json" --issue "$ISSUE_REF" \
  --task "$TASK" --candidate "$PC" --approver "$VF_AUTHORIZED_AUTHORS" \
  --approval-comment "$PID_COMMENT" > "$U/confirmed.json"
test "$(jq -er .planDigest "$U/confirmed.json")" = "$(jq -er .planDigest "$U/plan.json")"
vf remix apply --repo "$W" --plan-file "$U/plan.json" --attempt "$ATT" \
  --request apply-01 > "$U/applied.json"
jq '{attemptId,changeId,snapshotSha,patchedFiles,protectedRefs,reworkTodo,sourceLfsRetention}' "$U/applied.json"
vf remix apply --repo "$W" --plan-file "$U/plan.json" --attempt "$ATT" \
  --request apply-01 | jq -e '.deduplicated==true'
test "$(git -C "$W" rev-parse HEAD)" = "$(jq -er .snapshotSha "$U/applied.json")"
test "$(git -C "$R" rev-parse HEAD)" = "$(cat "$U/S4")"
git -C "$W" for-each-ref --format='%(objectname) %(refname)' refs/videoflow/sources/
jq '{cuts:[.cuts[].source],narration:.audio.narration.segments,music:.audio.music}' "$W/artifacts/edit_decisions.json"
vf rework next --repo "$W" --change "$(jq -er .changeId "$U/applied.json")" | jq .next
```

**Then**　只有授权 member 的该条评论能通过。apply 生成新 SHA，旧工作树不变。选中的镜头和音轨对应计划，三个独立旁白对象受保护，起点 0/10/20。重放同一请求不会重复提交。首个待办应为 edit。若发生 OP_INTERRUPTED，先确认没有活动写入者，再执行 `vf recover --repo "$W" --project "$P" --reason interrupted-apply`，核对文件和 refs 后只重试原请求。其他错误不得盲目执行 recover。

## 11　同一智能体切换为制作状态，重做 edit 和 compose

**Given**　`$U/applied.json` 记录实际 changeId。保持 vf 的 `$VIDEOFLOW_HOME` 不变。原生 Python 的项目父路径切到 `dirname "$W"`，不能把 Remix 写回 `$R`。

**When**　首次执行第一个命令块。跨会话恢复用 status 核对状态，已到 seq 1 时不要再 handoff。

```bash
vf remix handoff --repo "$W" --project "$P" --task "$TASK" --from engineering \
  --to production --stage edit --seq 0 --at "$(git -C "$W" rev-parse HEAD)" > "$U/handoff-1.json"
vf remix status --repo "$W" --project "$P" --issue "$ISSUE_REF" --task "$TASK" |
  jq -e '.owner=="production" and .handoffSeq==1'
```

让智能体按第 6 步的原生校验、回执和路径规则依次执行 **edit → compose**。核对 apply 后的 manifest、cuts、分段、字幕和目标路径。本轮 runId 依次用 s5-edit、s5-compose、s5-publish。用输入 stem 本地重混，留 `edit/mix.wav`；在 edit_decisions.metadata.mix_path 记录它。按实际切点渲染 `renders/output.mp4`，更新报告与审核。每步完成后运行下面一段，再开始下一步。这里不调用任何文生图、视频生成或语音合成。即使原生 next 为空，也以本轮 rework next 为准。

```bash
CHANGE=$(jq -er .changeId "$U/applied.json")
STAGE=$(vf rework next --repo "$W" --change "$CHANGE" | jq -er .next.stage)
case "$STAGE" in edit|compose) ;; *) exit 1 ;; esac
RUN="s5-$STAGE"
uat_list "$W" "$RUN"
uat_archive "$W" "$ATT" "$CHANGE" "$STAGE" "$RUN"
vf rework next --repo "$W" --change "$CHANGE" | jq .next
```

**Then**　两次归档后 next 为 publish。`s5-edit` 和 `s5-compose` 回执有最终成功状态，混音和渲染可恢复，新增生成次数为 0。对照 S1 人声、S4 音乐、S2 雨景和 S3 逆光，避免只靠时长签收。这一真实工程是 30 秒，第 4 步的 31.5 秒只适用于样例。

## 12　生成本地候选，审批前验证不可发布

**Given**　`$W` 有已提交的混音和渲染，任务归 production，seq 为 1。`$U/plan.json` 与 `$U/applied.json` 保留不变。

**When**　先执行本地导出。由智能体更新 `artifacts/publish_log.json`，首项 export_path 为 `exports/local`。在 `$W` 按真实 publish_log 调用原生 write_checkpoint，指定 animated-explainer、awaiting_human、human_approved=False，metadata.vf_change_id 为本轮 changeId。核对所列文件与来源，再提交给 prepare。publish 仍待归档，禁止预先手工标成 completed。

```bash
mkdir -p "$W/exports/local"
uat_local "$W" s5-publish export local-ffmpeg "$FINAL" \
  '[{"path":"renders/output.mp4"}]' ffmpeg -nostdin -v error -y \
  -i renders/output.mp4 -map 0 -c copy "$FINAL"
```

```bash
jq -e '.status=="awaiting_human" and .human_approved!=true' "$W/checkpoint_publish.json"
uat_list "$W" s5-publish
grep -Fxq "$FINAL" "$U/s5-publish.paths"
grep -Fxq 'videoflow/receipts/s5-publish/export.json' "$U/s5-publish.paths"
timeout 30 "$OPENMONTAGE_PYTHON" - <<'PY'
import hashlib,json,os,pathlib,subprocess
u=pathlib.Path(os.environ["U"])
w=pathlib.Path(os.environ["W"])
load=lambda name:json.loads((u/name).read_text())
plan,app=load("plan.json"),load("applied.json")
assert plan["planDigest"]==app["planDigest"] and app["attemptId"]==os.environ["ATT"]
def sha(f):
    h=hashlib.sha256()
    with (w/f).open("rb") as stream:
        for chunk in iter(lambda:stream.read(1<<20),b""): h.update(chunk)
    return h.hexdigest()
files=[dict(path=f,sha256=sha(f)) for f in (u/"s5-publish.paths").read_text().splitlines()]
entries=[]
for s in plan["selections"]:
    parent=dict(kind="inherit" if s["inherited"] else "reuse",sourceSha=s["sourceSha"])
    if s.get("sourceReleaseId"): parent["sourceReleaseId"]=s["sourceReleaseId"]
    for item in s.get("narrationSegments") or [None]:
        entries.append(dict(parent,target=item["id"] if item else s["target"],
                            sourcePath=item["path"] if item else s["sourcePath"]))
entries.append(dict(kind="derive",target="mix",derivedOid=sha("edit/mix.wav")))
entries.append(dict(kind="derive",target="export",derivedOid=sha(os.environ["FINAL"])))
spec=dict(format=1,projectId=os.environ["P"],issue=os.environ["ISSUE_REF"],taskId=os.environ["TASK"],
 attemptId=app["attemptId"],changeId=app["changeId"],authorizationId="auth-001",seq=1,
 baseSha=subprocess.check_output(["git","-C",str(w),"rev-parse","HEAD"],text=True).strip(),
 finalPath=os.environ["FINAL"],result=dict(planId=plan["planId"],resultId="result-01",entries=entries),
 stages=[dict(stage="publish",runId="s5-publish",files=files)])
(u/"handoff.json").write_text(json.dumps(spec,indent=2)+"\n")
PY
vf pipeline prepare --repo "$W" --project "$P" --file "$U/handoff.json" > "$U/candidate.json"
jq -e '.ok and .status=="awaiting_approval" and .coverageRatio==1' "$U/candidate.json"
jq '{candidate,snapshotSha,finalPath,finalSha256,completed,replyWith}' "$U/candidate.json"
vf pipeline prepare --repo "$W" --project "$P" --file "$U/handoff.json" > "$U/prepared-again.json"
diff <(jq '[.candidate,.snapshotSha,.finalSha256]' "$U/candidate.json") \
     <(jq '[.candidate,.snapshotSha,.finalSha256]' "$U/prepared-again.json")
vf remix status --repo "$W" --project "$P" --issue "$ISSUE_REF" --task "$TASK" |
  jq -e '.owner=="engineering" and .handoffSeq==2'
vf rework next --repo "$W" --change "$(jq -er .changeId "$U/applied.json")" | jq -e '.next==null'
uat_verify_media "$W" "$(jq -er .snapshotSha "$U/candidate.json")" candidate
echo "$(cat "$U/candidate.dest")/$FINAL"
git -C "$W" tag --list 'V*' > "$U/tags-before"
```

在公布 C 码之前，核对没有该码的批准评论，再做拒绝测试。**仅在新 Issue 且确认没有有效批准时执行**，否则跳过这次反例并记录原因。

```bash
CC=$(jq -er .candidate "$U/candidate.json")
uat_comments | jq -e --arg c "$CC" 'all(.[];((.content // "")|contains($c)|not))'
if vf pipeline release --repo "$W" --project "$P" --candidate "$CC" --release auto \
  > "$U/no-approval.log" 2>&1; then exit 1; fi
grep APPROVAL_COMMENT_NOT_FOUND "$U/no-approval.log"
diff "$U/tags-before" <(git -C "$W" tag --list 'V*')
jq -e '.status=="awaiting_human"' "$W/checkpoint_publish.json"
```

**Then**　prepare 自动完成 production → engineering、publish 归档和 Remix result 记录。同一份 handoff 重放后 C 码、SHA 和文件哈希不变。覆盖率为 1，有可播放的恢复副本，无剩余待办。未批发布被拒绝且标签不变。把候选文件绝对路径、来源对照、时长、花费、snapshotSha、finalSha256 和 replyWith 发回原 Issue，然后停止。不要在第 12 步重跑时重新生成 handoff.json。使用原文件直接重跑 prepare，复用相同的 baseSha、seq 和 runId。

## 13　第二次真人审批，创建本地 Release

**Given**　`$U/candidate.json` 已返回，原生 publish 仍待批，`$W` 的 HEAD 和媒体均未变。操作者在本机打开恢复出的 MP4，逐镜对照 S4/S2/S3，听 S1 旁白与 S4 音乐，检查字幕、片尾和静音间隔。若要修改，停止发布，不要批准旧码。由智能体用 <code>vf remix candidate-invalidate --repo "$W" --candidate "$(jq -er .candidate "$U/candidate.json")" --reason creator-rework</code> 作废候选，核对 invalidated 后另开新尝试和新任务，重新审批。

**When**　创作者另发一条完全等于 replyWith 的新评论，例如 `批准 C1`。P 和 C 的数字不要求相同。若需要唤醒，另发 @ 消息。同一智能体执行以下命令。只接受原 Issue 本人未删除、未编辑的评论。

```bash
CC=$(jq -er .candidate "$U/candidate.json")
CID=$(uat_approval_id "$CC")
test "$(git -C "$W" rev-parse HEAD)" = "$(jq -er .snapshotSha "$U/candidate.json")"
test "$(shasum -a 256 "$W/$FINAL" | awk '{print $1}')" = "$(jq -er .finalSha256 "$U/candidate.json")"
vf pipeline release --repo "$W" --project "$P" --candidate "$CC" --release auto \
  --authorization auth-001 --approval-comment "$CID" | tee "$U/release.json"
jq -e '.ok and .checkpointPromoted and (.reused==false)' "$U/release.json"
jq -e --arg c "$CID" --arg a "$VF_AUTHORIZED_AUTHORS" '
 .status=="completed" and .human_approved and .metadata.approval_comment_id==$c and
 .metadata.approved_by==$a' "$W/checkpoint_publish.json"
jq -s 'map({decisionType,commentId,state,consumedAt})|sort_by(.decisionType)' \
  "$VIDEOFLOW_HOME"/consumed-credentials/*.json > "$U/approval-before.json"
vf pipeline release --repo "$W" --project "$P" --candidate "$CC" --release auto \
  --authorization auth-001 --approval-comment "$CID" > "$U/retry.json"
jq -e '.ok and .reused' "$U/retry.json"
diff <(jq '[.releaseId,.snapshotSha,.tagObjectId]' "$U/release.json") \
     <(jq '[.releaseId,.snapshotSha,.tagObjectId]' "$U/retry.json")
diff "$U/approval-before.json" <(jq -s 'map({decisionType,commentId,state,consumedAt})|sort_by(.decisionType)' \
  "$VIDEOFLOW_HOME"/consumed-credentials/*.json)
jq . "$U/approval-before.json"
```

**Then**　第一次新建一个 annotated tag，第二次 reused 为真，tagObjectId、snapshotSha、消耗时间不变。plan_confirm 对应 P 评论，native_checkpoint 和 pre_tag 对应同一条 C 评论，三项均已 consumed。发布从 auto 返回的 releaseId 取值。空项目保留 V1，通常首个为 V2。核对审批后的原生状态要看 `$W/checkpoint_publish.json`，获批快照固定在 prepare 的 SHA。不要为使两者文本相同重写快照或移动标签。

<a id="release-checks"></a>

## 14　独立恢复、双向追溯与成本核账

**Given**　`$U/release.json` 有实际 releaseId，`$R` 和 `$W` 共用 Git 对象。保留原始工作树。

**When**　从发布标签复核，重新恢复到另一个空目录，核对 plan、result、混音、来源、成片及账本。

```bash
V=$(jq -er .releaseId "$U/release.json")
S=$(jq -er .snapshotSha "$U/candidate.json")
test "$(git -C "$R" cat-file -t "refs/tags/$V")" = tag
test "$(git -C "$R" rev-parse "$V^{commit}")" = "$S"
vf release verify --repo "$R" --release "$V" > "$U/verified.json"
jq -e --arg s "$S" --arg d "$(jq -er .planDigest "$U/plan.json")" '
  .ok and .snapshotSha==$s and .body.remix.planDigest==$d and .body.remix.resultId=="result-01"' "$U/verified.json"
uat_verify_media "$R" "$S" released
D=$(cat "$U/released.dest")
HASH=$(shasum -a 256 "$D/$FINAL" | awk '{print $1}')
test "$HASH" = "$(jq -er .body.finalSha256 "$U/verified.json")"
test "$HASH" = "$(jq -er .finalSha256 "$U/candidate.json")"
git -C "$R" show "$S:$(jq -er .body.remix.resultPath "$U/verified.json")" > "$U/result.json"
jq -e --arg oid "$(shasum -a 256 "$D/edit/mix.wav" | awk '{print $1}')" '.derivedMixOid==$oid' "$U/result.json"
vf trace --repo "$R" --at "$S" --path "$FINAL" > "$U/final-trace.json"
jq -e '[.entries[] | select(.kind=="reuse" or .kind=="inherit")]|length==7' "$U/result.json"
jq -r '.entries[]|select(.sourceSha!=null)|[.sourceSha,.sourcePath]|@tsv' "$U/result.json" > "$U/selected.tsv"
while IFS=$'\t' read -r src rel; do
  oid=$(git -C "$R" show "$src:$rel" | awk '/^oid sha256:/ {sub(/^sha256:/,"",$2);print $2}')
  test -n "$oid"
  test "$oid" = "$(shasum -a 256 "$D/$rel" | awk '{print $1}')"
done < "$U/selected.tsv"
vf trace --repo "$R" --project "$P" --at "$S" --source scene-02 --direction backward --depth 8 > "$U/back.json"
vf trace --repo "$R" --project "$P" --at "$S" --source "$(cat "$U/S2")" --direction forward --depth 8 > "$U/forward.json"
for f in back forward; do
  jq -e --arg s "$(cat "$U/S2")" 'any(.levels[]; .entry.target=="scene-02" and .entry.sourceSha==$s and .entry.sourcePath=="assets/b2.mp4")' "$U/$f.json"
done
vf trace --repo "$R" --project "$P" --scene logical-sec-02 --history | jq '.items[:5]'
vf attempts --project "$P" | jq '.items[:5]'
vf releases --repo "$R" --project "$P" | jq '.items[:5]'
jq -e '(.entries|length)>0 and all(.entries[]; .costStatus=="known" and .amountMillionths==0)' \
  "$VIDEOFLOW_HOME/projects/$P/ledger.json"
jq -s -e 'length>0 and all(.[]; .status=="succeeded" and .provider=="local-ffmpeg" and .cost.amountMillionths==0)' \
  "$W"/videoflow/receipts/s5-*/*.json
printf 'Release %s\nSHA %s\nSHA256 %s\nFile %s\n' "$V" "$S" "$HASH" "$D/$FINAL"
```

**Then**　发布、候选和 tag 指向同一 SHA，恢复后成片与混音的字节摘要相符，整片可解码且通过人工审看。第二镜能反查 S2，S2 能正查此次结果。用相同方法复核第三镜和每段旁白。历史列表按正式发布列出，S1–S4 的普通提交差异查 snapshots/diff。`release verify` 单独通过仅说明标签和发布记录一致，不能代替 restore-check。费用已知、无未结算、无新生成和外发。

## 15　回归故障场景，汇总签收

**Given**　`$VF_ROOT` 的依赖可用，`$OPENMONTAGE_DIR/.venv/bin/python` 存在，测试环境允许监听 127.0.0.1 和在 `/Users/minosniu/Code/` 创建临时测试目录。回归在独立子 shell 执行，不对真实项目注入故障。

**When**　运行全量测试。检查缺 LFS、错误预算、过期交接、跨尝试冒用、撤销、故障恢复和重复发布。真实 Issue 中另核对审批前后 Run 的 Agent 与机器。

```bash
(
 cd "$VF_ROOT"
 unset VF_MANAGED_MODE VF_AUTHORIZED_AUTHORS MULTICA_CLI_PATH VIDEOFLOW_HOME
 timeout 600 npm test > "$U/regression.log" 2>&1
)
tail -12 "$U/regression.log"
grep -Ei 'REVOKED|unsettled|provider|recover|cross-attempt|handoff|MIXED_TRACK|LFS_MISSING|31.5s|evidence-import' "$U/regression.log" | sed -n '1,25p'
```

**Then**　当前提交的基准为 249 通过、0 失败、0 跳过。测试支持故障回归，不能代替真人审批。把以下简表填入同一 Issue。每项都附证据路径；阻塞项写最后成功步骤、错误码、原始命令和下一项需满足的条件。只有第 1–15 步全部符合才签收单智能体主流程。

| 核验项 | 必留证据 |
|---|---|
| 调度与权限 | Issue 链接、同一 Agent 的 Run ID、版本、预检、授权评论 ID |
| 素材与改版 | 八阶段 SHA、四个快照、差异、覆盖率、LFS、恢复目录、预览结果 |
| 跨版本组合 | 样例 V1–V4 实际来源与超长决策、真实 S1–S4 的来源、P 评论及 planDigest |
| 交付与防重复 | C 评论、releaseId、标签对象、成片绝对路径、SHA-256、费用、审批账本、重试和回归 |
| 测试边界 | 单机、单智能体、本地导出；没有执行的多智能体调度、外发或真实跨发布组合单列未验 |

## 16　加验四个真实发布的跨版本组合

**Given**　需要额外签收真实跨发布复用时，准备同一项目四个已获授权的真实发布，按时间先后分别承担 S1–S4 的角色。当前工作区没有预置可直接指定的真实四发布项目。不能使用 `$F` 顶替。用新 Issue 的全新隔离账本，重复第 1、2、4 步的环境和 intent 模板准备，或从第 4 步代码块单独保存 fixture-intent.json。真实项目路径、授权和媒体属于项目所有者，先确认允许在该仓库开新 worktree、写来源保护 refs 与新增本地标签。

**When**　填写实际仓库、项目 ID 和四个已有标签，再核验每一个来源。先确认原生结构、镜头顺序、授权记录与当前 Issue 相符。若未获授权，仅执行查询，停止写入。

```bash
read -rp '真实项目绝对路径 > ' R
read -rp 'projectId > ' P
read -rp '按顺序输入四个标签，空格隔开 > ' V1 V2 V3 V4
export R P
export W="$VIDEOFLOW_HOME/workspaces/$P/$ATT/$P"
i=0
for v in "$V1" "$V2" "$V3" "$V4"; do
  i=$((i+1))
  vf release verify --repo "$R" --release "$v" > "$U/source-$i.json"
  s=$(jq -er .snapshotSha "$U/source-$i.json")
  vf assets --repo "$R" --at "$s" --coverage | jq -e '.ratio==1 and (.denominator|length)>0'
  vf restore-check --repo "$R" --at "$s" --dest "$(mktemp -d "$U/source-$i.XXXXXX")" > "$U/source-$i.restore.json"
  jq -e '.ok and all(.items[]; .availability=="present")' "$U/source-$i.restore.json"
  printf '%s\n' "$v" > "$U/S$i"
done
```

按第 9–14 步复用操作，`--from` 和 intent 保留真实标签。第 9 步设置 BASE 后另取 `BASE_SHA=$(git -C "$R" rev-parse "$BASE^{commit}")`，task-init 的 --at 和 HEAD 比较均用 BASE_SHA，第 10 步比较的是操作前另存的原工作树 HEAD。第 14 步的来源 SHA 使用 source-2.json 中的 snapshotSha，遇到同路径异内容时按 plan.remaps 和实际目标路径核验恢复文件。按真实项目调整时间、资产路径、字幕方案和授权 ID，保存实际环境供后续 Run 使用。发布前同样要求两条真人审批。

**Then**　计划和结果除 sourceSha 外还必须有准确的 sourceReleaseId，历史标签完全不动。以 `vf trace --repo "$R" --project "$P" --at "$S" --source "$V2" --direction forward --depth 8` 能查回新结果第二镜，反向能追到该发布的源文件和完整 SHA。四个真实来源无法取得时，将该项标为“未验”，不要把样例或快照复用改写为真实跨发布验收。

---

实现依据见 [Multica runbook](../../integrations/multica/runbook.md)、[审批评论读取](../../src/archive/approval-source.ts)、[任务和 CLI](../../src/cli.ts)、[prepare](../../src/pipeline/prepare.ts)、[release](../../src/pipeline/release.ts) 和 [跨发布样例断言](../../test/v050-e2e.test.ts)。旧文档的双角色分派和 issuer 模式有不同前提。本手册选择 v0.5.4 单机 direct，适合本地验收，不能据此证明独立签发者隔离。
