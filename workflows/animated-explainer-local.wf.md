---
name: "Animated Explainer (Local Auto)"
description: "全自动本地科普视频制作工作流（无外部付费依赖，兼容 OpenMontage 布局）"
defaults:
  snapshot: true
  budget_hint_usd: 0.00
---

## Overview

本工作流用于 `vf create "<主题>" --workflow animated-explainer` 的全自动本地执行。依次完成本地资料整理、隔离本地模型脚本与分镜生成、本地插图与中文旁白/字幕生成以及视频合成，四个阶段均在内容校验通过后自动推进并记录快照。

## Stage: research

```yaml contract
outputs:
  - "metadata/research.json"
  - "metadata/proposal.json"
gate: auto
snapshot: false
```

### Instructions

读取 `brief.txt` 与本地离线参考资料，生成 `metadata/research.json` 与 `metadata/proposal.json`。

### Constraints

- 仅使用本地离线资料与引用标识，不发起网络请求。

## Stage: script

```yaml contract
outputs:
  - "metadata/script.json"
  - "metadata/scene_plan.json"
gate: auto
snapshot: true
```

### Instructions

基于 `metadata/proposal.json` 调用隔离的本地 Codex/Ollama 生成包含至少三个独立镜头的 `metadata/script.json` 与 `metadata/scene_plan.json`。

### Constraints

- 至少 3 个镜头，每个镜头包含唯一 ID、旁白、画面描述、时长与白名单素材 ID。

## Stage: assets

```yaml contract
outputs:
  - "metadata/asset_manifest.json"
  - "assets/audio/*"
  - "assets/generated/*"
tools:
  - "tts"
  - "image_gen"
gate: auto
snapshot: true
```

### Instructions

根据 `metadata/scene_plan.json` 生成本地插图、中文旁白音频与 UTF-8 字幕，并写入 `metadata/asset_manifest.json`。

### Constraints

- 旁白音频输出至 `assets/audio/`，视觉素材输出至 `assets/generated/`，字幕输出至 `assets/subtitles/`。
- 校验所有引用文件存在、无路径逃逸且旁白非静音。

## Stage: render

```yaml contract
outputs:
  - "renders/final.mp4"
tools:
  - "compose"
  - "ffmpeg"
gate: auto
snapshot: true
```

### Instructions

将各镜头插图、旁白音频与烧录中文字幕合成为临时 MP4，经 ffprobe 与全片解码校验通过后原子重命名为 `renders/final.mp4`。

### Constraints

- 最终成品必须包含有效音视频流、正时长且全片解码退出码为 0。
