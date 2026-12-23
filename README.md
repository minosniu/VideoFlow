# VideoFlow

VideoFlow is a deterministic Git snapshot, provenance, and query tool for OpenMontage video projects. It does not launch agents.

## Terms

- **Snapshot**: one saved Git commit, addressed by full SHA, branch, or tag.
- **Pick**: a verified selection from any snapshot (`videoflow/picks/<opId>.json`).
- **Release**: a verified deliverable such as `V1`, pinned to one snapshot via an annotated tag.

## v0.5.7 Commands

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
- Read-only browsing (`vf show`, `vf show --asset`, `vf show graph`) never modifies the worktree.
- Validate against native `$OPENMONTAGE_DIR/schemas/` only (never create a local `schemas/` directory).
- Optional Python prerequisite: `jsonschema` must be installed in `python3` for `applyPickRemix` to report `schemaStatus: "verified"` (otherwise it reports `"unverified"`).
- See [docs/v0.5.7-migration.md](docs/v0.5.7-migration.md) for the v0.5.7 summary and retired commands.

## Development & Tests

```sh
export OPENMONTAGE_DIR=/path/to/OpenMontage
npm run typecheck && rm -rf dist-test && npm test
```
