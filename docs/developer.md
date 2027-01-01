# VideoFlow Developer Guide

[English README](../README.md) | [简体中文 README](../README-zh-CN.md)

This guide holds developer setup, CLI/HTTP references, diagnostics, recovery details, and acceptance records moved out of the editor-focused README. Run commands from the repository root.

## 1. Development setup

**From source:**

```bash
npm install
npm run build
npm link          # makes `vf` available globally (optional; you can also run `node dist/cli.js`)
```

**From GitHub Release tarball (Template):**

```bash
npm i -g https://github.com/minosniu/VideoFlow/releases/download/v<version>/videoflow-<version>.tgz
vf --version
```

**Demo repository:**

If you don't have a Git/LFS video repository handy, generate one with:

```bash
bash scripts/acceptance/v0510-make-demo-repo.sh /tmp/vf-demo
```

See [scripts/acceptance/](../scripts/acceptance/) for the acceptance scripts.

## 2. Test commands

```bash
npm run typecheck
npm run build
npm run test:core
npm run test:integration
npm test
node scripts/release/check-pack.mjs
npm run pack:skill
```

- `npm run test:core` — Core Git/LFS, security filters, CLI/API, Skill structure/bundle, and independence tests (no OpenMontage or Multica required).
- `npm run test:integration` — Optional integration docs, prompt routing/tracing, and offline cold-start rehearsal tests.
- `npm test` — Full test suite (core + integration).

## 3. Feature scope and GUI layout

### GUI (3 columns)

- **Left:** continuous single-SVG commit graph with reserved main line (blue), deterministic branch colours (first side line along main line uses reserved orange), non-overlapping dangling stubs, constant graph width, selection-only ring updates, and a "主线未确认" hint when `headSha` is not in the list.
- **Middle:** LFS asset list determined strictly by `filter=lfs` attributes and valid pointers at each commit, with `kind` (`image`/`video`/`audio`/`other`) and hover/focus/click preview popover (abort-on-close, no autoplay).
- **Right:** cart with per-item checkboxes (checked by default), missing-object Save guard, **Apply**, and **Save (n)** confirm dialog with receipt reconciliation.

### Scope of each feature

- **Read-only browsing & lookup:** `vf serve`, `GET /api/snapshots`, `GET /api/show`, `GET /api/media` (never modifies workspace or HEAD).
- **Cut & save:** `vf save --paths` and `vf save --plan` (plus `/api/save/plan`, `/api/save/commit`, `/api/save/status` for `--plan`). Does not create release tags.
- **Publish:** `vf release` or the GUI Release dialog on an explicitly approved cut commit only (local annotated tag, no extra commit, no force overwrite, no push/upload). See [skills/videoflow/SKILL.md](../skills/videoflow/SKILL.md) for the full agent workflow, recovery rules, and scope rules.

### Unified commit graph

The left column uses a single unified commit graph with a **Releases Only / All Commits** (`仅发布 / 全部提交`) filter toggle (`#graph-filter`). Release tags are displayed as interactive **tag pills** attached to their commit row (double-click a tag pill to checkout with `expectedTagOid`; double-click a commit row to checkout the branch or commit).

## 4. CLI reference

```bash
# Save a path-scoped snapshot with receipt and optional budget checks
vf save --repo <dir> --paths <paths...> [-m <message>] [--json] [--project <id> --budget-cap-millionths <n>]

# Save a confirmed cart plan JSON (mutually exclusive with --paths)
vf save --repo <dir> --plan <file.json> [-m <message>] [--request-id <uuid>] [--json] [--project <id> --budget-cap-millionths <n>]

# Create a local annotated release tag on a full commit SHA
vf release --repo <dir> --sha <full-sha> --tag <tag> [-m|--message <msg>] [--json]

# Inspect annotated release tags and .videoflow/sources.json manifests (read-only)
vf releases --repo <dir> [--mermaid|--json]
```

## 5. HTTP reference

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

## 6. Detached HEAD Save and `draft/` branches

When saving from a detached HEAD (for example after double-clicking a historical commit), VideoFlow creates a new local draft branch named `draft/YYYYMMDD-HHmm-<sha7>` (with `-2` through `-99` collision suffixes) using create-only CAS, commits there without running `checkout`, and returns `createdBranch` and optional `warning` (`HEAD_ATTACH_FAILED` if HEAD moved before attaching).

## 7. Release graph diagnostics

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

## 8. Save journal: recovery and retry

- **Three distinct actions**: *Add to cart* stages a selection in the browser/plan without modifying the repo; *Apply to worktree* writes selected new assets to disk (disabled with `HAS_REPLACE_OR_DROP` when any replace or drop is checked); *Save as new version* atomically commits the plan to Git.
- **Safe retry (`syncStatus`)**: Journal v2 records `requestKey`, `fingerprint`, and per-step pre/post snapshots. Retrying a request with a different plan or message returns `REQUEST_MISMATCH` (HTTP 409 / CLI exit 30). Completed saves never re-sync worktree files, index, or `applied.json`; incomplete syncs return `syncStatus: "needs_review"`.
- **One-click replace**: Historical modified assets expose "Replace current" (atomic same-path replace without `_2`) and "Save copy" (existing add flow).
- **Recovery endpoints**:
  - `GET /api/save/status?requestId=<uuid>` — query journal state (`committed`, `not_committed`, `unknown`).
  - `POST /api/cart/release-applied` — release stale `applied.json` locks after HEAD switches when disk bytes remain unchanged (same-origin).

## 9. Multica + OpenMontage cold start

VideoFlow supports starting directly from an empty Git/LFS repository (`local_directory` + `in_place` mode).

### 1. Initialize the project directory

```bash
mkdir -p <project-dir> && cd <project-dir>
git init -b main
git lfs install --local
# Add .gitattributes (filter=lfs for media), .gitignore (renders/proxy-*.mp4, .env*),
# and .multica/environments.toml with url = "http://localhost:$MULTICA_PORT" and ttl = "24h"
```

See [skills/videoflow/integrations/multica/setup.md](../skills/videoflow/integrations/multica/setup.md) (§2.1) for the full template.

### 2. Start the VideoFlow GUI via Multica

```bash
multica env start videoflow --output json
```

On an empty repo, `/api/snapshots` returns `200` with `headSha: null`; the GUI shows `暂无提交，等待首次制作`, `main (未提交)`, and disables the **Release** button until the first commit is selected.

### 3. Run the Turn 1–5 workflow (or offline rehearsal)

- **Real Multica + OpenMontage workflow (Turn 1–5):** Follow [guides/multica-openmontage-cold-start.md](guides/multica-openmontage-cold-start.md) to run `S0 → S5` (V1 clinical cut → V2 warm cut → GUI cart cross-commit selection `K3` → V3 hybrid cut → `vf releases` graph verification).
- **Offline rehearsal (no Multica or OpenMontage required; requires `ffmpeg`/`ffprobe`):**

```bash
bash scripts/acceptance/v0519-cold-start-rehearsal.sh --duration 60 --keep
vf serve --repo <printed-repo> --port 4173
```

Inspect `V1 → V2 → V3` and the dashed reuse edge `V1 ⇢ V3` in the browser.

## 10. Acceptance records

- Real-environment acceptance tables (`T1–T8`): [skills/videoflow/integrations/acceptance-template.md](../skills/videoflow/integrations/acceptance-template.md)
- Acceptance steps guide: [guides/v0.5.20-acceptance-steps.md](guides/v0.5.20-acceptance-steps.md)
- Guides directory: [guides/](guides/)
- Design specifications: [specs/](specs/)
- Release history: [CHANGELOG.md](../CHANGELOG.md)

## v0.5.32 Notes (`vf init`, LFS policy, executable CLI)

- `scripts/build-cli.mjs` enforces that `dist/cli.js` is a regular file starting with `#!/usr/bin/env node\n` and has mode `0755` on POSIX. `scripts/release/check-pack.mjs` exports `checkCliEntry` to verify without repairing.
- `src/git/lfs-policy.ts` is pure (no `fs` or `git` calls) and shared by `vf init` and `vf save --paths`. `src/git/blob-sample.ts` streams at most 8192 bytes from `git cat-file blob`.
- `vf save --paths` supports `--strict-lfs`, `--lfs-threshold`, and repeatable `--lfs-ext`. Save requires a Git version supporting `check-attr --source=<tree>`.
- `vf init` (`src/init/*`) uses `withWriteLock` for existing repositories and `.videoflow-init.lock` for new ones, re-checks under the lock, streams SHA-256 hashes during moves, and rolls back on failure while retaining temp backups if recovery is incomplete.

## v0.6.0 macOS desktop app

- Desktop source lives in `desktop/` (isolated from the root `package.json`, which has zero runtime dependencies).
- Install desktop dependencies with `cd desktop && npm ci`.
- Build and verify: `npm run stage:core`, `npm run fetch:cloudflared` (verifies pinned SHA-256 in `desktop/cloudflared.lock.json` before extraction), `npm run build`, `npm run pack:mac`, and `npm run verify:app`.
- `verify-app.mjs` checks `Resources/core/dist/cli.js --version`, `skill path`, bundled Node against `engines.node`, bundled `cloudflared` arm64 architecture and executable bit, and the `RunAsNode` Electron fuse.
