import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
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
import { recordRemixResult } from '../src/remix/result.js';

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

test('v0.5.3 T6: recordRemixResult saves snapshot, is idempotent by resultId, and rejects conflicts', () => {
  const root = makeTmp();
  const repoDir = path.join(root, 'repo');
  const homeDir = path.join(root, 'home');
  fs.mkdirSync(repoDir, { recursive: true });
  fs.mkdirSync(homeDir, { recursive: true });
  try {
    execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir });
    fs.writeFileSync(path.join(repoDir, 'README.md'), 'init\n', 'utf8');
    execFileSync('git', ['add', 'README.md'], { cwd: repoDir });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir });

    const first = recordRemixResult({
      repoDir,
      homeDir,
      projectId: 'proj-t6-res',
      planId: 'rmx-001',
      resultId: 'res-001',
      saveSnapshot: true,
      entries: [{ target: 'scene_1', kind: 'reuse' }],
    });
    assert.equal(first.deduplicated, false);
    assert.match(first.snapshotSha ?? '', /^[0-9a-f]{40}$/);

    const second = recordRemixResult({
      repoDir,
      homeDir,
      projectId: 'proj-t6-res',
      planId: 'rmx-001',
      resultId: 'res-001',
      saveSnapshot: true,
      entries: [{ target: 'scene_1', kind: 'reuse' }],
    });
    assert.equal(second.deduplicated, true);
    assert.equal(second.snapshotSha, first.snapshotSha);

    assert.throws(
      () =>
        recordRemixResult({
          repoDir,
          homeDir,
          projectId: 'proj-t6-res',
          planId: 'rmx-001',
          resultId: 'res-001',
          saveSnapshot: true,
          entries: [{ target: 'scene_1', kind: 'derive' }],
        }),
      (err: unknown) => err instanceof ConflictError,
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
