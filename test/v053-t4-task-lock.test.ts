import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { BlockedError, LockedError } from '../src/errors.js';
import {
  acquireWriteLock,
  readWriteLock,
  registerLockWriter,
  releaseWriteLock,
  takeoverWriteLock,
  unregisterLockWriter,
  writeLockForTest,
} from '../src/state/lock.js';
import {
  createOrGetRemixTask,
  getRemixTaskStatus,
  handoffRemixTask,
  recordExternalOp,
} from '../src/state/remix-task.js';

function makeHome(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'vf-v053-t4-'));
}

test('v0.5.3 T4: lock refuses takeover while child writer PID is alive', () => {
  const homeDir = makeHome();
  try {
    const projectId = 'proj-t4-lock';
    const deadPid = 999999;
    writeLockForTest(homeDir, projectId, {
      pid: deadPid,
      token: 'tok-parent',
      owner: 'parent',
      executionEpoch: 1,
      writers: [{ pid: process.pid, token: 'tok-child', outputScope: 'render/', registeredAt: new Date().toISOString() }],
      createdAt: new Date().toISOString(),
    });
    assert.throws(
      () => acquireWriteLock(homeDir, projectId, 'new-owner'),
      (err: unknown) => err instanceof LockedError,
    );
    assert.throws(
      () => takeoverWriteLock(homeDir, projectId, 'tok-parent', 'new-owner'),
      (err: unknown) => err instanceof LockedError,
    );
  } finally {
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test('v0.5.3 T4: takeoverWriteLock CAS lets only one taker win and bumps executionEpoch', () => {
  const homeDir = makeHome();
  try {
    const projectId = 'proj-t4-cas';
    const deadPid = 999999;
    writeLockForTest(homeDir, projectId, {
      pid: deadPid,
      token: 'tok-old',
      owner: 'old-owner',
      executionEpoch: 2,
      writers: [],
      createdAt: new Date().toISOString(),
    });
    const won = takeoverWriteLock(homeDir, projectId, 'tok-old', 'winner');
    assert.equal(won.executionEpoch, 3);
    assert.notEqual(won.token, 'tok-old');

    assert.throws(
      () => takeoverWriteLock(homeDir, projectId, 'tok-old', 'loser'),
      (err: unknown) => err instanceof LockedError,
    );

    const reg = registerLockWriter(homeDir, projectId, won.token, {
      pid: process.pid,
      token: 'child-1',
      outputScope: 'out/',
    });
    assert.equal(reg.writers?.length, 1);
    const unreg = unregisterLockWriter(homeDir, projectId, won.token, 'child-1');
    assert.equal(unreg?.writers?.length, 0);
    assert.equal(readWriteLock(homeDir, projectId)?.executionEpoch, 3);
    releaseWriteLock(homeDir, projectId, won.token);
  } finally {
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test('v0.5.3 T4: concurrent two-taker race lets exactly one win', async () => {
  const homeDir = makeHome();
  try {
    const projectId = 'proj-t4-race';
    writeLockForTest(homeDir, projectId, {
      pid: 999999,
      token: 'tok-race',
      owner: 'dead',
      executionEpoch: 1,
      writers: [],
      createdAt: new Date().toISOString(),
    });
    const results = await Promise.allSettled([
      Promise.resolve().then(() => takeoverWriteLock(homeDir, projectId, 'tok-race', 'taker-a')),
      Promise.resolve().then(() => takeoverWriteLock(homeDir, projectId, 'tok-race', 'taker-b')),
    ]);
    const wins = results.filter((r) => r.status === 'fulfilled');
    const losses = results.filter((r) => r.status === 'rejected');
    assert.equal(wins.length, 1);
    assert.equal(losses.length, 1);
    if (wins[0]?.status === 'fulfilled') {
      assert.equal(wins[0].value.executionEpoch, 2);
      releaseWriteLock(homeDir, projectId, wins[0].value.token);
    }
  } finally {
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test('v0.5.3 T4: remix task status, handoff seq/epoch guards, and unknown external op block', () => {
  const homeDir = makeHome();
  try {
    const projectId = 'proj-t4-task';
    const task = createOrGetRemixTask({
      homeDir,
      projectId,
      issueRef: 'ISSUE-116',
      requestCommentId: 'cmt-1',
      taskId: 'task-1',
      owner: 'engineering',
      step: 'plan',
      generation: 1,
      headSha: 'a'.repeat(40),
    });
    assert.equal(task.handoffSeq, 0);

    const status = getRemixTaskStatus({ homeDir, projectId, issueRef: 'ISSUE-116', taskId: 'task-1' });
    assert.equal(status.owner, 'engineering');
    assert.equal(status.waitCondition, 'awaiting:engineering');

    const h1 = handoffRemixTask({
      homeDir,
      projectId,
      taskId: 'task-1',
      expectedSeq: 0,
      expectedOwner: 'engineering',
      nextOwner: 'production',
      nextStep: 'compose',
      generation: 1,
      headSha: 'b'.repeat(40),
    });
    assert.equal(h1.task.handoffSeq, 1);
    assert.equal(h1.deduplicated, false);

    // Duplicate stale handoff returns known state
    const dup = handoffRemixTask({
      homeDir,
      projectId,
      taskId: 'task-1',
      expectedSeq: 0,
      expectedOwner: 'engineering',
      nextOwner: 'production',
      nextStep: 'compose',
      generation: 1,
      headSha: 'b'.repeat(40),
    });
    assert.equal(dup.deduplicated, true);
    assert.equal(dup.task.handoffSeq, 1);

    // Stale epoch callback rejected
    assert.throws(
      () =>
        handoffRemixTask({
          homeDir,
          projectId,
          taskId: 'task-1',
          expectedSeq: 1,
          expectedOwner: 'production',
          nextOwner: 'engineering',
          nextStep: 'verify',
          generation: 1,
          executionEpoch: 0,
          headSha: 'b'.repeat(40),
        }),
      (err: unknown) => err instanceof BlockedError && err.reasonCode === 'STALE_EPOCH',
    );

    // Unknown external op blocks second send
    recordExternalOp({
      homeDir,
      projectId,
      taskId: 'task-1',
      action: 'comment',
      objectRef: 'ISSUE-116',
      phase: 'unknown',
    });
    assert.throws(
      () =>
        recordExternalOp({
          homeDir,
          projectId,
          taskId: 'task-1',
          action: 'comment',
          objectRef: 'ISSUE-116',
          phase: 'intent',
        }),
      (err: unknown) => err instanceof BlockedError && err.reasonCode === 'EXTERNAL_OP_UNKNOWN',
    );
  } finally {
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});
