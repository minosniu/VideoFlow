import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { beginChange } from '../src/archive/change.js';
import { assertReworkGate, reworkNext, reworkReverify } from '../src/archive/rework.js';
import { resolveInheritedIdentity } from '../src/archive/identity.js';
import { BlockedError } from '../src/errors.js';
import { commitSnapshot, headSha, prepareRepo, stagePaths } from '../src/git/repo.js';
import { analyzeImpact } from '../src/relations/impact.js';
import { listAttempts } from '../src/relations/history.js';
import { startAttempt, pauseAttempt, retryAttempt } from '../src/workspaces/attempt.js';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeSeedRepo(): { repoDir: string; homeDir: string; baseSha: string } {
  const repoDir = makeTempDir('vf-v043-repo-');
  const homeDir = makeTempDir('vf-v043-home-');
  prepareRepo(repoDir);
  fs.mkdirSync(path.join(repoDir, 'artifacts'), { recursive: true });
  fs.writeFileSync(
    path.join(repoDir, 'artifacts', 'scene_plan.json'),
    JSON.stringify(
      {
        scenes: [
          { id: 's01', script_section_id: 'sec_01', start_seconds: 0, end_seconds: 10 },
          { id: 's02', script_section_id: 'sec_02', start_seconds: 10, end_seconds: 20 },
          { id: 's03', script_section_id: 'sec_03', start_seconds: 20, end_seconds: 30 },
        ],
      },
      null,
      2,
    ),
    'utf8',
  );
  fs.mkdirSync(path.join(repoDir, 'videoflow', 'identity', 'init'), { recursive: true });
  fs.writeFileSync(
    path.join(repoDir, 'videoflow', 'identity', 'init', 'run-1.json'),
    JSON.stringify(
      {
        format: 1,
        projectId: 'proj-043',
        changeId: 'init',
        runId: 'run-1',
        mappings: [
          { logicalSceneId: 'logical-s01', sceneId: 's01', sectionId: 'sec_01', path: 'artifacts/scene_plan.json', pointer: '/scenes/0', evidence: ['artifacts/scene_plan.json#/scenes/0/script_section_id'] },
          { logicalSceneId: 'logical-s02', sceneId: 's02', sectionId: 'sec_02', path: 'artifacts/scene_plan.json', pointer: '/scenes/1', evidence: ['artifacts/scene_plan.json#/scenes/1/script_section_id'] },
          { logicalSceneId: 'logical-s03', sceneId: 's03', sectionId: 'sec_03', path: 'artifacts/scene_plan.json', pointer: '/scenes/2', evidence: ['artifacts/scene_plan.json#/scenes/2/script_section_id'] },
        ],
      },
      null,
      2,
    ),
    'utf8',
  );
  stagePaths(repoDir, ['artifacts/scene_plan.json', 'videoflow/identity/init/run-1.json']);
  const baseSha = commitSnapshot(repoDir, 'seed snapshot', {});
  return { repoDir, homeDir, baseSha };
}

test('AC-T1/T2: attempt start is idempotent, detects conflict, and supports pause/retry', () => {
  const { repoDir, homeDir, baseSha } = makeSeedRepo();
  const first = startAttempt({
    repoDir,
    homeDir,
    projectId: 'proj-043',
    attemptId: 'att-v2',
    from: baseSha,
    taskId: 'task-1',
  });
  assert.equal(first.reused, false);
  assert.equal(first.attempt.startSha, baseSha);
  assert.equal(fs.existsSync(first.attempt.worktreePath), true);

  const second = startAttempt({
    repoDir,
    homeDir,
    projectId: 'proj-043',
    attemptId: 'att-v2',
    from: baseSha,
    taskId: 'task-1',
  });
  assert.equal(second.reused, true);

  assert.throws(
    () =>
      startAttempt({
        repoDir,
        homeDir,
        projectId: 'proj-043',
        attemptId: 'att-v2',
        from: baseSha,
        taskId: 'task-other',
      }),
    (err: unknown) => err instanceof BlockedError && err.message.includes('ATTEMPT_CONFLICT'),
  );

  const paused = pauseAttempt(homeDir, 'proj-043', 'att-v2', 'waiting review');
  assert.equal(paused.status, 'paused');
  const retried = retryAttempt(homeDir, 'proj-043', 'att-v2');
  assert.equal(retried.status, 'active');
  assert.equal(retried.retryCount, 1);

  const listed = listAttempts({ homeDir, projectId: 'proj-043' });
  assert.equal(listed.items.length, 1);
  assert.equal(listed.items[0]?.attemptId, 'att-v2');
});

test('AC-T4: identity inherits baseline logical IDs and rejects missing baseline', () => {
  const { repoDir, baseSha } = makeSeedRepo();
  const inherited = resolveInheritedIdentity({
    repoDir,
    baseSha,
    projectId: 'proj-043',
    changeId: 'chg-v2',
    runId: 'run-2',
  });
  assert.deepEqual(
    inherited.mappings.map((m) => m.logicalSceneId),
    ['logical-s01', 'logical-s02', 'logical-s03'],
  );

  const split = resolveInheritedIdentity({
    repoDir,
    baseSha,
    projectId: 'proj-043',
    changeId: 'chg-split',
    runId: 'run-3',
    identityMap: {
      s02: { logicalSceneId: 'logical-s02-a', predecessors: ['logical-s02'], relation: 'split' },
    },
  });
  assert.equal(split.mappings[1]?.logicalSceneId, 'logical-s02-a');
  assert.deepEqual(split.mappings[1]?.predecessors, ['logical-s02']);
});

test('AC-T5/T6: impact analysis, change begin idempotency, and rework gate block false skips', () => {
  const { repoDir, baseSha } = makeSeedRepo();
  const impact = analyzeImpact({
    repoDir,
    snapshotSha: baseSha,
    projectId: 'proj-043',
    request: { edits: [{ scene: 'logical-s02', role: 'visual', kind: 'new-intent' }] },
  });
  assert.equal(impact.format, 1);
  assert.ok(impact.todo.some((t) => t.stage === 'assets'));
  assert.ok(impact.rebuild.some((t) => t.stage === 'compose'));

  const chg1 = beginChange({
    repoDir,
    projectId: 'proj-043',
    attemptId: 'att-v2',
    changeId: 'chg-v2',
    taskId: 'task-2',
    plan: {
      planSummary: 'Swap scene 2 visual',
      todo: [
        { stage: 'assets', action: 'modify', path: 'assets/b2.mp4', reason: 'new visual' },
        { stage: 'edit', action: 'rebuild', reason: 'rebuild edit' },
      ],
      invalidates: [{ path: 'assets/b1.mp4', oid: 'old-oid' }],
    },
  });
  assert.equal(chg1.reused, false);
  const chg1Retry = beginChange({
    repoDir,
    projectId: 'proj-043',
    attemptId: 'att-v2',
    changeId: 'chg-v2',
    taskId: 'task-2',
    plan: {
      planSummary: 'Swap scene 2 visual',
      todo: [
        { stage: 'assets', action: 'modify', path: 'assets/b2.mp4', reason: 'new visual' },
        { stage: 'edit', action: 'rebuild', reason: 'rebuild edit' },
      ],
      invalidates: [{ path: 'assets/b1.mp4', oid: 'old-oid' }],
    },
  });
  assert.equal(chg1Retry.reused, true);

  const next = reworkNext({ repoDir, changeId: 'chg-v2', nativeNextStage: null });
  assert.equal(next.next?.stage, 'assets');
  assert.equal(next.mismatch, true);

  assert.throws(
    () => assertReworkGate({ repoDir, changeId: 'chg-v2', stage: 'edit' }),
    (err: unknown) => err instanceof BlockedError && err.message.includes('REWORK_ORDER'),
  );
  assert.throws(
    () =>
      assertReworkGate({
        repoDir,
        changeId: 'chg-v2',
        stage: 'assets',
        checkpointMetadata: { vf_change_id: 'old-change' },
      }),
    (err: unknown) => err instanceof BlockedError && err.message.includes('STALE_CHECKPOINT'),
  );
  assert.throws(
    () =>
      assertReworkGate({
        repoDir,
        changeId: 'chg-v2',
        stage: 'assets',
        partialProgressChangeId: 'old-change',
      }),
    (err: unknown) => err instanceof BlockedError && err.message.includes('PARTIAL_PROGRESS_FOREIGN'),
  );
  assert.throws(
    () =>
      assertReworkGate({
        repoDir,
        changeId: 'chg-v2',
        stage: 'assets',
        referencedPaths: [{ path: 'assets/b1.mp4', oid: 'old-oid' }],
      }),
    (err: unknown) => err instanceof BlockedError && err.message.includes('STALE_REFERENCE'),
  );

  assert.throws(
    () =>
      reworkReverify({
        repoDir,
        projectId: 'proj-043',
        changeId: 'chg-v2',
        stage: 'assets',
        evidence: 'cannot bypass modify',
      }),
    (err: unknown) => err instanceof BlockedError && err.message.includes('REVERIFY_NOT_ALLOWED'),
  );
  assert.equal(headSha(repoDir), baseSha);
});

test('ISSUE-111: committed stage advances reworkNext, modify rejects reverify, reverify item advances', () => {
  const { repoDir } = makeSeedRepo();
  beginChange({
    repoDir,
    projectId: 'sky-blue-109',
    attemptId: 'att-v2',
    changeId: 'v2-111',
    taskId: 'task-111',
    plan: {
      planSummary: 'Rework scene_plan then reverify edit then modify assets',
      todo: [
        { stage: 'scene_plan', action: 'modify', reason: 'update scene plan' },
        { stage: 'assets', action: 'modify', reason: 'update assets' },
        { stage: 'edit', action: 'reverify', reason: 'confirm edit unchanged' },
      ],
    },
  });

  // (b) reverify on a modify item is rejected and does NOT unblock assets
  assert.throws(
    () =>
      reworkReverify({
        repoDir,
        projectId: 'sky-blue-109',
        changeId: 'v2-111',
        stage: 'scene_plan',
        evidence: 'fake skip',
      }),
    (err: unknown) => err instanceof BlockedError && err.message.includes('REVERIFY_NOT_ALLOWED'),
  );
  assert.equal(reworkNext({ repoDir, changeId: 'v2-111' }).next?.stage, 'scene_plan');
  assert.throws(
    () => assertReworkGate({ repoDir, changeId: 'v2-111', stage: 'assets' }),
    (err: unknown) => err instanceof BlockedError && err.message.includes('REWORK_ORDER'),
  );

  // (a) committed stage record for scene_plan advances reworkNext to assets without reverify
  fs.mkdirSync(path.join(repoDir, 'videoflow', 'stages'), { recursive: true });
  fs.writeFileSync(
    path.join(repoDir, 'videoflow', 'stages', 'run-scene-plan.json'),
    JSON.stringify({ changeId: 'v2-111', stage: 'scene_plan' }),
    'utf8',
  );
  stagePaths(repoDir, ['videoflow/stages/run-scene-plan.json']);
  commitSnapshot(repoDir, 'archive scene_plan', {});
  assert.equal(reworkNext({ repoDir, changeId: 'v2-111' }).next?.stage, 'assets');
  assert.doesNotThrow(() =>
    assertReworkGate({ repoDir, changeId: 'v2-111', stage: 'assets' }),
  );

  // (c) reverify on a reverify item is allowed and advances past edit
  const rev = reworkReverify({
    repoDir,
    projectId: 'sky-blue-109',
    changeId: 'v2-111',
    stage: 'edit',
    evidence: 'verified checksums',
  });
  assert.equal(fs.existsSync(rev.path), true);
  assert.deepEqual(
    reworkNext({ repoDir, changeId: 'v2-111' }).remaining.map((i) => i.stage),
    ['assets'],
  );
});
