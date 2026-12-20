import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { BlockedError, ConflictError } from '../src/errors.js';
import {
  createCandidateRecord,
  invalidateCandidate,
  readCandidateRecord,
} from '../src/remix/candidate.js';

function makeTmp(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'vf-v053-t6-'));
}

test('v0.5.3 T6: candidate record creation, idempotency, conflict, and invalidation', () => {
  const repoDir = makeTmp();
  try {
    const base = {
      repoDir,
      candidateId: 'C1',
      attemptId: 'att-001',
      planDigest: 'p'.repeat(64),
      resultId: 'res-001',
      snapshotSha: 'a'.repeat(40),
      finalPath: 'exports/final.mp4',
      finalSha256: 'f'.repeat(64),
      changeId: 'chg-001',
    };
    const first = createCandidateRecord(base);
    assert.equal(first.deduplicated, false);
    assert.equal(readCandidateRecord(repoDir, 'C1')?.resultId, 'res-001');

    // Same metadata deduplicates
    const dup = createCandidateRecord(base);
    assert.equal(dup.deduplicated, true);

    // Different metadata conflicts
    assert.throws(
      () => createCandidateRecord({ ...base, resultId: 'res-002' }),
      (err: unknown) => err instanceof ConflictError,
    );

    // Non-40-char snapshotSha blocked
    assert.throws(
      () => createCandidateRecord({ ...base, candidateId: 'C2', snapshotSha: 'short' }),
      (err: unknown) => err instanceof BlockedError && err.reasonCode === 'INVALID_SNAPSHOT_SHA',
    );

    // Invalidation marks candidate invalidated
    const inv = invalidateCandidate({ repoDir, candidateId: 'C1', reason: 'creator requested rework' });
    assert.equal(inv.invalidated?.reason, 'creator requested rework');
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});
