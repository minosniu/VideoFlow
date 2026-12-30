# Repository Initialization (`vf init` + First Save)

本流程用于引导用户准备项目目录、初始化 Git 与 Git LFS，并在用户明确要求时完成本地首次提交。用户可在初始化完成后停止，不执行首次提交。

## 边界

- **仅对起始不在 Git 内的项目写入。** 若目标已是现有 Git 仓库（包括空分支/unborn、干净或脏工作区），仅展示只读预览并停止；这是 Skill 的边界限制，不得将其误判为 CLI 报错。
- **不覆盖、不删除、不手工篡改：** 禁止删除文件、禁止覆盖移动目标、禁止手工编辑项目文档、媒体文件、清单文件（manifest）或 `.gitignore`、禁止手工编写 Git 元数据/hooks/标准规则（唯一例外是 §5 经审批的 `.gitattributes` 额外 LFS 规则追加；以及 §3A 经用户明确授权的文本引用改写除外；任何情况下不编辑媒体或二进制文件）。
- **不改动环境配置或远端：** 禁止修改全局/系统 Git 配置、禁止设置 `user.name` / `user.email`、禁止执行 `git push`、打标签或上传。
- **布局范围：** 本流程仅覆盖默认（OpenMontage）布局；若用户要求其他布局（例如 `--layout minimal`），停止并交由用户确认。
- **审批与复核规则：**
  - 审批仅覆盖当次展示的完整计划；计划或输入发生任何变化，必须重新审批。
  - 提问、异议或修改意见不是审批；“继续”仅对当前已审批步骤生效。
  - 每次写入前，必须重新核对目标目录、受影响文件及 Git 状态。
  - 执行 §4（`vf init` apply）前，必须再次运行预览并与已审批预览对比；若有差异，停止并重新审批。
  - §3 移动完成后，丢弃旧预览，使用完全相同的选项重新预览。

---

## 1. 检查目标与工具

1. 与用户确认项目根目录并解析为绝对路径；若目录不存在，停止（不要为预览创建缺失的目录）。
2. 检查工具可用性：`git`（建议 Git ≥ 2.28）、`git lfs`、`vf --version`。
   - 版本校验按 `SKILL.md` 的预检规则执行，读取 `SKILL.md` frontmatter 的 `min_vf_version` 与已安装 `vf` 版本逐段做数值比较；任一缺失、格式无效或低于 `min_vf_version` 时停止。
   - 新项目尚无分支或 `HEAD`，本流程不适用分支/`HEAD` 预检。
3. 检查项目边界：确认不存在父级仓库、嵌套仓库、会重定向写入到根目录之外的 Git 配置、以及指向危险位置的符号链接或祖先目录；无法确认边界时立即停止。
4. 记录现有项目文件清单（inventory）：为每个现有文件记录相对路径、字节数和 SHA-256 摘要，并**保存在项目根目录之外**。后续单独记录 `.git/` 与生成的规则文件，不得仅凭目录文件总数判断文件完整性。

---

## 2. 预览完整 CLI 计划

1. 在预览前确定选项：
   - 额外二进制扩展名优先使用重复的 `--lfs-ext <ext>`。
   - 大文件阈值策略使用 `--lfs-threshold <bytes>`。
   - 仅当用户明确要求时添加 `--multica`。
2. 运行只读预览（方括号表示可选参数）：

```bash
vf init --repo <dir> [init-options] --dry-run --json
```

3. 即使退出码非 `0` 也必须读取 JSON 报告。向用户展示：目标路径、`git.exists` / `git.branch` / `git.unborn` / `git.dirty`、选项、`changes`、`moves`、`lfs.addedRules`、`manifestRewrites`、`manualRefChecks`、`warnings` 和 `blockers`。**严禁打印任何敏感文件的内容**，仅展示路径与错误码。
4. 按以下停止矩阵决策：

| 报告条件 | Skill 行为 |
| --- | --- |
| 命令错误、JSON 无法解析、或存在任何 `blockers` | 立即停止并汇报原因 |
| 出现 `FORBIDDEN_LOCAL_SCHEMAS`、`UNIGNORED_PROXY_OR_SECRET` 或 `MANIFEST_PARSE_ERROR` | 在任何写入前停止，请用户自行处理；严禁在工程目录下创建本地 `schemas/` |
| `git.exists` 为 `true`（包括 unborn 分支） | 汇报仓库状态并停止；明确说明这是 Skill 的限制，与 CLI blocker 区分 |
| 其他 warnings（如新项目常见的 `MISSING_STANDARD_DIR`） | 解释原因与影响；仅在用户明确接受后继续；无法评估时停止 |

---

## 3. 移动非标准文件（如需要）

首次预览后，列出项目根目录下的**所有**顶层条目（包含隐藏目录/文件），排除 `.git`、`.gitattributes`、`.gitignore`、`.multica`、`assets/`、`artifacts/`、`renders/` 以及已被 CLI `moves` 完整处理的项。为每一项给出唯一决策：`move → <target>`、`keep (<reason>)` 或 `ask`。**仅当该遗留列表为空时**才可跳过本节；严禁对任何条目不作说明。

1. **OpenMontage 默认映射表**（来源：`$OPENMONTAGE_DIR/AGENT_GUIDE.md`；保留旧顶层目录下的相对子路径 `<sub>`）：

| 遗留来源 | 默认决策 |
| --- | --- |
| 非标准目录中的图片与设计稿（如 `art/**`：png/jpg/psd/tif/svg/ai/exr） | `move → assets/images/<sub>` |
| 配音与音效（如 `audio/**`：wav/mp3/flac/m4a/aac/ogg） | `move → assets/audio/<sub>`（仅用户标明为音乐时用 `assets/music/`） |
| 不在根目录的视频片段 | `move → assets/video/<sub>` |
| 3D/DCC 工程（如 `blender/**`） | `ask`，默认 `keep`（`.blend` 内部链接无法扫描；如批准则整棵子树移至 `assets/blender/<sub>`，保持内部结构不变） |
| CLI 未匹配的剧本/分镜草稿（`script*.md`、`storyboard*`） | `move → artifacts/<name>` |
| QA 报告与抽帧（`qa/**`） | `move → artifacts/qa/<sub>` |
| 代码（`src/`、根目录 `*.py` / `*.ts` / `*.js`、`package.json`） | `keep (CODE)` |
| 工具与 Agent 配置目录（`.pi/`、`.vscode/` 等） | `keep (TOOL_CONFIG)`（询问是否排除在首次提交之外） |
| `README*`、`Git-versions.txt`、`SHA256SUMS.txt` | `keep (DELIVERY)` |
| 其他未归类项 | `ask`，默认 `keep` |

2. **冲突与引用扫描：** 对完整移动清单检查重复目标路径、已存在的目标文件、以及与 CLI `moves` 的重叠。对每条待移动的旧相对路径，在除 `.git` 外的所有文本文件（含代码、`SHA256SUMS.txt`、清单和文档）中执行固定字符串检索：

```bash
grep -rnIF '<old-path>' <dir>
```

   - 任何命中 → 默认决策改为 `keep (REFERENCED)`，并在报告中点名引用它的文件；若用户已明确授权 §3A，则改为 `move (refs: N files)` 并进入 **§3A**。
   - 二进制工程文件（`.blend`、`.aep`、`.prproj`、`.drp`、外链 `.psd`）影响未知 → 决策为 `ask`。
3. **`vf init` 前暂停：** 若任一条目最终状态为 `REFERENCED` 或 `ask`，必须在执行 §4（`vf init`）**之前**告知用户：一旦完成 `vf init`，本项目将成为已有 Git 仓库，本 Skill 将不再允许写入或补移文件。询问用户是否先暂停修复引用，或由用户授权按 **§3A** 改写文本引用；若用户自行修复引用，则从 §2 重新预览开始。

### §3A 显式授权文本引用改写模式（Opt-in）

仅当用户**明确授权**（例如“允许更新引用并移动被引用文件”）时启用本节；一般性指令（如“整理目录”“你看着办”）不构成授权。启用后仍须将具体改写计划与移动清单合并为**一次批量审批**，不得静默改写。

- **A1. 适用范围：** 仅限文本文件（`grep -I` 判定为文本、单文件 ≤ 1 MiB、位于项目根目录内）：代码、文档（`.md`/`.txt`）、校验和清单、JSON/YAML 清单。**永不编辑媒体或二进制文件**（`.blend`、`.psd`、`.aep`、`.prproj`、`.drp`、音频、视频、图片等）；二进制依赖保持 `ask`。严禁编辑 `.git/`、`.gitignore`、hooks 或敏感文件；若敏感文件含引用则立即停止。
- **A2. 引用扫描：** 对每条待移动旧路径分别扫描三种形式：仓库相对路径、`./` 前缀路径、以及相对于引用文件所在目录的路径（如 `src/` 内的 `../audio/vo.wav`）：
  ```bash
  grep -rnIF '<old-path>' <dir>
  ```
  再对旧顶层目录名（如 `audio/`）做二次扫描以识别可能的动态拼接引用（如 `os.path.join('audio', name)`）；动态引用**绝不自动改写**，必须列出并由用户明确接受剩余风险。
- **A3. 改写计划（批量审批）：** 写入前展示完整改写计划（文件、行号、旧字符串 → 新字符串、每文件改动行数）。仅做精确路径字符串替换，禁止正则或全局替换。`SHA256SUMS.txt` 仅改写路径列，哈希列保持不变。若存在签名文件（如 `SHA256SUMS.txt.asc`、`.sig`、`.gpg`），则该校验和文件不可编辑，对应项保持 `keep (REFERENCED)`。若其他文件记录了待改写文件自身的摘要（级联影响），立即停止。
- **A4. 备份与执行：** 改写前将每个待改写文件按相对路径备份至项目根目录外的 inventory 目录并记录改写前 SHA-256。仅修改审批列出的行，保持原编码、换行符、末尾换行与权限。
- **A5. 校验（任一失败立即停止）：**
  - 运行 `diff -u <backup> <file>`，确认仅已审批行发生变化且改动行数与计划一致。
  - 将改写后的 SHA-256 记录为该文件的 **approved new digest**（已审批新摘要）。
  - JSON/YAML 须可正常解析；若 `$OPENMONTAGE_DIR` 已设置且属于 OpenMontage 产物，使用原生 `$OPENMONTAGE_DIR/schemas/` 校验（严禁本地伪造 `schemas/`）。
  - 代码做只读语法检查（如 `python3 -c "import ast,sys; ast.parse(open(sys.argv[1]).read())" <file>`，不得使用会生成 `__pycache__` 的 `py_compile`）。
  - 校验和清单在改写前后于根目录运行 `shasum -a 256 -c SHA256SUMS.txt`（或 `sha256sum -c`），确认 `OK` 条目集合完全一致（仅已移动路径更名）。
  - 对旧路径做**边界感知**重扫（避免 `assets/audio/vo.wav` 因包含后缀而误匹配 `audio/vo.wav`）：`grep -rnIE '(^|[^[:alnum:]_./-])<old-path>' <dir>`；除用户明确批准保留的历史提及外应为 0 命中。
  - 移动文件确认源已消失且目标摘要等于原摘要。
- **A6. 失败处理：** 停止并汇报已完成操作；从备份恢复同样属于覆盖写入，须先获用户明确审批；不得自动重试。
- **A7. `vf init` 后复用：** CLI 在 `manualRefChecks` 中报告的引用同样可在同一会话 §4 之后、§6 之前按 §3A 处理（本仓库由本流程新建，不受“禁止写入已有仓库”限制）。

4. 仅创建必需的目标目录。使用不会覆盖目标的移动命令（例如 `mv -n`），但不得仅信任退出码——移动后必须校验源路径已消失且目标文件 SHA-256 与清单一致。若当前平台无法保证不覆盖（no-clobber），立即停止。
5. 仅对已审批且已为空的旧目录执行 `rmdir`；禁止使用 `rm`、`rm -rf` 或 `git mv`。
6. 将当前文件与 §1 的清单及已审批映射逐项核对：每个源文件应对应唯一目标文件且字节数与 SHA-256 一致；经 §3A 改写的文件核对其 **approved new digest**，其余所有项目文件保持不变；发现任何差异立即停止。
7. **丢弃旧预览**，使用完全相同的选项重新执行 §2 的预览，展示全部差异（含新增 `moves` 与引用变化），并重新适用全部停止条件。

**审批点：** 批准上述非标准文件移动清单（含必需的空目录 `rmdir`）及（如启用 §3A）文本引用改写计划。

---

## 4. 初始化仓库

1. 在最新预览上获取独立审批（包含 `manifestRewrites` 中的清单变更）。
2. 执行前**立即**用相同选项重跑预览命令并与已审批预览比对；若存在任何差异，停止并重新审批，不得执行写入。
3. 使用与预览完全相同的选项（去掉 `--dry-run`）执行初始化：

```bash
vf init --repo <dir> [init-options] --json
```

4. 要求退出码为 `0`、JSON 报告有效且无 `blockers`。
5. 将实际变更与已审批计划比对，核对分支、本地 LFS 安装状态、规则文件与最终路径，并逐项校验文件字节数和 SHA-256 摘要。对于包含已审批 `manifestRewrites` 的清单文件，核对重写后的引用而非旧摘要；对于经 §3A 改写的文本文件，核对其 **approved new digest**；发现任何未审批差异立即停止。

**审批点：** 批准按最新预览执行 `vf init` 初始化（含预览中列出的目录创建、规则合并、文件移动与清单引用重写）。

---

## 5. 检查额外 LFS 规则与引用

1. 仅当 CLI 选项无法表达所需的路径或模式时，才使用本例外。展示拟追加的精确行内容及受影响路径，检查是否与现有 `.gitattributes` 规则冲突。
2. 仅允许向根目录 `.gitattributes` **追加**已审批行，完整保留所有原有行；禁止替换整份文件，禁止手工编辑 `.gitignore`。
3. 使用以下命令核验目标路径及不应匹配的样本路径的实际 LFS 过滤器：

```bash
git check-attr filter -- <path>
```

   若过滤结果与预期不符（漏匹配或误匹配），立即停止。
4. 与用户逐条核对 `manualRefChecks`（可由用户自行处理或按 **§3A (A7)** 显式授权改写）。在任何引用问题尚未解决前，不得执行首次提交。

**审批点：** 批准向根目录 `.gitattributes` 追加上述额外 LFS 规则行（如无需追加则跳过审批）。

---

## 6. 仅按请求执行首次提交

1. **前置核对：**
   - 确认本仓库由本流程新建且分支未变。
   - 确认仍处于 unborn 状态（`git rev-parse --verify -q HEAD` 失败）。
   - 确认暂存区为空（`git diff --cached --name-only` 无输出）。
   - 检查仓库生效的 `user.name` 与 `user.email` 均已配置；若缺失，请用户自行配置，**严禁**代为修改 Git 身份。
2. **文件列表规则：** 仅列出单个常规文件（仓库相对 POSIX 路径），逐个作为独立参数传入。严禁传入目录、`.`、通配符、pathspec 魔法语法（如 `:(...)`）或以 `-` 开头的文件名。排除已忽略文件、敏感文件、代理文件、Git 元数据和内部工作文件。
3. **规则文件核查：** 必须包含根目录 `.gitattributes` 与 `.gitignore` 并审阅其内容；若任一缺失、被忽略、不安全或未获批准，不得执行提交。若没有符合条件的待提交文件，跳过本节。
4. 向用户展示完整待提交文件列表、排除项说明、分支名和提交信息；确认无并发写入进程，并再次核对文件列表、空暂存区与 unborn 状态。不得为 unborn 分支编造 `--expect-head`。
5. 执行首次提交（`--lfs-ext` / `--lfs-threshold` 与预览保持一致；不得向 `vf save` 传入 `--layout`、`--branch` 或 `--multica`）：

```bash
vf save --repo <dir> --paths <file...> --strict-lfs [lfs-options] --message "chore: initialize VideoFlow repository" --json
```

6. 成功判据：退出码为 `0`、`status` 为 `"saved"` 且返回 40 位十六进制 `sha`。
   - 若返回 `no_change`，或存在非空 `warning`（如 `INDEX_SYNC_FAILED`、`HEAD_ATTACH_FAILED` 等同步告警）或 `warnings`（LFS 告警），立即汇报实际观察到的状态，**不得**自动重试，也**不得**宣称提交成功。

**审批点：** 批准上述完整文件列表、分支与提交信息，执行本地首次提交。

---

## 7. 核验与汇报

在目标仓库根目录运行检查，并将「初始化」与「首次提交」作为两个独立结果汇报：

1. 展示 `git status --short`、实际移动结果、inventory 核对结果、规则变更、告警以及未决引用检查项，明确区分已审批排除项与意外变更。
2. 附上**最终布局说明表**，列出每个顶层条目的最终决策与保留/移动原因（如 `move → assets/images/...`、`move (refs updated: N files)`、`keep (CODE)`、`keep (TOOL_CONFIG)`、`keep (DELIVERY)`、`keep (REFERENCED)`），让按设计保留的项一目了然。对经 §3A 改写的每个文本文件，列出其改写前后 SHA-256 与改动行数。
3. **未执行首次提交时：** 明确汇报仅完成初始化、无提交；严禁运行 `git log -1` 或宣称文件已存入 LFS。
4. **已执行首次提交时：**
   - 核对 `git rev-parse HEAD` 等于 `vf save` 返回的 `sha`。
   - 核对 `git rev-list --parents -n1 HEAD` 无父提交（根提交）。
   - 执行 `git ls-tree -r -z --name-only HEAD`，要求与已审批文件列表完全一致。
   - 使用 `git show HEAD:.gitattributes` 与 `git show HEAD:.gitignore` 核对已提交内容与已审批版本一致。
   - 执行 `git lfs ls-files --name-only HEAD`，与预期 LFS 路径集合比对并汇报数量与任何差异。
   - 仅在以上核验全部通过后，再展示 `git log -1 --oneline`。
5. **失败或中断时：** 停止并列出已完成操作、当前残留状态和无法核验的部分；不得假定 CLI 回滚了此前的 Skill 移动，不得自动回滚、自动重试提交或宣称成功。
