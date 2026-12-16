---
name: "Two Contracts"
description: "Stage with two yaml contract blocks"
---

## Stage: only

```yaml contract
outputs:
  - "a.txt"
gate: auto
```

```yaml contract
outputs:
  - "b.txt"
gate: human
```
