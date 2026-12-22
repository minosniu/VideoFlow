# v0.5.6 命令清单与暗写审计基线

基线提交：`main@b2a2375`（`package.json` `0.5.6`）。  
盘点来源：`src/cli.ts` 实际分发分支（L520–L2004）与 `node dist/cli.js --help` 逐项对照。  
说明：本文件只冻结 v0.5.6 的真实行为与暗写发现，**不修改任何产品行为或存储格式**。

## 1. 完整分发分支清单

| v0.5.6 入口 | 帮助可见性 | v0.5.7 正式名 | 类别 | 写入范围 | `--json` 主要字段 | 退出码 | 常见错误码 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `--help` / `-h` / `help` | 帮助已列 | `--help` | Q | `read` | 纯文本帮助 | 0 | — |
| `--version` / `-v` | 帮助已列 | `--version` | Q | `read` | 纯文本版本号 `0.5.6` | 0 | — |
| `gui` / `tui` / `REMOVED_COMMANDS`（`run`, `create`, `snap`, `snaps`, `checkout`, `init`, `resume`, `next`, `workflows`, `import-openmontage`, `gc`, `budget`, `costs`, `openmontage`） | 未列（已移除命令分发分支，`src/cli.ts:146,541`） | 已移除（不迁移） | Q | `read` | `ok`, `error` | 4 | `VALIDATION` |
| `preflight` | 帮助已列 | `check-environment` | Q | `read` | `ok`, `openmontageDir`, `projectsDir`, `pipelineName`, `omRevision`, `manifestDigest`, `pythonBin`, `ffmpegBin`, `ffprobeBin`, `gitLfsBin` | 0 / 4 | `VALIDATION` / 环境缺失 |
| `contract check` | 帮助已列 | `check-contract` | Q | `read` | `ok` 及契约检查报告字段 | 0 / 4 | `VALIDATION` / 契约错误 |
| `project init` | 帮助已列 | `init-project` | W | `write-repository`, `write-project-state` | `ok`, `attemptSha`, ... | 0 / 4 | `VALIDATION`, `GIT` |
| `receipt begin` | 帮助已列 | `start-receipt` | W | `write-repository`, `write-project-state` | `ok`, `path`, `receipt`, `reused?` | 0 / 4 / 28 | `VALIDATION`, `BLOCKED` (`RECEIPT_EXISTS`, `BUDGET_RETRY_MISMATCH`) |
| `receipt end` | 帮助已列 | `finish-receipt` | W | `write-repository`, `write-project-state` | `ok`, `path`, `receipt` | 0 / 4 / 28 | `VALIDATION`, `BLOCKED` (`BUDGET_CURRENCY`, `COST_UNKNOWN`) |
| `archive` | 帮助已列 | `archive-stage` | W | `write-repository`, `write-project-state` | `ok`, `snapshotSha`, ... | 0 / 4 / 28 / 30 | `VALIDATION`, `BLOCKED`, `CONFLICT` |
| `status` | 帮助已列 | `get-archive-status` | Q | `read` | `ok`, `taskId`, `snapshotSha`, `runId?`, `recovered?` | 0 / 4 | `VALIDATION` / 未找到任务 |
| `release create` | 帮助已列 | `create-release` | W | `write-repository`, `write-project-state` | `ok`, `tagObjectId`, ... | 0 / 4 / 28 / 30 | `VALIDATION`, `BLOCKED` (`MANAGED_FLAG_REQUIRED`, `CANDIDATE_*`, `REMIX_*`, `APPROVAL_*`), `CONFLICT` (`RELEASE_REQUEST_CONFLICT`) |
| `release verify` | 帮助已列 | `verify-release` | Q | `read` | `ok`, `snapshotSha`, ... | 0 / 4 | `VALIDATION` / 标签校验失败 |
| `attempt start` | 帮助已列 | `start-attempt` | W | `write-workspace`, `write-project-state` | `ok`, `attempt` | 0 / 4 | `VALIDATION`, `CONFLICT` |
| `attempt status` | 帮助已列 | `get-attempt-status` | Q | `read` | `ok`, `attempt` | 0 / 4 | `VALIDATION` / 未找到尝试 |
| `attempt pause` | 帮助已列 | `pause-attempt` | W | `write-project-state` | `ok`, `attempt` | 0 / 4 | `VALIDATION` / 状态非法 |
| `attempt abandon` | 帮助已列 | `abandon-attempt` | W | `write-project-state` | `ok`, `attempt` | 0 / 4 | `VALIDATION` / 状态非法 |
| `impact` | 帮助已列 | `analyze-impact` | Q | `read` | `todo`, ... | 0 / 4 | `VALIDATION` |
| `change begin` | 帮助已列 | `start-change` | W | `write-repository` | `ok`, `path`, ... | 0 / 4 | `VALIDATION` |
| `rework next` | 帮助已列 | `get-next-rework-stage` | Q | `read` | `next`, ... | 0 / 4 | `VALIDATION` |
| `rework reverify` | 帮助已列 | `record-reverification` | W | `write-repository` | `ok`, `path`, ... | 0 / 4 | `VALIDATION` |
| `releases` | 帮助已列 | `list-releases` | Q | `read` | `items`, ... | 0 / 4 | `VALIDATION` |
| `releases --mermaid` | 帮助已列 | `get-release-graph --format mermaid` | Q | `read` | 不支持与 `--json` 同用；stdout 为 Mermaid 文本，stderr 为诊断 | 0 / 4 | `VALIDATION` (`--mermaid cannot be combined with --json`) |
| `attempts` | 帮助已列 | `list-attempts` | Q | `read` | `items`, ... | 0 / 4 | `VALIDATION` |
| `diff --from ... --to ...` | 帮助已列 | `diff` | Q | `read` | `items`, ... | 0 / 4 | `VALIDATION` |
| `diff --at ... --parent <n>` | **隐藏模式**（帮助未列） | `diff` | Q | `read` | `items`, ... | 0 / 4 | `VALIDATION` (`--parent must be a positive integer`) |
| `snapshots`（无 `--project`） | 帮助已列 | `list-snapshots` | Q | `read` | `format`, `repoDir`, `snapshots`, `edges` | 0 / 4 | `VALIDATION` |
| `snapshots --project <id>` | 帮助已列 | `list-snapshots` | Q | `read`（见暗写发现 #1） | `format`, `repoDir`, `snapshots`, `edges` | 0 / 4 | `VALIDATION` |
| `index rebuild` | 帮助已列 | `rebuild-index` | W | `write-derived` | `backend`, `path`, `projectId`, `snapshotCount`, `edgeCount`, `refsDigest`, `rebuiltAt`, `sqliteError?` | 0 / 4 | `VALIDATION` |
| `index drop` | 帮助已列 | `drop-index` | W | `write-derived` | `removed` | 0 / 4 | `VALIDATION` |
| `switch` | 帮助已列 | `switch-workspace` | W | `write-workspace`, `write-project-state` | `worktreeDir`, `generation`, ... | 0 / 4 | `VALIDATION`, `CONFLICT` |
| `restore` | 帮助已列 | `restore-project` | W | `write-external` | `ok`, `destDir`, ... | 0 / 4 | `VALIDATION` |
| `restore-check` | 帮助已列 | `restore-snapshot` | W | `write-external` | `ok`, ... | 0 / 4 | `VALIDATION` |
| `trace --path` | 帮助已列 | `trace-asset` | Q | `read`（见暗写发现 #1） | `snapshotSha`, ... | 0 / 4 | `VALIDATION` |
| `trace --scene ... --history` | 帮助已列 | `trace-scene` | Q | `read` | `items`, ... | 0 / 4 | `VALIDATION` |
| `trace --source <q>` | **隐藏模式**（帮助未列） | `trace-source` | Q | `read`（见暗写发现 #1） | `format`, `source`, `hits` | 0 / 4 | `VALIDATION` |
| `trace --source <q> [--direction] [--depth]` | **隐藏模式**（帮助未列） | `trace-source` | Q | `read`（见暗写发现 #1） | `levels`, ... | 0 / 4 | `VALIDATION` |
| `assets` | 帮助已列 | `list-assets` | Q | `read`（见暗写发现 #1） | `items`, ... | 0 / 4 | `VALIDATION` |
| `assets --coverage` | 帮助已列 | `list-assets --coverage` | Q | `read` | `format`, `ratio`, `missing`, ... | 0 / `BLOCKED` | `COVERAGE_INCOMPLETE` |
| `serve` | 帮助已列 | `serve` | S | `read`, `listen-local`, `long-running` | stdout 首行 JSON `{ ok, host, port, url }` | 0 / 4 | `VALIDATION` |
| `recover` | 帮助已列 | `recover-operation` | W | `write-project-state` | `recovered`, ... | 0 / 4 | `VALIDATION` |
| `remix plan` | 帮助已列 | `plan-remix` | Q | `read` | `planId`, `planDigest`, ... | 0 / 4 | `VALIDATION` |
| `remix confirm` | 帮助已列 | `confirm-remix` | W | `write-project-state` | `planId`, ... | 0 / 4 | `VALIDATION`, `BLOCKED` (`MANAGED_FLAG_REQUIRED`, `APPROVAL_*`) |
| `remix apply` | 帮助已列 | `apply-remix` | W | `write-repository`, `write-workspace`, `write-project-state` | `recordPath`, ... | 0 / 4 | `VALIDATION`, `BLOCKED` (`MANAGED_FLAG_REQUIRED`) |
| `remix reopen` | 帮助已列 | `reopen-remix` | W | `write-repository`, `write-project-state` | `changeRecordPath`, ... | 0 / 4 | `VALIDATION` |
| `remix task-init` | 帮助已列 | `init-task` | W | `write-project-state` | `taskId`, ... | 0 / 4 | `VALIDATION` |
| `remix op` | 帮助已列 | `record-external-operation` | W | `write-project-state` | `op`, ... | 0 / 4 | `VALIDATION` |
| `remix candidate-create` | 帮助已列 | `create-candidate` | W | `write-repository` | `record`, ... | 0 / 4 | `VALIDATION` |
| `remix candidate-invalidate` | 帮助已列 | `invalidate-candidate` | W | `write-repository` | `candidateId`, ... | 0 / 4 | `VALIDATION` |
| `remix code-alloc` | 帮助已列 | `allocate-approval-code` | W | `write-project-state` | `code`, `issueRef`, `prefix`, `digest?` | 0 / 4 | `VALIDATION` (`INVALID_PREFIX`) |
| `remix checkpoint-verify` | 帮助已列 | `consume-checkpoint-approval` | W | `write-project-state`（direct 模式写审批账本；managed 模式消费凭证） | `ok`, `mode`, `code`, `taskId`, `snapshotSha`, `commentId`（direct）或 `consumed`（managed） | 0 / 4 | `VALIDATION`, `BLOCKED` (`APPROVAL_*`) |
| `remix lock-takeover` | 帮助已列 | `take-over-lock` | W | `write-project-state` | `token`, ... | 0 / 4 | `VALIDATION`, `CONFLICT` |
| `remix status` | 帮助已列 | `get-remix-status` | Q | `read` | `taskId`, `step`, `owner`, ... | 0 / 4 | `VALIDATION` |
| `remix handoff` | 帮助已列 | `hand-off-task` | W | `write-project-state` | `task`, ... | 0 / 4 | `VALIDATION`, `BLOCKED` (`MANAGED_FLAG_REQUIRED`) |
| `remix accept` | 帮助已列 | `accept-task` | W | `write-project-state` | `task`, ... | 0 / 4 | `VALIDATION`, `BLOCKED` (`MANAGED_FLAG_REQUIRED`) |
| `remix result` | 帮助已列 | `record-remix-result` | W | `write-repository`, `write-project-state` | `recordPath`, ... | 0 / 4 | `VALIDATION` |
| `remix evidence-import` | **隐藏模式**（帮助未列） | `import-remix-evidence` | W | `write-repository`, `write-project-state` | `status`, `commitSha`, ... | 0 / 4 | `VALIDATION` |
| `pipeline prepare` | 帮助已列 | `prepare-pipeline` | W | `write-repository`, `write-project-state` | `candidate`, ... | 0 / 4 | `VALIDATION` |
| `pipeline release` | 帮助已列 | `publish-candidate` | W | `write-repository`, `write-project-state` | `tagObjectId`, ... | 0 / 4 | `VALIDATION`, `BLOCKED` |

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

## 2. 暗写发现与实测结论

本任务仅记录并补特征测试，**不修改产品代码**（后续只读加固由 ISSUE-125 处理）。

### 实测退出码映射（`src/errors.ts` `EXIT_CODE`）

| 错误码 | 退出码 |
| --- | --- |
| 成功 | `0` |
| `GENERIC`（未分类异常） | `1` |
| `HOME_INSIDE_REPO` | `2` |
| `CONFIG` | `3` |
| `VALIDATION` / `INVALID_ID` / `INVALID_PATH` | `4` |
| `GIT` | `10` |
| `PROJECT_NOT_FOUND` | `12` |
| `PROJECT_EXISTS` | `13` |
| `RECONCILIATION_REQUIRED` | `24` |
| `LEDGER_CORRUPT` | `25` |
| `OPENMONTAGE_PREFLIGHT` | `26` |
| `LOCKED` | `27` |
| `BLOCKED` | `28` |
| `NOT_IMPLEMENTED` | `29` |
| `CONFLICT` | `30` |

### 实测暗写结果（v0.5.6）

- **冷启动 / 缺索引**（`releases`, `releases --mermaid`, `snapshots --project`, `assets`, `diff --at ... --parent 1`, `trace --source`, `trace --source --direction both --depth 2`）：`VIDEOFLOW_HOME` 与 `.git` 快照前后一致，**未观察到持久写入**。
- **过期索引**（`index rebuild` 后新增 tag 再执行 `snapshots --project`）：`VIDEOFLOW_HOME` 与 `.git` 快照前后一致，**未观察到持久写入**。
- **损坏索引**（`index.json` 写入非法 JSON、`index.sqlite` 写入非 SQLite 字节后执行 `snapshots --project`）：均以退出码 `1`（`GENERIC`）退出，且 `VIDEOFLOW_HOME` 快照前后一致，**未观察到持久写入**。
- **未在 `v057-baseline-commands.test.ts` 中覆盖的命令说明**：`status`、`remix status`、`rework next`、`impact`、`trace --path`、`remix evidence-import` 依赖额外的任务/变更/证据夹具文件（`make-release-graph.mjs` 默认不生成对应 spec 与任务状态），其现有回归测试分别在 `test/v054-pipeline.test.ts`、`test/evidence-import.test.ts` 等文件中覆盖。
- **失败路径**（`releases --mermaid --json`、`diff --at ... --parent 0`、`assets --relation invalid`、`attempt status` 缺失、`gui`、`tui`）：返回退出码 `4`（或未找到时非 0），`VIDEOFLOW_HOME` 与 `.git` **未观察到持久写入**。
- **SQLite 索引日志模式**：经实测，`index rebuild` 生成的 `index.sqlite` 使用 `journal_mode=delete`（而非 WAL）；执行 `snapshots --project`、`trace --source`、`assets` 后目录内仅有 `index.sqlite`，**未观察到 `-wal`/`-shm` 文件**。将索引目录设为只读后执行 `snapshots --project` 仍退出 `0`。

### 风险备注（未触发暗写，建议 ISSUE-125 加固）

- `src/index/store.ts` 中 `loadDerivedSnapshots`、`getDerivedIndexCounts`、`readCachedRemixResults`、`readCachedGraph` 调用 `new DatabaseSync(dbPath)` 未传入 `{ readOnly: true }`。当前 `journal_mode=delete` 下未观察到附属文件写入，但若未来切为 WAL 模式或外部工具修改了日志模式，仍可能产生写入或只读失败风险。
- `src/git/exec.ts` 的 `gitEnv()` 已统一设置 `GIT_OPTIONAL_LOCKS: '0'` 与 `GIT_TERMINAL_PROMPT: '0'`。
