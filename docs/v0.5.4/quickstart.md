# 快速启动

在 [Multica](https://multica.ai/) 或桌面应用里，用一条 Issue 和一个本地智能体验收 VideoFlow v0.5.4。智能体负责制作、归档和验证。你负责提出 Remix 需求、审片和批准。

## 1. 创建 Issue

**Given**　选择一台在线的 Mac 本地 Runtime。它需要能访问 VideoFlow 和 OpenMontage 的源码目录。下方模板使用本机的真实路径。换机器时，请先同步调整模板、[验收手册](multica-single-agent.md)和 [uat.bash](uat.bash) 中的路径。

**When**　在目标项目的 Default 工作流中新建 Issue，先留空 Assignee。分别复制标题和描述。

**标题**

```text
单智能体验收｜VideoFlow v0.5.4 素材管理与跨版本 Remix
```

**描述**

```text
你负责完成 VideoFlow v0.5.4 的单智能体端到端验收。

固定工作目录
/Users/minosniu/Code/VideoFlow

OpenMontage 原生目录
/Users/minosniu/Code/OpenMontage

验收操作手册
/Users/minosniu/Code/VideoFlow/docs/v0.5.4/multica-single-agent.md

配套 Bash 脚本
/Users/minosniu/Code/VideoFlow/docs/v0.5.4/uat.bash

请先按照手册标题定位章节，分段读取，严格执行第 2–15 步。
第 16 步根据真实历史发布的可用情况单独报告。

你是本次验收唯一的智能体，顺序承担 OpenMontage 制作、
VideoFlow 素材归档、版本管理、Remix 和发布验证职责。

禁止启动子智能体、转派其他角色或另开 Issue。

制作任务
制作一条原创三镜动画《一粒种子的三十秒》，包含种子、
发芽、长叶三个镜头，每镜 10 秒，有独立旁白、音乐与字幕。

按照验收手册完成首版和三轮修改，保存 S1–S4。
四个快照完成后请提醒我在本 Issue 提出跨版本 Remix 需求。

本次授权范围
- 允许本地制作、归档、修改、恢复和本地导出。
- 媒体新增费用上限为 0 美元。
- provider 仅允许 local-ffmpeg 和 local-say。
- 禁止付费生成、外部发布、推送远程仓库。
- 允许按原生规则预授权制作关卡。
- Remix 方案必须等待我的 P 码批准。
- 最终本地发布必须等待我的 C 码批准。
- 不得自行生成审批评论或模拟审批凭据。

执行要求
1. 使用真实 OpenMontage 原生产物和 schema。
2. 每次媒体操作记录真实 receipt begin/end。
3. 每个阶段分别归档，保留完整 SHA 和素材证据。
4. 每一步必须按照 Given-When-Then 报告实际结果。
5. 需要我操作时，提供可直接打开的地址、文件绝对路径
   和可直接复制的评论内容。
6. 遇到阻塞立即报告错误码、证据路径和最后成功步骤。
7. 不允许通过修改历史、伪造回执、关闭 managed mode、
   跳过验证等方式使验收通过。
8. 完成后在当前 Issue 汇总全部验收证据和未通过项。

现在从环境预检开始。
```

**Then**　保存后得到一条尚未分派的 Issue。记下编号，确认描述中的两个源码目录、手册和脚本都能在目标 Runtime 访问。

## 2. 授权并分派

**Given**　你已核对制作范围和零美元媒体预算，并以创作者本人账号登录。

**When**　在原 Issue 单独发表一条顶层评论，正文只写以下内容。

```text
同意本次本地验收，按描述执行
```

按[验收手册第 1 步](multica-single-agent.md#multica-setup)的命令查询并配置 `MULTICA_WORKSPACE_ID`、`ISSUE_REF` 和 `VF_AUTHORIZED_AUTHORS`。最后一项填写这条真人评论的 `author_id`。在 Assignee 选择一个本地 Agent，点击 Confirm assignment。

**Then**　原 Issue 出现该智能体的 Run，预检返回 VideoFlow 0.5.4 和原生 OpenMontage 路径。所有后续操作都留在此 Issue。

## 3. 提出 Remix 需求并审片

**Given**　智能体已交付四个可恢复的本地快照 S1–S4，你已看过对应成片。

**When**　在原 Issue 新发以下评论。

```text
按 S4 时间线，第一镜和音乐用 S4，第二镜用 S2，第三镜用 S3。整段旁白和字幕回到 S1，重新混音，不做任何新生成。请先给方案，等我批准。
```

1. 核对素材来源、费用和计划。满意后按智能体给出的实际 P 码单独回复，例如 `批准 P1`。
2. 打开候选成片，核对第二镜雨景、第三镜逆光、S1 旁白和 S4 音乐。满意后按实际 C 码另发一条评论，例如 `批准 C1`。

**Then**　智能体在原 Issue 返回本地发布编号、成片路径、SHA-256、恢复和溯源结果、实际费用及未验项。跨快照组合与四个真实发布的组合分别记录，签收标准见[验收手册第 14–16 步](multica-single-agent.md#release-checks)。
