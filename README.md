# VideoFlow v0.5.8

Lean Git/LFS snapshot browser and cart applicator for video projects.

## Requirements

- **Node.js ≥ 22.13.0**
- **Git ≥ 2.40** (required for `git check-attr --source=<sha>`)
- **Git LFS**

## Usage

```bash
# Start the local web UI and API
vf serve --repo <dir> [--port <n>]

# Save a path-scoped snapshot with receipt and optional budget checks
vf save --repo <dir> -m <message> [--project <id> --budget-cap-millionths <n>] -- <paths...>
```

## API

- `GET /api/snapshots` — list commits via a single `git log --all`
- `GET /api/snapshot/assets?sha=<ref>` — list LFS assets determined by `filter=lfs` at `<sha>`
- `GET /api/media?sha=<ref>&path=<p>&oid=<oid>` — stream local LFS object with HTTP Byte Range support
- `POST /api/cart/preview` — pure read-only allocation plan
- `POST /api/cart/apply` — locked, streaming, no-overwrite apply with rollback on failure
