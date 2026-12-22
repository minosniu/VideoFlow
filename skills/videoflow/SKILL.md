# VideoFlow engineering skill

VideoFlow stores OpenMontage results as Git snapshots. It does not launch agents.

Use snapshot, attempt, and release. `V1` is a release ID. `v0.4.2` is a software number. `OM-Revision` is the OpenMontage source SHA.

## Commands

### v0.5.7 Commands

```sh
vf save --repo <project> --paths <a,b> [--message <msg>] [--json]
vf show [ref] [--ref <ref>] [--repo <project>] [--json]
vf show --asset <path> [--repo <project>] [--json]
vf show graph [--repo <project>] [--json]
vf publish <tag> --repo <project> --project-id <id> --at <sha> --final-path <rel> --final-digest <sha256> --approval-ref <ref> --authorizer <who> [--json]
vf clone <url> <dir> [--json]
```

### §3.1 Save Rule

- Save every independent result before it can be overwritten; if the save fails, stop before overwriting.

### Legacy Commands

```sh
vf preflight --json
vf project init --repo <project> --project <id> --json
vf receipt begin|end --repo <project> --project <id> --file <receipt.json>
vf archive --repo <project> --project <id> --stage <stage> --task <id> --archive-task <id> --run <id> --base <sha> --paths <a,b> --json
vf status --repo <project> --project <id> --task <id> --json
vf release create --repo <project> --project <id> --release <id> --request <id> --at <sha> --final-path <rel> --json
vf release verify --repo <project> --release <id>
vf restore-check --repo <project> --at <sha> --dest <dir> --json
vf trace --repo <project> --at <snapshotSha|V1> --path <rel> --json
vf assets --repo <project> --at <snapshotSha|V1> [--stage <stage>] [--relation produced|imported|used|derived] [--coverage] --json
```

## Rules

- Read native checkpoints and `decision_log.json`. Do not write them.
- A generic continue is not full-run authorization. Require `approval_policy` with a preauthorization selection.
- Gated `completed` checkpoints need `human_approved=True`.
- Release requires authorization that covers a local release, a verified native decision, restore-check, and 100% coverage.
- `--allow-v1` only lifts the reserved-ID guard. It does not replace authorization checks.
- Query a historical snapshot without switching the worktree.
- Keep delivery files inside the project. Do not upload media unless a later authorization says so.
- Local production projects live at `<VideoFlow checkout>/projects/<projectId>/`. Producer and Archivist must share one fixed absolute checkout, not each role's task checkout. The outer checkout ignores `/projects/`. The inner project keeps its own Git/LFS repo. Keep `$VIDEOFLOW_HOME` outside the checkout.
- Archive generated media only after a finished `vf receipt end` covers those paths. A missing receipt is `RECEIPT_MISSING`. A receipt still `started` is `RECEIPT_UNFINISHED`.
- `vf receipt begin` and `vf receipt end` refuse a provider that is not listed in `videoflow/authorizations/<id>.json`. Archive and release recheck those receipts. A known cost of zero does not authorize an unlisted provider.
- `vf receipt begin` checks settled spend, unreleased reservations, and this call's estimate under the write lock. It refuses a paid unknown estimate, a prior unsettled paid call, or a projected total above the authorized budget, and writes no receipt.
- Stop on unknown cost, a projected over-budget total, or an unsettled paid call. Do not automatically retry.
- For v0.4.3 continuations, isolate each attempt in its own Git worktree, record changes under `videoflow/changes/`, and never skip unresolved rework stages.
- `vf release create` checks persisted request idempotency before `HEAD == snapshotSha`, supports `--release auto`, and binds approval to `snapshotSha` and `finalSha256`.
- Restoring a historical release is read-only and never creates an attempt, moves a tag, or invokes a model or renderer.

## v0.5.0 Commands

- `vf snapshots`, `vf diff --at <ref> --parent <N>`, `vf index rebuild|drop`
- `vf switch --at <ref> [--expected-generation <n>]`, `vf recover`
- `vf remix plan|confirm|apply|result`
- `vf trace --source <query> [--at <ref>]`
- `vf serve --repo <dir> [--project <id>] [--port <n>]`

## v0.5.4 Pipeline & Direct Approval Mode

- **Approval modes** (`$VIDEOFLOW_HOME/config.json` → `approval.mode`):
  - `"issuer"` (default): requires short-lived credential files inside `VF_CREDENTIAL_DIR`.
  - `"direct"`: verifies member approval comments directly via `MULTICA_CLI_PATH` (`--full`), rejects refusals/non-members/edited comments/reused comments, and uses the reserve/finalize ledger under `$VIDEOFLOW_HOME/consumed-credentials/`. `VF_APPROVAL_MODE` may only tighten to `"issuer"`.
- **Commands:**
  - `vf pipeline prepare --repo <ws> --project <id> --file <handoff.json> --json`
  - `vf pipeline release --repo <ws> --project <id> --candidate <C#> [--approval-comment <id>] --json`
- **D1 checkpoint rule (direct mode only):** After verifying approval and reserving ledger entries, `vf pipeline release` calls OpenMontage's native `lib.checkpoint.write_checkpoint` via `resolveOpenMontagePython`, preserving `artifacts`, `metadata`, `pipeline_type`, and `review`.
- **Recovery & retry:** Rerunning `prepare` is allowed only when `HEAD` matches `baseSha` or this handoff's own archived `snapshotSha` (with `handoffSeq === seq + 1` and matching spec digest). Retrying `release` reuses the original tag and finalizes any `reserved` `pre_tag` entry without mutating `consumedAt`.
- **Demo boundary:** `scripts/acceptance/v054-demo.sh` stubs only `MULTICA_CLI_PATH` to simulate member approval (`"批准 C1"`); Git, LFS, archive, coverage, restore-check, OpenMontage `write_checkpoint`, and tagging are real.
