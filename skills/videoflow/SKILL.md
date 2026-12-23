---
name: videoflow
description: Lean Git/LFS snapshot browser and cart applicator for video projects (v0.5.8).
---

# VideoFlow v0.5.8

## Commands

- Start the local GUI and API server:
  `vf serve --repo <dir> [--port <n>]`
- Save a path-scoped snapshot:
  `vf save --repo <dir> --paths <paths...> [--message <msg>] [--json] [--project <id> --budget-cap-millionths <n>]`

## HTTP API

- `GET /api/snapshots` — list commits
- `GET /api/show?sha=<ref>` — list LFS assets determined by `filter=lfs` at `<sha>`
- `GET /api/media?sha=<ref>&path=<p>&oid=<oid>` — stream local LFS object with Byte Range support
- `POST /api/cart/preview` — pure read-only allocation plan
- `POST /api/cart/apply` — locked, streaming, no-overwrite apply with rollback
