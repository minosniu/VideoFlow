import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { beginChange, readChangeRecord } from '../src/archive/change.js';
import { reworkNext } from '../src/archive/rework.js';
import { BlockedError } from '../src/errors.js';
import {
  applyRemix,
  confirmRemix,
  reopenRemix,
} from '../src/remix/apply.js';
import type { RemixPlan } from '../src/remix/plan.js';
import {
  computeSceneTimeline,
  computeSegmentOffset,
  computeTargetStarts,
  detectCrossSceneOverlaps,
} from '../src/remix/timeline.js';
import {
  ensureProjectState,
  writeAttemptState,
  writeGeneration,
} from '../src/state/store.js';

function initTempGitRepo(branch = 'attempt/att-001'): { repoDir: string; homeDir: string; headSha: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-v053-'));
  const repoDir = path.join(root, 'repo');
  const homeDir = path.join(root, 'home');
  fs.mkdirSync(repoDir, { recursive: true });
  fs.mkdirSync(homeDir, { recursive: true });
  execFileSync('git', ['init', '-b', branch], { cwd: repoDir });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir });
  fs.writeFileSync(path.join(repoDir, 'README.md'), 'init\n', 'utf8');
  execFileSync('git', ['add', 'README.md'], { cwd: repoDir });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir });
  const headSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoDir, encoding: 'utf8' }).trim();
  return { repoDir, homeDir, headSha };
}

function cleanupTemp(repoDir: string): void {
  fs.rmSync(path.dirname(repoDir), { recursive: true, force: true });
}

test('v0.5.3 T1: applyRemix reuses registered attemptId and does not overwrite existing attempt metadata', () => {
  const { repoDir, homeDir, headSha } = initTempGitRepo('attempt/att-001');
  try {
    const projectId = 'proj-t1';
    ensureProjectState(homeDir, projectId);
    writeGeneration(homeDir, projectId, 1);
    const now = new Date().toISOString();
    writeAttemptState(homeDir, projectId, {
      projectId,
      attemptId: 'att-001',
      branch: 'attempt/att-001',
      worktreePath: repoDir,
      startSha: headSha,
      taskId: 'task-1',
      generation: 1,
      retryCount: 0,
      status: 'active',
      createdAt: now,
      updatedAt: now,
    });

    const attemptMetaPath = path.join(repoDir, 'videoflow', 'attempts', 'att-001.json');
    fs.mkdirSync(path.dirname(attemptMetaPath), { recursive: true });
    const sentinel = { format: 1, projectId, attemptId: 'att-001', marker: 'keep-me' };
    fs.writeFileSync(attemptMetaPath, `${JSON.stringify(sentinel, null, 2)}\n`, 'utf8');
    execFileSync('git', ['add', 'videoflow/attempts/att-001.json'], { cwd: repoDir });
    execFileSync('git', ['commit', '-m', 'seed attempt'], { cwd: repoDir });
    const baseSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoDir, encoding: 'utf8' }).trim();

    const plan: RemixPlan = {
      format: 1,
      planId: 'rmx-test0001',
      projectId,
      baseRef: baseSha,
      baseSha,
      generation: 1,
      selections: [],
      decisions: [],
      blockers: [],
      issues: [],
      remaps: [],
      rebuildScope: ['edit', 'compose', 'publish'],
      planDigest: 'a'.repeat(64),
      createdAt: now,
    };
    confirmRemix({ homeDir, plan, approver: 'tester', issueRef: 'ISSUE-116' });
    const res = applyRemix({
      homeDir,
      repoDir,
      plan,
      requestId: 'req-t1',
      attemptId: 'att-001',
    });

    assert.equal(res.attemptId, 'att-001');
    const savedAttempt = JSON.parse(fs.readFileSync(attemptMetaPath, 'utf8')) as { marker?: string };
    assert.equal(savedAttempt.marker, 'keep-me');
    const change = readChangeRecord(repoDir, res.changeId);
    assert.ok(change);
    assert.equal(change.attemptId, 'att-001');
    assert.ok(Array.isArray(change.todo) && change.todo.length === 3);
    const nextAfterApply = reworkNext({ repoDir, changeId: res.changeId });
    assert.equal(nextAfterApply.next?.stage, 'edit');
  } finally {
    cleanupTemp(repoDir);
  }
});

test('v0.5.3 T1: applyRemix blocks ATTEMPT_NOT_FOUND, ATTEMPT_BRANCH_MISMATCH, GENERATION_MISMATCH', () => {
  const { repoDir, homeDir, headSha } = initTempGitRepo('main');
  try {
    const projectId = 'proj-t1-err';
    ensureProjectState(homeDir, projectId);
    writeGeneration(homeDir, projectId, 2);
    const now = new Date().toISOString();
    const plan: RemixPlan = {
      format: 1,
      planId: 'rmx-test0002',
      projectId,
      baseRef: headSha,
      baseSha: headSha,
      generation: 2,
      selections: [],
      decisions: [],
      blockers: [],
      issues: [],
      remaps: [],
      rebuildScope: ['edit'],
      planDigest: 'b'.repeat(64),
      createdAt: now,
    };
    confirmRemix({ homeDir, plan, approver: 'tester', issueRef: 'ISSUE-116' });

    assert.throws(
      () => applyRemix({ homeDir, repoDir, plan, requestId: 'req-1', attemptId: 'missing-att' }),
      (err: unknown) => err instanceof BlockedError && err.reasonCode === 'ATTEMPT_NOT_FOUND',
    );

    writeAttemptState(homeDir, projectId, {
      projectId,
      attemptId: 'att-branch',
      branch: 'attempt/att-branch',
      worktreePath: repoDir,
      startSha: headSha,
      taskId: 'task-2',
      generation: 2,
      retryCount: 0,
      status: 'active',
      createdAt: now,
      updatedAt: now,
    });
    assert.throws(
      () => applyRemix({ homeDir, repoDir, plan, requestId: 'req-2', attemptId: 'att-branch' }),
      (err: unknown) => err instanceof BlockedError && err.reasonCode === 'ATTEMPT_BRANCH_MISMATCH',
    );

    execFileSync('git', ['checkout', '-b', 'attempt/att-gen'], { cwd: repoDir });
    writeAttemptState(homeDir, projectId, {
      projectId,
      attemptId: 'att-gen',
      branch: 'attempt/att-gen',
      worktreePath: repoDir,
      startSha: headSha,
      taskId: 'task-3',
      generation: 1,
      retryCount: 0,
      status: 'active',
      createdAt: now,
      updatedAt: now,
    });
    assert.throws(
      () => applyRemix({ homeDir, repoDir, plan, requestId: 'req-3', attemptId: 'att-gen' }),
      (err: unknown) => err instanceof BlockedError && err.reasonCode === 'GENERATION_MISMATCH',
    );
  } finally {
    cleanupTemp(repoDir);
  }
});

test('v0.5.3 T2: beginChange writes todo[] and reworkNext returns edit first', () => {
  const { repoDir } = initTempGitRepo('attempt/att-t2');
  try {
    beginChange({
      repoDir,
      projectId: 'proj-t2',
      attemptId: 'att-t2',
      changeId: 'chg-001',
      taskId: 'task-t2',
      plan: {
        planSummary: 'test rework',
        todo: [
          { stage: 'publish', action: 'rebuild', reason: 'r' },
          { stage: 'edit', action: 'rebuild', reason: 'r' },
          { stage: 'compose', action: 'rebuild', reason: 'r' },
        ],
      },
    });
    const next = reworkNext({ repoDir, changeId: 'chg-001' });
    assert.equal(next.next?.stage, 'edit');
    assert.equal(next.remaining.length, 3);
  } finally {
    cleanupTemp(repoDir);
  }
});

test('v0.5.3 T2: legacy change record with reworkTodo and no todo[] throws LEGACY_CHANGE_TODO', () => {
  const { repoDir } = initTempGitRepo('attempt/att-legacy');
  try {
    const file = path.join(repoDir, 'videoflow', 'changes', 'chg-legacy.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(
      file,
      JSON.stringify({
        format: 1,
        projectId: 'proj-t2',
        changeId: 'chg-legacy',
        attemptId: 'att-legacy',
        reworkTodo: ['edit', 'compose'],
      }),
      'utf8',
    );
    assert.throws(
      () => reworkNext({ repoDir, changeId: 'chg-legacy' }),
      (err: unknown) => err instanceof BlockedError && err.reasonCode === 'LEGACY_CHANGE_TODO',
    );
  } finally {
    cleanupTemp(repoDir);
  }
});

test('v0.5.3 T2: reopenRemix expands downstream stages and rejects unregistered attempt', () => {
  const { repoDir, homeDir, headSha } = initTempGitRepo('attempt/att-reopen');
  try {
    const projectId = 'proj-reopen';
    ensureProjectState(homeDir, projectId);
    writeGeneration(homeDir, projectId, 1);

    assert.throws(
      () =>
        reopenRemix({
          homeDir,
          repoDir,
          projectId,
          attemptId: 'att-reopen',
          fromSnapshotSha: headSha,
          reason: 'fix cut',
          stages: ['edit'],
        }),
      (err: unknown) => err instanceof BlockedError && err.reasonCode === 'ATTEMPT_NOT_FOUND',
    );

    const now = new Date().toISOString();
    writeAttemptState(homeDir, projectId, {
      projectId,
      attemptId: 'att-reopen',
      branch: 'attempt/att-reopen',
      worktreePath: repoDir,
      startSha: headSha,
      taskId: 'task-reopen',
      generation: 1,
      retryCount: 0,
      status: 'active',
      createdAt: now,
      updatedAt: now,
    });
    const reopened = reopenRemix({
      homeDir,
      repoDir,
      projectId,
      attemptId: 'att-reopen',
      fromSnapshotSha: headSha,
      reason: 'fix cut',
      stages: ['edit'],
    });
    assert.deepEqual(reopened.stages, ['edit', 'compose', 'publish']);
    const next = reworkNext({ repoDir, changeId: reopened.changeId });
    assert.equal(next.next?.stage, 'edit');
  } finally {
    cleanupTemp(repoDir);
  }
});

test('v0.5.3 T3: segment with offset overruns its scene (5s scene, 0.5s+2s & 4s+2s -> tail 6s, overrun 1s)', () => {
  const tl = computeSceneTimeline({
    sceneId: 'scene_1',
    sceneDurationSeconds: 5,
    segments: [
      { id: 'seg_1', sceneId: 'scene_1', startSeconds: 0.5, measuredDurationSeconds: 2, timeBase: 'relative' },
      { id: 'seg_2', sceneId: 'scene_1', startSeconds: 4, measuredDurationSeconds: 2, timeBase: 'relative' },
    ],
  });
  assert.equal(tl.tailOffsetSeconds, 6);
  assert.equal(tl.overrunSeconds, 1);
  assert.equal(tl.isOverrun, true);
});

test('v0.5.3 T3: detectCrossSceneOverlaps reports overlap into next scene', () => {
  const overlaps = detectCrossSceneOverlaps({
    scenes: [
      { sceneId: 'scene_1', startSeconds: 0, durationSeconds: 5 },
      { sceneId: 'scene_2', startSeconds: 5, durationSeconds: 5 },
    ],
    segments: [
      {
        id: 'seg_late',
        sceneId: 'scene_1',
        offsetSeconds: 4,
        measuredDurationSeconds: 2,
        endOffsetSeconds: 6,
        timeBase: 'relative',
      },
    ],
  });
  assert.equal(overlaps.length, 1);
  assert.equal(overlaps[0]?.otherSceneId, 'scene_2');
});

test('v0.5.3 T3: absolute vs relative time base and computeTargetStarts 10/10/11.5', () => {
  assert.equal(computeSegmentOffset(14, 'absolute', 10), 4);
  assert.equal(computeSegmentOffset(4, 'relative', 10), 4);
  const { starts, totalSeconds } = computeTargetStarts([10, 10, 11.5]);
  assert.deepEqual(starts, [0, 10, 20]);
  assert.equal(totalSeconds, 31.5);
});
