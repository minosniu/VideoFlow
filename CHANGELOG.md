# Changelog

## 0.6.0-rc.1

- **Reusable share session (T1)**: Extracted `startShareSession(opts, deps): ShareSession` from `runShare()` in `src/service/share.ts` with redacted diagnostics, idempotent concurrent `stop()`, cancellation before ready, and `test/v060-share-session.test.ts` + `test/fixtures/fake-cloudflared.sh`.
- **Version bump plumbing (T0)**: Extended `scripts/release/bump-version.mjs`, `test/version.test.ts`, and `test/bump-version.test.ts` to cover `desktop/package.json` and `desktop/package-lock.json` alongside root `package.json`, `package-lock.json`, and `src/gui/index.html`. Fixed baseline README token and link checks in `README.md` and `README-zh-CN.md`.
- **macOS arm64 Electron desktop app (T2–T5)**: Added `desktop/` with exact-pinned `electron` and `electron-builder`, `stage-core.mjs`, `fetch-cloudflared.mjs` (SHA-256 verified before extraction), `verify-app.mjs`, `utilityProcess` worker (`worker.ts`), isolated launcher preload & IPC sender validation (`ipc.ts`, `preload.ts`, `main.ts`, `ui/launcher.html`), repo path validation & state machine (`repo-session.ts`), share manager & tray (`share-manager.ts`, `tray.ts`), atomic `vf` CLI launcher installer (`cli-installer.ts`), and unit tests (`desktop/test/v060-desktop.test.ts`).
- **CI & release workflows (T6)**: Added `desktop` CI job on `macos-14` in `.github/workflows/ci.yml` and split `.github/workflows/release.yml` into `build-core`, `release-desktop-macos`, and `publish` (with desktop version/tag verification and single `SHA256SUMS` generation).
- **Compatibility**: `min_vf_version` remains `"0.5.32"`. No runtime dependencies added to root `package.json`.

## 0.5.35

- **Repository selection (T1)**: Added `src/repo-target.ts` (`assertRepoValue`, `resolveImplicitWorktreeRoot`). Omitting `--repo` defaults to the current directory, requiring a Git worktree root for `serve`, `share`, `save`, `releases`, and `release` (`doctor` accepts any directory; `init` defaults to `.` only with `--dry-run`). Dash-prefixed `--repo` values fail with `INVALID_REPO` and suggest `--repo ./-name`. Updated CLI `--help`, `README.md`, and `README-zh-CN.md`; added `test/v0535-repo-target.test.ts`.
- **DOM clearing cleanup (T2a)**: Replaced all 30 `.innerHTML = ''` sites in `src/gui/index.html` and `src/gui/release-modal.js` with `.replaceChildren()`, preserving `stopPopoverMedia()` ordering before the popover clear.
- **Source boundary scanner (T2b)**: Added `test/source-scan.ts` (TypeScript AST scanner) and `v0.5.35 source boundaries` in `test/feature-boundaries.test.ts` enforcing `no-eval`, `no-inner-html`, `fetch-outside-api-client`, and `child-process-outside-allowlist` rules.
- **Save & GUI module split (T3)**: Split `src/save.ts` into 7 modules under `src/save/` (`types`, `errors`, `git-state`, `lfs-verify`, `journal`, `snapshot`, `apply-plan`) with `src/save.ts` as the pure re-export barrel. Extracted `src/gui/toast.js` and `src/gui/popover-content.js` (fixing `showToast` initialization order after `$`), added them to `GUI_JS_ALLOWLIST` and `scripts/release/check-pack.mjs`, and added `test/v0535-gui-modules.test.ts`.
- **Release wrap-up**: Bumped version to `0.5.35` via `scripts/release/bump-version.mjs`.

## 0.5.34

- **Linked grid controls (T1)**: Added `GRID_SPEEDS`, `GRID_STEP_SECONDS`, `selectClock`, `clampTime`, `seekTargetFor`, `stepTime`, `shouldHandleGridKey`, and `createGridSync` in `src/features/grid/grid-state.js` (re-exported via `src/features/grid/index.js`). Added `#grid-timeline`, `#grid-time`, `#grid-speed`, `#grid-step-prev`, `#grid-step-next`, and approximate-step labels in `src/gui/index.html` and `src/gui/i18n.js` (`zh-CN` and `en-US`). Removed the `currentTime = 0` reset on ended videos in Play All.
- **`vf doctor` command (T2)**: Added read-only `src/doctor/checks.ts` and `src/doctor/index.ts` (`tools`, `repo`, `locks`, `coverage`, `blobs`, `objects`) with `GIT_NO_LAZY_FETCH=1`, `-c core.fsmonitor=false -c core.untrackedCache=false`, partial-clone safety guard on Git `< 2.44`, and size-only local object verification (no hashing). Extracted `readFileSample` into `src/git/blob-sample.ts` and reused it in `src/init/plan.ts`.
- **`vf share` command (T3)**: Added `src/service/share.ts` (`parseQuickTunnelOrigin`, `findExecutable`, `runShare`) with strict `*.trycloudflare.com` parsing, TTY check (`SHARE_REQUIRES_TTY`), ephemeral token printed once to stderr, pipe draining, and memoized cleanup. Added one-shot `onOriginRegistrar`, `stopAccepting()`, and `forceCloseConnections()` in `src/service/server.ts`.
- **Snapshot & cart refactor (T4)**: Extended `scanSnapshotBlobs` in `src/git/snapshots.ts` to classify LFS candidates once and exported `listTreeBlobs` using `runGitBuffer` (`DEFAULT_GIT_MAX_BUFFER`). Shared `sourceEntries()`, `checkTarget()`, and `checkedSources()` in `src/features/cart/gui/cart-state.js` and updated `src/gui/index.html`.
- **Release wrap-up (T5)**: Added `scripts/acceptance/v0534-make-demo-repo.sh`, updated CLI `--help`, added unit tests (`grid-sync.test.ts`, `v0534-doctor.test.ts`, `v0534-share.test.ts`), and bumped version to `0.5.34`.

## 0.5.33

- **Repository initialization skill procedure (T1)**: Added `skills/videoflow/references/repo-init.md` documenting the reviewed `vf init` + optional first-commit workflow (target/tool check, `--dry-run --json` preview with stop matrix, non-standard file moves with digest verification, approved apply, optional `.gitattributes` LFS rule appends verified by `git check-attr filter --`, first commit via `vf save --paths --strict-lfs`, and post-check reporting) without changing `src/` logic, CLI, or HTTP API.
  - Added explicit leftover-entry accounting, OpenMontage target mapping table, `grep -rnF` reference scanning, pre-init pause for `REFERENCED`/`ask` items, and §7 layout result table in `skills/videoflow/references/repo-init.md`.
- **Skill entry wiring (T2)**: Updated `skills/videoflow/SKILL.md` description and triggers (`初始化仓库`, `建库`, `整理项目目录`), added the Scopes row and routing/reference entries for `references/repo-init.md`, and replaced the preflight `vf init` apply shortcut with a pointer to `references/repo-init.md` (keeping `min_vf_version: "0.5.32"`).
- **Tests & bundle verification (T3)**: Added `v0.5.33 repo-init route, scope, and reference` in `test/skill-docs.test.ts` (including section-scoped checks, positive anchors, and fenced-code-block negative anchors), added `skills/videoflow/references/repo-init.md` to `coreRefFiles`, and added `references/repo-init.md` to `scripts/release/verify-skill-bundle.mjs`.
- **Release wrap-up (T4)**: Bumped version to `0.5.33` via `scripts/release/bump-version.mjs` (syncing `package.json`, `package-lock.json`, and `src/gui/index.html` version metadata) and updated `README.md` and `README-zh-CN.md` to note that the `videoflow` skill can guide repository initialization.

## 0.5.32

- **Executable CLI build & pack check (T1)**: Added `scripts/build-cli.mjs` to validate `dist/cli.js` (regular file, exact shebang, POSIX `0755` mode) after `tsc`; exported `checkCliEntry` in `scripts/release/check-pack.mjs`; added `test/v0532-cli-exec.test.ts`.
- **Shared Git LFS policy & Save checks (T2)**: Added pure `src/git/lfs-policy.ts` and streaming `src/git/blob-sample.ts`; added `--strict-lfs`, `--lfs-threshold`, and `--lfs-ext` to `vf save --paths`; fixed the `>1 MiB` raw blob bypass in `verifyLfsFilesInTree` by checking blob size via `ls-tree -r -l -z` before reading; added `test/v0532-lfs-policy.test.ts`, `test/v0532-save-lfs.test.ts`, and `test/v0532-other-assets.test.ts`.
- **`vf init` command (T3)**: Added `src/init/*` supporting `--dry-run`, `--layout openmontage|minimal`, `--branch`, `--lfs-threshold`, `--lfs-ext`, `--multica`, and `--json`, with exclusive project locking (`withWriteLock` for existing repos, `.videoflow-init.lock` for new repos), re-check under the lock, streaming SHA-256 verification on moves, rollback with retained backups on incomplete recovery, secret non-leakage, dirty-repo blocking, and idempotent re-runs.
- **Docs & release wrap-up (T4)**: Updated `skills/videoflow/SKILL.md` (`min_vf_version: "0.5.32"`), `integrations/multica/setup.md`, `integrations/openmontage/cold-start.md`, `README.md`, `README-zh-CN.md`, and `docs/developer.md`; bumped version to `0.5.32`.

## 0.5.31

- **Skill security hardening (Snyk audit E004 / W007 / W011 / W012 / W013)**:
  - Tightened `edit` approval gate rules in `skills/videoflow/integrations/openmontage/prompt-routing.md`, `cold-start.md`, and `SKILL.md` so only explicit approval replies advance `-continue`, while modification feedback requires revising and re-confirming at the gate (`E004`).
  - Removed agent token-submission instructions (`VF_ACCESS_TOKEN` in request body / `Authorization: Bearer`) from `skills/videoflow/references/api-walkthrough.md` and clarified in `SKILL.md` that `/api/auth/login` is strictly for human browser login (`W007`).
  - Added explicit trust-boundary and sender-authorization rules for external Multica issue comments in `prompt-routing.md` (`W011`).
  - Removed remote GitHub `--url` import, `curl` download, and `--on-conflict overwrite` commands from `skills/videoflow/integrations/multica/setup.md`, restricting skill instructions to local `--dir` / verified `--file` paths and marking setup/config steps as human-admin-only (`W012`, `W013`).
- **Release wrap-up**: Bumped version to `0.5.31` and synced skill doc security tests.

## 0.5.30

- **Version-free user docs & CLI compatibility preflight (T1, PR #68)**: Removed VideoFlow release numbers from `README.md` and `skills/videoflow/**/*.md`; added `min_vf_version: "0.5.24"` to `SKILL.md` frontmatter with a numeric, `-rc.N`-aware preflight comparison; bundled `skills/videoflow/examples/save-plan-replace.json`; added `scripts/release/bump-version.mjs`, `test/bump-version.test.ts`, a dynamic `test/version.test.ts`, and updated `docs/guides/release-process.md`.
- **Bilingual editor guides & developer guide (T2, PR #69)**: Rewrote `README.md` as an English editor guide and added `README-zh-CN.md` (Simplified Chinese; renamed from the proposal's `README.zh-CN.md` per owner decision); moved developer content to `docs/developer.md`; added `.skill` download, `SHA256SUMS` verification, and offline steps to `skills/videoflow/integrations/multica/setup.md`; added `test/readme-docs.test.ts`.
- **Release wrap-up**: Bumped version to `0.5.30`.

## 0.5.29

- **Cart, Compare, and Graph feature folders (PR #66)**: Moved Cart Node (`src/cart.ts`, `test/cart.test.ts`), Graph Node (`src/git/relations.ts`, `src/git/draft-branch.ts`, `test/relations.test.ts`, `test/draft-branch.test.ts`), and 5 browser modules (`cart-state.js`, `compare-state.js`, `graph-layout.js`, `graph-state.js`, `revision-sync.js`) plus their browser tests into `src/features/{cart,compare,graph}/` with separate Node (`index.ts`) and browser (`gui/index.js` or `index.js`) entry points; updated `src/gui/index.html`, `src/service/server.ts` allowlist, `scripts/build-gui.mjs` (mixed layout + stale cleanup), `test/feature-boundaries.test.ts` (Rules 1–6 across all four features), and `scripts/release/check-pack.mjs`.
- **Release wrap-up**: Bumped version to `0.5.29`.

## 0.5.28

- **Grid feature-folder pilot (PR #65)**: Moved `grid-state.js`, `grid-player.js`, `grid-state.test.ts` (from `test/v0526-grid.test.ts`), and `grid-ui.test.ts` (from `test/v0525-grid.test.ts`) into `src/features/grid/`; added explicit named-export entry point `src/features/grid/index.js`; removed `preview-state.js` re-export from `grid-state.js`; merged Grid imports in `src/gui/index.html` to `/gui/features/grid/index.js`; updated `scripts/build-gui.mjs`, `tsconfig.json`, and `tsconfig.test.json` to copy feature browser modules and exclude tests from `dist/`; updated `src/service/server.ts` allowlist to `features/grid/*` and return HTTP `404` on `ENOENT`/`ENOTDIR`; updated `test:core`/`test` scripts and `test/test-groups.test.ts`; added `test/feature-boundaries.test.ts` (Rules 1–7); tightened `scripts/release/check-pack.mjs`.
- **Dead code cleanup (PR #60)**: Removed dead code from `src/save.ts`.
- **Release wrap-up**: Bumped version to `0.5.28`.

## 0.5.27

- **Core independence & workflow decoupling (T1–T7)**: Moved OpenMontage and Multica integration docs to `skills/videoflow/integrations/` with redirect stubs in `references/`; rewrote `SKILL.md` as a tool-neutral single entry with a task → document routing table; split `skill-docs` tests into core and integration suites and moved `cold-start-rehearsal`, `prompt-trace`, and its fixtures under `test/integrations/`; added `test:core`, `test:integration`, and `test/test-groups.test.ts`; added `scripts/release/verify-skill-bundle.mjs`, `test/skill-bundle.test.ts`, and `test/v0527-core-independence.test.ts`; added `footage/notes.txt` to forbidden artifact paths and `.skill` bundle verification in `.github/workflows/release.yml`; updated README, guides, and bumped version to `0.5.27`.

## 0.5.25

- **Inline grid playback (T1–T5)**: Added pure state/geometry module `src/gui/grid-state.js` (`createGridState`, `gridLayout`, `shouldAutoplayNew`, `toggleLabelKey`, `placePopover`, `isInHoverBridge`), single `mediaUrl()` helper, measured popover placement with flip-above near viewport bottom, hover bridge protection, `#pop-grid-add` button bound to `(sha, path, oid)` (disabled when local object missing), bottom `#grid-panel` with up to 4 independent muted/playsinline `<video>` players (1×1 / 2×1 / 2×2), toolbar play/pause-all toggle, per-cell error overlay and clean media release on remove/close, zh-CN/en-US i18n keys, and unit/static tests in `test/v0525-grid.test.ts`.
- **Release wrap-up (T6)**: Bumped version to `0.5.25`.

## 0.5.24

- **Safe retry & journal v2 (Phase 1, R1–R10)**: Replaced legacy ancestry-based replay and `syncWorktree` with journal v2, request key/fingerprint validation (`REQUEST_MISMATCH` 409 / exit 30), atomic `git update-ref --stdin` ref+marker transaction, shared read-only `assessRequest()`, HEAD/branch-guarded sync step runner with pre/post state verification and `started`/`done` persistence, `syncStatus` (`completed` / `needs_review`), and `instanceId`-scoped `applied.json` cleanup. Journal pruning is out of scope.
- **One-click replace & pairing checks (Phase 2, U1–U8)**: Added `checkReplacePairs()` (`REPLACE_PAIR_INVALID` 409), `baseSize` in `/api/show?compareTo=HEAD`, single `replace` cart entry with conflict detection, `planItems()`/`planDrops()`, `mergeConfirmedReplaces()`, `assetRowActions()`, `filterAssets()`, and `HAS_REPLACE_OR_DROP` apply disable reason.
- **Release wrap-up (T7)**: Bumped version to `0.5.24`, updated CLI/GUI `syncStatus` and i18n keys.

## 0.5.23

- **Cart drops & atomic replace (S1)**: Extended `save-plan.ts`, `cart.ts`, `apply-records.ts`, `save.ts`, and `server.ts` to support optional `drops`, mixed add+drop transactional commits, same-path atomic replace (`action: 'replace'`), `skipWorktreeHash` verification, safe `lstat`+`realpath` worktree sync, target-based `applied.json` cleanup, and idempotent replay (including legacy journal compatibility). Pure-drop commits intentionally do not rewrite `.videoflow/sources.json`, so the manifest in `HEAD` may still list a previously added path that was later dropped.
- **Relative HEAD diff API (S2)**: Added `readSnapshotPointers()`, `assertRefSyntax()`, `resolveCommitOrNull()`, and `GET /api/show?sha=&compareTo=` returning `diffStatus` (`same` / `modified` / `only_in_target`) with 400/404 handling and single `ls-tree` / `git-common-dir` budgets.
- **GUI & i18n (S3)**: Extended `cart-state.js` and `readonly-view.js` with drop entries, legacy hydrate compatibility, `reconcileDropsWithHead()`, and `cartButtonState` disable reasons (`READ_ONLY` / `INVALID_DROP` / `EMPTY` / `MISSING`). Added `−` drop toggles on `HEAD`, diff badges and filters on historical commits, auto-refresh on `HEAD` changes, clickable source SHA links, and migrated hard-coded UI strings to `i18n.js`.
- **Release wrap-up (S4)**: Bumped version to `0.5.23`, updated docs/skill references, and added `examples/save-plan-request-drops.json`.

## 0.5.22

- **npm publish readiness (S1)**: Added `repository`, `homepage`, `bugs`, `keywords`, `publishConfig` (`access: "public"`, `provenance: true`), `prepack` clean build, negated `dist/**/*.map` and `dist/**/*.d.ts` entries in `files` (keeping literal `"skills"`), `scripts/release/check-pack.mjs`, and `test/package.test.ts`. Kept existing `license: "UNLICENSED"` pending initiator decision D2.
- **`vf skill path [--json]` (S2)**: Added `src/skill-path.ts`, wired `vf skill path [--json]` in `src/cli.ts`, and added `test/skill-path.test.ts`.
- **`.skill` archive builder (S3)**: Added `scripts/release/pack-skill.mjs`, `pack:skill` npm script, `artifacts/` in `.gitignore`, and `test/pack-skill.test.ts`.
- **CI & release workflows (S4)**: Added `.github/workflows/ci.yml` (Node 22.13 & 24, `git-lfs`, `ffmpeg`, typecheck, test, `check-pack.mjs`) and `.github/workflows/release.yml` (tag/version check, artifacts + `SHA256SUMS`, GitHub Release/prerelease, `npm publish --provenance`).
- **Docs & Multica skill import (S5)**: Updated `README.md`, `skills/videoflow/SKILL.md` (added `vf --version` preflight check, ≤ 6144 B), `skills/videoflow/references/multica-setup.md` (3 exact `multica skill import` routes, binding, upgrade/conflict handling), `skills/videoflow/references/api-walkthrough.md`, added `docs/guides/release-process.md` and `docs/specs/v0.5.22.md`, and bumped version to `0.5.22`.

## 0.5.21

- **Stage 1 (Backend fixes & performance)**: Added `runGitBuffer` with `maxBuffer` (default 64 MiB); rewrote `readBlobsBatch` with Buffer cursor slicing; prefiltered LFS pointers (`0 < blobSize <= 1024`) and cached `resolveGitCommonDir()`; replaced `/api/media` full snapshot read with single-path helper `readSingleLfsAsset`; added stream `error`/`close` handlers and `createBoundedSet(max = 4096)`; fixed tag ref validation in `checkout.ts`.
- **Stage 2 (Text-artifact backend)**: Added `src/git/artifacts.ts`, `ArtifactError`, `textArtifacts` in `/api/show` (excluding symlinks/non-blobs and keeping `.videoflow/sources.json`), and read-only `GET /api/artifact` with `X-Content-Type-Options: nosniff` and `Cache-Control: no-store`.
- **Stage 3 (Front-end hardening & usability)**: Added safe `localStorage` cart hydration and `applyAvailability`; `hover`/`pinned` preview modes with bounds clamping; add-to-cart feedback; async locks and `RESULT_UNKNOWN` handling in `save-confirm`/`reconcilePending`; `#reuse-popover` Escape & outside-click close; `createGraphRefresher` wrapper; reauth query preservation; `#btn-copy-link`; `listBranchRefs` (dropping `*/HEAD`) and `formatCompactTime`; zh-CN/en-US i18n keys.
- **Stage 4 (Artifact viewer GUI)**: Added `src/gui/artifact-viewer.js` (allowlisted in `server.ts`), `getArtifact` in `api-client.js`, collapsible read-only artifacts section, `<dialog id="artifact-dialog">` with `textContent`-only rendering, JSON pretty/raw toggle, `415 NOT_TEXT` handling, abort-on-close, and Escape guard.
- **Stage 5 (Release wrap-up & archive)**: Bumped version to `0.5.21`, updated `README.md`, `CHANGELOG.md`, `skills/videoflow/SKILL.md` (≤ 6144 B), `skills/videoflow/references/api-walkthrough.md`, `test/version.test.ts`, `test/skill-docs.test.ts`, archived proposal to `docs/specs/v0.5.21.md`, and recorded A1–A10 results.

## 0.5.20

- **Stage 0 (CLI field adapter)**: Verified real Multica CLI JSON fields and locked them into the `ADAPTER` layer of `scripts/trace/multica-prompt-trace.mjs`.
- **Stage 1 (Skill routing & guide)**: Added `skills/videoflow/references/prompt-routing.md` and `docs/guides/prompt-driven-showcase.md`; updated `skills/videoflow/SKILL.md` to v0.5.20 (5376 B ≤ 6144 B), removed `git tag -a` fallback phrasing from `SKILL.md`, `publish-and-recovery.md`, and `README.md`; gated `openmontage-cold-start.md` releases behind explicit director approval; added `T1–T8` rows to `skills/videoflow/references/acceptance-template.md`; updated `test/skill-docs.test.ts`.
- **Stage 2 (Prompt trace script, rules & tests)**: Added zero-dependency `scripts/trace/multica-prompt-trace.mjs` and `scripts/trace/prompt-expectation-rules.json`, static fixtures (`p6b-select`, `p4-gate-approve`), and `test/prompt-trace.test.ts`.
- **Stage 3 (Release & archive)**: Bumped version to `0.5.20` and archived proposal to `docs/specs/v0.5.20.md`.

## 0.5.19

- **Stage 1 (Cold-start compatibility)**: Exported `getHeadShaNullable` from `src/save.ts`; fixed `GET /api/snapshots` returning 500 on unborn HEAD in `src/service/server.ts`; added pure `src/gui/graph-state.js` (`shouldShowMainlineHint`, `shouldAutoSelectHead`, `releaseButtonState`, `headStatusText`) and `graph.empty` / `graph.unbornHead` i18n keys; wired empty state, unborn header label, release button disablement, and auto-selection of first commit on refresh in `src/gui/index.html`.
- **Stage 2 (Docs & Skill)**: Updated `skills/videoflow/references/multica-setup.md` (`url`, `ttl = "24h"`, §2.1 init template), added `skills/videoflow/references/openmontage-cold-start.md` and `docs/guides/multica-openmontage-cold-start.md`, updated `skills/videoflow/SKILL.md` to v0.5.19, and added `C1–C6` table to `skills/videoflow/references/acceptance-template.md`.
- **Stage 3 (Offline rehearsal)**: Added `scripts/acceptance/v0519-cold-start-rehearsal.sh` and `test/cold-start-rehearsal.test.ts` covering `S0 → S5` with ffmpeg/ffprobe verification.
- **Stage 5 (Release & archive)**: Bumped version to `0.5.19`, archived proposal to `docs/specs/v0.5.19.md`, and added the Multica + OpenMontage + VideoFlow cold-start example to `README.md`.

## 0.5.18

- **Stage 0 (Same-origin & Host check)**: Allow `localhost:<port>` alongside `127.0.0.1:<port>` with per-server `allowed` map; enforce `403 FORBIDDEN_HOST` on all routes and read origin checks on all `GET /api/*` routes. Verified E1 against the real Multica daemon (`env start` -> `http://localhost:<port>` -> `200`).
- **Stage 1 (Remote preview & read-only)**: Added repeatable `--public-origin <https://host>`, `VF_ACCESS_TOKEN` startup guards (`AUTH_REQUIRED` / `INVALID_TOKEN`, deleted from `process.env` immediately), inline login page & `POST /api/auth/login` (HMAC cookie + `Secure` for https), `--read-only` write guard (`403 READ_ONLY_MODE`), and `/api/media` security headers (`X-Content-Type-Options: nosniff`, `Content-Security-Policy: sandbox`, `attachment` for `other`).
- **Stage 2 (Ref exclusions, revision & GUI modules)**: Added shared `ref-scope.ts` excluding `refs/stash` and `refs/multica/*` before `--all`; added `GET /api/revision` and `readOnly` in `/api/snapshots`; added `revision-sync.js`, `deep-link.js`, `readonly-view.js`, and matching `zh-CN`/`en-US` i18n keys.
- **Stage 3 (Lock, drift guards, tag re-check & skill)**: Rewrote `src/git/lock.ts` with `${pid}\n${ownerId}\n` ownership and `.reap` sentinel; added `--expect-head` / `--expect-ref` to `vf save --paths`; switched `createReleaseTag` failure handling to ref re-check; isolated `pinUntaggedSourceShas` failures as `SOURCE_PIN_FAILED`; added `skills` to `package.json` `files` and updated `skills/videoflow/SKILL.md` to v0.5.18.

## 0.5.17

- **P1 (Unified data layer)**: Added pure `buildUnifiedGraph(commits, releaseData, filter)` and `resolveGraphView(...)` in `src/gui/graph-layout.js`, removed `releaseGraphToSnapshots()`, and preserved all tag/reuse/diagnostic invariants (including `AMBIGUOUS_SOURCE_TAG`).
- **P2 (Single render path & interactions)**: Replaced the dual `commits`/`releases` render branches in `src/gui/index.html` with one unified `renderGraph()` path, added the `#graph-filter` (`仅发布` / `全部提交`) toggle, interactive `.tag-pill` buttons with independent double-click detection (`createGraphClickController`, `tagClickKey`, `resolveTagCheckout`), hidden-selection banner, `assetSeq` race guard on `selectCommit`, and fixed the latent `currentReuseEdges[i]` index-pairing bug in `drawGraphSvg` by looking up edges via `edgeKey`.
- **P3 (Unified refresh & error states)**: Replaced separate `loadSnapshots`/`loadReleases` calls (including save handler and `release-modal.js`) with a single `refreshGraph()` guarded by `graphSeq`, added `#release-load-status` (loading, empty, failed + retry), and added static guards and unit tests (U1–U10, G1–G9).

## 0.5.16

- **Version & docs alignment**: `src/cli.ts` now reads `version` directly from `package.json`; bumped `package.json`, `package-lock.json`, `src/gui/index.html`, `README.md`, and `CHANGELOG.md` to `0.5.16`; added `test/version.test.ts`, `docs/specs/v0.5.15.md`, and ignored `/docs/proposals/` in `.gitignore`.
- **GUI modularization**: Extracted `src/gui/styles.css`, `src/gui/api-client.js`, `src/gui/release-state.js`, and `src/gui/release-modal.js` from `src/gui/index.html`; updated `scripts/build-gui.mjs` to copy `.css` files and `src/service/server.ts` to allowlist the new modules/CSS with `X-Content-Type-Options: nosniff`.
- **CLI release & read-only preview**: Added `vf release --repo <dir> --sha <sha> --tag <tag> [-m|--message <msg>] [--json]` reusing `createReleaseTag()` with `src/errors.ts` exit codes and Ctrl-C verification hints. Extracted nearest-upstream annotated-tag ancestry helpers in `src/git/relations.ts`, added read-only `previewRelease()` and `GET /api/release/preview?sha=<sha>` with `422 PREVIEW_TOO_LARGE` limits and `unmaterialized` local LFS object warnings, unified `errorToStatus` with `httpStatus`, and rendered the preview summary in the GUI release dialog.

## 0.5.15

- **GUI Release annotated tag (`POST /api/release`)**: Added `createReleaseTag()` in `src/git/release.ts` under `withWriteLock`, `POST /api/release` with 16 KB body limit and 4096-byte message limit, `MAX_RELEASES = 500` check, GUI release dialog with refresh/retry banner, and updated displayed GUI version to `v0.5.15`.

## 0.5.14

- **Detached HEAD Save**: Added automatic `draft/YYYYMMDD-HHmm-<sha7>` (suffix `-2..-99`) branch creation with create-only CAS when saving from detached HEAD, returning `createdBranch` and optional `warning`.

## 0.5.13

- **Stale applied lock release (`POST /api/cart/release-applied`)**: Detects stale `applied.json` locks after HEAD switches and allows releasing them safely when disk bytes remain unchanged.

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
