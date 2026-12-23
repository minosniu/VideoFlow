---
name: videoflow
description: Lean Git/LFS snapshot browser and cart applicator for video projects (v0.5.9).
---

# VideoFlow v0.5.9

## Commands

- Start the local 3-column GUI and API server:
  `vf serve --repo <dir> [--port <n>]`
- Save a path-scoped snapshot:
  `vf save --repo <dir> --paths <paths...> [--message <msg>] [--json] [--project <id> --budget-cap-millionths <n>]`
- Save a confirmed cart plan JSON (mutually exclusive with `--paths`):
  `vf save --repo <dir> --plan <file.json> [--message <msg>] [--request-id <uuid>] [--json] [--project <id> --budget-cap-millionths <n>]`

## GUI (3 columns)

- **Left:** commit graph with SVG lanes/merge edges and distinct `HEAD` vs selected markers.
- **Middle:** LFS asset list with `kind` (`image`/`video`/`audio`/`other`) and hover/focus/click preview popover (abort-on-close, no autoplay).
- **Right:** cart with checkboxes, missing-object Save guard, **Apply**, and **Save (n)** confirm dialog with idempotent `requestId` reconciliation.

## HTTP API

- `GET /api/snapshots` — list commits (`headSha`, `headRef`, `repo`, `baseSha`)
- `GET /api/show?sha=<ref>` — list LFS assets determined by `filter=lfs` at `<sha>` (with `kind`)
- `GET /api/media?sha=<ref>&path=<p>&oid=<oid>` — stream local LFS object with Byte Range support
- `POST /api/cart/preview` — pure read-only allocation plan
- `POST /api/cart/apply` — locked, streaming, no-overwrite apply with rollback
- `POST /api/save/plan` — build save plan with `planHash` and blocking checks (same-origin)
- `POST /api/save/commit` — commit confirmed plan with journal and CAS `update-ref` (same-origin)
- `GET /api/save/status?requestId=<uuid>` — query save request status (`committed`, `not_committed`, `unknown`)
