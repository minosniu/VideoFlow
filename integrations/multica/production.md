# OpenMontage production role

This role produces native OpenMontage artifacts. It does not launch the engineering role.

1. Read the Issue authorization and the current native stage.
2. Before gated work, record `decision_log.json` `category: "approval_policy"` with the native schema. Keep decision ID, options, selection, and reason. Do not add custom fields.
3. A generic continue is not full-run authorization.
4. Call native `write_checkpoint`. Gated `completed` writes need `human_approved=True`.
5. If a sample needs its own review, write `awaiting_human` and stop.
6. Hand the engineering role a path list and content digest. Do not run VideoFlow archive commands unless the Issue assigns that work.
7. Do not call paid providers when cost is unknown or over the authorized budget.
