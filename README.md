# VideoFlow

VideoFlow is a deterministic Git archive, provenance, and query tool for OpenMontage video projects.

It does not launch agents. OpenMontage produces native artifacts. VideoFlow stores each stage as a snapshot, keeps attempt branches, and records a release only after verification.

**[快速启动](docs/v0.5.4/quickstart.md)** · 在 Multica 创建一条 Issue，用单个智能体验收 OpenMontage 素材管理与 Remix。内含可直接复制的 Issue 模板和审批步骤。

## Terms

- Snapshot: one saved project state, addressed by full SHA
- Attempt: one line of work on its own branch
- Release: a verified deliverable such as `V1`, pinned to one snapshot

Software numbers such as `v0.4.2` are not release IDs.

## v0.5.7 Commands

```sh
vf save --repo <project> --paths <a,b> [--message <msg>] [--json]
vf show [ref] [--ref <ref>] [--repo <project>] [--json]
vf show --asset <path> [--repo <project>] [--json]
vf show graph [--repo <project>] [--json]
vf publish <tag> --repo <project> --project-id <id> --at <sha> --final-path <rel> --final-digest <sha256> --approval-ref <ref> --authorizer <who> [--json]
vf clone <url> <dir> [--json]
```

See [docs/v0.5.7-migration.md](docs/v0.5.7-migration.md) for the v0.5.7 summary.

## Commands

```sh
vf --help
vf preflight --json
vf contract check --repo <project> --json
vf project init --repo <project> --project <id> --json
vf receipt begin|end --repo <project> --project <id> --file <receipt.json>
vf archive --repo <project> --project <id> --stage <stage> --task <id> --archive-task <id> --run <id> --base <sha> --paths <a,b> --json
vf status --repo <project> --project <id> --task <id> --json
vf release create --repo <project> --project <id> --release <id> --request <id> --at <sha> --final-path <rel>
vf release verify --repo <project> --release <id>
vf restore-check --repo <project> --at <sha> --dest <dir> --json
vf trace --repo <project> --at <snapshotSha> --path <rel> --json
vf assets --repo <project> --at <snapshotSha> [--stage <stage>] [--relation produced|imported|used|derived] [--coverage] --json
```

## v0.5.4 Pipeline & Direct Approval Mode

Deterministic end-to-end flow:

```text
preflight -> handoff -> staged archive -> verify (SHA-256 / LFS / coverage) -> release create -> release verify
```

| Stage | Command | Key checks / flags |
| --- | --- | --- |
| `preflight` | `vf pipeline prepare --repo <ws> --project <id> --file <handoff.json> --json` (standalone: `vf preflight`) | Requires `OPENMONTAGE_DIR` (with `lib/checkpoint.py`), validates `handoff.json` (`seq >= 1`, `projectId`), verifies `authorization` (`publish` scope), and checks `baseSha` before handoff |
| `handoff` | `vf remix task-init` / `vf remix handoff` (and inside `vf pipeline prepare`) | `task-init` initializes `seq=0`; hand off to `production` via `vf remix handoff` before calling `prepare` (`seq >= 1`). `prepare` enforces `seq` matching (`HANDOFF_STALE`), runs `production → engineering` handoff, and persists spec-digest identity (`prepare-handoffs/<taskId>.json`) for idempotent reruns |
| `staged archive` | Inside `vf pipeline prepare` | Archives each stage in `spec.stages` sequentially with `pendingPaths`, records `spec.result` when supplied, and skips duplicate commits on identical reruns |
| `verify (SHA-256 / LFS / coverage)` | Inside `vf pipeline prepare` (standalone media check: `vf restore-check`) | Checks clean worktree (`WORKTREE_DIRTY`), rework gate, 100% receipt/media coverage (`COVERAGE_INCOMPLETE`), SHA-256 / Git LFS `restoreCheck`, and allocates/reuses candidate code (`C#`) linked to `snapshotSha` |
| `release create` | `vf pipeline release --repo <ws> --project <id> --candidate <C#> [--release <V#\|auto>] [--approval-comment <id>] --json` | Requires `approval.mode: "direct"`, `VF_AUTHORIZED_AUTHORS`, and `MULTICA_CLI_PATH`. Runs shared cross-attempt ownership check (`REMIX_ATTEMPT_MISMATCH`) before writing requests or reserving approvals; verifies direct approval; reserves/finalizes `native_checkpoint` & `pre_tag` ledger entries; promotes OpenMontage `checkpoint_publish.json` (D1); creates annotated tag (`auto` skips reserved `V1`). Note: lower-level `vf release create` uses different flags, does **not** promote checkpoints, and only enforces managed verification when `VF_MANAGED_MODE=1` |
| `release verify` | Inside `vf pipeline release` (standalone: `vf release verify --repo <ws> --release <V#>`) | Checks that the release tag exists, its release record is valid, and it points to `snapshotSha` (does **not** re-hash SHA-256 or LFS objects; use `vf restore-check` for media verification). Retrying the same request returns `reused: true` without re-promoting the checkpoint or re-consuming approval |

- `approval.mode` in `$VIDEOFLOW_HOME/config.json`: `"issuer"` (default) or `"direct"`. `VF_APPROVAL_MODE` may only tighten to `"issuer"`.
- Direct mode is also supported in `vf remix confirm`, `vf remix checkpoint-verify`, and `vf release create` (with pre-tag verification and reservation).
- Structured JSON errors (`--json`): `{ ok: false, step, code, exitCode, message, items, stage?, runId?, completed, next }`.
- Verification: `export OPENMONTAGE_DIR=/Users/labuser/VideoFlowProjects/OpenMontage && ./scripts/acceptance/v054-verify.sh`


Release `V1` stays reserved unless `--allow-v1` is set. The flag does not replace authorization, native decision, restore-check, or coverage checks. Receipt `provider` values must be listed in the current authorization record; a known cost of zero does not authorize an unlisted provider. `vf receipt begin` also refuses a paid unknown estimate, a prior unsettled paid call, or a projected total above the authorized budget.

Read-only release acceptance: `scripts/acceptance/v042-verify.sh <repo> <releaseId> <empty-dir>` and `scripts/acceptance/v5-readonly.sh <repo> <releaseId> <empty-new-root>`. See `docs/v0.4.2/p0-5.md`.

## CI

`npm test` needs Git LFS on `PATH`, `$OPENMONTAGE_DIR` pointing at the pinned OpenMontage checkout, and `ffmpeg`/`ffprobe` for the acceptance fixture. Without those, LFS tests fail, the native schema test skips, and the acceptance test fails.

## Requirements

- Node.js 22+
- Git
- Git LFS
- A native OpenMontage checkout in `$OPENMONTAGE_DIR`
- `$OPENMONTAGE_PROJECTS_DIR` for project roots

## Local project layout

Local production projects live in this VideoFlow checkout at `projects/<projectId>/`. The outer root `.gitignore` contains `/projects/`, so ordinary outer staging does not upload those projects. Each inner project keeps its own Git and Git LFS repository. `$VIDEOFLOW_HOME` stays outside the checkout and holds the ledger, locks, and reservations.

Producer and Archivist must share one fixed absolute VideoFlow checkout. They must not each use their own task checkout. Set `$OPENMONTAGE_PROJECTS_DIR` to `<checkout>/projects` and pass `--repo <checkout>/projects/<projectId>`. Do not resolve those paths from the task workdir. `vf` refuses a `$VIDEOFLOW_HOME` inside that checkout before writing a ledger. See `docs/v0.4.2/checkout-projects.md`.

Validate native artifacts only with `$OPENMONTAGE_DIR/schemas/`. Do not copy schemas into a project.

## Existing projects

v0.4.1 `.vf` project directories and any existing CAS object stores are left untouched. New work uses Git and Git LFS.

## Cross-version Remix Workflow (`vf remix`)

End-to-end CLI workflow for reusing shots, narration, and music across released versions without paying for new generation (`$0` cost).

### 1. Start an attempt from a base release

```sh
vf attempt start --repo "$REPO" --project "$PROJECT_ID" --from V4 --attempt "$ATTEMPT_ID" --task "$TASK_ID"
```

### 2. Plan the remix (read-only preflight)

```sh
vf remix plan --repo "$REPO" --file intent.json --json > plan.json
```

Resolves native OpenMontage artifacts (`asset_manifest.json` / `edit_decisions.json`), runs `ffprobe` on LFS store objects, checks `DECISION_UNRESOLVED` / `SCHEMA_MISMATCH` / `MIXED_TRACK_NARRATION` / `LFS_MISSING` blockers, and computes a deterministic `planId` and `planDigest`.

### 3. Confirm the plan (acquires write lock)

```sh
vf remix confirm \
  --repo "$REPO" \
  --plan-file plan.json \
  --issue ISSUE-115 \
  --approver creator \
  [--supersedes <oldPlanId>] \
  --json
```

Passing `--supersedes <oldPlanId>` marks the old confirmation as `revoked` so applying it fails with `CONFIRMATION_REVOKED`.

### 4. Apply the remix (and recover if interrupted)

```sh
vf remix apply \
  --repo "$REPO" \
  --plan-file plan.json \
  --request req-001 \
  --json
```

If an apply is interrupted mid-flight, run `vf recover` to restore touched files, delete temporary files, and remove created `refs/videoflow/sources/<planId>/*` refs before retrying.

### 5. Local render (`$0` new generation)

Render the updated `artifacts/edit_decisions.json` locally using OpenMontage / `ffmpeg` (preserving exact per-segment narration offsets and burning in subtitles when needed), then verify duration with `ffprobe`:

```sh
ffprobe -v error -show_entries format=duration -of csv=p=0 exports/publish-v5/video/output.mp4
```

### 6. Record the remix result

```sh
vf remix result \
  --repo "$REPO" \
  --project "$PROJECT_ID" \
  --file result.json \
  [--mix-path edit/mix-v5.wav] \
  --json
```

Automatically computes `derivedMixOid` from the committed mix file (`MIX_MISSING` if absent, `MIX_OID_MISMATCH` if caller-supplied OID differs).

### 7. Create release, verify, and trace provenance

```sh
vf release create \
  --repo "$REPO" \
  --project "$PROJECT_ID" \
  --release V5 \
  --request release-v5 \
  --attempt "$ATTEMPT_ID" \
  --at "$(git -C "$REPO" rev-parse HEAD)" \
  --final-path exports/publish-v5/video/output.mp4 \
  [--remix-result res-v5] \
  --json

vf release verify --repo "$REPO" --release V5 --json

vf trace --repo "$REPO" --project "$PROJECT_ID" --source scene-02 --direction both --depth 8 --json
```

`vf release create` automatically populates `ReleaseBody.remix` (`planId`, `planDigest`, `resultId`, `recordPath`, `resultPath`) when the snapshot's remix record matches `attemptId`.

### Web UI API mapping & test fault injection

`vf serve` exposes a Remix Grid UI backed directly by the same handlers:

- **Refresh Plan / Intent change** → `POST /api/remix/plan`
- **Confirm Remix** → `POST /api/remix/confirm`
- **Execute Remix** → `POST /api/remix/apply`
- **Plan Status** → `GET /api/remix/plan/:planId/status`
- **Historical Media Preview (Range 206)** → `GET /api/media?path=<rel>&at=<sha>`

For fault-injection testing only, `VF_TEST_FAULT=remix-apply:<after-refs|after-copy|after-patch>` forces an `OP_INTERRUPTED` abort at the named checkpoint. It is ignored when unset.

## v0.5.5 Release Relation Graph (Mermaid)

Export a read-only Mermaid `flowchart LR` showing every valid release of a project, its design lineage, and its recorded large-media inheritance:

```sh
vf releases --repo "$REPO" --project "$PROJECT_ID" --mermaid > releases.mmd
```

- **Solid line (`V4 --> V5`)**: nearest upstream release(s) in Git parent history (transitive ancestors omitted; independent of V numbers, timestamps, or `sourceReleaseId`).
- **Dashed line (`V1 -.-> V5`)**: large-media (`isLfsPath`) `reuse` / `inherit` entries verified from the target release's locked snapshot `body.remix` record and result. Deduplicated per `(source, target)` with no edge label.
- **Diagnostics**: written to `stderr` only; `stdout` contains only raw `flowchart LR` source (no Markdown fence). `--mermaid` is mutually exclusive with `--json` and requires `--project`.
- **Limits**: a missing dashed line means **not recorded** (or missing/ambiguous evidence), not that the material was not reused. Older releases without a usable `remix` reference still appear as nodes with their Git solid lines. The export never checks out branches, pulls LFS objects, rebuilds the index, or writes to `$VIDEOFLOW_HOME`.

## v0.5.6 Local Release Graph UI & Safe Release Switching

`vf serve` now includes an offline **Release Graph / 发布关系图** tab powered by a locally vendored `mermaid@13.0.0` bundle (`/gui/vendor/mermaid.min.js`) and a DOM-free popover controller (`/gui/release-popover.js`).

- **Endpoints**:
  - `GET /api/releases/graph` returns the Mermaid source, node metadata (`releaseId`, `snapshotSha`, `attemptId`, `subject`, `committedAt`), diagnostics, `generation`, `active`, and resolved `current` view (`production`, `release`, `snapshot`, or `stale-release`).
  - `POST /api/releases/switch` switches to a validated release tag in a detached read-only worktree. It enforces same-origin (`Origin` and `Host`), strict JSON body keys (`releaseId`, `expectedSnapshotSha`, `expectedGeneration`), single-object tag verification (`resolveTagOid` + `readTagObject`), and a pre-commit tag recheck.
- **Read-only semantics**: hovering, focusing, or clicking a node only opens the popover. **Only the button inside the popover triggers a switch.**
- **Assets tab sync**: when the current view is `release`, `snapshot`, or `stale-release`, the Asset Relations tab queries `/api/assets?at=<active.snapshotSha>` instead of `HEAD`.
- **Common failures**:
  - `WORKTREE_DIRTY`: save or clean local changes in the active workspace before switching.
  - `RELEASE_STALE`: the release tag moved, was deleted, or no longer matches the expected snapshot SHA; refresh the graph and retry.
  - `OP_INTERRUPTED`: an earlier operation did not finish cleanly; run `vf recover --project <id>` before switching again.
  - `SWITCH_COMMITTED_LOG_FAILED` (`500`): the active workspace record was updated, but appending the completed op-log entry failed; run `vf recover --project <id>` before the next switch.
