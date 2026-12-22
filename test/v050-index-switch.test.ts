import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { BlockedError } from '../src/errors.js';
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
