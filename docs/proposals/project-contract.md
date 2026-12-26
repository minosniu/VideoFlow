# VideoFlow 视频工程契约 · format 1

适用于 [v0.4.2](v0.4.2.md) 起的新 Git 工程。产品用语见[术语表](terminology.md)。这是实现和验收约定，不表示功能已实现。目标是让 [v0.5.0](v0.5.0.md) 直接读取 V1，不改历史、不补录素材来源。原生产物遵守固定版本的 OpenMontage Schema；以下扩展只写在 `videoflow/`、Git trailers 和发布标签中。

## 1. 写入边界

| 首次写入 | 普通 Git 路径（相对 `videoflow/`） | 内容 |
|---|---|---|
| v0.4.2 | `authorizations/<id>.json` | Issue、方案版本、授权人、范围、预算和本地发布权限 |
| v0.4.2 | `attempts/<attemptId>.json` | 项目、尝试、分支、固定起点 SHA、可选来源发布、Issue、要求和创建时间 |
| v0.4.2 | `changes/<changeId>.json` | 所属尝试、变更起点 SHA、对象范围、依赖、授权引用与计划摘要 |
| v0.4.2 | `identity/<changeId>/<runId>.json` | 新增或变化的逻辑对象到原生对象的映射及依据，未变项沿用 |
| v0.4.2 | `receipts/<runId>/`、`stages/<runId>.json` | 去敏操作回执、阶段输入基线、事件与证据 |
| v0.4.3 | 同一 `identity/` 和 `changes/` | 追加重排、拆分合并前身、失效与复验依据，不改 V1 |
| v0.5.0 | `remixes/<planId>.json`、`remixes/<planId>/results/<resultId>.json` | 明确选择与实际结果分开追加；变更关联 `planId`，不改变变更 ID 的含义 |

每个自有 JSON 记录含 `format: 1`、`projectId`。记录只追加；缺少可选新字段表示未知，不能推定已批准或已使用。读者忽略不影响语义的新增字段；不支持的格式或关键关系只展示原始证据，禁止据此自动修改。旧 `.vf` 工程不迁移、不双写、不启动旧 Engine。CLI、Skill 和后续 UI 共用同一组读写与核验函数。

## 2. 一次制作如何定位

- 项目内各类 ID 分别唯一，跨分支也不得碰撞。初始化快照先于尝试。V1 从该 SHA 建 `attempt/first-cut`，首个尝试快照同时登记 `attemptId=first-cut`、`changeId=initial-production`。一次尝试可含多轮变更，一轮变更可含多个阶段任务。`baseSha` 是本任务实际输入，不必等于整轮起点。
- `taskId` 标识逻辑任务，`runId` 标识其归档单元。一次制作与对应归档共享 `runId`，分别保留调度任务 ID；阶段记录的 `taskId` 指制作任务，另记 `archiveTaskId`。同任务重试沿用原 ID，仅增 `retryCount` 和调度记录；同 ID 不同请求摘要阻塞。审批续办另开任务与 run；创作要求改变另开 change。`eventId` 标识一次具体事件，不用路径或哈希充当事件 ID。
- 尝试内快照写 `VF-Attempt`、`VF-Change`、`Multica-Issue`、`Multica-Task`（执行归档的任务）。阶段快照另写 `OM-Pipeline`、`OM-Stage`、`OM-Revision`（原生源码完整提交号）、`OM-Manifest-Digest`。记录以首次引入它的提交定位，禁止写自身 SHA。合并有多个来源时保留父边，禁止按提交时间猜归属。
- 发布用带注释标签，含 `releaseId`、`requestId`、`attemptId`、`snapshotSha`、成片相对路径与 SHA-256、交付物摘要、审批依据和时间。V1 可引用明确覆盖本地发布的预授权及最终核验结果；后续交互式发布核对候选批准。锁内按请求查重，标签冲突或丢失停止。标签对象 ID 和目标 SHA 回填 Issue。
- 仓库级写锁、工作区代次、请求去重、未结算调用及费用账本保存在可切换工作区之外，恢复快照不能撤销已发生的支出。Git 保留去敏证据，不保存凭据。

## 3. 可供组合的最小关系

1. 初次分镜归档分配稳定 `logicalSceneId`。映射保存原生 `sceneId`、脚本段 `sectionId`、相对路径、JSON Pointer 和依据。原生 ID 只在指定快照与类型内解析，顺序只用于展示。镜头改序不换逻辑 ID；无法确认对应关系时阻塞。全局音乐不虚构所属镜头。
2. 对象位置用 `path` 与 `pointer`（JSON Pointer）表示。组件用 `role` 区分 `visual`、`narration`、`music`、`subtitle` 等。素材记录原生 `assetId`（若有）与内容标识：媒体用 LFS OID 和字节数，文本用 Git blob ID。音视频另记实测时长、时间单位和探测依据；静帧的剪辑占用时长不是文件时长。
3. 事件的 `action` 固定为 `generate`、`import`、`reference`、`copy`、`rename`、`derive`、`replace`、`delete`；对象归属由身份映射表达。`inputs[]` 指向输入 `eventId` 及当时的内容标识。脚本段等字段输入以所属 blob 和 Pointer 定位。每次实际引用单独写 `reference`，记录引用方位置、被引用事件和组件；区分源入出点与成片时间窗。替换或删除明确指向旧事件。不能把登记用途推断为实际入片。
4. 例如第二镜旁白应能沿脚本段 → 分镜 → 清单音频 → `edit_decisions.json#/audio/narration/segments/1/asset_id` → 混音 → 成片 → 导出反查。示例索引不能作为匹配算法。v0.5.0 的 `selected_from` 只来自确认的组合记录，不能从 OID 相同或 Git 父边推断。

## 4. 读取与恢复验收

`vf trace`、`vf assets` 的 `--json` 成功结果共用 `format`、`projectId`、`snapshotSha`、`items[]`、`relations[]`、`issues[]`。对象返回身份、组件、路径、内容标识及可用性；关系返回类型、两端事件、证据位置与证据快照。区分当前有效引用和历史事件。缺媒体仍返回可查关系及缺件位置，不声称可播放。查询不能切换工作区。

所有可移植定位都相对工程根。原生绝对引用另记来源字段与已验证的项目内相对目标；恢复时在新根解析，校验路径边界和摘要，不改历史、不回读旧目录。不能唯一映射或原生工具无法使用映射时，报告不可续作。用独立目录、禁读旧工作区、删除派生索引的测试证明 V1 可读、可恢复；v0.4.3 再验真实续作，v0.5.0 再验跨版本选择。
