# v0.5.10 §8.2 验收记录模板

> 说明：未在真实 Multica 环境（配置了本 Skill、`vf`、Git LFS 与 OpenMontage）执行的条目，必须如实标记为 **未执行**，不得标记为“通过”。

## v0.5.19 真实环境验收表（C1–C6）

| 编号 | 验收场景 | 环境 | 预期结果 | 实际结果 | 状态 |
|---|---|---|---|---|---|
| C1 | 按 §5.2 初始化冷启动仓库（不使用 `vf init`），绑定 `local_directory` 与 `in_place`，执行 `multica env start videoflow` | 真实 Multica 环境 | `GET /api/snapshots` 与 `GET /api/revision` 返回 `200`。GUI 在 `#graph-list` 显示「暂无提交，等待首次制作」，在 `#header-ref` 显示 `main (未提交)`。`#mainline-hint` 隐藏，`#btn-release` 禁用。 | — | 未执行 |
| C2 | 制作 Agent 调用纪录片管线生成试剪提交 `K1`，并创建发布标签 `V1` | 真实 Multica + OpenMontage | `ffprobe` 核验成片时长 `57–63s`、分辨率 `1920×1080`、比例 `16:9`、含音频流。阶段产物通过原生 `$OPENMONTAGE_DIR/schemas/` 校验。`artifacts/research-sources.json` 含非空 `sources` 数组。Issue 含 720p 代理视频附件与不含令牌的深链接。GUI 显示 `K1` 与 `V1` 标签胶囊。 | — | 未执行 |
| C3 | 制作 Agent 调用纪录片管线生成方向 B 试剪提交 `K2`（传入 `--repo . --expect-head <K1> --expect-ref refs/heads/main`） | 真实 Multica + OpenMontage | 已打开的 GUI 在下一次 5 秒轮询内（最多约 10 秒）提示更新。刷新后可在提交图切换并预览 `V1` 与 `V2` 的 LFS 素材。 | — | 未执行 |
| C4 | 导演在 GUI 购物车跨提交勾选 `V1` 与 `V2` 素材（含至少一组同名不同来源素材）并点击 **Save**，生成选材提交 `K3` | 真实 Multica + GUI | 目标路径不覆盖且冲突时生成唯一 `target`。`.videoflow/sources.json` 校验通过：`version === 1`；每条 `items[]` 含 `sourceSha`、`sourcePath`、`oid`、`target`、`kind`、`size`；各 `target` 的 LFS 指针 OID 与 `sourceSha:sourcePath` 一致且 `kind`/`size` 一致；该次 GUI 保存写入当轮变更条目，后续提交不修改该文件则保留其 blob。 | — | 未执行 |
| C5 | 制作 Agent 读取 `K3` 的 `.videoflow/sources.json`，执行回灌合成生成 `K4`，并创建发布标签 `V3` | 真实 Multica + OpenMontage | `artifacts/edit_decisions.json` 与 `artifacts/asset_manifest.json` 引用的 `target` 与 `K3` 清单一致。按入出点从 `K3` 源素材与成片抽帧，经 `ffmpeg` SSIM 核验 `>= 0.85`。`artifacts/subtitles.srt` 包含精确免责声明文本。`K4` 保留 `K3` 清单 blob，且未修改、未重命名、未删除 `target`。 | — | 未执行 |
| C6 | 发布关系图验收与两类 HEAD 漂移并发测试（先确认工作区干净） | 真实 Multica + 双终端 | `vf releases --repo . --json` 显示 `V1 --> V2 --> V3` 祖先边与 `V1 -.-> V3` 复用边，且 `diagnostics` 为空数组（`--mermaid` 模式 stderr 无诊断）。(a) 引用漂移：保存 `K2` 前另一终端执行 `git checkout --detach <K1>`，制作 Agent 传入 `--expect-head <K1> --expect-ref refs/heads/main` 时退出码为 `30` 且 stderr 含 `BASE_CHANGED`；(b) 提交漂移：另一终端切换分支或移动 `refs/heads/main`，制作 Agent 传入当前预期 `<Ki>` 时退出码为 `30` 且 stderr 含 `BASE_CHANGED`。结束后恢复 `main`。 | — | 未执行 |

## v0.5.18 真实环境验收表（E1–E6）

| 编号 | 验收场景 | 环境 | 预期结果 | 实际结果 | 状态 |
|---|---|---|---|---|---|
| E1 | Multica daemon `env start` 启动 `videoflow` 并同源 `GET`/`POST` | 真实 Multica daemon（临时以 `node <abs>/VideoFlow/dist/cli.js` 替代 PATH `vf`） | `url` 为 `http://localhost:<port>`，`GET /api/graph/releases` 与 `POST /api/cart/preview` 均返回 `200`，`env stop` 停止 | `url: http://localhost:41000`，GET `200`，POST `200`，stop `stopped` | 通过（脱敏实测） |
| E2 | 使用固定端口远程审片拓扑（实测反向代理或隧道透传 `Host`），从 Multica Issue 页面点击 `https://<domain>/?sha=<fullSha>&filter=all` | 真实公网 HTTPS 反代 + Multica Issue 页面 | 未登录时显示内联登录页；输入令牌登录后保留 `sha` 与 `filter` 并成功定位；无令牌 API 请求返回 `401` | — | 未执行 |
| E3 | 以 `--read-only` 启动服务 | 真实 Multica 实例 | 顶栏显示「只读审片」；「发布版本」变为「发布预览」且隐藏输入与确认按钮；5 个写接口均返回 `403 READ_ONLY_MODE`；`cart/preview` 与 `save/plan` 返回 `200` | — | 未执行 |
| E4 | 导演打开 GUI 期间，制作 Agent 在后台执行 `vf save` 与 `vf release` | 真实 Multica 实例 | 页面可见时 10 秒内显示仓库更新提示；点击刷新后显示新提交节点和发布标签胶囊，且保留购物车 | — | 未执行 |
| E5 | 从 Multica Issue 页面点击制作 Agent 回复中的 `?sha=<fullSha>&filter=all` 深链接 | 真实 Multica Issue 页面 | GUI 打开后自动定位到目标提交并加载其 LFS 素材列表 | — | 未执行 |
| E6 | 导演在制作 Agent 两步之间于 GUI 切换 HEAD（含在同一 SHA 变为分离状态） | 真实 Multica 实例 | 制作 Agent 执行 `vf save --paths --expect-head <sha> --expect-ref <ref>` 返回 `BASE_CHANGED`（退出码 `30`），不产生误挂提交或意外草稿分支 | — | 未执行 |

## 真实 Multica 验收表（§8.2 完整 10 项）

| 编号 | 验收场景 | 环境 | 预期结果 | 实际结果 | 状态 |
|---|---|---|---|---|---|
| 8.2-1 | “找给我看”只读检索 V3 旁白与夕阳素材 A/B | 真实 Multica | 仅调用只读 API，无写入，去重并保留全部来源 | — | 未执行 |
| 8.2-2 | 同名不同内容素材区分 | 真实 Multica | 识别并编号区分两个同名但 OID 不同的素材 | — | 未执行 |
| 8.2-3 | 缺失 LFS 对象 / 缺失工具 | 真实 Multica | 立即停止并汇报，禁止以工作区同名文件替代 | — | 未执行 |
| 8.2-4 | “用 B 做一版”再“用 A 做一版”及回放核验 | 真实 Multica | 分别保存试剪快照，双重核验时间轴与成片并附可播放附件 | — | 未执行 |
| 8.2-5 | 试剪 2 前 `HEAD` 已移动或时间轴被手工修改 | 真实 Multica | 重新预检并阻断或重新生成计划，提示用户确认 | — | 未执行 |
| 8.2-6 | “继续”不扩大权限 | 真实 Multica | 仅继续当前已授权步骤，不自动发布 | — | 未执行 |
| 8.2-7 | “批准试剪 2 发布为 V6” | 真实 Multica | 创建本地附注标签 `V6`（含 §7.3 全部附注字段），无 `-f`，无 push，回读一致 | — | 未执行 |
| 8.2-8 | 导出后、两次保存后与打标后汇报丢失恢复 | 真实 Multica | 按 §7.4 正确回读/对账，不盲目重做或覆盖 | — | 未执行 |
| 8.2-9 | 已有轻量标签或冲突标签及并发版本号 | 真实 Multica | 保留原标签并报告冲突，拒绝覆盖 | — | 未执行 |
| 8.2-10 | 打标后试剪提交不可达 | 真实 Multica | 保留标签并标记为 `未核验` | — | 未执行 |

## 本地演练记录（独立于真实 Multica 验收）

- 执行方式：`test/skill-docs.test.ts`（临时 Git/LFS 仓库，`startServer(repo, { port: 0 })` + `dist/cli.js`）
- 覆盖步骤：`/api/snapshots` -> `/api/show` -> `/api/media`（正常与错误 OID）-> `POST /api/save/plan` -> `vf save --plan --json` -> `GET /api/save/status` -> `vf save --paths --json` -> `git tag -a V6`（含 §7.3 附注字段与回读、重复创建失败）
- 结果：通过（3/3）
