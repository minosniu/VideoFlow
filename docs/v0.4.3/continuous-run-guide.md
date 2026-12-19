# VideoFlow v0.4.3 Continuous Run Guide

This guide covers running V2 -> V3 -> V4 continuously on a single project repository without mutating prior releases.

## Prerequisites

- Shared checkout built (`dist/cli.js`), `OPENMONTAGE_DIR` set, `git-lfs` on `PATH`.
- `VIDEOFLOW_HOME` located outside the VideoFlow checkout.
- Explicit user authorization (budget + providers) for each change.

## Workflow

1. **Start attempt from previous release**:
   `vf attempt start --repo <main> --project <id> --attempt <attId> --from V1 --task <taskId> --issue <ref> --requirement-file <req.md> --json`
2. **Analyze impact**:
   `vf impact --repo <ws> --project <id> --at V1 --request <impact-req.json> --json`
3. **Begin change**:
   `vf change begin --repo <ws> --project <id> --attempt <attId> --change <chgId> --task <taskId> --plan-file <plan.json> --json`
4. **Check rework next stage** (never trust native `get_next_stage()` alone):
   `vf rework next --repo <ws> --change <chgId> --json`
5. **Archive each reworked stage** (enforces `REWORK_ORDER`, `STALE_CHECKPOINT`, `STALE_REFERENCE`, `PARTIAL_PROGRESS_FOREIGN`).
6. **Release after user approval**:
   `vf release create --repo <ws> --project <id> --release auto --request <reqId> --at <sha> --final-path <rel> --approval-file <approval.json> --json`
7. **Verify chain and restore (read-only)**:
   `vf releases --repo <main> --project <id> --json`
   `vf diff --repo <main> --project <id> --from V1 --to V2 --json`
   `vf trace --repo <main> --project <id> --scene <logicalId> --history --json`
   `vf restore --repo <main> --project <id> --at V1 --dest <empty-dir> --json`
   `scripts/acceptance/v043-verify.sh <main> <out-dir>`
