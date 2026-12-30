---
name: videoflow
description: 在 Git/LFS 视频项目中协助用户初始化仓库、建库、整理项目目录、找回上一版素材、混用几次提交、只换旁白、另存试剪、批准发布。
min_vf_version: "0.5.32"
---

# VideoFlow Skill

`/api/save/plan` 支持可选 `drops`（见 `examples/save-plan-request-drops.json`）。

本 Skill 使用 VideoFlow 现有命令集（`vf init`、`vf serve`、`vf save`、`vf releases`、`vf release`）。若 `vf release` 不可用，立即停止并汇报。

触发词：初始化仓库、建库、整理项目目录、开新片、换风格试剪、对比找回、混编回灌、查版本血缘。

## 权限边界（Scopes）

| 用户指令示例 | 允许操作 | 禁止操作（反例） |
|---|---|---|
| “找给我看” / “帮我找回上一版素材” | 只读查询 `/api/snapshots`、`/api/show`、`/api/media` | 不调用 `/api/save/plan`、不执行 `vf save`、不修改工作区 |
| “初始化仓库” / “建库” / “整理项目目录” | 任意目标均可只读预览；仅在起始不在 Git 内的项目中，按 [references/repo-init.md](references/repo-init.md) 对移动、初始化、额外 LFS 规则和首次提交分别审批后写入；用户明确授权后，按 `repo-init.md` §3A 改写文本引用（代码/文档/校验和/清单） | 不写入已有仓库（含 unborn）；不覆盖或删除文件；未经 §3A 授权不改写文档、代码、清单；任何情况下不编辑媒体或二进制文件；不手工编辑 Git 元数据、hooks 或标准规则（§5 经审批的 `.gitattributes` 追加除外）；不改身份或全局配置；不 push、打标签或上传 |
| “用 B 做一版” / “混用几次提交” / “只换旁白，另存试剪” | 生成保存计划、提交试剪快照、调用 `vf save --paths` | 不自动打发布标签，不覆盖未授权路径 |
| “批准试剪 2 发布为 V6” | 执行 `vf release --repo <dir> --sha <full-sha> --tag V6 [-m <msg>] --json` 创建本地附注标签（退出码 4/30/27/1；Ctrl-C 后须先核验再重试）；不可用时停止并汇报 | 不更改其他标签，不强制覆盖，不 push/上传 |
| “继续” | 仅在用户明确放行时继续当前已授权步骤 | 修改意见或疑问须先修订并重新确认，不自动放行；不扩大权限范围，不自动从“试剪”升级到“发布” |

## 标准工作流

### 1. 环境预检（Preflight）
确认仓库路径、当前分支、`HEAD`、`vf`、`git` 与 `git-lfs` 均可用。初始化仓库或整理项目目录时，按 [references/repo-init.md](references/repo-init.md) 执行（先 `vf init --dry-run --json` 预览，逐步审批）；新项目尚无分支或 `HEAD`，不适用下述分支/`HEAD` 检查。读取本文件 frontmatter 的 `min_vf_version`，并运行 `vf --version`。两者都必须是 `X.Y.Z` 或 `X.Y.Z-rc.N`（不带 `v`）。任一缺失或格式无法识别时，在任何写入前停止并汇报。按主、次、修订号逐段做数值比较，不得按字符串比较。基础版本相同时，`-rc.N` 早于正式版；候选号按数值比较。已安装版本低于 `min_vf_version` 时停止，并汇报所需版本和已安装版本。若已有可用的 `vf serve` URL，直接复用。每次写入前重新核对工作区、分支、预期 `HEAD` 与目标路径。

### 2. 只读检索（Lookup）
1. `GET /api/snapshots` 获取提交列表与 `headSha` / `headRef` / `workspaceId`。
2. `GET /api/show?sha=<fullSha>` 获取该提交下由 `filter=lfs` 判定的素材列表。
3. `GET /api/media?sha=<fullSha>&path=<p>&oid=<oid>` 读取本地 LFS 对象字节。
- 对象缺失或 OID 不一致时立即停止，严禁以工作区同名文件替代。
- 相同 OID 去重并保留全部来源；同名不同内容素材显式编号区分。

### 3. 计划与提交（Plan & Commit）
- `POST /api/save/plan`：同源请求（`Host`/`Origin` 为 `http://127.0.0.1:<port>`，`Content-Type: application/json`），请求体仅包含 `workspaceId` 与 `items`（不得传入 `message` 或 `requestId`）。响应体即为 `plan`。
- 保存计划文件：精确包含 `requestId`、`message`、`planHash`、`plan` 四个键。
- 执行 `vf save --repo <dir> --plan <file.json> --json` 提交快照。
- 详见 [api-walkthrough.md](references/api-walkthrough.md) 与 `examples/*.json`。

### 4. 试剪导出（Cut）
使用外部制作工具完成导出后，仅针对本轮改动路径执行 `vf save --repo <dir> --paths <paths...> --expect-head <sha> --expect-ref <ref> --message <msg> --json`。对照导出产物与清单文件双重校验。向用户交付审片结果时，同时提供代理 MP4 附件与不含 token 的 `<preview-url>/?sha=<fullSha>&filter=all` 链接（注意：`http://localhost:<port>` 仅在运行机器本机可访问）。如使用可选集成工具，请按下方路由表按需读取对应集成文档。

### 5. 发布定义（Publish）
发布是指为**用户已明确批准的试剪提交**创建**本地附注标签（annotated tag）**：
- 不生成额外提交。
- 不执行 `git push` 或任何外部上传。
- 不使用 `-f` 强制覆盖已有标签。
- 完整审批核对、记录模板、标签回读与异常恢复流程见 [publish-and-recovery.md](references/publish-and-recovery.md)。

## 按需加载路由

组合任务按实际步骤加载文档；普通版本管理任务不得仅因用户要求“保存”或“发布”就加载集成流程。

| 用户任务 | 需要读取的文档（相对于 `skills/videoflow/`） |
| --- | --- |
| 初始化仓库、整理项目目录、首次提交 | 读取 [references/repo-init.md](references/repo-init.md) |
| 检索、预览、选材和保存 | 按需读取 [references/api-walkthrough.md](references/api-walkthrough.md) |
| 发布、回读和异常恢复 | 按需读取 [references/publish-and-recovery.md](references/publish-and-recovery.md) |
| OpenMontage 制作 | 读取 [integrations/openmontage/cold-start.md](integrations/openmontage/cold-start.md)；处理制作提示词时，再读取 [integrations/openmontage/prompt-routing.md](integrations/openmontage/prompt-routing.md) |
| Multica 部署或调度 | 读取 [integrations/multica/setup.md](integrations/multica/setup.md) |
| 联合验收 | 读取 [integrations/acceptance-template.md](integrations/acceptance-template.md) 和本次验收涉及的工作流文档 |

## 参考文档

- [repo-init.md](references/repo-init.md) — 建库流程：预览、移动、初始化、首次提交与核验
- [api-walkthrough.md](references/api-walkthrough.md) — 完整 HTTP API 与 CLI 调用步骤
- [publish-and-recovery.md](references/publish-and-recovery.md) — 6 个关键节点记录模板、发布步骤与异常处理表
- [integrations/multica/setup.md](integrations/multica/setup.md) — 可选：Multica Agent 部署与依赖清单
- [integrations/openmontage/cold-start.md](integrations/openmontage/cold-start.md) — 可选：OpenMontage 冷启动制作规范
- [integrations/openmontage/prompt-routing.md](integrations/openmontage/prompt-routing.md) — 可选：OpenMontage 提示词路由、防漂移检查与反例禁令
- [integrations/acceptance-template.md](integrations/acceptance-template.md) — 可选：联合验收记录模板

## 来源记录与发布图谱

- `saveCartPlan` records reused LFS assets in `.videoflow/sources.json` (version 1, raw JSON via `--no-filters`, increment-only).
- Untagged `sourceSha` commits not reachable from any `refs/tags` or `refs/heads` are pinned to `refs/videoflow/sources/<sha>`.
- Use `vf releases --repo <dir> [--mermaid|--json]` or `GET /api/graph/releases` to inspect release ancestry (`-->`) and LFS asset reuse (`-.->`) read-only.
- Use `GET /api/release/preview` (read-only) to inspect diff counts against nearest upstream annotated tags and unmaterialized local LFS objects before publishing.

## 远程预览与并发写入安全

- `vf serve` supports repeatable `--public-origin <https://host>` (requires `VF_ACCESS_TOKEN`, min 16 bytes) and `--read-only`, with browser cookie login (`POST /api/auth/login`, for human reviewers only; agents must not read or transmit `VF_ACCESS_TOKEN`) and `GET /api/revision` polling.
- `vf save --paths` supports `--expect-head <sha>` and `--expect-ref <HEAD|refs/heads/...>` to prevent HEAD drift under concurrent edits.
- Pin failures emit `SOURCE_PIN_FAILED` warning without aborting manifest/index sync or record cleanup.

## 只读产物查看

- `GET /api/show` includes `textArtifacts` (non-LFS text files under `artifacts/` and `.videoflow/sources.json`).
- `GET /api/artifact?sha=<fullSha>&path=<p>` serves read-only text artifacts with `X-Content-Type-Options: nosniff` and `Cache-Control: no-store`.

## Apply 与 Save
Keep add-to-cart, apply, and save separate. `vf save --plan` returns `syncStatus` (`completed`|`needs_review`), `REQUEST_MISMATCH` (409/exit 30), and `REPLACE_PAIR_INVALID` (409). See `references/api-walkthrough.md`.
