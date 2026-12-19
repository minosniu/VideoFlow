# Receipt begin budget gate

This note records the pre-call cumulative budget check. It uses temporary repositories only. It is not a real `V1` release and it does not call paid services.

## What changed

- `vf receipt begin` takes the project write lock, then adds settled spend, unreleased reservations, and this call's estimate.
- The begin is refused when the projected total exceeds the authorization `budgetUsd`, when a paid estimate is unknown, or when a prior paid call is unsettled.
- A refused begin writes no receipt and creates no new reservation.
- Retrying the same `started` begin reuses the existing reservation and does not bill again.
- `vf receipt end` releases that reservation after settlement.

## Rerun

```sh
export PATH="$PWD/../p0-0/tools/git-lfs-3.8.1:$PATH"
export OPENMONTAGE_DIR="$PWD/../p0-0/OpenMontage"
npm test
```

`test/receipt-budget.test.ts` proves:

- a begin that lands exactly on the cap is allowed
- a begin that would exceed the cap is `BUDGET_EXCEEDED` and writes no receipt
- settled spend is counted, so a later begin cannot reuse the cap
- a paid unknown estimate is `COST_UNKNOWN` and writes no receipt
- a started paid receipt with no known amount is `COST_UNKNOWN` and writes no new receipt
- a prior unsettled paid call is `RECONCILIATION_REQUIRED` and writes no new receipt
- concurrent begins cannot reserve more than the cap
- `--project` must match the authorization `projectId`, including concurrent begins
- retrying the same begin does not reserve twice
- settlement releases the reservation so the remaining budget can be used
