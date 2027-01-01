# VideoFlow

[English](README.md) | 简体中文

**给视频工程加上可视化的版本历史——不用上云，也不用再堆 `最终版_v3_真的最终版.mp4`。**

VideoFlow 运行在本地 Git + Git LFS 仓库之上，为你提供一个浏览器界面：浏览历史版本、并排对比片段、从旧版本里单独取回某条旁白或某个镜头，并为定稿打上标签——全程留在你自己的硬盘上。

---

## 为什么值得关注 VideoFlow？

不管你用剪辑软件（Premiere、达芬奇、剪映），还是用代码 / AI 流水线做视频，只要进入反复修改阶段，很快就会遇到这几个痛点：

- **版本混乱**：文件夹里堆满 `成片_v2_换旁白_最终2.mp4`，过两天就忘了哪版改了什么、哪版才是客户/自己确认过的。
- **回退只能“一刀切”**：你只想找回周二那一版的旁白，或者 `V1` 里的某一个空镜，但其他画面想保留今天的最新改动。
- **对比太费劲**：在系统文件夹里来回切窗口看两个渲染成片，很难快速发现差异。
- **Git 适合管历史，但不适合看视频**：Git + Git LFS 能把每次快照存得很干净，但在终端里没法直接看片、对比镜头或挑素材。

VideoFlow 解决的正是这件事：**底层用 Git + Git LFS 稳妥保存历史，上层给你（以及可选的 AI 助手）一个直观的可视化工作台，安全地看片、对比、混用和定稿。**

---

## VideoFlow 是什么 / 不是什么

| VideoFlow **是什么** | VideoFlow **不是什么** |
| --- | --- |
| 基于 Git + Git LFS 的**本地视频快照浏览器** | **不是剪辑软件（NLE）**——继续用 Premiere、达芬奇、剪映或你的代码/AI 工具剪辑 |
| **可视化素材拾取与对比工具**：并排看片，按需从历史版本取回单个文件 | **不是云盘或 SaaS 审片平台**——素材始终留在本地，不会自动上传或推送到远端 |
| **安全的版本工作流层**：先预览再写入、本地定稿标签（`V1`/`V2`），并支持 AI 助手确认后操作 | **不是逐帧同步审片播放器**——多格同时播放用于快速目视对比，不保证逐帧锁步 |

---

## 如何上手

### 环境要求

- **Git ≥ 2.40**
- **Git LFS**
- **Node.js ≥ 22.13.0**（仅使用 `npm` 安装时需要；一键安装脚本自带 Node 运行时）

### 1. 安装 `vf`

**macOS / Linux：**

```sh
curl -fsSL https://github.com/minosniu/VideoFlow/releases/latest/download/install.sh | sh
vf --version
```

**Windows（PowerShell）：**

```powershell
irm https://github.com/minosniu/VideoFlow/releases/latest/download/install.ps1 | iex
vf --version
```

**或通过 npm 安装：**

```sh
npm i -g videoflow
vf --version
```

<details>
<summary>安装脚本可选参数（固定版本、PATH、卸载）</summary>

- 固定版本：`--version <version>`（或设置 `VF_VERSION=<version>`）
- 不修改 shell 配置文件：`--no-modify-path`（Windows：`-NoModifyPath`）
- 卸载：`--uninstall`（Windows：`-Uninstall`）

</details>

### 2. 初始化视频工程（如果已是 Git + Git LFS 仓库可跳过）

先预览建议的目录结构、`.gitattributes` 和 `.gitignore` 规则，确认无误再应用：

```sh
vf init --repo <your-project> --dry-run
vf init --repo <your-project>
```

`vf init` 仅在需要时执行 `git init` 和 `git lfs install --local`，不会自动提交或改写历史。应用后用 `git status` 检查并完成首次提交即可。

### 3. 启动并浏览

```sh
vf serve [--repo <your-project>]
```

在浏览器中打开终端打印的本地地址，点击左侧任意提交即可预览素材——**浏览和预览不会修改你的工作区文件。**

---

## macOS 桌面端（Apple Silicon）

Apple Silicon Mac（arm64，最低 macOS 版本随内嵌 Electron 版本而定）可从 GitHub Releases 下载 `VideoFlow-<version>-arm64.dmg` 或 `.zip`。桌面端内置 Node.js 与 `cloudflared`，支持打开/切换 Git + Git LFS 仓库并从菜单栏发起只读分享。

打开前请使用 `SHA256SUMS` 校验下载文件：

```sh
shasum -a 256 -c SHA256SUMS
```

由于默认发布包使用 ad-hoc 签名（`Signature=adhoc`），首次打开时 macOS 可能提示 Gatekeeper 警告。请在 **系统设置 → 隐私与安全性 → 仍要打开** 中放行；**不要**全局关闭 Gatekeeper 或手动移除 quarantine 属性。如需纯命令行方式，可使用 `npm i -g videoflow`。

---

## 日常怎么用

### 浏览历史与并排对比
- 在左侧**提交图**中切换历史版本，可用 **仅发布 / 全部提交** 筛选定稿节点；双击提交行或标签即可切换过去。
- 点击 **一键对比** 将历史版本与当前工作区并排展示，或点击 **加入网格** 同时查看最多 4 路视频，并用 **全部播放 / 全部暂停** 统一控制。
- 如果素材提示 **本地缺少素材**，从远端拉取 LFS 对象后刷新即可：
  ```sh
  git lfs fetch origin <full-sha>
  ```

### 从旧版本单独取回镜头或旁白
1. 在任意历史快照中选中素材，加入**购物车**。
2. 选择 **替换当前**（原地替换同名文件）或 **另存副本**（保留原文件并新增一份）。
3. 仅写入新增文件时点击 **应用**；涉及替换、删除或希望生成新快照时点击 **保存 (n)**。

*（在分离 HEAD 状态下保存会自动创建 `draft/...` 分支，详见[开发者指南](docs/developer.md)。）*

### 为定稿打标签
在界面点击 **发布版本**，或运行：

```sh
vf release --repo <your-project> --sha <full-sha> --tag V1 -m "Approved cut"
```

`V1`、`V2` 是你视频工程里的本地 Git 标签，不会推送到远端。

### 远程只读审片分享
需要安装 [`cloudflared`](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/) 并准备一份 VideoFlow 源码检出：

```sh
git clone https://github.com/minosniu/VideoFlow.git
scripts/share-cloudflare.sh --repo <project>
```

默认以**只读模式**分享。请通过不同渠道分别发送链接和访问令牌，按 `Ctrl+C` 停止。详情见[远程分享指南](docs/guides/remote-sharing-cloudflare.md)。

### 配合 AI 助手使用（可选 Skill）
安装 Skill 后，你可以直接对 AI 助手说：
> 「找回 V1 那版的旁白，其余不变。」

助手可以直接浏览和预览，但在执行应用、保存、切换提交或发布标签前，必须先展示计划并征得你的确认。

安装 `videoflow` skill（需要 `npx`，仅提供助手指引，不会安装 `vf` 本身）：

```sh
npx skills add minosniu/VideoFlow
```

安装后新开一个助手会话，确认技能列表中已出现 `videoflow`。如果使用 Multica，请参考 [Multica 安装指南](skills/videoflow/integrations/multica/setup.md)。

---

## 更多资料

- [开发者指南](docs/developer.md) — 架构说明、CLI 参数（含 `vf init` 与 `vf save --strict-lfs`）及分离 HEAD 行为
- [变更日志](CHANGELOG.md)
- [远程分享指南](docs/guides/remote-sharing-cloudflare.md)

## 署名

本项目使用 [Multica](https://github.com/multica-ai/multica) 开发。
