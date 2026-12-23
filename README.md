# VideoFlow v0.5.10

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

- **Left:** continuous single-SVG commit graph with reserved main line (blue), deterministic branch colours (first side line along main line uses reserved orange), non-overlapping dangling stubs, constant graph width, selection-only ring updates, and a "主线未确认" hint when `headSha` is not in the list.
- **Middle:** LFS asset list with `kind` (`image`/`video`/`audio`/`other`) and hover/focus/click preview popover (abort-on-close, no autoplay).
- **Right:** cart with per-item checkboxes (checked by default), missing-object Save guard, **Apply**, and **Save (n)** confirm dialog with receipt reconciliation.

## Scope of Each Feature

- **Read-only browsing & lookup:** `vf serve`, `GET /api/snapshots`, `GET /api/show`, `GET /api/media` (never modifies workspace or HEAD).
- **Cut & save:** `vf save --paths` and `vf save --plan` (plus `/api/save/plan`, `/api/save/commit`, `/api/save/status` for `--plan`). Does not create release tags.
- **Publish:** native `git tag -a` on an explicitly approved cut commit only (local annotated tag, no extra commit, no force overwrite, no push/upload). See `skills/videoflow/SKILL.md` for full agent workflow and scope rules.

## API

- `GET /api/snapshots` — list commits via a single `git log --all` with `headSha`, `headRef`, `repo`, and `baseSha`
- `GET /api/show?sha=<ref>` — list LFS assets determined by `filter=lfs` at `<sha>` (includes `kind`)
- `GET /api/media?sha=<ref>&path=<p>&oid=<oid>` — stream local LFS object with HTTP Byte Range support
- `POST /api/cart/preview` — pure read-only allocation plan
- `POST /api/cart/apply` — locked, streaming, no-overwrite apply with rollback on failure
- `POST /api/save/plan` — build a save plan with `planHash` and blocking checks (same-origin, 256 KB limit)
- `POST /api/save/commit` — transactional save with request journal and CAS `update-ref` (same-origin, 256 KB limit)
- `GET /api/save/status?requestId=<uuid>` — query journal state (`committed`, `not_committed`, `unknown`)
