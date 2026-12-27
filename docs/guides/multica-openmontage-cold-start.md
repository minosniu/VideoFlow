# Multica + OpenMontage 冷启动操作指南（v0.5.19）

本指南面向导演/项目负责人，演示如何从零初始化一个视频项目仓库，并完成《脑卒中为什么需要及时做康复》从 `S0` 到 `S5` 的全链路人机协作制作与验收。

## 1. 环境准备清单

- 工作区模式：`local_directory` + `in_place`
- 工具链：`node >= 22.13.0`、`git`、`git-lfs`、`ffmpeg`、`ffprobe`、`vf`
- OpenMontage：`$OPENMONTAGE_DIR` 已配置，使用原生 `$OPENMONTAGE_DIR/schemas/artifacts/*.schema.json` 校验（不在项目仓库创建 `schemas/` 副本）
- 按 `skills/videoflow/integrations/multica/setup.md` §2.1 初始化仓库（**不使用 `vf init`**）
- 科普合规免责声明精确文本：
  > 本片仅供健康科普，具体康复时机与方案请遵从神经科及康复医学科医师评估

## 2. Turn 1–5 导演 Issue 指令模板

### Turn 1（S0 冷启动）
> 请检查当前冷启动仓库是否已按规范初始化（无提交、`main` 分支、`.gitattributes`/`.gitignore`/`.multica/environments.toml` 齐全），启动 `videoflow` 服务并返回 URL。确认 `/api/snapshots` 返回 `200` 且 `headSha` 为 `null`。

### Turn 2（S1 试剪一 K1 → V1）
> 请用纪录片管线制作方向 A（冷色调医学纪实风格 + 男声旁白）的 60 秒科普片《脑卒中为什么需要及时做康复》，片尾字幕包含免责声明。完成后执行 `vf save` 保存 `K1`，提供 720p 代理视频附件与不含令牌的深链接。获批后打标签 `V1`。

### Turn 3（S2 试剪二 K2 → V2）
> 请制作方向 B（暖色调康复日常镜头 + 女声旁白与舒缓配乐）。保存 `K2` 时务必传入 `--expect-head <K1> --expect-ref refs/heads/main`。完成后提供 720p 代理视频附件与深链接。获批后打标签 `V2`。

### Turn 4（S3 导演 GUI 跨提交选材 → K3）
导演在 VideoFlow GUI 中：
1. 切换到提交图，分别预览 `V1` 与 `V2` 的视频、图片和旁白。
2. 保留 `V2` 的开场与女声旁白，从 `V1` 勾选神经可塑性机制镜头与关键图解（至少包含一组同名不同来源素材）加入购物车。
3. 点击 **Save** 生成选材提交 `K3`。

### Turn 5（S4 回灌合成 K4 → V3 & S5 关系验收）
> 请读取 `K3` 的 `.videoflow/sources.json`，在不修改、不重命名、不删除 `target` 的前提下，更新剪辑决策与字幕并合成 `K4`。保存时传入 `--expect-head <K3> --expect-ref refs/heads/main`。交付 720p 代理视频附件与深链接；获批后打标签 `V3`，并运行 `vf releases --repo . --json` 与 `--mermaid` 汇报关系图。

## 3. 交付检查清单

- [ ] `S0` 冷启动 GUI 显示「暂无提交，等待首次制作」与 `main (未提交)`，「发布版本」禁用
- [ ] `K1`、`K2`、`K4` 的 720p 代理视频已作为附件交付，未入库 Git
- [ ] 深链接格式为 `<preview-url>/?sha=<fullSha>&filter=all`，无令牌
- [ ] `K3` 的 `.videoflow/sources.json` 为 `version: 1`，同名冲突已自动改名
- [ ] `vf releases --repo . --json` 含 `V1 --> V2 --> V3` 与 `V1 -.-> V3`，`diagnostics` 为 `[]`
- [ ] 真实环境 `C1–C6` 已在 `skills/videoflow/integrations/acceptance-template.md` 如实填写（未执行的保持 `未执行`）
