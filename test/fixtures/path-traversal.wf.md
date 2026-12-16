---
name: "Path Traversal"
description: "Contract output escapes the workspace"
---

## Stage: only

```yaml contract
outputs:
  - "../secret.txt"
gate: auto
```
