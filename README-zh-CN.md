# VideoFlow

[English](README.md) | 简体中文

VideoFlow 是面向 Git 与 Git LFS 视频工程的本地快照浏览器。你可以浏览历史版本、在浏览器中直接预览素材、并排对比片段、将选中素材取回当前工作区，并为已确认的版本打上本地标签，全程不会推送到远端。

## 快速开始

环境要求：
- **Git ≥ 2.40**
- **Git LFS**
- **Node.js ≥ 22.13.0**（仅 npm 安装需要；一键安装脚本会自动准备自带的 Node 运行时）

使用一键安装脚本安装 `vf`。

macOS / Linux：

```sh
curl -fsSL https://github.com/minosniu/VideoFlow/releases/latest/download/install.sh | sh
vf --version
```

Windows（PowerShell）：

```powershell
irm https://github.com/minosniu/VideoFlow/releases/latest/download/install.ps1 | iex
vf --version
```

可选参数：
- 固定版本（**模板**）：传入 `--version <version>`（或设置 `VF_VERSION=<version>`）。
- 不修改 shell 配置文件：传入 `--no-modify-path`（Windows：`-NoModifyPath`）。
- 卸载：传入 `--uninstall`（Windows：`-Uninstall`）。

也可以通过 npm 安装：

```sh
npm i -g videoflow
vf --version
```

启动你的视频工程（把 `<your-project>` 替换为已有的 Git 工程路径）：

```sh
vf serve [--repo <your-project>]
```

在浏览器中打开终端打印的地址，选择一个快照并预览视频。预览不会修改工作区文件。

## 剪辑常用操作

### 浏览历史版本

在左侧提交图中查看工程历史。使用 **仅发布 / 全部提交** 筛选器专注查看已打标签的版本，或显示全部提交。双击提交行或标签即可切换过去。

如果某个素材显示 **本地缺少素材**，请在工程目录拉取对象后刷新：

```sh
git lfs fetch origin <full-sha>
```

如果远端也没有该对象，则无法预览、应用或保存。

### 并排对比播放

点击 **一键对比**，将历史版本和当前版本同时放入网格。点击 **加入网格** 可继续添加片段（最多同时播放 4 路视频）。使用 **全部播放** 和 **全部暂停** 统一控制播放。注意播放不是逐帧同步的。

### 从历史版本找回镜头

选中素材并加入购物车。选择 **替换当前** 会原地替换同名文件；选择 **另存副本** 会新增一份副本。

点击 **应用** 只会把选中的新增素材写入工作区（勾选了替换或删除时，**应用** 不可用）。需要执行替换、删除或生成新快照时，请点击 **保存 (n)**。

如果在分离 HEAD（detached HEAD）状态下保存，VideoFlow 会新建 `draft/...` 分支；详情见[开发者指南](docs/developer.md)。

### 为定稿打标签

在界面点击 **发布版本**，或运行：

```sh
vf release [--repo <your-project>] --sha <full-sha> --tag V1 -m "Approved cut"
```

这里的 `V1`、`V2` 是你视频工程里的本地标签，不是 VideoFlow 软件发布版本，也不会推送到远端。

### 远程只读审片分享

需要安装 `cloudflared` 并准备一份 VideoFlow 源码检出：

```sh
git clone https://github.com/minosniu/VideoFlow.git
scripts/share-cloudflare.sh --repo <project>
```

在 VideoFlow 源码目录中运行 `scripts/share-cloudflare.sh`。脚本默认为只读模式，审片时请保持该默认设置。请通过不同渠道分别发送访问链接和访问令牌，按 `Ctrl+C` 停止分享。详情见[远程分享指南（中文）](docs/guides/remote-sharing-cloudflare.md)。

### 让 AI 助手帮忙

示例指令：

> 找回 V1 那版的旁白，其余不变。

助手可以直接浏览和预览，不需要你逐次确认。但在执行应用、保存、切换提交或发布标签前，助手必须先展示计划并征得你的确认。

## 安装可选的 Skill

Skill 只提供操作说明，不会自动安装 `vf`。需要本地有 `npx`。

```sh
npx skills add minosniu/VideoFlow
```

选择 `videoflow` 和目标助手。安装完成后，请新开一个助手会话，确认技能列表中出现了 `videoflow`。运行 `vf skill path` 不能证明助手已经安装了该 Skill。

如果使用 Multica，请参考 [Multica 安装指南](skills/videoflow/integrations/multica/setup.md)。

## 更多资料

- [开发者指南](docs/developer.md)
- [变更日志](CHANGELOG.md)
- [远程分享指南（中文）](docs/guides/remote-sharing-cloudflare.md)

## 署名

本项目使用 [Multica](https://github.com/multica-ai/multica) 开发。

## 初始化项目（`vf init`）与严格 LFS 保存

先用 `--dry-run` 预览布局、`.gitattributes` 与 `.gitignore` 变更，再执行应用：

```bash
vf init --repo <dir> --dry-run
vf init --repo <dir>
```

支持参数：`--layout openmontage|minimal`、`--branch <name>`（仅新仓库）、`--lfs-threshold <bytes>`（默认 `262144`）、可重复 `--lfs-ext <ext>`、`--multica` 和 `--json`。`vf init` 仅在需要时执行 `git init` 与 `git lfs install --local`，不会执行 `git add`、提交或迁移历史。应用后请一并检查并暂存移动后的文件与规则文件。也可以通过 `videoflow` skill 引导“初始化仓库/建库”，详见 [`skills/videoflow/references/repo-init.md`](skills/videoflow/references/repo-init.md)。

`vf save --paths` 支持 `--strict-lfs`、`--lfs-threshold <bytes>` 与可重复 `--lfs-ext <ext>`。默认情况下，缺少 LFS 规则的候选文件会在 stderr 输出 `UNTRACKED_LFS_BINARY` 警告；加上 `--strict-lfs` 则在提交前以退出码 `28` 阻断。
