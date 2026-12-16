---
name: "Animated Explainer"
description: "动画解说视频制作工作流（翻译自 OpenMontage animated-explainer）"
defaults:
  snapshot: true
  budget_hint_usd: 2.00
---

## Overview

本工作流依次完成主题调研、脚本分镜、素材生成与视频合成。工程目录兼容 OpenMontage 布局，由本地 Agent CLI 直接调用本机媒体工具执行。

## Stage: research

```yaml contract
outputs:
  - "metadata/research.json"
  - "metadata/proposal.json"
gate: auto
snapshot: false
```

### Instructions

读取 `brief.txt`，检索可靠来源并生成 `metadata/research.json` 与 `metadata/proposal.json`。

### Constraints

- 至少引用 3 个可信来源并附带来源 URL。
- 核对事实准确性与来源可信度。

## Stage: script

```yaml contract
outputs:
  - "metadata/script.json"
  - "metadata/scene_plan.json"
gate: human
snapshot: true
```

### Instructions

根据 `metadata/proposal.json` 生成带时间码的解说脚本与分镜清单。

### Constraints

- 每个分镜必须包含目标时长与画面描述。

## Stage: assets

```yaml contract
outputs:
  - "metadata/asset_manifest.json"
  - "assets/audio/*"
  - "assets/generated/*"
tools:
  - "tts"
  - "image_gen"
  - "stock_search"
gate: human
snapshot: true
```

### Instructions

根据 `metadata/scene_plan.json` 生成旁白音频与分镜视觉素材，并更新 `metadata/asset_manifest.json`。

### Constraints

- 旁白音频输出至 `assets/audio/`，视觉素材输出至 `assets/generated/`。
- 保留工作区中已存在的素材，仅生成缺失素材。

## Stage: render

```yaml contract
outputs:
  - "renders/final.mp4"
tools:
  - "compose"
  - "ffmpeg"
gate: human
snapshot: true
```

### Instructions

调用本机 OpenMontage 合成工具将音频、画面与字幕合成为 `renders/final.mp4`。

### Constraints

- 最终成品必须通过音画同步与基础媒体播放检查。
