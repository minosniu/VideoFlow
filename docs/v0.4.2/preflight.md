# v0.4.2 native preflight

P0-0 native round-trip ran on 2026-12-19 against an independent OpenMontage checkout. Paid providers were not called. System packages, global Git config, and the existing `~/code/OpenMontage` checkout were left unchanged.

Redacted machine evidence: [preflight-evidence.json](preflight-evidence.json). Re-run with `scripts/preflight/om-roundtrip.sh` after setting the isolated paths below.

## Setup before rerun

The round-trip script does not clone OpenMontage or download Git LFS. Those artifacts must already exist beside the VideoFlow checkout:

| Path | Requirement |
|---|---|
| `../p0-0/OpenMontage` | Independent checkout whose `HEAD` is exactly `f8caaff1a75e4ebd231748890d311dd7bed89e41` |
| `../p0-0/.venv` | Isolated CPython with `jsonschema`; expose it as `$OPENMONTAGE_DIR/.venv` |
| `../p0-0/tools/git-lfs-3.8.1/git-lfs` | Official v3.8.1 darwin-arm64 binary |

`scripts/preflight/om-roundtrip.sh` now refuses to run unless:

1. `git -C "$OPENMONTAGE_DIR" rev-parse HEAD` equals the full pin `f8caaff1a75e4ebd231748890d311dd7bed89e41`
2. The isolated `git-lfs` binary SHA-256 equals `74af139fc6f9b039e50e5b860597881e19a2901c126a2ba301173cf784459269`

Keep `~/code/OpenMontage` untouched. Do not install Git LFS system-wide or write global `filter.lfs` config.

## Result

Native `research` → `proposal` advanced on `animated-explainer` v2.0 when the production writer recorded `human_approved=True` after an `approval_policy` decision. The native writer still rejects a gated `completed` write without that flag. A generic continue does not complete the gate.

This is a native API verification, not a Multica two-role unattended run and not a real V1.

`OPENMONTAGE_DIR` pointed at the pinned checkout, with the isolated venv visible as `$OPENMONTAGE_DIR/.venv`: `npm test` gave 19 pass, 0 fail, 0 skipped.

## Pin and isolation

| Item | Value |
|---|---|
| OpenMontage | `f8caaff1a75e4ebd231748890d311dd7bed89e41` |
| Pipeline manifest | `pipeline_defs/animated-explainer.yaml` sha256 `b836a0c0b9a7f1300b591fbbd2f6db7e7cd66c1135ee04fb047f11c5b2245d89` |
| `lib/checkpoint.py` | sha256 `982d7da8d2e7245cff5067762996be598ac341a76ddae8fa7e972d5fbf7f151f` |
| `decision_log` schema | sha256 `3566631bbbd78a2d6bf57169b1a3c07b84763ea0c9ff7cd19f4750f73c64d426` |
| Existing checkout | `~/code/OpenMontage` remains `08e2151fa02de28a5d6a312b3d575692bf147ad7` |
| Process env | `OPENMONTAGE_DIR` and `OPENMONTAGE_PROJECTS_DIR` set only for the preflight process |
| Python | isolated CPython 3.12.13 venv; `jsonschema` 4.26.0; `PyYAML` 6.0.5 |
| System `python3` | still cannot import `jsonschema` |

## Git LFS

Official `git-lfs/git-lfs` release `v3.8.1` darwin-arm64 zip:

- SHA-256 `0ba10e897e0496412cd86eacaed4ed554c97ddc29bc5c709d28faa5eaaa2222c`
- Matches the published `sha256sums.asc` entry
- Binary version: `git-lfs/3.8.1 (GitHub; darwin arm64; go 1.27.3; git a662a6db)`
- Binary sha256 `74af139fc6f9b039e50e5b860597881e19a2901c126a2ba301173cf784459269`

The binary was placed on `PATH` only for the preflight process. `git lfs install --local` ran only inside the scratch project. Global Git still has no `filter.lfs.clean`. The exported `output.mp4` staged as an LFS pointer.

## Native round-trip

Scratch projects lived under the isolated `OPENMONTAGE_PROJECTS_DIR`. Native calls used the projects root as `pipeline_dir`, the video directory name as `project_id`, and `pipeline_type='animated-explainer'`. Artifacts were validated against `$OPENMONTAGE_DIR/schemas/`. No local `schemas/` copy was created.

| Check | Result |
|---|---|
| `init_project` | wrote `project.json` and the canonical layout |
| research `write_checkpoint(completed)` | accepted a schema-valid `research_brief` |
| proposal without research | `PREREQUISITE VIOLATION` |
| proposal `awaiting_human` with `approval_policy` | accepted; `decision_log.json` kept category `approval_policy` |
| proposal `completed` without `human_approved=True` | `GATE VIOLATION`, including after `approval_policy` was recorded |
| generic continue (`selected: continue_only`) | gate held; resume stayed on `proposal` |
| proposal `completed` with `human_approved=True` | accepted; `history/` kept the superseded `awaiting_human` checkpoint |
| resume | `get_next_stage` returned `script` |
| `export_bundle` with in-repo `export_dir=exports/<run-id>/` | `publish_log` status `exported`; video, metadata, and description written |
| local dummy render | 1 s ffmpeg `lavfi` clip, sha256 `a92e913ede326683e557d27b572c5607b864ffeb77328a6ae685851293ebc3c5` |

## Pre-authorization findings

1. At `f8caaff`, native schema accepts `decision_log.category = "approval_policy"`.
2. `lib/checkpoint.py` GI-4 still requires `human_approved=True` before a gated stage can be `completed`. Recording `approval_policy` does not bypass that check.
3. Native protocol (`skills/meta/checkpoint-protocol.md`) treats a recorded full-run pre-authorization as the condition for not stopping at every gate. A generic continue is not that record.
4. The writer accepts `human_approved=True` even when no `approval_policy` entry exists. VideoFlow must verify the decision record; the native writer does not bind the two.
5. Native `export_bundle` writes to any `export_dir`. VideoFlow must reject paths outside the project.

The one-sentence unattended path is therefore available only if the production role, after recording `approval_policy`, writes each covered gated stage as `completed` with `human_approved=True`. If that agent step is refused, stop. Do not count a later per-gate manual approval as the one-sentence path.

## C6 Multica columns

Project `3211be56-31e2-4bef-94be-bd7dd1b9288c` uses the Default workflow. Status keys are `backlog`, `todo`, `in_progress`, `in_review`, `blocked`, `done`, `cancelled`. Custom columns 建库 → 制作 → 归档 → 待决定 → 交付 are not available. Fallback remains assignment or mention, with a stage-tagged comment.

## Not verified here

- Multica two-role dispatch and Issue handoff
- Paid provider receipts, cache reuse, or cost reconciliation
- Eight-stage production, real media, or release `V1`
- Fresh-root restore

P0-4 should not start on the assumption that Multica custom columns exist. Later archive work still has to enforce the in-repo export boundary that native `export_bundle` does not.
