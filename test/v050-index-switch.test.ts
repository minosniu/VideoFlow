import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { BlockedError } from '../src/errors.js';
import { listSnapshots } from '../src/git/snapshots.js';
import {
  dropDerivedIndex,
  getDerivedIndexCounts,
  loadDerivedSnapshots,
  rebuildDerivedIndex,
} from '../src/index/store.js';
import {
  assertWritableActiveWorkspace,
  readActiveWorkspace,
  readUnfinishedOps,
  switchWorkspace,
} from '../src/workspaces/switch.js';
import { acquireWriteLock, releaseWriteLock, writeGeneration } from '../src/state/index.js';
import { opLogPath } from '../src/state/paths.js';
import { createRemixIdealChainFixture } from './helpers/remix-ideal-chain.js';

function git(repoDir: string, args: string[]): string {
  return execFileSync('git', ['-C', repoDir, ...args], { encoding: 'utf8' }).trim();
}

test('T3: derived index rebuild/drop produces identical snapshot graph and tracks merge parents', () => {
  const fixture = createRemixIdealChainFixture();
  // Create a branch + merge commit to verify multi-parent edges
  git(fixture.repoDir, ['checkout', '-b', 'side', fixture.releases.V1]);
  fs.writeFileSync(path.join(fixture.repoDir, 'side.txt'), 'side\n', 'utf8');
  git(fixture.repoDir, ['add', 'side.txt']);
  git(fixture.repoDir, ['commit', '-m', 'side commit']);
  git(fixture.repoDir, ['checkout', 'main']);
  git(fixture.repoDir, ['merge', '--no-ff', 'side', '-m', 'merge side']);

  const liveBefore = listSnapshots(fixture.repoDir);
  const info = rebuildDerivedIndex({
    homeDir: fixture.homeDir,
    repoDir: fixture.repoDir,
    projectId: fixture.projectId,
  });
  assert.equal(info.snapshotCount, liveBefore.snapshots.length);
  assert.equal(info.edgeCount, liveBefore.edges.length);

  if (info.backend === 'sqlite') {
    const counts = getDerivedIndexCounts(fixture.homeDir, fixture.projectId);
    assert.ok(counts, 'expected sqlite index counts');
    assert.ok(counts.nodes > 0, 'expected nodes table populated');
    assert.ok(counts.relations > 0, 'expected relations table populated');
    assert.ok(counts.evidence > 0, 'expected evidence table populated');
  }

  const indexed = loadDerivedSnapshots({
    homeDir: fixture.homeDir,
    repoDir: fixture.repoDir,
    projectId: fixture.projectId,
  });
  assert.equal(indexed.snapshots.length, liveBefore.snapshots.length);
  const mergeSnap = indexed.snapshots.find((s) => s.parents.length === 2);
  assert.ok(mergeSnap, 'expected merge snapshot with 2 parents');

  const dropped = dropDerivedIndex(fixture.homeDir, fixture.projectId);
  assert.equal(dropped.removed.length >= 1, true);

  const afterDrop = loadDerivedSnapshots({
    homeDir: fixture.homeDir,
    repoDir: fixture.repoDir,
    projectId: fixture.projectId,
  });
  assert.equal(afterDrop.snapshots.length, liveBefore.snapshots.length);
  assert.equal(afterDrop.edges.length, liveBefore.edges.length);
});

test('T4: switchWorkspace creates readonly worktree, guards writes, and preserves active record on failure', () => {
  const fixture = createRemixIdealChainFixture();
  const active = switchWorkspace({
    homeDir: fixture.homeDir,
    repoDir: fixture.repoDir,
    projectId: fixture.projectId,
    at: 'V2',
  });
  assert.equal(active.mode, 'readonly');
  assert.equal(active.snapshotSha, fixture.releases.V2);
  assert.equal(fs.existsSync(active.worktreeDir), true);

  assert.throws(
    () => assertWritableActiveWorkspace(fixture.homeDir, fixture.projectId),
    (err: unknown) => err instanceof BlockedError && err.message.includes('WORKSPACE_READONLY'),
  );

  // Invalid ref must fail and leave active workspace record unchanged
  assert.throws(
    () =>
      switchWorkspace({
        homeDir: fixture.homeDir,
        repoDir: fixture.repoDir,
        projectId: fixture.projectId,
        at: 'DOES_NOT_EXIST',
      }),
    (err: unknown) => err instanceof BlockedError && err.message.includes('REF_NOT_FOUND'),
  );

  const afterFail = readActiveWorkspace(fixture.homeDir, fixture.projectId);
  assert.equal(afterFail?.snapshotSha, fixture.releases.V2);
  assert.equal(afterFail?.ref, 'V2');

  // Switching to V4 succeeds cleanly
  const activeV4 = switchWorkspace({
    homeDir: fixture.homeDir,
    repoDir: fixture.repoDir,
    projectId: fixture.projectId,
    at: 'V4',
  });
  assert.equal(activeV4.snapshotSha, fixture.releases.V4);
  assert.equal(activeV4.mode, 'readonly');
});

test('T4 guards: dirty main repo, concurrent lock, generation mismatch, and op-log crash recovery', () => {
  const fixture = createRemixIdealChainFixture();

  // 1. Dirty main repo with no previous active record
  fs.writeFileSync(path.join(fixture.repoDir, 'dirty.txt'), 'uncommitted\n', 'utf8');
  assert.throws(
    () =>
      switchWorkspace({
        homeDir: fixture.homeDir,
        repoDir: fixture.repoDir,
        projectId: fixture.projectId,
        at: 'V2',
      }),
    (err: unknown) => err instanceof BlockedError && err.message.includes('WORKTREE_DIRTY'),
  );
  fs.unlinkSync(path.join(fixture.repoDir, 'dirty.txt'));

  // 2. Concurrent write lock blocks switch
  const lock = acquireWriteLock(fixture.homeDir, fixture.projectId, 'other-owner');
  try {
    assert.throws(
      () =>
        switchWorkspace({
          homeDir: fixture.homeDir,
          repoDir: fixture.repoDir,
          projectId: fixture.projectId,
          at: 'V2',
        }),
      (err: unknown) => /LOCKED/.test(err instanceof Error ? err.message : String(err)),
    );
  } finally {
    releaseWriteLock(fixture.homeDir, fixture.projectId, lock.token);
  }

  // 3. Generation mismatch blocks switch
  writeGeneration(fixture.homeDir, fixture.projectId, 5);
  assert.throws(
    () =>
      switchWorkspace({
        homeDir: fixture.homeDir,
        repoDir: fixture.repoDir,
        projectId: fixture.projectId,
        at: 'V2',
        expectedGeneration: 4,
      }),
    (err: unknown) => err instanceof BlockedError && err.message.includes('GENERATION_MISMATCH'),
  );

  // 4. Op-log crash mid-op detection
  const logFile = opLogPath(fixture.homeDir, fixture.projectId);
  fs.mkdirSync(path.dirname(logFile), { recursive: true });
  fs.appendFileSync(
    logFile,
    `${JSON.stringify({ op: 'switch', phase: 'started', ref: 'V3', snapshotSha: fixture.releases.V3, timestamp: new Date().toISOString() })}\n`,
    'utf8',
  );
  const unfinished = readUnfinishedOps(fixture.homeDir, fixture.projectId);
  assert.equal(unfinished.length, 1);
  assert.equal(unfinished[0]!.ref, 'V3');

  // Unfinished op blocks subsequent switch
  assert.throws(
    () =>
      switchWorkspace({
        homeDir: fixture.homeDir,
        repoDir: fixture.repoDir,
        projectId: fixture.projectId,
        at: 'V2',
      }),
    (err: unknown) => err instanceof BlockedError && err.message.includes('OP_INTERRUPTED'),
  );

  // Malformed line in op-log is skipped without crashing
  fs.appendFileSync(logFile, '{malformed-json\n', 'utf8');
  assert.equal(readUnfinishedOps(fixture.homeDir, fixture.projectId).length, 1);
});

test('T3 staleness: loadDerivedSnapshots falls back to live graph when refs advance', () => {
  const fixture = createRemixIdealChainFixture();
  const info = rebuildDerivedIndex({
    homeDir: fixture.homeDir,
    repoDir: fixture.repoDir,
    projectId: fixture.projectId,
  });
  assert.equal(info.snapshotCount, 4);

  // Advance refs with a new commit
  fs.writeFileSync(path.join(fixture.repoDir, 'extra.txt'), 'new\n', 'utf8');
  git(fixture.repoDir, ['add', 'extra.txt']);
  git(fixture.repoDir, ['commit', '-m', 'advance head']);

  const after = loadDerivedSnapshots({
    homeDir: fixture.homeDir,
    repoDir: fixture.repoDir,
    projectId: fixture.projectId,
  });
  assert.equal(after.snapshots.length, 5);
});
