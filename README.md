# VideoFlow

VideoFlow is a deterministic Git archive, provenance, and query tool for OpenMontage video projects.

It does not launch agents. OpenMontage produces native artifacts. VideoFlow stores each stage as a snapshot, keeps attempt branches, and records a release only after verification.

## Terms

- Snapshot: one saved project state, addressed by full SHA
- Attempt: one line of work on its own branch
- Release: a verified deliverable such as `V1`, pinned to one snapshot

Software numbers such as `v0.4.2` are not release IDs.

## Commands

```sh
vf --help
vf preflight --json
vf contract check --repo <project> --json
vf project init
vf archive
vf trace --repo <project> --at <snapshotSha> --path <rel> --json
vf assets --repo <project> --at <snapshotSha> --json
vf release create
vf restore-check
```

`project init`, `archive`, `trace`, `assets`, `release`, and `restore-check` are reserved for later v0.4.2 phases.

## Requirements

- Node.js 22+
- Git
- Git LFS
- A native OpenMontage checkout in `$OPENMONTAGE_DIR`
- `$OPENMONTAGE_PROJECTS_DIR` for project roots

Validate native artifacts only with `$OPENMONTAGE_DIR/schemas/`. Do not copy schemas into a project.

## Existing projects

v0.4.1 `.vf` project directories and any existing CAS object stores are left untouched. New work uses Git and Git LFS.
