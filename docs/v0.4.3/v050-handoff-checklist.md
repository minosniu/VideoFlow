# v0.5.0 Handoff Evidence Checklist

Evidence collected from v0.4.3 before starting v0.5.0 (no v0.5.0 implementation included in v0.4.3):

- [ ] Release tags are strictly `V1`, `V2`, `V3`, `V4` (no test tags in the real project repo).
- [ ] Each release `Vn` has `startSha == V(n-1).snapshotSha` and passes `git merge-base --is-ancestor`.
- [ ] Logical scene IDs remain stable across `V1..V4` (verified via `vf trace --scene <id> --history --json`).
- [ ] Raw source digests recorded for A1/B*/C*/N*/M* with producing receipts proving no duplicate paid generation.
- [ ] Un-trimmed raw sources preserved (N1 untrimmed, C3 extendable still, M4 >= 31.5 s).
- [ ] Restore drill (`V4 -> V1 -> V3 -> V2 -> V4`) completed with identical `git for-each-ref` before and after.
- [ ] No `videoflow/remixes/**` or `selected_from` fields written by v0.4.3.
