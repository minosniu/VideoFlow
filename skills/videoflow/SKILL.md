# VideoFlow engineering skill

VideoFlow stores OpenMontage results as Git snapshots. It does not launch agents.

Use snapshot, pick, and release. `V1` is a release ID. `v0.5.7` is a software number. `OM-Revision` is the OpenMontage source SHA.

## Commands

```sh
vf --help
vf preflight --json
vf project init --repo <project> --project <id> --json
vf receipt begin|end --repo <project> --project <id> --file <receipt.json>
vf save --repo <project> --paths <a,b> [--message <msg>] [--project <id>] [--budget-cap-millionths <n>] [--json]
vf show [ref] [--ref <ref>] [--repo <project>] [--json]
vf show --asset <path> [--repo <project>] [--json]
vf show graph [--repo <project>] [--json]
vf publish <tag> --repo <project> --project-id <id> --at <sha> --final-path <rel> --final-digest <sha256> --approval-ref <ref> --authorizer <who> [--json]
vf clone <url> <dir> [--json]
vf serve --repo <project> [--port <n>]
```

## Rules

- **§3.1 Save Rule:** Save every independent result before it can be overwritten; if the save fails, stop before overwriting.
- Read native checkpoints and `decision_log.json`. Do not write them.
- A generic continue is not full-run authorization. Require explicit authorization bound to project, full SHA, and final digest.
- Query historical snapshots with `vf show` without switching the worktree.
- Never fabricate local `schemas/`; validate against native `$OPENMONTAGE_DIR/schemas/` only.
- Keep delivery files inside the project. Do not upload media unless a later authorization says so.
