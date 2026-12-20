# Handoff template

Use this comment shape. The Default workflow has no custom columns.

```md
Stage: <research|proposal|script|scene_plan|assets|edit|compose|publish>
Project: <projectId>
Attempt: first-cut
Change: initial-production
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
- Set `OPENMONTAGE_PROJECTS_DIR=<attempt root>` for each task.
- Write `in_progress` checkpoints with empty `artifacts` and `metadata.vf_change_id`; never fake `failed`; stop at `awaiting_human`.

## v0.5.0 Handoff Fields

Include when handing off remix tasks: `projectId`, `planId`, `planDigest`, `attemptId`, `baseSha`, `snapshotSha`, `generation`, `reworkTodo`, `protectedRefs`, `changeRecordPath`, and `next`.
