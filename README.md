# VideoFlow v0.5.25

Lean Git/LFS snapshot browser and cart applicator for video projects. Zero runtime dependencies.

VideoFlow lets you browse your video project's Git history as a continuous commit graph, preview LFS media assets (images, video, audio) directly in the browser without checking out old commits, collect assets from any snapshots into a cart, **Apply** them into your working tree safely, and **Save** confirmed selections as a new commit with receipt verification.

## Requirements

- **Git ≥ 2.40** (required for `git check-attr --source=<sha>`)
- **Git LFS**
- **Node.js ≥ 22.13.0** (optional when using the one-line installer — if missing or older, the installer automatically provisions a portable Node.js 22 runtime under `~/.videoflow/runtime`)

## Quickstart

### 1. Install the `vf` CLI

**One-line installer (recommended):**

macOS / Linux:

```bash
curl -fsSL https://github.com/minosniu/VideoFlow/releases/latest/download/install.sh | sh
vf --version
```

Windows (PowerShell):

```powershell
irm https://github.com/minosniu/VideoFlow/releases/latest/download/install.ps1 | iex
vf --version
```

> **Options:**
> - Pin a version: `curl -fsSL https://github.com/minosniu/VideoFlow/releases/latest/download/install.sh | sh -s -- --version v0.5.27` (or `VF_VERSION=v0.5.27`)
> - Skip modifying shell profile: pass `--no-modify-path` (Windows: `-NoModifyPath`)
> - Uninstall: `curl -fsSL https://github.com/minosniu/VideoFlow/releases/latest/download/install.sh | sh -s -- --uninstall` (Windows: `& ([scriptblock]::Create((irm https://github.com/minosniu/VideoFlow/releases/latest/download/install.ps1))) -Uninstall`)
> - Re-running the installer upgrades `vf` atomically without touching existing versions.

**From npm:**

```bash
npm i -g videoflow
vf --version
```

**From GitHub Release tarball:**

```bash
npm i -g https://github.com/minosniu/VideoFlow/releases/download/v0.5.27/videoflow-0.5.27.tgz
vf --version
```

**From source:**

```bash
npm install
npm run build
npm link          # makes `vf` available globally (optional; you can also run `node dist/cli.js`)
```

> If you don't have a Git/LFS video repository handy, you can create a local demo repo first:
> ```bash
> bash scripts/acceptance/v0510-make-demo-repo.sh /tmp/vf-demo
> ```

### 2. Start the web UI

Point `vf serve` at any Git/LFS repository:

```bash
vf serve --repo /path/to/your/video-repo
```

By default it starts a local server and prints its URL (you can pass `--port <n>` to choose a port). Open that URL in your browser.

### 3. Browse, preview, apply, and save

1. **Pick a snapshot (Left column):** Click any commit on the SVG commit graph. The main line (`headSha` first-parent) is reserved in blue on lane 0; branch lines use deterministic colours.
2. **Preview & collect assets (Middle column):** Hover, focus, or click any LFS asset (`image`, `video`, `audio`, or `other`) to open the inline preview popover. Add the assets you want to the cart.
3. **Review, apply, or save (Right column):**
   - Each cart item has a checkbox (checked by default) and a missing-object guard before saving.
   - Click **Apply** to copy the selected LFS objects into your working tree (locked, streaming, no-overwrite, with rollback on failure). Applied files are tracked in `<git-dir>/videoflow/applied.json`.
   - Click **Save (n)** to open the confirmation dialog, review the generated save plan, and commit it with receipt reconciliation.

### 4. Use the CLI directly (optional)

```bash
# Save a path-scoped snapshot with receipt and optional budget checks
vf save --repo <dir> --paths <paths...> [-m <message>] [--json] [--project <id> --budget-cap-millionths <n>]

# Save a confirmed cart plan JSON (mutually exclusive with --paths)
vf save --repo <dir> --plan <file.json> [-m <message>] [--request-id <uuid>] [--json] [--project <id> --budget-cap-millionths <n>]

# Create a local annotated release tag on a full commit SHA
vf release --repo <dir> --sha <full-sha> --tag <tag> [-m|--message <msg>] [--json]
```

## GUI (3 columns)

- **Left:** continuous single-SVG commit graph with reserved main line (blue), deterministic branch colours (first side line along main line uses reserved orange), non-overlapping dangling stubs, constant graph width, selection-only ring updates, and a "主线未确认" hint when `headSha` is not in the list.
- **Middle:** LFS asset list determined strictly by `filter=lfs` attributes and valid pointers at each commit, with `kind` (`image`/`video`/`audio`/`other`) and hover/focus/click preview popover (abort-on-close, no autoplay).
- **Right:** cart with per-item checkboxes (checked by default), missing-object Save guard, **Apply**, and **Save (n)** confirm dialog with receipt reconciliation.

## Scope of Each Feature

- **Read-only browsing & lookup:** `vf serve`, `GET /api/snapshots`, `GET /api/show`, `GET /api/media` (never modifies workspace or HEAD).
- **Cut & save:** `vf save --paths` and `vf save --plan` (plus `/api/save/plan`, `/api/save/commit`, `/api/save/status` for `--plan`). Does not create release tags.
- **Publish:** `vf release` or the GUI Release dialog on an explicitly approved cut commit only (local annotated tag, no extra commit, no force overwrite, no push/upload). See [skills/videoflow/SKILL.md](skills/videoflow/SKILL.md) for the full agent workflow, recovery rules, and scope rules.

## API

- `GET /api/snapshots` — list commits via a single `git log --all` with `headSha`, `headRef`, `repo`, and `baseSha`
- `GET /api/show?sha=<ref>` — list LFS assets determined by `filter=lfs` at `<sha>` (includes `kind`)
- `GET /api/media?sha=<ref>&path=<p>&oid=<oid>` — stream local LFS object with HTTP Byte Range support
- `POST /api/cart/preview` — pure read-only allocation plan
- `POST /api/cart/apply` — locked, streaming, no-overwrite apply with rollback on failure (persists apply records to `<git-dir>/videoflow/applied.json`)
- `POST /api/save/plan` — build a save plan with `planHash` and blocking checks (same-origin, 256 KB limit)
- `POST /api/save/commit` — transactional save with request journal (`<git-dir>/videoflow/save-requests/<requestId>.json`) and CAS `update-ref` (same-origin, 256 KB limit)
- `GET /api/save/status?requestId=<uuid>` — query journal state (`committed`, `not_committed`, `unknown`)
- `POST /api/cart/release-applied` — release stale `applied.json` locks after HEAD switches when disk bytes remain unchanged (same-origin)
- `POST /api/release` — create a local annotated release tag under `withWriteLock` (same-origin, 16 KB body limit, 4096-byte message limit). Accepts `{ workspaceId, sha, tag, message? }` and returns `{ tag, sha, tagOid }`.
- `GET /api/release/preview?sha=<sha>` — strictly read-only release preview comparing `<sha>` against its nearest upstream annotated release tag(s), reporting `baseTags`, `multipleBaselines`, `added`, `modified`, `deleted`, `unchanged`, `reused`, and unmaterialized `missingObjects` (`422 PREVIEW_TOO_LARGE` when exceeding file/stat limits).
- `POST /api/checkout` — safe checkout to a commit or branch tip (same-origin, 4 KB limit, 300 s git timeout for LFS smudge). Accepts `{ sha, ref?, expectedTagOid? }`; attaches to `ref` only when `refs/heads/<ref>` resolves to `sha` and `expectedTagOid` is absent, otherwise detaches HEAD. Returns `{ ok, headSha, headRef, previousRef, detached, changed }`. Error codes: `INVALID_REQUEST` (400), `INVALID_COMMIT` (400 malformed / 404 not found), `FORBIDDEN` (403), `PAYLOAD_TOO_LARGE` (413), `TAG_TARGET_MISMATCH` (409), `DIRTY_WORKTREE` (409, with `items` for tracked changes or untracked/ignored collisions), `LOCK_BUSY` (409).

### Detached HEAD Save (v0.5.14)

When saving from a detached HEAD (for example after double-clicking a historical commit), VideoFlow creates a new local draft branch named `draft/YYYYMMDD-HHmm-<sha7>` (with `-2` through `-99` collision suffixes) using create-only CAS, commits there without running `checkout`, and returns `createdBranch` and optional `warning` (`HEAD_ATTACH_FAILED` if HEAD moved before attaching).

## Development

```bash
npm run typecheck
npm run build
npm test
```

See [CHANGELOG.md](CHANGELOG.md) for release history.

## Unified Commit Graph (v0.5.17)

The left column uses a single unified commit graph with a **Releases Only / All Commits** (`仅发布 / 全部提交`) filter toggle (`#graph-filter`). Release tags are displayed as interactive **tag pills** attached to their commit row (double-click a tag pill to checkout with `expectedTagOid`; double-click a commit row to checkout the branch or commit).

## Release Relation Graph (v0.5.11)

`vf releases --repo <dir> [--mermaid|--json]` inspects annotated release tags and `.videoflow/sources.json` manifests in read-only mode (diagnostics are written to `stderr`).

- `-->` solid edge: nearest upstream release by Git ancestry (with transitive reduction).
- `-.->` dashed edge: LFS asset reuse recorded in `.videoflow/sources.json` and verified on both source and target commits.
- Default output is Mermaid (`flowchart LR`); pass `--json` for structured output.

| Diagnostic | Meaning |
|---|---|
| `TAG_LIGHTWEIGHT` | Lightweight tag ignored (only annotated tags form release nodes) |
| `SOURCES_MALFORMED` | Invalid, unsupported version, or >256 KB `.videoflow/sources.json` |
| `SOURCE_SHA_MISSING` | Referenced `sourceSha` commit does not exist in object store |
| `SOURCE_VERIFY_FAILED` | Source or target path is not `filter=lfs` or pointer OID mismatches |
| `UNPUBLISHED_SOURCE` | Valid reuse item whose `sourceSha` has no annotated tag |
| `AMBIGUOUS_SOURCE_TAG` | Multiple annotated tags share `sourceSha` and no `sourceTag` is set |
| `TAG_TARGET_MISMATCH` | `sourceTag` does not match the annotated tags on `sourceSha` |

## Multica + OpenMontage + VideoFlow Cold-Start Example

VideoFlow supports starting directly from an empty Git/LFS repository (`local_directory` + `in_place` mode, no `vf init` command).

### 1. Initialize the project directory

```bash
mkdir -p <project-dir> && cd <project-dir>
git init -b main
git lfs install --local
# Add .gitattributes (filter=lfs for media), .gitignore (renders/proxy-*.mp4, .env*),
# and .multica/environments.toml with url = "http://localhost:$MULTICA_PORT" and ttl = "24h"
```

See [skills/videoflow/integrations/multica/setup.md](skills/videoflow/integrations/multica/setup.md) (§2.1) for the full template.

### 2. Start the VideoFlow GUI via Multica

```bash
multica env start videoflow --output json
```

On an empty repo, `/api/snapshots` returns `200` with `headSha: null`; the GUI shows `暂无提交，等待首次制作`, `main (未提交)`, and disables the **Release** button until the first commit is selected.

### 3. Run the Turn 1–5 workflow (or offline rehearsal)

- **Real Multica + OpenMontage workflow (Turn 1–5):** Follow [docs/guides/multica-openmontage-cold-start.md](docs/guides/multica-openmontage-cold-start.md) to run `S0 → S5` (V1 clinical cut → V2 warm cut → GUI cart cross-commit selection `K3` → V3 hybrid cut → `vf releases` graph verification).
- **Offline rehearsal (no Multica or OpenMontage required; requires `ffmpeg`/`ffprobe`):**
  ```bash
  bash scripts/acceptance/v0519-cold-start-rehearsal.sh --duration 60 --keep
  ```
  Then open the printed repository path with `vf serve --repo <printed-repo> --port 4173` to inspect `V1 → V2 → V3` and the dashed reuse edge `V1 ⇢ V3`.
- **Acceptance records:** See [skills/videoflow/integrations/acceptance-template.md](skills/videoflow/integrations/acceptance-template.md) for the real-environment acceptance tables (including v0.5.20 `T1–T8` results) and [docs/guides/v0.5.20-acceptance-steps.md](docs/guides/v0.5.20-acceptance-steps.md) for the step-by-step `T1–T8` natural-language acceptance guide (Given-When-Then). v0.5.21 (`docs/specs/v0.5.21.md`) 已于 2026-12-25 验收通过。

## Development Tests

- `npm run test:core` — Core Git/LFS, security filters, CLI/API, Skill structure/bundle, and independence tests (no OpenMontage or Multica required).
- `npm run test:integration` — Optional integration docs, prompt routing/tracing, and offline cold-start rehearsal tests.
- `npm test` — Full test suite (core + integration).

## Attribution / 署名

This project is developed with [Multica](https://github.com/multica-ai/multica).
本项目使用 [Multica](https://github.com/multica-ai/multica) 开发。

## v0.5.24 Notes

- **Three distinct actions**: *Add to cart* stages a selection in the browser/plan without modifying the repo; *Apply to worktree* writes selected new assets to disk (disabled with `HAS_REPLACE_OR_DROP` when any replace or drop is checked); *Save as new version* atomically commits the plan to Git.
- **Safe retry (`syncStatus`)**: Journal v2 records `requestKey`, `fingerprint`, and per-step pre/post snapshots. Retrying a request with a different plan or message returns `REQUEST_MISMATCH` (HTTP 409 / CLI exit 30). Completed saves never re-sync worktree files, index, or `applied.json`; incomplete syncs return `syncStatus: "needs_review"`.
- **One-click replace**: Historical modified assets expose "Replace current" (atomic same-path replace without `_2`) and "Save copy" (existing add flow).
