# Changelog

All notable changes to VideoFlow are documented in this file.

## [0.2.0] - 2026-12-17

### Added
- **Local Agent Runner & Sandbox (T7)**: Added local agent execution with macOS Seatbelt sandboxing, output validation, and structured diagnostics (`src/agent-runner.ts`, `src/diagnostics.ts`).
- **One-Command Explainer Video Generation (T8)**: Added `vf create "<prompt>" --workflow animated-explainer` and the `animated-explainer-local` workflow for end-to-end local video generation (script, storyboard, narration, captions, and MP4 composition) (`src/local-explainer.ts`, `workflows/animated-explainer-local/`).
- **Interrupt Recovery, Artifact Validation & Bounded Retry (T9)**: Added `vf resume <project-id>` with step-level artifact validation, reuse of valid completed steps, automatic repair of deleted/corrupted intermediates (reusing downstream `render` when regenerated assets are byte-identical), concurrency lock handling, human gate preservation, and bounded transient retries (up to 2 extra attempts; no retries for configuration errors). Note: `stageRecords.<stage>.attempt` records the 1-based attempt/retry index within a single run rather than a cumulative cross-run invocation counter.
- **Dynamic CLI Version**: `vf --version` now reads its version directly from `package.json` metadata rather than a hardcoded constant, verified by automated tests against the built CLI.

## [0.1.0] - 2026-12-16

### Added
- Initial VideoFlow MVP: workflow engine, snapshot management, CAS storage, CLI (`vf`), TUI, and local GUI server.
