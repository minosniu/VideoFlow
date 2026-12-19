# VideoFlow

**用一句话做出带中文配音和字幕的短视频，像“存档/读档”一样放心修改每一个镜头。**

做 AI 视频最怕三件事：改一个镜头要整条片子重跑、改坏了找不回上一版、一不小心把 API 费用刷爆。VideoFlow 就是为了解决这三件事而做的本地视频创作工具：

- **一句话出片**：输入一个主题（比如“为什么天空是蓝色的”），自动完成查资料、写脚本、分镜、配图、中文旁白配音、中文字幕和成品 MP4 合成，全程免费在你的电脑本地运行。
- **只改一个镜头，不动其他部分**：打开浏览器就能看到每个镜头的画面和台词，说一句“第三镜头改为夜景”，只重做受影响的镜头，其他镜头的画面和配音完全不变。
- **随时存档，随时反悔**：每次修改都会自动存档。觉得新版不好看？一键退回上一版原片；也可以“退回旧版，但只留住刚做好的某一段素材”。
- **先看预估费用，超预算直接拦住**：可以给项目设一个预算上限（比如 10 元）。确认修改前会先告诉你影响哪些镜头、大概要花多少钱，超预算绝不会偷偷扣费。

> **阅读导航（按需跳读）**
> - **我想安装并做视频 / 剪辑改镜头**：只需阅读前半部分的「下载与安装」「快速开始」「日常创作指南」和「常见问题」，**看到「开发者与技术参考」分隔线即可停下，后面全部可以跳过**。
> - **我是开发者 / 运维 / 测试人员**：看完下载与安装后，可直接跳到后半部分的 [开发者与技术参考](#开发者与技术参考非技术用户可跳过)。

---

## 下载与安装 (Download & Install)

官方发布页：[GitHub Releases](https://github.com/minosniu/VideoFlow/releases)。

### 基础前置条件（所有平台）

- [Git](https://git-scm.com/install/)
- [Node.js ≥ 22（含 npm）](https://nodejs.org/en/download)

### 第 1 步：克隆发布标签并构建

请使用**完整克隆**并锁定到发布标签（如 `v0.4.0`），然后安装依赖、构建并验证基础命令：

```sh
git clone --branch v0.4.0 https://github.com/minosniu/VideoFlow.git VideoFlow-0.4.0
cd VideoFlow-0.4.0
npm ci --include=dev
npm run build
node dist/cli.js --version
node dist/cli.js --help
node dist/cli.js workflows
```

> **重要安装提示**：
> - **不要**使用 GitHub 下载的 ZIP / tarball、浅克隆（`git clone --depth ...`）或全局 `npm install -g`。工程创建时会锁定当前 Git `HEAD` 并在后续按提交读取工作流定义，需要完整的 Git 仓库历史。
> - 将 `VIDEOFLOW_HOME`（默认 `~/.videoflow`）保持在仓库目录**之外**。
> - **升级前备份**：停止所有正在运行的任务，完整备份整个 `VIDEOFLOW_HOME` 目录（含 `cas/` 与 `projects/<id>/.vf/cost-ledger.json`），并保留旧版本仓库目录以便回滚。

### 第 2 步：按平台准备运行环境

- **Apple 芯片 Mac（推荐，支持完整本地视频生成）**：
  1. 安装完整版 FFmpeg 并将其加入 `PATH`（普通 `brew install ffmpeg` 不含字幕烧录滤镜，生成中文字幕会报错）：
     ```sh
     brew install ffmpeg-full
     export PATH="$(brew --prefix ffmpeg-full)/bin:$PATH"
     ```
  2. 安装 [Codex CLI](https://developers.openai.com/codex/cli/)（`0.177+`）与 [Ollama](https://ollama.com/download/mac)（`0.40+`）。
  3. 启动 Ollama，并在离线使用前[预拉取本地模型](https://docs.ollama.com/cli)到当前登录用户默认的 `~/.ollama/models` 目录（隔离运行器固定读取 `~/.ollama/models`，会忽略自定义 `OLLAMA_MODELS`）：
     ```sh
     ollama pull qwen3.5:9b
     ```
  4. 确认本机具备中文语音 **Tingting**（`say -v Tingting`）、`sandbox-exec`、`lsof`、`ffprobe` 以及 `ffmpeg` 的 `subtitles`、`libx264`、`aac` 支持。
- **Linux 或 Intel Mac（待发布验证 / 未实测）**：
  - 仅支持尝试下方的 **无模型试玩（Mock 流程）**（待实机验证；Mock 产物仅为占位文本，不是合法 JSON 或可播放视频）。
  - 完整本地视频生成依赖 macOS 沙箱隔离（`sandbox-exec`）与系统语音（`say -v Tingting`）；Intel Mac 的真实渲染未经验证。
- **Windows（待发布验证 / 未实测）**：
  - 原生 Windows 路径未经验证；可在 **WSL**（Linux 子系统）内安装 Git、Node.js ≥ 22 并克隆仓库尝试 Linux 无模型试玩流程（待实机验证）。

---

## 打开网页，创建第一个项目

没有项目也能打开网页：你不需要先生成视频，也不需要先配置 AI 工具。新项目在终端创建，创建后点击网页上的 **Refresh** 即可看到项目。

以下步骤中，**终端 A** 和 **终端 B** 都要位于 VideoFlow 仓库根目录，且两者的 `VIDEOFLOW_HOME` 必须相同（该环境变量指定 VideoFlow 保存项目的位置）。

### 打开网页

1. 首次使用时，在终端 A 安装依赖并构建程序。之后如修改了网页文件，重新运行 `npm run build`。

   ```sh
   npm ci --include=dev
   npm run build
   ```

2. 在终端 A 启动服务（不要关闭终端 A）：

   ```sh
   export VIDEOFLOW_HOME="$HOME/.videoflow-explainer"
   node dist/cli.js gui
   ```

   也可以使用快捷命令 `npm run gui`，两者选一个即可。

3. 在浏览器中打开终端显示的网址，默认是 `http://127.0.0.1:3456/`。

如果端口 `3456` 已被占用，运行以下命令让系统自动选择一个可用端口，然后打开新显示的网址：

```sh
node dist/cli.js gui --port 0
```

（或者运行 `npm run gui -- --port 0`。）

### 创建第一个项目

1. 打开终端 B，运行以下命令创建名为 `demo` 的空项目：

   ```sh
   export VIDEOFLOW_HOME="$HOME/.videoflow-explainer"
   node dist/cli.js init demo --workflow animated-explainer
   ```

2. 回到网页，点击 **Refresh**。如果列表里没有 `demo`，先检查两个终端的 `VIDEOFLOW_HOME` 是否一致。

### 制作和修改视频

**逐步制作 `demo`**

1. 在 **Web runner** 选择已安装且可用的工具。默认列表里没有你要用的工具时，参看下方的「自定义 Agent CLI」。
2. 输入当前步骤的指令，点击 **Run**；如需中止，点击 **Abort**。不知道每一步怎么写提示词时，可直接参看下方「快速开始」中的 [路径 C：用 Codex 在网页里逐步制作《为什么天空是蓝色的》](#路径-c用-codex-在网页里逐步制作为什么天空是蓝色的)。
3. 如果这一步需要你确认，先检查结果，再点击 **Next / approve gate**。

> `init` 只创建项目。下方的「路径 A：无模型试玩」是独立演示，它使用临时目录且只生成占位文件，不会为这里的 `demo` 配置工具。

**直接生成 `sky-demo`**

1. 按下方「路径 B」准备 Apple 芯片 Mac 和所需工具。两个终端都要能找到 `ffmpeg-full`，请分别运行以下命令（如果服务已启动，先在终端 A 按 `Ctrl+C` 停止服务，设置后再启动）：

   ```sh
   export PATH="$(brew --prefix ffmpeg-full)/bin:$PATH"
   ```

2. 在终端 B 运行以下命令（该示例不需要逐步确认）：

   ```sh
   node dist/cli.js create "为什么天空是蓝色的" --workflow animated-explainer --project sky-demo
   ```

3. 视频生成后，回到网页点击 **Refresh**，在项目列表中选择 `sky-demo`。

**修改或恢复视频**

- **修改单个镜头：** 在 **Storyboard & Shot Edit** 输入“第三镜头改为夜景”，点击 **Preview edit**；检查结果后，点击 **Confirm edit**。项目必须已有分镜和对应素材，网页也必须能找到目标镜头；空项目不能直接改镜头。
- **恢复旧版本：** 在 **Snapshots** 选择保存过的版本；确认恢复前，可选择是否保留部分素材。

使用完毕后，在终端 A 按 `Ctrl+C` 停止服务。

---

## 快速开始 (Quickstart)

完成上述安装后，可根据本机环境选择三条体验路径之一：

- **路径 A**：无模型试玩（Mock 流程），免配置体验工作流推进与快照回退。
- **路径 B**：Apple 芯片 Mac 完整本地生成（`create` 一键出片 + 网页单镜修改）。
- **路径 C**：用 Codex 在网页里按 `animated-explainer` 四个阶段逐步制作《为什么天空是蓝色的》（含可直接复制的阶段提示词与门控核对清单）。

### 路径 A：无模型试玩（Mock 流程）

如果你只想先体验 VideoFlow 的工作流推进、快照与精确回退，或在 Linux / Intel Mac / Windows WSL 上验证安装，可在仓库根目录运行免配置演示脚本（生成的只是占位文本文件，不是真正可播放的视频）：

```sh
(
set -eu
VIDEOFLOW_HOME=$(mktemp -d)
export VIDEOFLOW_HOME
vf() { node dist/cli.js "$@"; }

node --input-type=module <<'JS'
import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
const profile = (...args) => ({ cmd: 'node', args: [resolve('test/fixtures/mock-agent.mjs'), ...args] });
const agents = { mock: profile('--prompt', '{{prompt}}', '--write-outputs-from-prompt') };
writeFileSync(resolve(process.env.VIDEOFLOW_HOME, 'config.json'), JSON.stringify({ defaultAgent: 'mock', agents }), { flag: 'wx' });
JS

vf init demo --workflow animated-explainer
start=$(vf snaps demo | awk '/\[HEAD\]/ {print $1}')
vf run demo research
vf run demo script && vf next demo
vf run demo assets && vf next demo
vf run demo render && vf next demo
vf snaps demo
vf checkout demo "$start" --exact
)
```

### 路径 B：在 Apple 芯片 Mac 上用一句话生成真实视频

确认已完成 Apple 芯片 Mac 的 `ffmpeg-full`、Codex CLI、Ollama 与 `qwen3.5:9b` 准备后，运行以下命令生成第一条中文科普短视频（以“为什么天空是蓝色的”为例）：

```sh
export PATH="$(brew --prefix ffmpeg-full)/bin:$PATH"
export VIDEOFLOW_HOME="$HOME/.videoflow-explainer"

node dist/cli.js create "为什么天空是蓝色的" --workflow animated-explainer --project sky-demo
```

等待运行完成（期间终端可能暂时没有滚屏输出，耐心等待即可）。完成后播放成品视频：

```sh
open "$VIDEOFLOW_HOME/projects/sky-demo/renders/final.mp4"
```

你会看到一条包含 3 个不同镜头、配有中文女声旁白和同步中文字幕的科普短视频。

> **如果中途不小心关掉了电脑或中断了怎么办？**
> 不用重来，直接在同一 `VIDEOFLOW_HOME` 下续跑，已经做好的部分会自动复用：
> ```sh
> VIDEOFLOW_HOME="$HOME/.videoflow-explainer" node dist/cli.js resume sky-demo
> ```

#### 在浏览器里看分镜、改单个镜头、随时撤销

视频做好后，用同一个 CLI 启动网页编辑器：

```sh
export PATH="$(brew --prefix ffmpeg-full)/bin:$PATH"
export VIDEOFLOW_HOME="$HOME/.videoflow-explainer"

node dist/cli.js gui --project sky-demo --port 0
```

终端会打印一个本机网址（例如 `http://127.0.0.1:54321/`），用浏览器打开它：

1. **查看分镜与定位**：顶部选择 `sky-demo`，你会看到成品播放器和 3 张镜头卡片（缩略图、时长、画面描述、旁白台词）。当该镜头已有独立片段文件时，卡片按钮显示为 **Play clip**（单独播放该镜头）；否则显示为 **Seek final**（跳转到成品视频中该镜头开始的位置）。
2. **用大白话修改单个镜头**：在输入框里输入 `第三镜头改为夜景`，点击 **Preview edit（预览修改）**。
   - 界面会先告诉你：要改哪个镜头、需要重做哪些步骤、会不会重录配音、预计花多少钱。
   - 如果此时点 **Cancel（取消）**，原视频和文件不会有任何改动。
3. **确认生成并单独试看**：确认没问题后点 **Confirm edit（确认修改）**，等日志出现 `[done]`，第 3 镜就会更新为新画面；点第 3 张卡片的 **Play clip** 可以单独播放这一个镜头，前两个镜头的画面和所有旁白配音都保持原样。
4. **不满意？一键退回原版**：点击 **Rollback to previous snapshot → Exact align → Confirm checkout**，视频立刻完整还原成修改前的版本，同时费用账本如实保留。

### 路径 C：用 Codex 在网页里逐步制作《为什么天空是蓝色的》

本路径需在 **macOS + Homebrew `ffmpeg-full`** 环境下运行，以 `animated-explainer` 工作流为例，演示如何在网页 **Web runner** 中使用**默认已登录的云端 Codex CLI**，逐阶段完成 `research → script → assets → render` 四个阶段，并给出每一步可直接复制的自包含提示词与人工核对要点。

> **说明**：实测 `codex --oss` 在首轮请求约 48K tokens，无法适配本地 Ollama 默认 32K 窗口，因此本路径直接使用已登录的云端 `codex`（提示词会发送至 Codex 云端服务，请仅使用公开示例素材）。本地完全离线一键生成请继续使用上方「路径 B」。

#### 准备工作与启动

1. **在终端 A 写入专用配置、检查前置工具并启动网页**（在全新 `$VIDEOFLOW_HOME` 下写入专用 `config.json`，显式传入 `--skip-git-repo-check` 与 `-s workspace-write`，让 `codex exec` 可在仓库外的项目目录中写入文件，无需 `git init`）：

   ```sh
   export PATH="$(brew --prefix ffmpeg-full)/bin:$PATH"
   export VIDEOFLOW_HOME="$(mktemp -d)"
   echo "$VIDEOFLOW_HOME"
   cat > "$VIDEOFLOW_HOME/config.json" <<'JSON'
   {
     "defaultAgent": "codex",
     "agents": {
       "codex": {
         "cmd": "codex",
         "args": ["exec", "--skip-git-repo-check", "-s", "workspace-write", "--", "{{prompt}}"]
       }
     }
   }
   JSON
   codex login status
   say -v '?' | grep Tingting
   ffmpeg -hide_banner -filters | grep subtitles
   ffmpeg -hide_banner -encoders | grep libx264
   ffprobe -version
   VF_AGENT_TIMEOUT_SEC=600 node dist/cli.js gui --port 0
   ```

   在浏览器中打开终端 A 打印的本机网址。

2. **在终端 B 初始化项目并写入 `brief.txt`**（先导出终端 A 打印出的同一个 `VIDEOFLOW_HOME` 绝对路径）：

   ```sh
   export VIDEOFLOW_HOME="<粘贴终端 A 打印的路径>"
   node dist/cli.js init sky-codex --workflow animated-explainer &&
   cat > "$VIDEOFLOW_HOME/projects/sky-codex/brief.txt" <<'BRIEF'
   为什么天空是蓝色的？面向小学生，16:9 中文旁白和字幕。三镜各 10 秒：太阳白光、空气分子的瑞利散射、地面看到蓝天。
   NASA Space Place | Why Is the Sky Blue?
   https://spaceplace.nasa.gov/blue-sky/en/
   “The light from the Sun looks white. But it is really made up of all the colors of the rainbow.”
   Met Office | Why the sky is blue and sunsets red
   https://weather.metoffice.gov.uk/learn-about/weather/optical-effects/why-is-the-sky-blue
   “These molecules are much smaller than the wavelength of visible light, so they scatter shorter wavelengths much more than longer wavelengths.”
   NWS Flagstaff | Why Is The Sky Blue?
   https://www.weather.gov/fgz/SkyBlue
   “The sky looks blue, not violet, because our eyes are more sensitive to blue light”
   BRIEF
   ```

3. **在网页中核对项目与工具**：回到浏览器点击 **Refresh**，顶部选择 `sky-codex`，在 **Web runner** 中确认 **Agent** 已选中 `codex`。每执行一个阶段时，**完整替换** “Instruction for the current stage” 输入框内容（仅粘贴下方对应代码块中的文本），点击一次 **Run** 并等待日志出现 `[done]`。VideoFlow 会自动在项目目录中运行 Codex，并将当前阶段的契约、约束、已有素材与复用规则拼入提示词；各阶段之间不保留对话记忆。

#### 四个阶段的可复制提示词与门控核对

**1 · `research`（自动门控 `gate: auto`，不自动快照）**

```text
只做 research。离线读取 brief.txt 的三条摘录，不访问网址，不声称查阅了全文。将三条机构、标题、URL、原文摘录和各自支持的事实写入 metadata/research.json。把受众、核心解释、三镜顺序、时长和三个来源 URL 写入 metadata/proposal.json。用 Node 验证两份 JSON 可解析，缺证据就报告并停止，不编造。
```

- **核对与推进**：检查 `metadata/research.json` 和 `metadata/proposal.json` 均可解析且包含全部 3 条来源 URL。若运行正常退出（`exit=0` 且未被中止）且两份文件齐全，工作流会自动推进到 `script`（`autoAdvanced=true`），**此处不要点击 Next / approve gate**（且不会生成 `research` 快照）。

**2 · `script`（人工门控 `gate: human`，批准时生成快照 `gate:script`）**

```text
只做 script。读取 brief.txt、metadata/research.json 和 metadata/proposal.json。用小学生能懂的中文写三镜解说，时间为 0–10、10–20、20–30 秒，每段旁白控制在 10 秒内说完。将 metadata/script.json 写为对象数组，每项含 id、startSec、endSec、narration；将 metadata/scene_plan.json 按相同 id（scene_01 至 scene_03）写入 durationSec、visual 和 subtitle。用 Node 检查两份 JSON 可解析、ID 对应且时间连续。不要生成素材或推进阶段。
```

- **核对与推进**：检查 `metadata/script.json` 与 `metadata/scene_plan.json` 的镜头 ID（`scene_01`–`scene_03`）、旁白可读性与 `0–30` 秒连续时间轴。确认无误后点击一次 **Next / approve gate**，推进至 `assets` 并生成 `gate:script` 快照。

**3 · `assets`（人工门控 `gate: human`，批准时生成快照 `gate:assets`）**

批准 `gate:script` 后、在网页点击 **Run** 执行 `assets` 前，先在**终端 B**（沙箱外宿主机环境）运行以下命令生成 3 段旁白 WAV（macOS `say` 需要访问系统语音服务，在 Codex `workspace-write` 沙箱内会被系统拦截；临时 AIFF 放在 `${TMPDIR:-/tmp}` 以免污染 `assets/audio/`）：

```sh
cd "$VIDEOFLOW_HOME/projects/sky-codex"
export PATH="$(brew --prefix ffmpeg-full)/bin:$PATH"
mkdir -p assets/audio
node -e 'for (const s of JSON.parse(require("fs").readFileSync("metadata/script.json","utf8"))) console.log(s.id + "\t" + s.narration)' |
while IFS=$'\t' read -r id text; do
  say -v Tingting -o "${TMPDIR:-/tmp}/$id.aiff" "$text" &&
  ffmpeg -n -loglevel error -i "${TMPDIR:-/tmp}/$id.aiff" -ar 48000 -ac 1 "assets/audio/$id.wav" &&
  echo "$id $(ffprobe -v error -show_entries format=duration -of csv=p=0 "assets/audio/$id.wav")s"
done
```

确认终端 B 输出 3 段有效时长（均小于 10 秒）后，再将下方提示词复制到网页 **Web runner** 中执行 `assets`：

```text
只做 assets。读两份脚本，按 ID 逐镜执行，已有合格素材复用。assets/audio/scene_01.wav 至 scene_03.wav 已在宿主机生成，禁止运行 say；只用 ffprobe 和 ffmpeg 逐一校验这三段 WAV 存在、非空、可正常解码且时长小于 10 秒，若任一缺失、为空或超过 10 秒就立即停止并报告，禁止截断或伪造。创建 assets/generated、assets/subtitles。设 id 为 scene_01 至 scene_03，用下面的命令生成三张示意图并按分镜改变 drawbox 参数：第一镜画太阳和白光，第二镜加散向多方的蓝光，第三镜画蓝天与绿色地面。用 Node 的 fs.writeFileSync 写 assets/subtitles/captions.srt，三段编号从 1 开始，时间按 0、10、20 秒起，到各段旁白实测时长结束，格式 HH:MM:SS,mmm，字幕取 subtitle，段间空行。写 metadata/asset_manifest.json，记录每镜 ID、相对路径、实测时长和 SRT 路径。检查解码，不自行批准。

ffprobe -v error -show_entries format=duration -of csv=p=0 "assets/audio/$id.wav"
ffmpeg -v error -xerror -i "assets/audio/$id.wav" -f null -
ffmpeg -n -f lavfi -i "color=c=skyblue:s=1280x720,drawbox=x=120:y=90:w=120:h=120:color=yellow:t=fill" -frames:v 1 "assets/generated/$id.png"
```

- **核对与推进**：检查 `metadata/asset_manifest.json`、3 张区分画面的 PNG、3 段 10 秒内可播放的 WAV 以及时间准确的 `assets/subtitles/captions.srt`（门控仅校验清单与 `assets/audio/*`、`assets/generated/*` 模式）。确认无误后点击一次 **Next / approve gate**，推进至 `render` 并生成 `gate:assets` 快照。

**4 · `render`（人工门控 `gate: human`，批准时生成快照 `gate:render`）**

```text
只做 render。按清单检查三组音画与 SRT。用以下 FFmpeg 命令合成，遇错停止，报告流、时长与解码结果，不自行批准。临时片段和列表放在同一个新建临时目录，调整列表路径，保留项目相对输入路径。

set -e
export PATH="$(brew --prefix ffmpeg-full)/bin:$PATH"
mkdir -p renders
work=$(mktemp -d)
for id in scene_01 scene_02 scene_03; do
  ffmpeg -n -loop 1 -framerate 25 -i "assets/generated/$id.png" -i "assets/audio/$id.wav" -af apad -t 10 -c:v libx264 -pix_fmt yuv420p -c:a aac "$work/$id.mp4"
  echo "file '$id.mp4'" >> "$work/list.txt"
done
ffmpeg -n -f concat -safe 1 -i "$work/list.txt" -vf "subtitles=assets/subtitles/captions.srt:force_style='FontName=Hiragino Sans GB,FontSize=20'" -c:v libx264 -pix_fmt yuv420p -c:a aac -movflags +faststart renders/final.mp4
ffprobe -v error -show_entries stream=codec_name:format=duration renders/final.mp4
ffmpeg -v error -xerror -i renders/final.mp4 -map 0:v:0 -map 0:a:0 -f null -
```

- **核对与完成**：查看 `ffprobe` 与完整解码输出，在网页 **Files** 面板或本地播放 `renders/final.mp4`，核对两处转场、中文字幕及音画同步。确认无误后点击一次 **Next / approve gate**，项目变为 `completed` 并生成 `gate:render` 快照（连同 `init` 共 4 个快照）。使用完毕后在终端 A 按 `Ctrl+C` 停止服务。

> **异常与重试提示**：VideoFlow 的自动门控与 **Next / approve gate** 仅校验必需文件路径是否存在，内容质量需由人工在门控前复核。如某阶段失败、中止、超时或缺少产出文件，请先查看日志并补齐依赖，再在当前阶段重新点击 **Run**；切勿在产出不完整时点击 **Next / approve gate**。
>
> **只读会话报错恢复步骤**：若运行日志显示 `sandbox: read-only` 或提示工作区只读导致未写入文件：
> 1. 在终端 A 按 `Ctrl+C` 停止 GUI，保持使用同一个 `$VIDEOFLOW_HOME`（不要重新 `init`）。
> 2. 若 `$VIDEOFLOW_HOME/config.json` 不存在，按上方第 1 步写入；若已存在，将 `codex` 条目（含 `--skip-git-repo-check` 与 `-s workspace-write`）合并进去，不要覆盖其他已有 Agent 配置。
> 3. 用同一个 `$VIDEOFLOW_HOME` 重新启动 GUI，在网页点击 **Refresh**，重新选中原项目并再次点击 **Run** 运行当前阶段。
> 4. 检查日志中的 `sandbox:` 行及项目目录内是否已实际写入文件；若仍为只读，请检查实际加载的 `VIDEOFLOW_HOME`、组织/托管策略及目录文件系统权限。不要关闭沙箱，也不要在缺失产出时手动批准门控。

---

## 日常创作指南（面向视频创作者）

### 1. 用“存档”大胆尝试不同版本

VideoFlow 会在关键节点自动帮你存好“快照”（相当于剪辑工程的存档点），你也可以随时手动存一个带名字的档：

```sh
# 手动存一个档
node dist/cli.js snap sky-demo -m "初版成片"

# 查看所有存档列表（带 [HEAD] 的是你当前所在的版本）
node dist/cli.js snaps sky-demo

# 完整退回到某个存档
node dist/cli.js checkout sky-demo <存档ID> --exact

# 退回旧版，但只保留当前刚做好的某个素材（例如某段配音）
node dist/cli.js checkout sky-demo <存档ID> --keep assets/audio/scene_02.wav
```

- 在网页界面里也可以直接点按钮完成查看和回退，不需要记命令。
- 如果你刚改了文件还没存档，系统会提醒你先存档再回退，防止误删刚做的改动。

### 2. 在网页里安全地改镜头

在浏览器修改镜头时，你可以用很自然的说法（比如 `第三镜头改为夜景`、`第一镜头改为雪山`），也可以先点某张镜头卡片上的 **Select** 再输入描述。系统会帮你兜底检查常见失误：
- 没说清楚改哪一镜（如只输入 `改为夜景`）→ 会提示指令不明确，不会乱改。
- 镜头编号超出范围（如 3 镜片子输入 `第九镜头改为夜景`）→ 会直接拦住。
- 选中了第 1 镜却写 `第三镜头改为夜景` → 会提示目标冲突，等你点 **Clear selection** 确认后再改。
- 目前网页自然语言编辑专门针对**单个镜头的画面描述**（改时长暂不支持，会明确提示）。

### 3. 给项目设预算上限，心里有底再开工

如果你后续接入了收费的图像、配音或大模型服务，可以先给项目设一道预算“红线”：

```sh
# 给 sky-demo 设置 10 元人民币预算上限
node dist/cli.js budget sky-demo --set 10 --currency CNY

# 随时查看还剩多少预算
node dist/cli.js budget sky-demo

# 查看每一笔花费的详细账单
node dist/cli.js costs sky-demo --details
```

设置上限后：
- 每次修改前，预览界面都会先显示**当前限额、已花金额、本次预估费用**。
- 如果预估超预算，或遇到**没标明价格**的服务，系统会在发起调用前直接拦截，**一分钱都不会多花**。
- 哪怕你之后回退了旧版视频，历史已经花掉的账单也会如实保留，不会凭空清零。

---

## 常见问题（FAQ）

**Q：生成到最后报错，提示字幕或音视频合成失败？**  
A：最常见的原因是本机只装了普通版 `ffmpeg`（不含字幕滤镜）。请安装 `brew install ffmpeg-full`，并在运行命令前加上 `export PATH="$(brew --prefix ffmpeg-full)/bin:$PATH"`。

**Q：本地模型没有预先下载好，运行会怎样？**  
A：离线隔离运行器不会偷偷联网拉取模型或切换云端付费服务。如果本机缺少 `qwen3.5:9b` 权重，预检会直接以退出码 `20` 停止在推理之前。请先执行 `ollama pull qwen3.5:9b`。

**Q：重复运行 `create` 并用同一个项目名会覆盖原来的视频吗？**  
A：不会。系统会直接提示工程已存在并保护原文件不被覆盖；想做新片请换一个 `--project` 名字，想接着做请用 `resume`。

**Q：回退到很早以前用 0.2.0 做的旧版存档后，为什么预览提示要“全部重做”？**  
A：这是为了防止画面和声音对不上号的安全提醒。确认前界面会明确列出全部需要重做的镜头、配音数量和潜在费用，你觉得划不来可以直接点 **Cancel**，不会产生任何修改或费用。

**Q：我只想看懂怎么做视频，后面还要继续读吗？**  
A：不用了！到这里你已经掌握了 VideoFlow 的全部创作功能。下面内容仅供开发者、自定义工作流作者和验收测试人员参考。

---

<br>

## 开发者与技术参考（非技术用户可跳过）

以下章节面向需要**自定义 Agent、编写工作流、排查退出码、运行自动化测试或理解底层一致性机制**的开发者与测试人员。

### 一、目录布局与数据持久化

`VIDEOFLOW_HOME` 默认为 `~/.videoflow`，解析路径**必须位于仓库目录之外**。所有内容均落在文件系统，无外部数据库依赖：

```text
$VIDEOFLOW_HOME/
├── config.json                 # Agent CLI 配置（整份覆盖默认值）
├── cas/sha256/<ab>/<64-hex>    # 只读 SHA-256 内容寻址对象存储（0o444）
└── projects/<project-id>/
    ├── brief.txt               # 主题/需求文本
    ├── pipeline/
    ├── metadata/               # research / proposal / script / scene_plan / asset_manifest / dependency_index / incremental_edits
    ├── assets/                 # generated/、audio/、subtitles/captions.srt
    ├── renders/                # final.mp4、clips/scene_NN.mp4
    └── .vf/
        ├── project.json        # 当前阶段、HEAD、锁定的 workflowCommit
        ├── cost-ledger.json    # 原子写回的费用账本（跨 checkout 保留）
        ├── snapshots/<id>.json # 不可变快照清单
        └── diagnostics/last-failure.json
```

### 二、完整 CLI 命令与界面入口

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
vf budget <project-id> [--set <amount> --currency <CODE> | --off]
vf costs <project-id> [--details]
vf costs <project-id> --reconcile <attemptId> --resolution charged|not-charged [--amount <n>] [--reason <text>]
```

> 说明：
> - 当前 `vf --help` 尚未列出 `budget` 与 `costs`，但二者在 v0.3.0 中可直接调用（见 `src/cli.ts`）。
> - `vf tui <project-id>` 需交互式 TTY，支持 `/help`、`/agent <name>`、`/next`、`/snap <label>`、`/snaps`、`/checkout <snap-id>`、`/quit` 及 `Ctrl+C` 中止运行。
> - `vf gui` 默认仅绑定 `127.0.0.1`，无用户认证，拒绝跨源请求，素材与音视频走 HTTP Range / 206，运行日志走 SSE。
> - `vf gc` 默认 dry-run，加 `--apply` 才真正回收未引用 CAS 对象；任一快照损坏时中止回收。

### 三、自定义 Agent CLI（`config.json`）

`$VIDEOFLOW_HOME/config.json` 会整份替换默认 Agent 配置。缺省配置为 `claude`、`codex`、`gemini`（默认 `claude`）：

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

- Agent 子进程的工作目录是**工程目录**而非仓库根，因此 `cmd`/`args` 中的脚本路径须写**绝对路径**。
- 手动工作流运行前需先填写 `init` 生成的 `brief.txt`；同一工程同时只允许一个运行实例（并发争用 CLI 返回 `16`，GUI 返回 HTTP `409`）。

### 四、声明式工作流（`.wf.md`）与门禁语义

内置示例见 [workflows/animated-explainer.wf.md](workflows/animated-explainer.wf.md)。

- **格式约束**：YAML frontmatter 含 `name`、`description`、`defaults`（含 `snapshot`）；正文仅允许 `## Overview` 与顺序的 `## Stage: <id>`；每阶段恰好一个 `yaml contract` 块（`outputs`、`gate: auto | human`、可选 `snapshot`、`tools`），子标题仅允许 `### Instructions` 与 `### Constraints`。
- **历史锁定**：`vf workflows` 读磁盘；`vf init` / `vf create` 将当前 Git `HEAD` 钉入 `workflowCommit`，之后始终从该提交读取工作流定义。自定义 `.wf.md` 必须先 `git commit`，且必须保留对应提交历史。

| 阶段 | `animated-explainer`（手动） | `animated-explainer-local`（自动） | 自动快照 | 产物契约 |
| --- | --- | --- | --- | --- |
| `research` | `auto` | `auto` | 否 | `metadata/research.json`、`metadata/proposal.json` |
| `script` | `human` | `auto` | 是 | `metadata/script.json`、`metadata/scene_plan.json` |
| `assets` | `human` | `auto` | 是 | `metadata/asset_manifest.json`、`assets/audio/*`、`assets/generated/*`（本地版含 `assets/subtitles/captions.srt`） |
| `render` | `human` | `auto` | 是 | `renders/final.mp4` |

### 五、增量索引、0.2.0 兼容路径与预算账本机制（T10–T12）

- **依赖索引三种状态**：
  - `valid`：已有可信 `metadata/dependency_index.json`，仅重建变更节点及其受影响下游（下游标记 `conditional`）。
  - `reconstructed`（**0.2.0 可信历史**，即新建且从未经过 `checkout` 的 0.2.0 工程）：首次编辑安全补齐 `renders/clips/scene_NN.mp4` 而不重录配音（`Voice rebuilds: 0`），未编辑镜头图像与全部 WAV/字幕哈希保持不变。
  - `untrusted`（**经 `checkout` 触发 L7** 或索引不可信）：预览前披露全量重建范围（全部图像、配音、片段、字幕、manifest、compose）与潜在费用，取消零写入。
- **预算与账本保证**：
  - 开启预算上限后，预估超额（`BUDGET_EXCEEDED`）、未知单价/币种不兼容（`PRICE_UNKNOWN`）、账本待对账（`RECONCILIATION_REQUIRED`）均在执行前拒绝（调用次数 `0`，`HEAD` 与账本不变）；`STALE_PLAN` 拦截过期确认。
  - GUI 拒绝归因：仅当单一受影响节点匹配拒绝原因时返回 `shotId` / `nodeId`（如 `scene_03` / `image:scene_03`）；多原因或账本级拒绝时省略具体节点。
  - 跨进程并发预留仅放行可负担方；瞬时错误可去重重试仅结算一次；发送前崩溃释放预留，已受理但扣费不明时保留预留并标记待对账。

### 六、T7 本地隔离冒烟

```sh
export PATH="$(brew --prefix ffmpeg-full)/bin:$PATH"
npm run smoke:local
```

本地隔离运行器固定使用本地模型 `qwen3.5:9b`（定义于 `src/local-smoke.ts` 与 `src/local-isolation.ts`），不读取 `config.json`。发送提示前必须全部通过四项 OS 级隔离预检（否则以退出码 `20` 终止、不调用模型）：
1. **Seatbelt 网络隔离**：Codex 与 Ollama 两棵进程树均通过 `sandbox-exec` 拒绝非 loopback 出站；Codex 仅放行专用 Ollama 端口，Ollama 拒绝连 GUI `11434` 及系统代理端口。
2. **专用监听归属**：专用 `ollama serve` 监听 `127.0.0.1:<fresh-port>`，经 `lsof` 证实归属该子进程 PID。
3. **本地权重摘要**：核对当前登录用户默认 `~/.ollama/models` 磁盘 manifest 的完整 64 位 SHA-256 与 `/api/tags` 一致（忽略自定义 `OLLAMA_MODELS`），`/api/show` 无远程模型；禁止 `pull` / 云登录。
4. **白名单环境与禁云**：`OLLAMA_NO_CLOUD=1`、显式 `NO_PROXY=127.0.0.1,localhost,::1`、隔离 `HOME`/`CODEX_HOME`，不继承任何密钥或代理环境变量。

### 七、退出码速查

| 退出码 | 阶段 / 含义 | 排查方向 |
| --- | --- | --- |
| `4` | 校验失败（含对人工门禁工作流调用 `vf resume`） | 检查参数或改用 `vf run` + `vf next` |
| `13` | `vf create` 目标工程已存在 | 更换 `--project <id>` 或使用 `vf resume` |
| `16` | 工程运行锁并发冲突 | 等待当前运行结束或清理已死进程锁 |
| `17` | 增量编辑计划过期（`STALE_PLAN`） | 重新预览后再确认执行 |
| `18` | 预估超预算拦截（`BUDGET_EXCEEDED`） | 检查 `vf budget` / `vf costs` 调整上限或取消操作 |
| `19` | 未知单价或币种不兼容拦截（`PRICE_UNKNOWN`） | 确认计价配置与币种，或使用 `vf budget <project-id> --off` 关闭预算上限（关闭后不再拦截未知单价） |
| `20` | `preflight` 失败（工具/滤镜/隔离/权重未证实） | 检查 `ffmpeg-full`（`subtitles`/`libx264`/`aac`）、`codex`（`0.177+`）、`ollama`（`0.40+`）及 `~/.ollama/models` 中的本地 `qwen3.5:9b` 权重 |
| `21` | 本地 Agent 非零退出或超时 | 检查专用 loopback 监听、本地 `qwen3.5:9b`、`CODEX_OSS_BASE_URL`/`NO_PROXY` |
| `22` | 脚本缺失、JSON 损坏或 schema 校验失败 | 查看 `.vf/diagnostics/last-failure.json`（已脱敏） |
| `23` | 媒体合成、缺素材、静音或解码失败 | 检查 `say -v Tingting`、`ffmpeg-full` 及 `.vf/diagnostics/last-failure.json` |
| `24` | 账本待对账拦截（`RECONCILIATION_REQUIRED`） | 使用 `vf costs <project-id> --reconcile <attemptId> --resolution charged\|not-charged [--amount <n>] [--reason <text>]` 完成对账 |
| `25` | 费用账本损坏（`LEDGER_CORRUPT`） | 检查或从备份恢复 `projects/<id>/.vf/cost-ledger.json` |

### 八、自动化测试

```sh
# 类型检查、构建与全量离线单测（不联网、不读密钥、不启动大模型）
npm run typecheck && npm run build && npm test

# 专项测试套件
node --test dist-test/test/local-smoke.test.js dist-test/test/local-explainer.test.js
T9_REAL_MEDIA=1 node --test dist-test/test/resume-retry.test.js
node --test dist-test/test/incremental.test.js
node --test dist-test/test/budget.test.js dist-test/test/t12-audit-regression.test.js dist-test/test/gui.test.js
```

### 九、版本与交付对照

| 版本 / 议题 / PR | 对应能力 |
| --- | --- |
| v0.1.0 · ISSUE-88 / [#1](https://github.com/minosniu/VideoFlow/pull/1) | 仓库脚手架、Node ≥22、Home 边界 |
| v0.1.0 · ISSUE-89 / [#2](https://github.com/minosniu/VideoFlow/pull/2) | SHA-256 CAS、不可变快照、选择性保留与 `gc` |
| v0.1.0 · ISSUE-90 / [#3](https://github.com/minosniu/VideoFlow/pull/3) | `.wf.md` 解析、`workflows` 读磁盘、Git `HEAD` 锁定 |
| v0.1.0 · ISSUE-91 / [#4](https://github.com/minosniu/VideoFlow/pull/4) | CLI 完整生命周期、`config.json`、阶段产物检查 |
| v0.1.0 · ISSUE-92 / [#5](https://github.com/minosniu/VideoFlow/pull/5) | `vf tui` 终端界面与交互式检出 |
| v0.1.0 · ISSUE-93 / [#6](https://github.com/minosniu/VideoFlow/pull/6) | `vf gui` 本机网页界面（HTTP Range / SSE） |
| v0.2.0 · ISSUE-94–97 / [#11](https://github.com/minosniu/VideoFlow/pull/11) | T7 本地隔离冒烟、T8 一句话全自动生成（`vf create`）、T9 断点恢复与修复（`vf resume`） |
| v0.3.0 · ISSUE-98–101 / [#15](https://github.com/minosniu/VideoFlow/pull/15) | T10 分镜增量重建、T11 网页分镜自然语言编辑与回滚、T12 预算上限与原子成本账本 |
| v0.4.0 · ISSUE-102–106 / [#17](https://github.com/minosniu/VideoFlow/pull/17), [#18](https://github.com/minosniu/VideoFlow/pull/18), [#19](https://github.com/minosniu/VideoFlow/pull/19) | OpenMontage animated-explainer v2.0 集成（原生 Schema 校验、提案检查点、审核与费用护栏）、Agent 30 分钟超时与进度心跳、本地 Ollama 迁移至 `qwen3.5:9b` |

## Timeout Guardrails (v0.4.0)

- Stage runs default to a 30-minute timeout (`1800s`), configurable via `--timeout <sec>`, `VF_AGENT_TIMEOUT_SEC`, or `agents.<name>.timeoutSec` (positive integers only; precedence: CLI flag > env > profile > default).
- Timed-out runs escalate `SIGINT` → `SIGTERM` → `SIGKILL` to the child process group, release `.vf/run.lock`, mark the ledger attempt `reconciliation_required` (`agent_timeout`), leave stage and HEAD unchanged, and exit with code `27` (`AGENT_TIMEOUT`).
