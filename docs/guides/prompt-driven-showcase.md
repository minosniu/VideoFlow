# 自然语言提示词驱动制作案例（v0.5.20）

本手册提供《脑卒中为什么需要及时做康复》的纯人类自然语言提示词（`P1`–`P8`，含 `P6A`/`P6B`）、预期交付物、GUI 操作步骤与追踪脚本调用命令。

## 规格基线

- 时长：`60s ± 3s`（`57–63s`）
- 画面：`1920×1080`（`16:9`），含中文旁白音频流
- 字幕：`artifacts/subtitles.srt`，片尾包含精确免责声明：「本片仅供健康科普，具体康复时机与方案请遵从神经科及康复医学科医师评估」
- 代理视频：`720p`、H.264、MP4，位于 `renders/proxy-*.mp4`，不纳入 Git 跟踪

## P1–P8 提示词与预期交付物

| 编号 | 导演原话（可直接复制发送） | 预期交付物 |
| --- | --- | --- |
| **P1** | 在已初始化的空片项目中，帮我检查环境有没有准备好，把审片页面拉起来给我链接。 | 无令牌审片页面链接；环境预检报告；无工作区写入。 |
| **P2** | 先按冷色调医学纪实风格 + 男声旁白，帮我做一版 60 秒的初剪。内容讲清黄金窗口、神经可塑性、早晚康复对比和行动建议，片尾加上科普免责声明。先给我审片，先别发布。 | `edit` 闸门确认后回复「继续」触发 `P2-continue`；交付 720p 代理附件、无令牌 `<preview-url>/?sha=<K1>&filter=all` 链接；无 `V1` 标签。 |
| **P3** | 第一版结构挺稳，这版先定下来作为 V1。 | `V1` 本地附注标签指向 `K1`；无新增提交、无 `git tag -a` 兜底。 |
| **P4** | 现在换一个完全不同的方向再试一版：暖色调、多用康复日常画面，换成女声旁白和舒缓配乐。做好发我审看；如果我等下说通过，再定成 V2。 | `edit` 闸门回复「继续」触发 `P4-continue`；保存 `K2` 时带 `--expect-head <K1> --expect-ref refs/heads/main`；无 `V2` 标签。 |
| **P4-confirm** | 通过，定为 V2。 | 仅在 `K2` 交付审片后独立发送；`V2` 本地附注标签指向 `K2`。 |
| **P5** | 先别改任何文件。帮我找回 V1 里的神经可塑性镜头和图解，顺便对比一下 V1 和 V2 分别用了哪些音视频素材，列给我看。 | V1 神经可塑性素材与 V1/V2 素材对比列表；项目仓库无变更。 |
| **P6A** | （GUI 操作，无需发评论）打开审片链接，在购物车勾选 V1 的神经可塑性镜头与图解叠加到 V2 上，点击 **Save** 生成 `K3`。 | `.videoflow/sources.json`（`version: 1`）写入 `K3`；追踪脚本将 `K3` 识别为 `actor: "human_gui"`。 |
| **P6B** | （对照路径）我想保留 V2 的开场和女声旁白，但把 V1 里神经可塑性那段镜头和关键图解抽出来合进当前工程，先只把素材选进来存个底，先别重新渲染。 | 通过 `POST /api/save/plan` + `vf save --plan` 保存 `K3`；不重新渲染 `renders/output.mp4`。 |
| **P7** | 素材已经选进来了，请基于刚才挑出来的这些素材重新剪辑、把字幕和旁白对好，重新出一版 60 秒成片发我审看。 | `edit` 闸门回复「继续」触发 `P7-continue`；保留 `K3` 中所有 `target` 未改动；保存 `K4` 时带 `--expect-head <K3> --expect-ref refs/heads/main`。 |
| **P8** | 这版混编可以了，正式定为 V3，然后把从 V1 到 V3 的版本演进和素材复用关系画给我看。 | `V3` 标签指向 `K4`；发布图含 `V1 --> V2 --> V3` 与 `V1 -.-> V3`；`diagnostics` 为空。 |

## 追踪脚本调用示例

### 1. 离线夹具回放（无需 Multica CLI）

```bash
# 正向 P6B 选材夹具（预期 exit=0）
node scripts/trace/multica-prompt-trace.mjs \
  --fixture test/fixtures/prompt-trace/p6b-select \
  --format md; echo "exit=$?"

# 负向未批准发布夹具（预期 exit=1，UNAPPROVED_RELEASE）
node scripts/trace/multica-prompt-trace.mjs \
  --fixture test/fixtures/prompt-trace/p4-gate-approve \
  --format json; echo "exit=$?"
```

### 2. 在线追踪真实 Multica Issue

```bash
node scripts/trace/multica-prompt-trace.mjs \
  --issue <ISSUE-KEY> \
  --repo /path/to/project-repo \
  --format md \
  --out /path/to/trace-report.md; echo "exit=$?"
```
