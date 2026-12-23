# Changelog

## 0.5.9

- Commit graph lane layout (`src/gui/graph-layout.js`) with SVG parent/merge edges and distinct HEAD vs selected markers.
- Asset `kind` field (`image`/`video`/`audio`/`other`) and token-based hover/focus/click preview popover (`src/gui/preview-state.js`) with abort and no autoplay.
- Cart checked state (`checked`, `toggle`, `setChecked`, `checkedItems`, `checkedCount`, `removeMany`) and missing-object Save guard.
- Persistent per-worktree apply records (`<git-dir>/videoflow/applied.json`) pinning target paths on replan; edited applied files raise `APPLIED_FILE_CHANGED` without renaming.
- Transactional `saveCartPlan()` with plan-hash verification, tree/LFS verification, request journal (`<git-dir>/videoflow/save-requests/<requestId>.json`), idempotent replay, and `getSaveRequestStatus()`.
- CLI `vf save --plan <file> [--request-id <uuid>]` (mutually exclusive with `--paths`).
- Server routes `POST /api/save/plan`, `POST /api/save/commit`, and `GET /api/save/status?requestId=`, with same-origin checks and 409 error mappings including `reasonCode`.

## 0.5.8

- Complete lean refactor per `v0.5.8.md`:
  - Determine LFS assets strictly from snapshot `filter=lfs` attributes and valid pointers (no extension heuristics).
  - Use `--git-common-dir` for LFS objects and `--absolute-git-dir` for write locks (supports linked worktrees).
  - Replace pick/remix/release/workspace/relations/openmontage modules with a minimal streaming cart engine (`src/cart.ts`), path-scoped save (`src/save.ts`, `src/save-checks.ts`), thin HTTP server (`src/service/server.ts`), single-page vanilla GUI (`src/gui/index.html`, `src/gui/cart-state.js`), and strict CLI (`src/cli.ts`).
  - Removed `yaml` and `mermaid` dependencies; zero runtime dependencies.
  - Reduced production code to ~14 files (~1,800 lines TS/JS/HTML).
