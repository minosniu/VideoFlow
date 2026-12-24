# v0.5.10 §8.2 验收记录模板

> 说明：未在真实 Multica 环境（配置了本 Skill、`vf`、Git LFS 与 OpenMontage）执行的条目，必须如实标记为 **未执行**，不得标记为“通过”。

## v0.5.18 真实环境验收表（E1–E6）

| 编号 | 验收场景 | 环境 | 预期结果 | 实际结果 | 状态 |
|---|---|---|---|---|---|
| E1 | Multica daemon `env start` 启动 `videoflow` 并同源 `GET`/`POST` | 真实 Multica daemon（临时以 `node <abs>/VideoFlow/dist/cli.js` 替代 PATH `vf`） | `url` 为 `http://localhost:<port>`，`GET /api/graph/releases` 与 `POST /api/cart/preview` 均返回 `200`，`env stop` 停止 | `url: http://localhost:41000`，GET `200`，POST `200`，stop `stopped` | 通过（脱敏实测） |
| E2 | 公网 HTTPS 反代（`--public-origin` + `VF_ACCESS_TOKEN` + `--read-only`） | 真实公网 HTTPS 域名/反代 | 未登录 `401` 登录页，登录后下发 `Secure` Cookie，写接口返回 `403 READ_ONLY_MODE` | — | 未执行 |
| E3 | GUI 5 秒修订轮询与更新横幅 | 真实 Multica 浏览器 | 新提交/标签后弹出 `sync.changed` 横幅，点击「立即刷新」保留购物车 | — | 未执行 |
| E4 | GUI 登录态过期 `401` 提示与不丢失购物车 | 真实 Multica 浏览器 | 停止轮询并显示 `sync.reauth` 横幅，不自动刷新页面 | — | 未执行 |
| E5 | 深链接 `/?sha=<fullSha>&filter=all` 点击跳转 | 真实 Multica 人工点击 | 自动选中目标提交并居中滚动 | — | 未执行 |
| E6 | 并发 `refs/multica/*` 写入不污染提交图与 `/api/revision` | 真实 Multica daemon | `revision` 不变，提交图与复用关系无噪音 | — | 未执行 |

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
