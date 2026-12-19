# Changelog

All notable changes to VideoFlow are documented in this file.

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
