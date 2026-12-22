/**
 * Version core (v0.5.7 §2.1).
 * Handles Git repositories, commits, branches, tags, LFS/CAS pointers,
 * snapshots, locks, and budget gates. No dependency on OpenMontage.
 */
export * from '../git/index.js';
export * from '../git/snapshots.js';
export { acquireWriteLock, releaseWriteLock } from '../state/lock.js';
export {
  isLocalProvider,
  estimateMillionths,
  spentMillionths,
  reservedMillionths,
  assertBeginBudget,
  reserveBeginBudget,
  settleBeginBudget,
} from '../archive/budget-gate.js';
