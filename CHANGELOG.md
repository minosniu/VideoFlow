# Changelog

## 0.5.12

- **Safe checkout (`POST /api/checkout`)**: Validates `sha`, optional `ref`, and optional `expectedTagOid` under `withWriteLock` (mapping `LockedError` to `LOCK_BUSY`), checks tracked changes and untracked/ignored file collisions (`DIRTY_WORKTREE`), and runs `git checkout -q` with a 300s timeout for LFS smudge. Adds `tagOid` to `/api/graph/releases` nodes.
- **GUI double-click checkout**: Double-clicking a commit or release row (within 400ms) calls `/api/checkout`, shows `HEAD` badge and persistent detached HEAD warning, and tracks `cartBaseSha` with preview-before-apply when HEAD changes.
- **GUI i18n**: Adds `src/gui/i18n.js` (`zh-CN` / `en-US`) and `#btn-lang` toggle persisted to `localStorage` (`vf_lang`).

## 0.5.11

- **Manifest write (`saveCartPlan`)**: Writes increment-only `.videoflow/sources.json` (version 1) after step-5 tree verification using `hash-object -w --no-filters --stdin` and `update-index --add --cacheinfo`, with `SOURCE_SHA_MISSING` precheck, `SOURCES_PATH_CONFLICT` conflict check, `orphanObjects: true` on post-hash commit failure, and `refs/videoflow/sources/<sha>` pinning for sources unreachable from `refs/tags` or `refs/heads`.
- **Release relation graph (`src/git/relations.ts`)**: Read-only annotated-tag enumeration (>500 throws `TOO_MANY_RELEASES`), locale-independent natural sort, ancestry edges with transitive reduction, manifest ownership & restore detection, two-sided LFS/OID validation, `buildSnapshotReuse()`, and `toMermaidReleaseGraph()`.
- **CLI & HTTP API**: Added `vf releases --repo <dir> [--mermaid|--json]` (default Mermaid, diagnostics to stderr) and `GET /api/graph/releases` with `checkReadOrigin()`.
- **GUI**: Added `提交图 | 发布关系图` view toggle, left dashed-edge reuse corridor, dangling stub (`来源不在历史`), reuse edge popover, and collapsible diagnostics list.


## 0.5.10

- **Commit graph (Work A):**
  - Rewrote `src/gui/graph-layout.js` with `layoutGraph(snapshots, { headSha })` returning `{ rows, segments, lines, width, mainlineConfirmed, headIndex }`.
  - Reserved lane 0 (blue) for the `headSha` first-parent main line, reserved orange for the first new side line along the main line, deterministic adjacency-aware colouring for other lines, and non-overlapping temporary lanes for dangling stubs.
  - Replaced per-row SVGs in `src/gui/index.html` with a single shared SVG overlay, measured row centres (`ResizeObserver` + `document.fonts.ready`), constant graph width, selection-only ring updates (`updateSelection`), and a "主线未确认" hint when `headSha` is absent.
  - Added `test/fixtures/history-31c2258.txt` and `test/graph-layout.test.ts`; updated `test/gui-state.test.ts`.
- **Skill & acceptance docs (Work B):**
  - Rewrote `skills/videoflow/SKILL.md` with Chinese triggers, scope table, workflow, and v0.5.10 §7 publish definition (no dependency on missing `v0.5.7.md`).
  - Added `skills/videoflow/references/{api-walkthrough,publish-and-recovery,multica-setup,acceptance-template}.md`, `skills/videoflow/examples/{save-plan-request,save-commit-request}.json`, `test/skill-docs.test.ts` (lint + example validation + local end-to-end rehearsal), and `scripts/acceptance/v0510-make-demo-repo.sh`.
- **Release hygiene:**
  - Bumped version to `0.5.10` (`package.json`, `src/cli.ts`, `src/gui/index.html`, `README.md`, `CHANGELOG.md`); kept `PENDING_KEY = 'vf_pending_save_v059'`.
  - Committed `docs/specs/v0.5.10.md`.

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
