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
