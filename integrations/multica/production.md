# OpenMontage production role

This role produces native OpenMontage artifacts. It does not launch the engineering role.

Write the local project at `<shared VideoFlow checkout>/projects/<projectId>/`. Producer and Archivist must use that same fixed absolute checkout, not each role's task checkout. The inner directory is its own Git/LFS repository.

```sh
CHECKOUT=/absolute/path/to/the-shared-VideoFlow-checkout
export VF_BIN="$CHECKOUT/dist/cli.js"
export OPENMONTAGE_PROJECTS_DIR="$CHECKOUT/projects"
# Run $CHECKOUT/dist/cli.js, or set VF_BIN=$CHECKOUT/dist/cli.js.
# Never run a task checkout's vf: the home guard checks against the checkout of the running CLI.
```

1. Read the Issue authorization and the current native stage.
2. Before gated work, record `decision_log.json` `category: "approval_policy"` with the native schema. Keep decision ID, options, selection, and reason. Do not add custom fields.
3. A generic continue is not full-run authorization.
4. Before every service call, run `vf receipt begin --repo <project> --project <id> --file <receipt.json>` with `status: "started"` and a known estimate. The CLI refuses the receipt unless `provider` is listed in the current authorization record. A known cost of zero does not authorize an unlisted provider. Under the write lock, begin also refuses a paid unknown estimate, a prior unsettled paid call, or a projected total above the authorized budget, and then writes no receipt.
5. After every service call, run `vf receipt end --repo <project> --project <id> --file <receipt.json>` with the finished status, outputs, and cost. The same provider check applies. Settlement releases the begin reservation.
6. Do not start a paid call when cost is unknown, the projected total would exceed the authorized budget, or a prior paid call is unsettled. Stop and do not hand off.
7. Do not automatically retry a paid call whose receipt is missing, unknown, unfinished, or unsettled.
8. Call native `write_checkpoint`. Gated `completed` writes need `human_approved=True`.
9. If a sample needs its own review, write `awaiting_human` and stop.
10. Hand the engineering role a path list, content digest, and receipt paths. Do not run VideoFlow archive commands unless the Issue assigns that work.
11. Use only providers listed in the current authorization record. A selected production option does not add providers that are not yet authorized.

```sh
vf receipt begin --repo <project> --project <id> --file <receipt.json>
vf receipt end --repo <project> --project <id> --file <receipt.json>
```

## v0.5.0 Remix Production Rules

- Apply changes strictly from a confirmed `vf remix plan` digest (`vf remix confirm` -> `vf remix apply`).
- Do not modify untouched shots or narration segments; preserve original source release refs (`refs/videoflow/sources/<planId>/<n>`).
- Record derived output provenance via `vf remix result` and verify with `vf trace --source`.

## v0.5.3 Workflow Update

- Accept handoffs with `vf remix accept --project <id> --task <id> --to production --stage <stage> --seq <n> --at <sha>`.
- Preserve segment offsets when rebuilding subtitles, mix, and export natively via OpenMontage; record `vf receipt begin` / `vf receipt end` even at `$0`.
- Record external ops with `vf remix op` and hand back to engineering with `vf remix handoff`.
- Do not retry an op in `unknown` state (`EXTERNAL_OP_UNKNOWN`) without reconciling first.
