# Provider authorization

This note records the provider-authorization checks. It uses temporary repositories only. It is not a real `V1` release and it does not call paid services or this Issue's production providers.

## What changed

- `vf receipt begin` and `vf receipt end` read `videoflow/authorizations/<id>.json` and refuse a receipt whose `provider` is missing or not listed in `providers`.
- A known cost of zero does not authorize an unlisted provider.
- Archive rechecks every worktree receipt against the same authorization record.
- Release rechecks receipts in the target snapshot and in the worktree.
- The allowed provider names come from the authorization record. The check does not hardcode a production provider list.

## Rerun

```sh
export PATH="$PWD/../p0-0/tools/git-lfs-3.8.1:$PATH"
export OPENMONTAGE_DIR="$PWD/../p0-0/OpenMontage"
npm test
```

`test/provider-authorization.test.ts` proves:

- an authorized provider can begin, end, archive, and create a test release `V9`
- an unlisted provider is `PROVIDER_UNAUTHORIZED` even when cost is known zero
- a denied begin writes no receipt, leaves the ledger empty, and leaves `HEAD` unchanged
- replacing an authorized receipt with an unlisted provider blocks archive and release
- a denied release writes no tag
