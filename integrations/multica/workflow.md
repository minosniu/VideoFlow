# Workflow

The Multica project stays on the Default workflow. Do not add custom columns.

Handoff order for one Issue:

1. Engineering initializes the project and stores `videoflow/authorizations/<id>.json`.
2. Production runs one native stage. Each service call records `vf receipt begin` before the call and `vf receipt end` after it. The CLI refuses a provider that is not listed in the current authorization record.
3. Engineering verifies receipts, authorization, and archives that stage. A missing or unfinished receipt cannot hand off. Archive and release recheck receipt providers.
4. Repeat until local export is archived.
5. Engineering creates a release only after authorization, restore-check, and coverage pass.

Do not start a paid call when cost is unknown, the projected total would exceed the authorized budget, or a paid call is unsettled. `vf receipt begin` enforces that check under the write lock and writes no receipt when it refuses. Stop and do not automatically retry.

A local eight-stage rehearsal on a temporary repository is a simulation. It is not Multica scheduling.

## Generic prerequisites

These apply to every real run, independent of which production option was selected:

- Two bound roles: production writes native artifacts; engineering archives and queries
- Runtime `OPENMONTAGE_DIR` for the pinned OpenMontage checkout
- One fixed absolute VideoFlow checkout shared by Producer and Archivist. Do not use each role's own task checkout.
- Runtime `OPENMONTAGE_PROJECTS_DIR` pointing at that shared checkout `projects/` directory, so each project repo is `<checkout>/projects/<projectId>`
- `$VIDEOFLOW_HOME` outside that shared checkout
- Git LFS available to the engineering role
- Receipts around every service call
- Stop on unknown cost, projected over-budget total, or unsettled paid calls
- No automatic retry of those calls
- Creator authorization recorded before gated stages

## Selected option B scope

The creator selected option B for this Issue: one-sentence production, a US$5 media cap, full-run preauthorization, and a local `V1` after checks pass. That selection is the authorization intent. It does not by itself configure providers, create roles, enter keys, or start paid production.

Until providers are named in `videoflow/authorizations/<id>.json` and the generic prerequisites above are present, do not call paid services and do not create `V1`.

## v0.5.0 Workflow

1. Inspect snapshots with `vf snapshots` and `vf diff --at <ref> --parent <N>`.
2. Switch read-only via `vf switch --at <ref>` when browsing historical releases.
3. Run remix planning (`vf remix plan`), obtain creator confirmation (`vf remix confirm`), apply (`vf remix apply`), and record results (`vf remix result`).
4. Verify provenance via `vf trace --source` and inspect in the local UI via `vf serve`.
