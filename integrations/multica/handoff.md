# Handoff template

Use this comment shape. The Default workflow has no custom columns.

```md
Stage: <research|proposal|script|scene_plan|assets|edit|compose|publish>
Project: <projectId>
Attempt: first-cut
Change: initial-production
Base snapshot: <full sha>
Paths: <comma-separated relative paths>
Native status: <completed|awaiting_human>
Authorization: <authorizationId>
Simulation: <yes if this is a local dry run; no if Multica actually scheduled the role>
Next: <archive|produce|await decision|release>
```

Retry keeps `taskId`, `archiveTaskId`, and `runId`. Increase `retryCount` only.
