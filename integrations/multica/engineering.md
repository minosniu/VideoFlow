# VideoFlow engineering role

This role archives and queries. It does not launch the production role and does not write native checkpoints.

Use the same fixed absolute VideoFlow checkout as the production role. Do not use this role's task checkout. The project repo is `<shared checkout>/projects/<projectId>/`. Keep `$VIDEOFLOW_HOME` outside that checkout.

```sh
CHECKOUT=/absolute/path/to/the-shared-VideoFlow-checkout
export VF_BIN="$CHECKOUT/dist/cli.js"
export OPENMONTAGE_PROJECTS_DIR="$CHECKOUT/projects"
# Run $CHECKOUT/dist/cli.js, or set VF_BIN=$CHECKOUT/dist/cli.js.
# Never run a task checkout's vf: the home guard checks against the checkout of the running CLI.
```

```sh
vf project init --repo <project> --project <id> --json
vf archive --repo <project> --project <id> --stage <stage> --task <id> --archive-task <id> --run <id> --base <sha> --paths <a,b> --json
vf status --repo <project> --project <id> --task <id> --json
vf release create --repo <project> --project <id> --release <id> --request <id> --at <sha> --final-path <rel> --json
vf restore-check --repo <project> --at <sha> --dest <dir> --json
vf trace --repo <project> --at <snapshotSha> --path <rel> --json
vf assets --repo <project> --at <snapshotSha> --coverage --json
```

Verify authorization scope, `approval_policy`, budget, gated checkpoints, and receipts. Recheck every receipt `provider` against the authorization record at archive and again at release. A known cost of zero does not authorize an unlisted provider. Do not sign for the production role.

Refuse a handoff whose generated media has no finished receipt. Production must run `vf receipt begin` before each service call and `vf receipt end` after it. A missing receipt is `RECEIPT_MISSING`. A receipt still `started` after `vf receipt begin` is `RECEIPT_UNFINISHED`. An unlisted provider is `PROVIDER_UNAUTHORIZED`. An unsettled paid call is `RECONCILIATION_REQUIRED`. Do not archive those handoffs.

Release `V1` needs a verified local-release authorization. A CLI flag is not enough. Release also rechecks snapshot and worktree receipts against the authorization provider list.

This project uses the Default Multica workflow. Hand off by assignment or mention.

## v0.5.0 Commands & Remix Flow

- Snapshot graph & derived index: `vf snapshots --repo <dir> [--project <id>] [--json]`, `vf diff --repo <dir> --at <ref> --parent <N> [--json]`, `vf index rebuild|drop --repo <dir> --project <id> [--json]`
- Read-only switch & recovery: `vf switch --repo <dir> --project <id> --at <ref> [--expected-generation <n>] [--json]`, `vf recover --project <id> [--reason <text>]`
- Remix flow: `vf remix plan --repo <dir> --file <intent.json> --json`, `vf remix confirm --repo <dir> --plan-file <plan.json> --issue <ISSUE> --approver <id> --task <taskId> --credential-file <file> --json`, `vf remix apply --repo <dir> --plan-file <plan.json> --attempt <id> --request <reqId> --json`, `vf remix result --repo <dir> --project <id> --file <result.json> --json`
- Provenance trace: `vf trace --repo <dir> --source <query> [--at <ref>] [--json]`
- Local UI & service: `vf serve --repo <dir> [--project <id>] [--port <n>]` (binds `127.0.0.1` only)

## v0.5.3 Workflow Update

- Use `vf remix task-init`, `vf remix status`, `vf remix handoff`, `vf remix accept`, and `vf remix op` for persistent task/handoff tracking.
- Allocate short codes via `vf remix code-alloc --project <id> --issue <ISSUE> --prefix <P|C>`.
- Managed mode (`VF_MANAGED_MODE=1`) requires `--credential-file` (verified via `integrations/multica/adapter/verify-approval.mjs` with consumed state tracked under `$VIDEOFLOW_HOME/consumed-credentials/`), `VF_AUTHORIZED_AUTHORS`, `--candidate` (created via `vf remix candidate-create`), an existing change record with cleared `todo[]`, and an approved native `publish` review.
- Use `vf remix lock-takeover` only after all parent and child writers have stopped.
- Historical evidence import: `vf remix evidence-import --repo <dir> --project <id> --plan <planId> --file <spec.json> [--json]`.
  - Validates inheritance items against `sourceSha:sourcePath`, the source receipt (`outputs[]` entry matching both `path` and digest), and the source stage record before writing anything.
  - Validates reproduction items against the script digest, all declared inputs at `inputSha` (not `HEAD`), and the output at `HEAD`. Note: the command cannot automatically infer a script's inputs from the shell script itself; the spec must explicitly list every input (e.g., 12 inputs for the V5 mix script and 5 inputs for the V5 subtitle-burn script).
  - Requires `runId`, `toolVersions`, `reproducedBy`, and `reproducedAt` on every reproduction item.
  - Acquires the project write lock, rejects a non-empty Git index, validates `planId` and the stage record before writing, commits only the evidence files, and rolls back staged/written files if committing fails.
  - **Never manually create, force-update, or move `V*` release tags** (`git tag -f` / `git tag -fa`). All release tags must go through `vf release create`.
