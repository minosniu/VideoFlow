# v0.5.6 → v0.5.7 命令迁移表

本表由 `src/commands/registry.ts` 中的 `COMMAND_REGISTRY` 定义同步维护（由测试校验一致性）。

- **Q**：只读查询，仅声明 `read`。
- **W**：有写入能力的操作，具体写入范围见 `effects`。
- **S**：持续运行的本地服务，启动与浏览不授权改写工程。

## 环境与契约

| v0.5.6 旧入口 | v0.5.7 正式名 | 类别 | effects | 备注 |
| --- | --- | --- | --- | --- |
| `preflight` | `check-environment` | Q | `read` | |
| `contract check` | `check-contract` | Q | `read` | |

## 项目、归档与发布

| v0.5.6 旧入口 | v0.5.7 正式名 | 类别 | effects | 备注 |
| --- | --- | --- | --- | --- |
| `project init` | `init-project` | W | `write-repository`, `write-project-state` | |
| `receipt begin` | `start-receipt` | W | `write-repository`, `write-project-state` | |
| `receipt end` | `finish-receipt` | W | `write-repository`, `write-project-state` | |
| `archive` | `archive-stage` | W | `write-repository`, `write-project-state` | |
| `status` | `get-archive-status` | Q | `read` | |
| `release create` | `create-release` | W | `write-repository`, `write-project-state` | `--request` 改名为 `--request-id` |
| `release verify` | `verify-release` | Q | `read` | |

## 尝试与返工

| v0.5.6 旧入口 | v0.5.7 正式名 | 类别 | effects | 备注 |
| --- | --- | --- | --- | --- |
| `attempt start` | `start-attempt` | W | `write-workspace`, `write-project-state` | |
| `attempt status` | `get-attempt-status` | Q | `read` | |
| `attempt pause` | `pause-attempt` | W | `write-project-state` | |
| `attempt abandon` | `abandon-attempt` | W | `write-project-state` | |
| `attempts` | `list-attempts` | Q | `read` | |
| `impact` | `analyze-impact` | Q | `read` | `--request` 改名为 `--request-file` |
| `change begin` | `start-change` | W | `write-repository` | |
| `rework next` | `get-next-rework-stage` | Q | `read` | |
| `rework reverify` | `record-reverification` | W | `write-repository` | **警告**：虽似查询，但会向仓库写入返工复核记录 |

## 查询与关系图

| v0.5.6 旧入口 | v0.5.7 正式名 | 类别 | effects | 备注 |
| --- | --- | --- | --- | --- |
| `releases` | `list-releases` | Q | `read` | |
| `releases --mermaid` | `get-release-graph` | Q | `read` | 支持 `--format mermaid`（与旧输出字节一致）与 `--json`（与 `GET /api/releases/graph` 同源） |
| `snapshots` | `list-snapshots` | Q | `read` | |
| `assets` | `list-assets` | Q | `read` | |
| `diff`, `diff --at … --parent` | `diff` | Q | `read` | 比较两个快照或与指定父提交的差异 |
| `trace --path` | `trace-asset` | Q | `read` | |
| `trace --scene … --history` | `trace-scene` | Q | `read` | |
| `trace --source` | `trace-source` | Q | `read` | 隐藏模式已补齐，保留 `hits` / `levels` 输出 |

## 工作区、索引与恢复

| v0.5.6 旧入口 | v0.5.7 正式名 | 类别 | effects | 备注 |
| --- | --- | --- | --- | --- |
| `index rebuild` | `rebuild-index` | W | `write-derived` | |
| `index drop` | `drop-index` | W | `write-derived` | |
| `switch` | `switch-workspace` | W | `write-workspace`, `write-project-state` | |
| `restore` | `restore-project` | W | `write-external` | **警告**：向 `--dest` 写入文件，验证失败也可能留有文件 |
| `restore-check` | `restore-snapshot` | W | `write-external` | **警告**：虽似只读检查，但会向 `--dest` 克隆检出文件，验证失败也可能留有文件 |
| `recover` | `recover-operation` | W | `write-project-state` | |

## 混剪、协作与发布流程

| v0.5.6 旧入口 | v0.5.7 正式名 | 类别 | effects | 备注 |
| --- | --- | --- | --- | --- |
| `remix plan` | `plan-remix` | Q | `read` | 只读，不加锁不保存 |
| `remix status` | `get-remix-status` | Q | `read` | |
| `remix confirm` | `confirm-remix` | W | `write-project-state` | |
| `remix apply` | `apply-remix` | W | `write-repository`, `write-workspace`, `write-project-state` | `--request` 改名为 `--request-id` |
| `remix reopen` | `reopen-remix` | W | `write-repository`, `write-project-state` | |
| `remix result` | `record-remix-result` | W | `write-repository`, `write-project-state` | |
| `remix op` | `record-external-operation` | W | `write-project-state` | |
| `remix task-init` | `init-task` | W | `write-project-state` | |
| `remix handoff` | `hand-off-task` | W | `write-project-state` | `--from`/`--to` 改名为 `--from-owner`/`--to-owner` |
| `remix accept` | `accept-task` | W | `write-project-state` | |
| `remix candidate-create` | `create-candidate` | W | `write-repository` | |
| `remix candidate-invalidate` | `invalidate-candidate` | W | `write-repository` | |
| `remix code-alloc` | `allocate-approval-code` | W | `write-project-state` | |
| `remix checkpoint-verify` | `consume-checkpoint-approval` | W | `write-project-state` | **警告**：direct 模式写入审批账本，managed 模式消费一次性凭证；`--request` 改名为 `--comment-id` |
| `remix lock-takeover` | `take-over-lock` | W | `write-project-state` | |
| `remix evidence-import` | `import-remix-evidence` | W | `write-repository`, `write-project-state` | 隐藏模式已补齐 |
| `pipeline prepare` | `prepare-pipeline` | W | `write-repository`, `write-project-state` | |
| `pipeline release` | `publish-candidate` | W | `write-repository`, `write-project-state` | |

## 本地服务

| v0.5.6 旧入口 | v0.5.7 正式名 | 类别 | effects | 备注 |
| --- | --- | --- | --- | --- |
| `serve` | `serve` | S | `read`, `listen-local`, `long-running` | 启动与浏览不授权改写工程 |
