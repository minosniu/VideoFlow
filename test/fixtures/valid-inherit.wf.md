---
name: "Inherit Snapshot"
description: "Single stage that inherits defaults.snapshot"
defaults:
  snapshot: true
  budget_hint_usd: 1.5
---

## Overview

Minimal valid workflow.

## Stage: only

```yaml contract
outputs:
  - "metadata/out.json"
gate: auto
```

### Instructions

Write metadata/out.json.

### Constraints

- Keep the file valid JSON.
