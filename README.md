# VideoFlow v0.5.9

Lean Git/LFS snapshot browser and cart applicator for video projects.

## Requirements

- **Node.js ≥ 22.13.0**
- **Git ≥ 2.40** (required for `git check-attr --source=<sha>`)
- **Git LFS**

## Usage

```bash
# Start the local 3-column web UI and API
vf serve --repo <dir> [--port <n>]

# Save a path-scoped snapshot with receipt and optional budget checks
vf save --repo <dir> --paths <paths...> [-m <message>] [--json] [--project <id> --budget-cap-millionths <n>]

# Save a confirmed cart plan JSON (mutually exclusive with --paths)
vf save --repo <dir> --plan <file.json> [-m <message>] [--request-id <uuid>] [--json] [--project <id> --budget-cap-millionths <n>]
```

## GUI (3 columns)

- **Left:** commit graph with SVG lanes/merge edges and distinct `HEAD` vs selected markers.
- **Middle:** LFS asset list with `kind` (`image`/`video`/`audio`/`other`) and hover/focus/click preview popover (abort-on-close, no autoplay).
- **Right:** cart with per-item checkboxes (checked by default), missing-object Save guard, **Apply**, and **Save (n)** confirm dialog with receipt reconciliation.

## API

- `GET /api/snapshots` — list commits via a single `git log --all` with `headSha`, `headRef`, `repo`, and `baseSha`
- `GET /api/show?sha=<ref>` — list LFS assets determined by `filter=lfs` at `<sha>` (includes `kind`)
- `GET /api/media?sha=<ref>&path=<p>&oid=<oid>` — stream local LFS object with HTTP Byte Range support
- `POST /api/cart/preview` — pure read-only allocation plan
- `POST /api/cart/apply` — locked, streaming, no-overwrite apply with rollback on failure
- `POST /api/save/plan` — build a save plan with `planHash` and blocking checks (same-origin, 256 KB limit)
- `POST /api/save/commit` — transactional save with request journal and CAS `update-ref` (same-origin, 256 KB limit)
- `GET /api/save/status?requestId=<uuid>` — query journal state (`committed`, `not_committed`, `unknown`)
