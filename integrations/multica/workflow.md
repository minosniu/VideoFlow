# Workflow

The Multica project stays on the Default workflow. Do not add custom columns.

Handoff order for one Issue:

1. Engineering initializes the project and stores `videoflow/authorizations/<id>.json`.
2. Production runs one native stage.
3. Engineering verifies and archives that stage.
4. Repeat until local export is archived.
5. Engineering creates a release only after authorization, restore-check, and coverage pass.

A local eight-stage rehearsal on a temporary repository is a simulation. It is not Multica scheduling.
