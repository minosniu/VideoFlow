# VideoFlow v0.5.3 Multica Runbook

## T9 Pre-check: Credential Isolation Boundary (Option A)

Before starting live T9 execution in managed mode (`VF_MANAGED_MODE=1`):

1. **Protected credential directory (`VF_CREDENTIAL_DIR`)**: must live outside both the engineering and production role sandboxes. Neither role may write to, move, or override `VF_CREDENTIAL_DIR`.
2. **Authorized authors list (`VF_AUTHORIZED_AUTHORS`)**: must be injected from protected runtime configuration that neither role can modify or override.
3. **Separate issuer agent**: only the issuer agent runs `integrations/multica/adapter/verify-approval.mjs` to write short-lived credentials into `VF_CREDENTIAL_DIR`.
4. **Consumed ledger**: consumed credentials are recorded in `$VIDEOFLOW_HOME/consumed-credentials/`, never written back into the read-only credential directory.

## v0.5.4 Quick Reference

- Default `approval.mode` is `"issuer"` (credential file required in `VF_CREDENTIAL_DIR`). Opt into single-machine `"direct"` mode via `$VIDEOFLOW_HOME/config.json` (`{ "approval": { "mode": "direct" } }`); `VF_APPROVAL_MODE` may only tighten to `"issuer"`.
- Pipeline commands:
  - `vf pipeline prepare --repo <ws> --project <id> --file <handoff.json> --json`
  - `vf pipeline release --repo <ws> --project <id> --candidate <C#> [--approval-comment <id>] --json`
- Fault recovery: retry the exact same `prepare` or `release` command; `pre_tag` is finalized on retry and `consumedAt` is never mutated after consumption.
- Test/demo verification: `export OPENMONTAGE_DIR=/Users/labuser/VideoFlowProjects/OpenMontage && ./scripts/acceptance/v054-verify.sh` and `./scripts/acceptance/v054-demo.sh` (demo stubs only `MULTICA_CLI_PATH` for the member approval comment).
