import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { BlockedError } from '../src/errors.js';
import { listSnapshots } from '../src/git/snapshots.js';
import {
  dropDerivedIndex,
  loadDerivedSnapshots,
  rebuildDerivedIndex,
} from '../src/index/store.js';
import {
  assertWritableActiveWorkspace,
  readActiveWorkspace,
  switchWorkspace,
} from '../src/workspaces/switch.js';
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
