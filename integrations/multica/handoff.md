# Handoff template

Use this comment shape. The Default workflow has no custom columns.

```md
Stage: <research|proposal|script|scene_plan|assets|edit|compose|publish>
Project: <projectId>
Attempt: <attemptId>
Change: <changeId>
Run: <runId>
Base snapshot: <full sha>
Paths: <comma-separated relative paths>
Receipts: <comma-separated videoflow/receipts/<runId>/<opId>.json>
Cost: <known|unknown|unsettled>
Native status: <completed|awaiting_human>
Authorization: <authorizationId>
Simulation: <yes if this is a local dry run; no if Multica actually scheduled the role>
Next: <archive|produce|await decision|release>
```

Each service call needs `vf receipt begin` before the call and `vf receipt end` after it. A missing receipt, unfinished `started` receipt, unlisted provider, unknown cost, projected over-budget total, or unsettled paid call cannot hand off. A known cost of zero does not authorize an unlisted provider. Stop and do not automatically retry a paid call.

An archive retry keeps `taskId`, `archiveTaskId`, and `runId`. Increase `retryCount` only. That retry rule does not authorize a second paid call.

## v0.4.3 Continuation & Attempt Handoff

When continuing from an existing release (`V1`, `V2`, ...), include these fields in the handoff comment (sourced from the attempt state record):

```md
Project: <projectId>
Task: <taskId>
Attempt: <attemptId>
Change: <changeId>
Branch: attempt/<attemptId>
Base snapshot: <full sha>
Generation: <generation>
Worktree: <absolute worktree path>
Stage: <current stage>
Todo: <unresolved todo items>
Next: <continue|new-attempt|retry|pause|release>
```

Decision table:
- **Continue** the current attempt: reuse the existing worktree and `generation`.
- **New attempt** from a release: `vf attempt start --repo <main> --project <id> --attempt <id> --from <Vn|sha> --task <taskId> --issue <ref> --requirement-file <file>`.
- **Retry** an interrupted save/archive: keep `taskId`, `attemptId`, `branch`, and increase `retryCount` only.
- **Pause / abandon**: `vf attempt pause --project <id> --attempt <id>` or `vf attempt abandon --project <id> --attempt <id>` (keeps branch and worktree for audit).
- **Release**: `vf release create --repo <ws> --project <id> --release auto --request <id> --at <sha> --final-path <rel> --approval-file <approval.json>` after explicit user approval bound to `snapshotSha` and `finalSha256`.

Production rework rules:

## v0.5.3 JSON Index Handoff Template

Use this structured JSON index block for every Multica role handoff (Steps ①–⑦):

```json
{
  "taskId": "<taskId>",
  "attemptId": "<attemptId>",
  "changeId": "<changeId>",
  "generation": 1,
  "handoffSeq": 0,
  "stage": "<plan|confirm|apply|edit|compose|publish|release>",
  "next": "<owner action>",
  "owner": "<engineering|production|creator>",
  "simulation": false
}
```

### Steps ①–⑦
1. **Plan** (`engineering`): `vf remix plan` → produce plan JSON & short code `P<n>`.
2. **Confirm** (`creator` → adapter): verify comment via `integrations/multica/adapter/verify-approval.mjs`, then `vf remix confirm --credential-file`.
3. **Apply** (`engineering`): `vf remix apply --attempt <id> --change <id> --request <id>`.
4. **Produce** (`production`): native OpenMontage rebuild preserving segment offsets; run `vf receipt begin` / `vf receipt end` even at `$0`.
5. **Record Result** (`engineering`): `vf remix result` saves a dedicated snapshot idempotent by `resultId`; create candidate `C<n>`.
6. **Pre-tag Gate** (`creator` → adapter): verify approval credential for `pre_tag` bound to `snapshotSha`.
7. **Release** (`engineering`): `vf release create --release auto --attempt <id> --remix-result <id> --approval-file <file> --credential-file <file> --candidate <C<n>>`.

### Failure Reply Example
```json
{
  "status": "BLOCKED",
  "code": "EXTERNAL_OP_UNKNOWN",
  "taskId": "<taskId>",
  "handoffSeq": 1,
  "next": "reconcile before retry; do not send a second time"
}
```
- Set `OPENMONTAGE_PROJECTS_DIR=<attempt root>` for each task.
- Write `in_progress` checkpoints with empty `artifacts` and `metadata.vf_change_id`; never fake `failed`; stop at `awaiting_human`.

## v0.5.0 Handoff Fields

Include when handing off remix tasks: `projectId`, `planId`, `planDigest`, `attemptId`, `baseSha`, `snapshotSha`, `generation`, `reworkTodo`, `protectedRefs`, `changeRecordPath`, and `next`.

## v0.5.4 Handoff Notes

- Routine handoff → archive → verify → candidate can run deterministically via `vf pipeline prepare --repo <ws> --project <id> --file <handoff.json> --json`; escalate to an agent only on non-zero exit codes (structured JSON `{ ok: false, step, code, exitCode, items, stage?, runId?, completed, next }`).
- `vf remix code-alloc --plan-file <plan.json>` shares `stateDir: homeDir` with `vf pipeline prepare` so codes never collide (`C1 → C2 → C2 → C3`).
- In `direct` mode, `vf remix confirm`, `vf remix checkpoint-verify`, `vf release create`, and `vf pipeline release` verify member comments directly via `MULTICA_CLI_PATH` (`--full`); `issuer` mode remains the default and requires `--credential-file`.
