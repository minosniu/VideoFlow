# VideoFlow

VideoFlow 在兼容 OpenMontage 的工程上加一层薄快照：被覆盖的媒体可以整段还原，也可以只保留当前选中的素材。工作流、CAS 与状态都在本机文件系统上，不依赖数据库。

下面的无密钥示例可在干净环境里直接跑通；真实成片需要已登录的 Agent CLI 和本机媒体工具。

## 无密钥示例

在**已构建**的仓库根目录执行。Mock 产物是文本占位，**不是合法 JSON，也不是可播放视频**。使用全新 Home，不要复用已有 `config.json`。

```sh
(
set -eu
VIDEOFLOW_HOME=$(mktemp -d)
export VIDEOFLOW_HOME
echo "Demo Home: $VIDEOFLOW_HOME"
vf() { node dist/cli.js "$@"; }
node --input-type=module <<'JS'
import {writeFileSync} from 'node:fs'
import {resolve} from 'node:path'
const profile = (...args) => ({cmd:'node', args:[resolve('test/fixtures/mock-agent.mjs'), ...args]})
const agents = {mock:profile('--prompt','{{prompt}}','--write-outputs-from-prompt'), slow:profile('--linger')}
writeFileSync(resolve(process.env.VIDEOFLOW_HOME,'config.json'), JSON.stringify({defaultAgent:'mock',agents}), {flag:'wx'})
JS
vf workflows
vf init demo --workflow animated-explainer
start=$(vf snaps demo | awk '/\[HEAD\]/ {print $1}')
vf run demo research
vf run demo script && vf next demo
vf run demo assets && vf next demo
vf run demo render && vf next demo
vf snaps demo
vf checkout demo "$start" --keep assets/audio/mock.bin
vf checkout demo "$start" --exact
vf gc
# Uncomment one to try the restored project:
# vf tui demo
# vf gui --project demo --port 0
)
```

预期：

- 第一次 `vf run demo research` 自动进入 `script`，**不**执行 Next，也**不**新建快照（`research` 的 `snapshot: false`）。
- 之后每个 `vf next` 会在推进前保存当前阶段：`gate:script` → `gate:assets` → `gate:render`，最后 `completed`。
- `--keep` 回到 `init` 的子快照，工程重新变为进行中的 `research`，并留下 `assets/audio/mock.bin`。
- `--exact` 删掉该文件，HEAD 回到 `init`。
- 工作区若 dirty，先 `vf snap demo -m save` 再 checkout；`--force` 可能丢失未保存改动。非 TTY 必须恰好指定 `--exact` 或 `--keep` 之一。

安装步骤见下一节。TUI / GUI 行默认注释，需交互终端或浏览器时再打开。

## 一句话生成本地科普视频（全自动免付费）

使用内置的 `animated-explainer-local` 工作流（通过 `vf create "<主题>" --workflow animated-explainer` 自动选中，保留原 `animated-explainer` 的人工门禁语义），在离线环境下完成资料、脚本、分镜、本地插图、中文旁白、中文字幕与 MP4 合成，无需付费 API。

前置条件：
- Node.js ≥ 22，已克隆仓库并执行 `npm ci && npm run build`
- 本地已安装 `codex`、`ollama`（已拉取本地权重 `gpt-oss:20b`）、`ffprobe` 与支持 `subtitles` 滤镜的 `ffmpeg`（macOS 建议安装 `ffmpeg-full` 并将 `/opt/homebrew/opt/ffmpeg-full/bin` 置于 `PATH` 最前）
- macOS 内置 `say -v Tingting` 用于生成中文旁白

```sh
export PATH="/opt/homebrew/opt/ffmpeg-full/bin:$PATH"
export VIDEOFLOW_HOME="$HOME/.videoflow-explainer"
node dist/cli.js create "为什么天空是蓝色的" --workflow animated-explainer --project sky-demo
```

由于 CLI 输出在进程退出前会缓冲，建议为可中断恢复的工程指定持久化的 `VIDEOFLOW_HOME` 和显式 `--project <id>`。若中途中断或删改了某个中间产物，可在同一 `VIDEOFLOW_HOME` 下执行断点续跑（仅重跑失效步骤与受影响后续步骤，已完成工程重复执行不会重新生成）：

```sh
VIDEOFLOW_HOME="$HOME/.videoflow-explainer" node dist/cli.js resume sky-demo
```

完成后将输出工程 ID、锁定的工作流提交、各阶段产物路径、最终 `renders/final.mp4` 路径以及 `ffprobe` 与全片解码校验结果。若任一阶段失败，错误诊断会脱敏写入 `.vf/diagnostics/last-failure.json` 并以非零退出码返回，同时保留当前阶段为活动状态。

## 安装与真实环境

需要 Git、**Node.js ≥ 22** 和 npm。不假设全局安装 `vf`。

```sh
git clone https://github.com/minosniu/VideoFlow.git
cd VideoFlow
npm ci && npm run build
node dist/cli.js --help
```

`VIDEOFLOW_HOME` 默认 `~/.videoflow`，解析后必须落在仓库目录**之外**。Home 内是 `config.json`、共享 CAS（`cas/sha256/<ab>/<64-hex>`）以及 `projects/<id>/`。

命令与 `node dist/cli.js --help` 一致：

```text
vf --help
vf --version
vf workflows
vf create "<topic>" --workflow animated-explainer [--project <id>]
vf resume <project-id>
vf init <project-id> --workflow <workflow-id>
vf run <project-id> "<instruction>" [--agent <name>]
vf next <project-id>
vf snap <project-id> -m "<label>"
vf snaps <project-id>
vf checkout <project-id> <snap-id> [--exact] [--force] [--keep <path>...]
vf tui <project-id>
vf gui [--port 3456] [--host 127.0.0.1] [--project <id>]
vf gc [--apply]
```

Home 里的 `config.json` 会整份替换默认 Agent 配置。缺省为 `claude`、`codex`、`gemini`（`claude` 为默认）：

```json
{
  "defaultAgent": "claude",
  "agents": {
    "claude": { "cmd": "claude", "args": ["-p", "{{prompt}}"] },
    "codex": { "cmd": "codex", "args": ["exec", "{{prompt}}"] },
    "gemini": { "cmd": "gemini", "args": ["-p", "{{prompt}}"] }
  }
}
```

Agent 的工作目录是工程目录，不是仓库根。因此 `cmd` / `args` 里的脚本路径必须写成**绝对路径**（无密钥示例用 `path.resolve` 正是这个原因）。

真实跑通前请填写 `init` 生成的空文件 `brief.txt`（`research` 会读它）。本机还需已安装并完成登录的 Agent CLI，以及工作流声明的媒体工具。产物检查只核对路径/glob 是否存在，不解析 JSON，也不验证视频能否播放。

`vf run` 会缓冲日志，即使缺产物也可能以退出码 0 结束。需要实时输出或中途取消时用 TUI / GUI。同一工程同时只允许一个 Agent 运行。

## 工作流

内置示例：[workflows/animated-explainer.wf.md](workflows/animated-explainer.wf.md)。

规则：

- YAML frontmatter：`name`、`description`、`defaults`（含 `snapshot`）。
- 正文只有 `## Overview` 与按顺序的 `## Stage: <id>`。
- 每个阶段恰好一个 `yaml contract` 代码块：`outputs`、`gate`（`auto` | `human`）、可选 `snapshot`、可选 `tools`。
- 阶段正文只允许 `### Instructions` 与 `### Constraints`。

`vf workflows` 读磁盘上的 `workflows/*.wf.md`。`vf init` 把当前 Git `HEAD` 钉进工程的 `workflowCommit`；之后加载该提交里的副本。自定义工作流必须先提交，并保留被钉住的历史。

`animated-explainer` 各阶段产物：

| 阶段 | 门禁 | 自动快照 | 产物 |
| --- | --- | --- | --- |
| `research` | auto | 否 | `metadata/research.json`、`metadata/proposal.json` |
| `script` | human | 是 | `metadata/script.json`、`metadata/scene_plan.json` |
| `assets` | human | 是 | `metadata/asset_manifest.json`、`assets/audio/*`、`assets/generated/*` |
| `render` | human | 是 | `renders/final.mp4` |

`gate: auto` 且产物齐全时，`vf run` 会自动前进；`human` 门禁需要 `vf next`。自动快照仅在该阶段 `snapshot: true`（默认继承 frontmatter）时创建。最后一阶段 `next` 成功后状态为 `completed`；检出更早快照会恢复为 `active`。

## 快照、检出与回收

每个工程在 `$VIDEOFLOW_HOME/projects/<id>/`：OpenMontage 布局（`brief.txt`、`pipeline/`、`metadata/`、`assets/`、`renders/`）加上 `.vf/project.json` 与不可变快照 `.vf/snapshots/<snap-id>.json`。内容按 SHA-256 写入共享 CAS。

检出时，状态文件始终跟随目标快照。只有 `assets/` 与 `renders/` 可以按文件选择保留当前版本还是目标版本。

- `vf checkout <id> <snap> --exact`：HEAD 回到目标快照，丢弃未保留的当前素材。
- `vf checkout <id> <snap> --keep <path>...`：派生子快照（`parent = 目标`），HEAD 指向派生快照，保留列出的当前素材。
- TTY 且未给 `--exact` / `--keep` 时进入清单：方向键移动，空格切换保留/版本，`a` 精确对齐，Enter 确认，Esc / `q` 取消。

`vf gc` 预览未被任何快照引用的 CAS 对象；`vf gc --apply` 才删除。某个快照 JSON 损坏时 GC 会中止，以免误删。

## 终端界面

先用 CLI `init`（或跑完上面的示例）。在 TTY 中：

```sh
node dist/cli.js tui demo
```

非 TTY 会直接报错。输入普通文字并回车即运行当前阶段。斜杠命令：`/help`、`/agent <name>`、`/next`、`/snap <label>`、`/snaps`、`/checkout <snap-id>`、`/quit`。

`/checkout` 打开与 CLI 相同的素材清单；TUI 中仅 Esc 取消（`q` 无效，清单里 Ctrl+C 会退出 TUI）。Ctrl+C：运行中则中止 Agent，空闲则退出。PgUp / PgDn 滚动日志。

## 网页界面

同样先用 CLI 初始化工程。默认只监听本机，**没有用户认证**；跨源请求会被拒绝。

```sh
node dist/cli.js gui --project demo
```

打开 `http://127.0.0.1:3456/`。端口冲突时用 `--port 0`，然后打开打印出的 URL。

四个视图：阶段进度与门禁（Next / 批准）、SSE 运行与 Abort、`brief.txt` / `metadata/` / `assets/` / `renders/` 预览（图片、音视频走 HTTP Range / 206）、Current vs Snapshot 检出。同一工程第二个 Run 返回 409。检出后预览可能暂时过期，再点另一个文件即可刷新。Mock 占位文件不能当媒体预览；请用真实素材测 scrub。

## 分镜局部编辑、预算预览与 0.2.0 工程兼容

在 `vf gui --project <id>` 的分镜视图中，可以输入自然语言指令修改单个镜头（例如修改第三镜头画面）：

- **预览影响范围与预算**：提交编辑后先生成预览，展示受影响的镜头与步骤（`reuse` / `rebuild`）以及本次预计费用和剩余预算；确认执行前不会产生付费调用。
- **预算拦截与账本**：可通过 `vf budget` 设置工程预算上限、`vf costs` 查看累计支出。开启预算上限后，预计超预算（`BUDGET_EXCEEDED`）或存在未知价格（`PRICE_UNKNOWN`）会在调用付费服务前直接拒绝（零调用），账本与 `HEAD` 快照保持不变；每次增量合成都会创建快照，可用 `vf checkout <id> <snap> --exact` 精确回滚到旧版 `renders/final.mp4`。
- **0.2.0 旧工程兼容与两条验收路径**：
  - **历史可信路径（新建且从未执行过 `checkout` 的 0.2.0 工程）**：补建缺失的镜头片段无需重新生成已有旁白音频，所有未改动镜头的图像与 WAV 哈希保持不变。验证“未改镜头哈希不变”请务必使用此类全新且从未 `checkout` 过的 0.2.0 工程。
  - **历史不可信路径（经过 `checkout` 等操作，触发 L7）**：确认执行前的预览会明确提示存在全量重建风险，全部图像和配音均可能重建，未编辑镜头的哈希也可能因当前图像生成器输出变化而改变。

## 排错与测试

```sh
npm test          # 构建并跑完全部测试（本地夹具，不访问网络、不读密钥）
npm run typecheck
npm run smoke:local   # 可选：真实本地 Agent + FFmpeg 冒烟，见下一节
```

常见限制：

- CLI `run` 缓冲日志；缺产物时仍可能退出 0。流式输出与取消用 TUI / GUI。
- 工作区 dirty 时检出失败。先 `vf snap`；`--force` 会丢弃未快照的改动（`--keep` 列出的素材除外）。
- 自定义 `.wf.md` 未提交则 `init` 无法钉住 Git 历史。
- 真实生成依赖已登录 Agent 与本机工具；输出检查只看路径。
- 同一工程一次只能跑一个 Agent。
- `vf run` / `vf create` / 人工门禁 / 恢复语义不变。T7 冒烟是独立入口，不走 `vf run`。

## T7 本地冒烟（真实 Agent，无云、无费用）

`npm test` 只覆盖拒绝路径与夹具，**不会**启动模型。要验证 Codex → 本地 Ollama → 结构化脚本 → FFmpeg 成片，在已构建的仓库根目录执行：

```sh
npm run smoke:local
```

发送提示之前必须全部成立，否则直接非零退出、**不会**调用模型：

1. Codex 与 Ollama 两棵进程树在操作系统层拒绝非 loopback 出站。Codex 的 seatbelt 只允许连那个 Ollama API 端口（不含 GUI `11434`、不含本机 HTTP 代理）。Ollama 的 seatbelt 允许 `localhost:*`，以便 runner/`llama-server` 绑定额外 loopback 端口，但仍拒绝非 loopback。
2. 专用 `ollama serve` 监听 `127.0.0.1:<fresh-port>`，`lsof` 显示该 PID 拥有该地址（不是 `0.0.0.0`，也不是已有守护进程）。
3. `OLLAMA_MODELS` 指向已有本地目录，`gpt-oss:20b` 的 manifest/blob SHA-256 与 `/api/tags` digest、`/api/show` 本地元数据一致。禁止 pull / login。
4. 子进程环境是白名单：`OLLAMA_NO_CLOUD=1`、`CODEX_OSS_PORT=<port>`、`CODEX_OSS_BASE_URL=http://127.0.0.1:<port>/v1`、`NO_PROXY=127.0.0.1,localhost,::1`（Codex/reqwest 不会把 `*` 当 bypass，macOS 系统 HTTP 代理会把 loopback 探活打到别处）、全新 `HOME`/`CODEX_HOME`，无密钥、无 `HTTP(S)_PROXY`、无默认云 provider。

任一项无法证明时停止推理。不要改用托管模型或付费重试。

Agent 命令（由 `src/local-smoke.ts` 固定，不读 `config.json`）：

```text
codex exec --oss --local-provider ollama -m gpt-oss:20b \
  --ignore-user-config --ephemeral --skip-git-repo-check \
  -s read-only -o <fresh-file> -- {{prompt}}
```

### 脚本 JSON（供 T8 复用）

模型只能输出一个对象。镜头顺序与时长由校验后的 JSON 推导，FFmpeg **只**使用仓库生成的本地静图/静音 WAV，忽略模型里的 URL 或命令。

```json
{
  "topic": "Why does ice float on water?",
  "scenes": [
    {
      "id": "scene_01",
      "narration": "non-empty, <= 200 chars",
      "visual": "non-empty, <= 200 chars",
      "duration_ms": 800,
      "asset_id": "still_sky"
    }
  ]
}
```

- 2–3 个镜头；`id` 匹配 `scene_NN` 且唯一。
- `duration_ms` 整数，200–5000。
- `asset_id` 仅 `still_sky` | `still_sun` | `still_earth`。
- 通过后写入 `metadata/script.json` 与带时间码的 `metadata/scene_plan.json`，再合成 `renders/final.mp4`。
- 成片必须同时有视频流和音频流、有限正时长（`ffprobe -v error -show_streams -show_format`），且 `ffmpeg -v error -xerror -i renders/final.mp4 -map 0:v:0 -map 0:a:0 -f null -` 退出 0。

### 退出码与修复（T8 诊断）

| 码 | 阶段 | 含义 | 修复 |
| --- | --- | --- | --- |
| 20 | preflight | 缺工具、缺编码器、或隔离/本地权重/关云无法证明 | 安装 Codex、Ollama、FFmpeg/ffprobe（libx264+aac）；按上面四项证明后再跑。不要 pull、不要托管回退 |
| 21 | agent | Codex 非零（含 exit 7）或超时 | 确认专用 loopback 监听、本地 `gpt-oss:20b`、`CODEX_OSS_BASE_URL`/`CODEX_OSS_PORT`、`NO_PROXY` 含 `127.0.0.1,localhost`；不要换默认 provider |
| 22 | script | 缺输出文件、JSON 损坏、镜头不合法 | 要求模型只写 schema；检查 `-o` 文件 |
| 23 | media | 合成失败或 ffprobe/decode 不合格 | 用本地夹具重合成；不要把模型 URL 传给 FFmpeg |

成功时 stdout 只有脱敏报告（digest 前缀、PID、地址、流信息、字节数），不含 prompt、原始模型输出或密钥。

## 交付对照

| 议题 / 已合并 PR | 对应能力 |
| --- | --- |
| ISSUE-88 / [#1](https://github.com/minosniu/VideoFlow/pull/1) | 仓库脚手架、Node ≥22、`npm ci && npm run build`、`node dist/cli.js`、Home 边界 |
| ISSUE-89 / [#2](https://github.com/minosniu/VideoFlow/pull/2) | SHA-256 CAS、不可变快照、选择性保留 `assets/` 与 `renders/`、`gc` / `gc --apply` |
| ISSUE-90 / [#3](https://github.com/minosniu/VideoFlow/pull/3) | `.wf.md` 解析、`workflows` 读磁盘、`init` 钉住 Git HEAD |
| ISSUE-91 / [#4](https://github.com/minosniu/VideoFlow/pull/4) | 完整 CLI、空 `brief.txt`、Home `config.json`、按阶段产物检查 |
| ISSUE-92 / [#5](https://github.com/minosniu/VideoFlow/pull/5) | `vf tui`：斜杠命令、检出清单、Ctrl+C 中止 |
| ISSUE-93 / [#6](https://github.com/minosniu/VideoFlow/pull/6) | `vf gui`：本机 HTTP + SSE + Range 206、四视图、无登录 |
| ISSUE-95 | `npm run smoke:local`：隔离预检 + 本地 Codex/Ollama + 脚本 schema + FFmpeg 成片；`npm test` 仍离线 |
