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
vf project init --repo <project> --project <id> --json
vf receipt begin|end --repo <project> --project <id> --file <receipt.json>
vf archive --repo <project> --project <id> --stage <stage> --task <id> --archive-task <id> --run <id> --base <sha> --paths <a,b> --json
vf status --repo <project> --project <id> --task <id> --json
vf release create --repo <project> --project <id> --release <id> --request <id> --at <sha> --final-path <rel>
vf release verify --repo <project> --release <id>
vf restore-check --repo <project> --at <sha> --dest <dir> --json
vf trace --repo <project> --at <snapshotSha> --path <rel> --json
vf assets --repo <project> --at <snapshotSha> [--stage <stage>] [--relation produced|imported|used|derived] [--coverage] --json
```

Release `V1` stays reserved unless `--allow-v1` is set. The flag does not replace authorization, native decision, restore-check, or coverage checks. Receipt `provider` values must be listed in the current authorization record; a known cost of zero does not authorize an unlisted provider. `vf receipt begin` also refuses a paid unknown estimate, a prior unsettled paid call, or a projected total above the authorized budget.

Read-only release acceptance: `scripts/acceptance/v042-verify.sh <repo> <releaseId> <empty-dir>` and `scripts/acceptance/v5-readonly.sh <repo> <releaseId> <empty-new-root>`. See `docs/v0.4.2/p0-5.md`.

## CI

`npm test` needs Git LFS on `PATH`, `$OPENMONTAGE_DIR` pointing at the pinned OpenMontage checkout, and `ffmpeg`/`ffprobe` for the acceptance fixture. Without those, LFS tests fail, the native schema test skips, and the acceptance test fails.

## Requirements

- Node.js 22+
- Git
- Git LFS
- A native OpenMontage checkout in `$OPENMONTAGE_DIR`
- `$OPENMONTAGE_PROJECTS_DIR` for project roots

## Local project layout

Local production projects live in this VideoFlow checkout at `projects/<projectId>/`. The outer root `.gitignore` contains `/projects/`, so ordinary outer staging does not upload those projects. Each inner project keeps its own Git and Git LFS repository. `$VIDEOFLOW_HOME` stays outside the checkout and holds the ledger, locks, and reservations.

Producer and Archivist must share one fixed absolute VideoFlow checkout. They must not each use their own task checkout. Set `$OPENMONTAGE_PROJECTS_DIR` to `<checkout>/projects` and pass `--repo <checkout>/projects/<projectId>`. Do not resolve those paths from the task workdir. `vf` refuses a `$VIDEOFLOW_HOME` inside that checkout before writing a ledger. See `docs/v0.4.2/checkout-projects.md`.

Validate native artifacts only with `$OPENMONTAGE_DIR/schemas/`. Do not copy schemas into a project.

## Existing projects

v0.4.1 `.vf` project directories and any existing CAS object stores are left untouched. New work uses Git and Git LFS.
