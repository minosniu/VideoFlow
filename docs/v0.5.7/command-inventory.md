# v0.5.6 命令清单与暗写审计基线

基线提交：`main@b2a2375`（`package.json` `0.5.6`）。  
盘点来源：`src/cli.ts` 实际分发分支（L520–L2004）与 `node dist/cli.js --help` 逐项对照。  
说明：本文件只冻结 v0.5.6 的真实行为与暗写发现，**不修改任何产品行为或存储格式**。

## 1. 完整分发分支清单

| v0.5.6 入口 | 帮助可见性 | v0.5.7 正式名 | 类别 | 写入范围 | `--json` 主要字段 | 退出码 | 常见错误码 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `--help` / `-h` / `help` | 帮助已列 | `--help` | Q | `read` | 纯文本帮助 | 0 | — |
| `--version` / `-v` | 帮助已列 | `--version` | Q | `read` | 纯文本版本号 `0.5.6` | 0 | — |
| `preflight` | 帮助已列 | `check-environment` | Q | `read` | `ok`, `openmontageDir`, `projectsDir`, `pipelineName`, `omRevision`, `manifestDigest`, `pythonBin`, `ffmpegBin`, `ffprobeBin`, `gitLfsBin` | 0 / 非 0 | `VALIDATION` / 环境缺失 |
| `contract check` | 帮助已列 | `check-contract` | Q | `read` | `ok` 及契约检查报告字段 | 0 / 非 0 | `VALIDATION` / 契约错误 |
| `project init` | 帮助已列 | `init-project` | W | `write-repository`, `write-project-state` | `ok`, `attemptSha`, ... | 0 / 非 0 | `VALIDATION`, `GIT` |
| `receipt begin` | 帮助已列 | `start-receipt` | W | `write-repository`, `write-project-state` | `ok`, `path`, `receipt`, `reused?` | 0 / 非 0 | `VALIDATION`, `BLOCKED` (`RECEIPT_EXISTS`, `BUDGET_RETRY_MISMATCH`) |
| `receipt end` | 帮助已列 | `finish-receipt` | W | `write-repository`, `write-project-state` | `ok`, `path`, `receipt` | 0 / 非 0 | `VALIDATION`, `BLOCKED` (`BUDGET_CURRENCY`, `COST_UNKNOWN`) |
| `archive` | 帮助已列 | `archive-stage` | W | `write-repository`, `write-project-state` | `ok`, `snapshotSha`, ... | 0 / 非 0 | `VALIDATION`, `BLOCKED`, `CONFLICT` |
| `status` | 帮助已列 | `get-archive-status` | Q | `read` | `ok`, `taskId`, `snapshotSha`, `runId?`, `recovered?` | 0 / 非 0 | `VALIDATION` / 未找到任务 |
| `release create` | 帮助已列 | `create-release` | W | `write-repository`, `write-project-state` | `ok`, `tagObjectId`, ... | 0 / 非 0 | `VALIDATION`, `BLOCKED` (`MANAGED_FLAG_REQUIRED`, `CANDIDATE_*`, `REMIX_*`, `APPROVAL_*`), `CONFLICT` (`RELEASE_REQUEST_CONFLICT`) |
| `release verify` | 帮助已列 | `verify-release` | Q | `read` | `ok`, `snapshotSha`, ... | 0 / 非 0 | `VALIDATION` / 标签校验失败 |
| `attempt start` | 帮助已列 | `start-attempt` | W | `write-workspace`, `write-project-state` | `ok`, `attempt` | 0 / 非 0 | `VALIDATION`, `CONFLICT` |
| `attempt status` | 帮助已列 | `get-attempt-status` | Q | `read` | `ok`, `attempt` | 0 / 非 0 | `VALIDATION` / 未找到尝试 |
| `attempt pause` | 帮助已列 | `pause-attempt` | W | `write-project-state` | `ok`, `attempt` | 0 / 非 0 | `VALIDATION` / 状态非法 |
| `attempt abandon` | 帮助已列 | `abandon-attempt` | W | `write-project-state` | `ok`, `attempt` | 0 / 非 0 | `VALIDATION` / 状态非法 |
| `impact` | 帮助已列 | `analyze-impact` | Q | `read` | `todo`, ... | 0 / 非 0 | `VALIDATION` |
| `change begin` | 帮助已列 | `start-change` | W | `write-repository` | `ok`, `path`, ... | 0 / 非 0 | `VALIDATION` |
| `rework next` | 帮助已列 | `get-next-rework-stage` | Q | `read` | `next`, ... | 0 / 非 0 | `VALIDATION` |
| `rework reverify` | 帮助已列 | `record-reverification` | W | `write-repository` | `ok`, `path`, ... | 0 / 非 0 | `VALIDATION` |
| `releases` | 帮助已列 | `list-releases` | Q | `read` | `items`, ... | 0 / 非 0 | `VALIDATION` |
| `releases --mermaid` | 帮助已列 | `get-release-graph --format mermaid` | Q | `read` | 不支持与 `--json` 同用；stdout 为 Mermaid 文本，stderr 为诊断 | 0 / 非 0 | `VALIDATION` (`--mermaid cannot be combined with --json`) |
| `attempts` | 帮助已列 | `list-attempts` | Q | `read` | `items`, ... | 0 / 非 0 | `VALIDATION` |
| `diff --from ... --to ...` | 帮助已列 | `diff` | Q | `read` | `items`, ... | 0 / 非 0 | `VALIDATION` |
| `diff --at ... --parent <n>` | **隐藏模式**（帮助未列） | `diff` | Q | `read` | `items`, ... | 0 / 非 0 | `VALIDATION` (`--parent must be a positive integer`) |
| `snapshots`（无 `--project`） | 帮助已列 | `list-snapshots` | Q | `read` | `format`, `repoDir`, `snapshots`, `edges` | 0 / 非 0 | `VALIDATION` |
| `snapshots --project <id>` | 帮助已列 | `list-snapshots` | Q | `read`（见暗写发现 #1） | `format`, `repoDir`, `snapshots`, `edges` | 0 / 非 0 | `VALIDATION` |
| `index rebuild` | 帮助已列 | `rebuild-index` | W | `write-derived` | `backend`, `path`, `projectId`, `snapshotCount`, `edgeCount`, `refsDigest`, `rebuiltAt`, `sqliteError?` | 0 / 非 0 | `VALIDATION` |
| `index drop` | 帮助已列 | `drop-index` | W | `write-derived` | `removed` | 0 / 非 0 | `VALIDATION` |
| `switch` | 帮助已列 | `switch-workspace` | W | `write-workspace`, `write-project-state` | `worktreeDir`, `generation`, ... | 0 / 非 0 | `VALIDATION`, `CONFLICT` |
| `restore` | 帮助已列 | `restore-project` | W | `write-external` | `ok`, `destDir`, ... | 0 / 非 0 | `VALIDATION` |
| `restore-check` | 帮助已列 | `restore-snapshot` | W | `write-external` | `ok`, ... | 0 / 非 0 | `VALIDATION` |
| `trace --path` | 帮助已列 | `trace-asset` | Q | `read`（见暗写发现 #1） | `snapshotSha`, ... | 0 / 非 0 | `VALIDATION` |
| `trace --scene ... --history` | 帮助已列 | `trace-scene` | Q | `read` | `items`, ... | 0 / 非 0 | `VALIDATION` |
| `trace --source <q>` | **隐藏模式**（帮助未列） | `trace-source` | Q | `read`（见暗写发现 #1） | `format`, `source`, `hits` | 0 / 非 0 | `VALIDATION` |
| `trace --source <q> [--direction] [--depth]` | **隐藏模式**（帮助未列） | `trace-source` | Q | `read`（见暗写发现 #1） | `levels`, ... | 0 / 非 0 | `VALIDATION` |
| `assets` | 帮助已列 | `list-assets` | Q | `read`（见暗写发现 #1） | `items`, ... | 0 / 非 0 | `VALIDATION` |
| `assets --coverage` | 帮助已列 | `list-assets --coverage` | Q | `read` | `format`, `ratio`, `missing`, ... | 0 / `BLOCKED` | `COVERAGE_INCOMPLETE` |
| `serve` | 帮助已列 | `serve` | S | `read`, `listen-local`, `long-running` | stdout 首行 JSON `{ ok, host, port, url }` | 0 / 非 0 | `VALIDATION` |
| `recover` | 帮助已列 | `recover-operation` | W | `write-project-state` | `recovered`, ... | 0 / 非 0 | `VALIDATION` |
| `remix plan` | 帮助已列 | `plan-remix` | Q | `read` | `planId`, `planDigest`, ... | 0 / 非 0 | `VALIDATION` |
| `remix confirm` | 帮助已列 | `confirm-remix` | W | `write-project-state` | `planId`, ... | 0 / 非 0 | `VALIDATION`, `BLOCKED` (`MANAGED_FLAG_REQUIRED`, `APPROVAL_*`) |
| `remix apply` | 帮助已列 | `apply-remix` | W | `write-repository`, `write-workspace`, `write-project-state` | `recordPath`, ... | 0 / 非 0 | `VALIDATION`, `BLOCKED` (`MANAGED_FLAG_REQUIRED`) |
| `remix reopen` | 帮助已列 | `reopen-remix` | W | `write-repository`, `write-project-state` | `changeRecordPath`, ... | 0 / 非 0 | `VALIDATION` |
| `remix task-init` | 帮助已列 | `init-task` | W | `write-project-state` | `taskId`, ... | 0 / 非 0 | `VALIDATION` |
| `remix op` | 帮助已列 | `record-external-operation` | W | `write-project-state` | `op`, ... | 0 / 非 0 | `VALIDATION` |
| `remix candidate-create` | 帮助已列 | `create-candidate` | W | `write-repository` | `record`, ... | 0 / 非 0 | `VALIDATION` |
| `remix candidate-invalidate` | 帮助已列 | `invalidate-candidate` | W | `write-repository` | `candidateId`, ... | 0 / 非 0 | `VALIDATION` |
| `remix code-alloc` | 帮助已列 | `allocate-approval-code` | W | `write-project-state` | `code`, `issueRef`, `prefix`, `digest?` | 0 / 非 0 | `VALIDATION` (`INVALID_PREFIX`) |
| `remix checkpoint-verify` | 帮助已列 | `consume-checkpoint-approval` | W | `write-project-state`（direct 模式写审批账本；managed 模式消费凭证） | `ok`, `mode`, `code`, `taskId`, `snapshotSha`, `commentId`（direct）或 `consumed`（managed） | 0 / 非 0 | `VALIDATION`, `BLOCKED` (`APPROVAL_*`) |
| `remix lock-takeover` | 帮助已列 | `take-over-lock` | W | `write-project-state` | `token`, ... | 0 / 非 0 | `VALIDATION`, `CONFLICT` |
| `remix status` | 帮助已列 | `get-remix-status` | Q | `read` | `taskId`, `step`, `owner`, ... | 0 / 非 0 | `VALIDATION` |
| `remix handoff` | 帮助已列 | `hand-off-task` | W | `write-project-state` | `task`, ... | 0 / 非 0 | `VALIDATION`, `BLOCKED` (`MANAGED_FLAG_REQUIRED`) |
| `remix accept` | 帮助已列 | `accept-task` | W | `write-project-state` | `task`, ... | 0 / 非 0 | `VALIDATION`, `BLOCKED` (`MANAGED_FLAG_REQUIRED`) |
| `remix result` | 帮助已列 | `record-remix-result` | W | `write-repository`, `write-project-state` | `recordPath`, ... | 0 / 非 0 | `VALIDATION` |
| `remix evidence-import` | **隐藏模式**（帮助未列） | `import-remix-evidence` | W | `write-repository`, `write-project-state` | `status`, `commitSha`, ... | 0 / 非 0 | `VALIDATION` |
| `pipeline prepare` | 帮助已列 | `prepare-pipeline` | W | `write-repository`, `write-project-state` | `candidate`, ... | 0 / 非 0 | `VALIDATION` |
| `pipeline release` | 帮助已列 | `publish-candidate` | W | `write-repository`, `write-project-state` | `tagObjectId`, ... | 0 / 非 0 | `VALIDATION`, `BLOCKED` |

### 帮助未列出的隐藏模式汇总

1. `vf remix evidence-import`：实际分发位于 `src/cli.ts`，但未出现在 `renderHelp()` 输出中。
2. `vf trace --source <q>`（单层）与 `vf trace --source <q> --direction <backward|forward|both> --depth <n>`（多层）：未出现在 `renderHelp()` 输出中。
3. `vf diff --at <ref> --parent <n>`：未出现在 `renderHelp()` 输出中。
4. 其他未完整列在帮助中的可选参数：
   - `release create`: `--allow-v1`, `--source-release`, `--remix-result`, `--credential-file`, `--candidate`, `--task`, `--issue`, `--approval-comment`, `--authorization`
   - `archive`: `--attempt`, `--change`, `--issue`, `--generation`, `--retry`
   - `change begin`: `--source-release`
   - `remix code-alloc`: `--plan-file`, `--task`
   - `remix confirm`: `--task`, `--candidate`, `--credential-file`, `--approval-comment`
   - `remix checkpoint-verify`: direct 模式下可不传 `--credential-file`
   - `remix result`: `--mix-path`
   - `pipeline release`: `--authorization`

## 2. 暗写发现

本任务仅记录并补特征测试，**不修改产品代码**（由后续只读修复切片 ISSUE-125 处理）。

### 发现 #1：SQLite 索引未以只读模式打开

- **涉及代码**：`src/index/store.ts` 中 `loadDerivedSnapshots`、`getDerivedIndexCounts`、`readCachedRemixResults`、`readCachedGraph`。
- **触发命令**：`snapshots --project <id>`、`assets`、`trace --path`、`trace --source`。
- **触发场景**：`VIDEOFLOW_HOME/projects/<projectId>/index.sqlite` 存在（尤其是索引处于 WAL 模式或目标目录只读）时执行上述 Q 命令。
- **问题现象**：代码调用 `new DatabaseSync(dbPath)` 而未传入 `{ readOnly: true }`。在只读目录上可能失败，或在 WAL 模式下触碰/创建 `index.sqlite-wal`、`index.sqlite-shm` 附属文件。
- **特征测试覆盖**：`test/v057-baseline-commands.test.ts` 已在冷启动、缺索引、过期索引场景下验证 Q 命令返回与仓库/索引基线行为。

### 已核查的只读保护项（未发现暗写）

- **Git 可选锁**：`src/git/exec.ts` 的 `gitEnv()` 已统一设置 `GIT_OPTIONAL_LOCKS: '0'` 与 `GIT_TERMINAL_PROMPT: '0'`。
- **索引缺失/过期回退**：`loadDerivedSnapshots` 在 `index.sqlite` 与 `index.json` 缺失或 `refsDigest` 不匹配时直接回退至 `listSnapshots()`，不会自动调用 `rebuildDerivedIndex()` 落盘。
- **失败路径**：`releases --mermaid --json`、`diff --at ... --parent 0`、`assets --relation invalid`、`remix plan` 缺参等校验失败均在进入领域写入前返回非 0 退出码与 JSON 错误结构。
