# Changelog

All notable changes to VideoFlow are documented in this file.

## [0.5.4] - 2026-12-21

### Added
- **Deterministic Pipeline CLI (`src/pipeline/{spec,prepare,release}.ts`)**: Added `vf pipeline prepare --repo <ws> --project <id> --file <handoff.json> --json` and `vf pipeline release --repo <ws> --project <id> --candidate <C#> [--approval-comment <id>] --json` with structured JSON errors (`toErrorJson`).
- **Direct Approval Mode & Hardened Matchers (`src/archive/{approval,approval-source}.ts`)**: Added `approval.mode: "issuer" | "direct"` (default `issuer`; env `VF_APPROVAL_MODE` may only tighten to `issuer`), `--full` comment reads (G7), immutable code links, single-use comment claims across both modes (G1), reserve/finalize ledger (G3), and strict mention-allowlist matchers rejecting refusal comments without space after name.
- **Direct-mode Native Checkpoint Promotion (D1 / B7)**: `vf pipeline release` calls OpenMontage's native `lib.checkpoint.write_checkpoint` via `resolveOpenMontagePython`, passing `Path(pipeline_dir)`, `artifacts`, `metadata`, `pipeline_type`, and `review`.
- **Archive Hardening (G4, G5)**: Added `pendingPaths` support and `videoflow/candidates/` tolerance in `archive.ts`, plus 64-char hex SHA-256 receipt digest verification in `receipts.ts` (ignoring non-hex placeholders such as `sha256:pending`).
- **Acceptance & Regression Tests**: Added `test/v054-{approval,direct-mode,archive,pipeline,checkpoint,round3-repro}.test.ts` and `scripts/acceptance/v054-verify.sh` (21/21 passing against live OpenMontage `f8caaff`), plus managed release E2E coverage (G9).

### Fixed
- `auto` release ID skips reserved `V1` (allocates `V2`) when `allowRealV1` is not set; `pipeline release` verifies the returned `release.releaseId` instead of literal `"auto"`.
- `pipeline prepare` reuses existing candidate codes on rerun and permits rerun only when `HEAD` matches `spec.baseSha` or this handoff's own archived `snapshotSha`.
- `pipeline release` enforces managed change record, rework gate, and remix result checks before consuming approval; retries of the same `requestId` resume cleanly.

## [0.5.3] - 2026-12-21

### Added
- **Unified Attempt & ChangeRecord Flow (T1/T2)**: `vf remix apply --attempt <id>` validates and reuses registered attempts without overwriting existing attempt metadata. `applyRemix` writes standard `ChangeRecord` entries with `todo[]` via `beginChange`, guards legacy `reworkTodo`-only records with `LEGACY_CHANGE_TODO`, and adds `vf remix reopen` with downstream stage expansion (`edit → compose → publish`).
- **Shared Timeline Helper (T3/L6)**: Added `src/remix/timeline.ts` (`computeSegmentOffset`, `computeTargetStarts`, `computeSceneTimeline`, `detectCrossSceneOverlaps`). `planRemix` computes `max(offset + measured)` using absolute time base against source `srcEd.cuts` (mapped by `scene_id` or 1:1 scene plan order; split cuts and unknown starts block with `SCENE_START_UNKNOWN`).
- **Persistent Task/Handoff State & Lock Hardening (T4/L1/L2)**: Added `src/state/remix-task.ts` and CLI commands `vf remix task-init`, `op`, `status`, `handoff`, `accept`, `candidate-create`, `candidate-invalidate`, `code-alloc --prefix <P|C>`, `checkpoint-verify`, and `lock-takeover`. Write locks track parent/child writers with atomic `wx` token CAS takeover and `executionEpoch`.
- **Approval Trust Boundary (T5/L3/L4)**: Added `integrations/multica/adapter/verify-approval.mjs` with exact-match approval verification, `member` author enforcement, deleted/edited comment (`revision > 1`) rejection, and Option A credential isolation (`VF_CREDENTIAL_DIR`, `VF_AUTHORIZED_AUTHORS`, consumed ledger under `$VIDEOFLOW_HOME/consumed-credentials/`).
- **Release & Result Hardening (T6/T9)**: `vf remix result --project <id>` saves a dedicated snapshot under lock (`git commit --only`), recovers interrupted writes, and returns the original `snapshotSha` on retry. `remix apply` writes validated `StageRecord` import provenance events (`remix-import-<planId>.json`) for copied assets. Managed `release create` enforces `--candidate`, existing change record, cleared `todo[]`, approved native `publish` review, consumed `native_checkpoint` credential, valid `remix` record bound to `attemptId`, and strict idempotent retry checks.
- **Docs & Local Acceptance (T7/T8)**: Updated `integrations/multica/{handoff,engineering,production,runbook}.md` and added `test/v053-*.test.ts` plus `scripts/acceptance/v053-verify.sh`.

## [Unreleased]

### Changed
- Started the v0.4.2 rewrite: freeze format-1 contract records, remove the old engine/GUI/TUI entry points, and keep native OpenMontage schema validation on `$OPENMONTAGE_DIR/schemas/`.

## [0.4.0] - 2026-12-18

### Added
- **OpenMontage `animated-explainer` v2.0 Integration**: Added OpenMontage `animated-explainer` v2.0 runtime support with native schema validation, proposal checkpoints, review enforcement, and spending checks. Configure `OPENMONTAGE_DIR` and Python `jsonschema` for this integration.
- **Agent Timeout Guardrails & Live Progress Heartbeat**: Agent runs now report progress on `stderr` and default to a 30-minute timeout (`1800s`), configurable via `--timeout`, `VF_AGENT_TIMEOUT_SEC`, or `agents.<name>.timeoutSec`. On timeout, VideoFlow escalates termination to the child process group, releases `.vf/run.lock`, marks the ledger attempt for reconciliation, and exits with code `27` without advancing the stage or `HEAD`.

### Changed
- **Local Isolated Runner Model**: Migrated the default local Ollama model from `gpt-oss:20b` to `qwen3.5:9b` (`LOCAL_MODEL` / `LOCAL_CODEX_MODEL`). Machines that only have `gpt-oss:20b` cached will fail preflight with exit code `20` until `ollama pull qwen3.5:9b` is run.

## [0.3.0] - 2026-12-17

### Added
- **Shot-Level Incremental Editing & Dependency Index (T10)**: Added `previewIncremental` and `executeIncremental` backed by `metadata/dependency_index.json` and CAS hashes. Editing a single shot rebuilds only affected steps and preserves hashes of untouched images and narration audio.
- **0.2.0 Project Compatibility**:
  - **Trusted history (freshly generated v0.2.0 project never through `checkout`)**: allows missing shot clips to be built without revoicing existing narration WAVs, keeping unedited shot image and WAV hashes unchanged.
  - **Untrusted history (after `checkout` / L7)**: preview discloses before confirmation that all images and voices may be rebuilt, and unedited shots' hashes may also change.
- **Storyboard GUI & Natural-Language Shot Editing (T11)**: Added storyboard view in `vf gui`, natural-language shot visual edit preview (showing affected scope and budget estimate), confirmation with stale-plan/budget guards, and exact MP4 rollback via snapshots.
- **Budget Cap & Cost Ledger (T12)**: Added per-project budget policy, atomically rewritten cost ledger (attempt records updated in place and preserved across checkouts), pre-execution `BUDGET_EXCEEDED` / `PRICE_UNKNOWN` / `RECONCILIATION_REQUIRED` refusals with zero paid calls, cross-process reservation, crash recovery, and `vf budget` / `vf costs` commands.

### Fixed
- **Budget Refusal Attribution**: Updated `createBudgetRefusalError` in `src/gui/server.ts` to attribute `nodeId` / `shotId` only to a unique affected node matching the refusal reason (positive estimate for `BUDGET_EXCEEDED`, `null` estimate for `PRICE_UNKNOWN`), omitting ambiguous or ledger-wide attribution.

## [0.2.0] - 2026-12-17

### Added
- **Local Agent Runner & Sandbox (T7)**: Added local agent execution with macOS Seatbelt sandboxing, output validation, and structured diagnostics (`src/agent-runner.ts`, `src/diagnostics.ts`).
- **One-Command Explainer Video Generation (T8)**: Added `vf create "<prompt>" --workflow animated-explainer` and the `animated-explainer-local` workflow for end-to-end local video generation (script, storyboard, narration, captions, and MP4 composition) (`src/local-explainer.ts`, `workflows/animated-explainer-local/`).
- **Interrupt Recovery, Artifact Validation & Bounded Retry (T9)**: Added `vf resume <project-id>` with step-level artifact validation, reuse of valid completed steps, automatic repair of deleted/corrupted intermediates (reusing downstream `render` when regenerated assets are byte-identical), concurrency lock handling, human gate preservation, and bounded transient retries (up to 2 extra attempts; no retries for configuration errors). Note: `stageRecords.<stage>.attempt` records the 1-based attempt/retry index within a single run rather than a cumulative cross-run invocation counter.
- **Dynamic CLI Version**: `vf --version` now reads its version directly from `package.json` metadata rather than a hardcoded constant, verified by automated tests against the built CLI.

## [0.1.0] - 2026-12-16

### Added
- Initial VideoFlow MVP: workflow engine, snapshot management, CAS storage, CLI (`vf`), TUI, and local GUI server.
