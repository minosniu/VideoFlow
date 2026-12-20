import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { BlockedError } from '../src/errors.js';
import {
  applyRemix,
  confirmRemix,
  planRemix,
  recordRemixResult,
  recoverOpLog,
  traceRemixSource,
} from '../src/remix/index.js';
import { opLogPath } from '../src/state/paths.js';
import { readUnfinishedOps, switchWorkspace } from '../src/workspaces/switch.js';
import { createRemixIdealChainFixture } from './helpers/remix-ideal-chain.js';

test('T5: planRemix on sky-ideal-050 flags +1.5s shot-3 AV_OVERRUN and marks A1 inherited', () => {
  const fixture = createRemixIdealChainFixture();
  const plan = planRemix({
    repoDir: fixture.repoDir,
    intent: {
      format: 1,
      projectId: fixture.projectId,
      baseRef: 'V4',
      selections: [
        { kind: 'shotClip', target: 'scene-01', sourceRef: 'V4', sourceSelector: { ordinal: 1 } },
        { kind: 'shotClip', target: 'scene-02', sourceRef: 'V2', sourceSelector: { ordinal: 2 } },
        { kind: 'shotClip', target: 'scene-03', sourceRef: 'V3', sourceSelector: { ordinal: 3 } },
        { kind: 'fullNarration', target: 'narration', sourceRef: 'V1' },
        { kind: 'music', target: 'music', sourceRef: 'V4' },
      ],
      resolutions: {
        'AV_OVERRUN:scene-03': 'extend_still',
        TEXT_CHANGE: 'keep_source_text',
      },
    },
  });

  assert.equal(plan.blockers.length, 0);
  assert.equal(plan.selections.length, 5);
  assert.equal(plan.selections[0]!.inherited, true);
  assert.equal(plan.selections[1]!.inherited, false);
  assert.equal(plan.selections[1]!.sourceReleaseId, 'V2');

  const overrun = plan.decisions.find((d) => d.code === 'AV_OVERRUN' && d.target === 'scene-03');
  assert.ok(overrun, 'expected AV_OVERRUN decision for scene-03');
  assert.equal(overrun.deltaSeconds, 1.5);
  assert.deepEqual(overrun.choices, ['extend_still', 'adjust_narration']);
});

test('T6+T7: confirmRemix, applyRemix idempotency, protected refs, result trace, and recoverOpLog', () => {
  const fixture = createRemixIdealChainFixture();
  const plan = planRemix({
    repoDir: fixture.repoDir,
    intent: {
      format: 1,
      projectId: fixture.projectId,
      baseRef: 'V4',
      selections: [
        { kind: 'shotClip', target: 'scene-02', sourceRef: 'V2', sourceSelector: { ordinal: 2 } },
        { kind: 'fullNarration', target: 'narration', sourceRef: 'V1' },
      ],
      resolutions: {
        TEXT_CHANGE: 'keep_source_text',
      },
    },
  });

  // Unconfirmed apply must fail
  assert.throws(
    () =>
      applyRemix({
        homeDir: fixture.homeDir,
        repoDir: fixture.repoDir,
        plan,
        requestId: 'req-1',
      }),
    (err: unknown) => err instanceof BlockedError && err.message.includes('CONFIRMATION_MISSING'),
  );

  confirmRemix({
    homeDir: fixture.homeDir,
    plan,
    approver: 'creator',
    issueRef: 'ISSUE-114',
  });

  const first = applyRemix({
    homeDir: fixture.homeDir,
    repoDir: fixture.repoDir,
    plan,
    requestId: 'req-1',
  });
  assert.equal(first.deduplicated, false);
  assert.ok(first.protectedRefs.length >= 1);
  assert.equal(fs.existsSync(path.join(fixture.repoDir, first.recordPath)), true);

  // Idempotent re-apply returns deduplicated result
  const second = applyRemix({
    homeDir: fixture.homeDir,
    repoDir: fixture.repoDir,
    plan,
    requestId: 'req-1',
  });
  assert.equal(second.deduplicated, true);

  // Same requestId with different planDigest must fail
  assert.throws(
    () =>
      applyRemix({
        homeDir: fixture.homeDir,
        repoDir: fixture.repoDir,
        plan: { ...plan, planDigest: '0'.repeat(64) },
        requestId: 'req-1',
      }),
    (err: unknown) => err instanceof BlockedError && err.message.includes('REQUEST_CONFLICT'),
  );

  // T7: record result, commit it, and trace source from committed history (HEAD)
  recordRemixResult({
    repoDir: fixture.repoDir,
    planId: plan.planId,
    resultId: 'res-1',
    entries: [
      {
        target: 'scene-02',
        kind: 'reuse',
        sourceReleaseId: 'V2',
        sourceSha: fixture.releases.V2,
        sourcePath: 'assets/B2.mp4',
      },
    ],
  });
  execFileSync('git', ['-C', fixture.repoDir, 'add', '-A']);
  execFileSync('git', ['-C', fixture.repoDir, 'commit', '-m', 'commit remix records']);
  const hits = traceRemixSource({ repoDir: fixture.repoDir, sourceQuery: 'V2' });
  assert.equal(hits.length, 1);
  assert.equal(hits[0]!.entry.target, 'scene-02');

  // T6: recoverOpLog clears interrupted op so switchWorkspace succeeds
  const logFile = opLogPath(fixture.homeDir, fixture.projectId);
  fs.mkdirSync(path.dirname(logFile), { recursive: true });
  fs.appendFileSync(
    logFile,
    `${JSON.stringify({ op: 'switch', phase: 'started', ref: 'V3', timestamp: new Date().toISOString() })}\n`,
    'utf8',
  );
  assert.equal(readUnfinishedOps(fixture.homeDir, fixture.projectId).length, 1);
  const rec = recoverOpLog({ homeDir: fixture.homeDir, projectId: fixture.projectId });
  assert.equal(rec.recovered, 1);
  assert.equal(readUnfinishedOps(fixture.homeDir, fixture.projectId).length, 0);

  const switched = switchWorkspace({
    homeDir: fixture.homeDir,
    repoDir: fixture.repoDir,
    projectId: fixture.projectId,
    at: 'V2',
  });
  assert.equal(switched.mode, 'readonly');
});

test('T6+T7 extra: per-object patch preserves untouched fields, writes change record, and handles unknown source', () => {
  const fixture = createRemixIdealChainFixture();
  const edPath = path.join(fixture.repoDir, 'edit_decisions.json');
  fs.writeFileSync(
    edPath,
    `${JSON.stringify(
      {
        untouched: { keep: 'exact-value', count: 42 },
        audio: {
          narration: {
            segments: [
              { id: 'n1-1', start_seconds: 99 },
              { id: 'n1-2', start_seconds: 99 },
              { id: 'n1-3', start_seconds: 99 },
            ],
          },
        },
      },
      null,
      2,
    )}\n`,
    'utf8',
  );
  execFileSync('git', ['-C', fixture.repoDir, 'add', 'edit_decisions.json']);
  execFileSync('git', ['-C', fixture.repoDir, 'commit', '-m', 'add edit_decisions']);

  const plan = planRemix({
    repoDir: fixture.repoDir,
    homeDir: fixture.homeDir,
    intent: {
      format: 1,
      projectId: fixture.projectId,
      baseRef: 'HEAD',
      selections: [{ kind: 'fullNarration', target: 'narration', sourceRef: 'V1' }],
    },
  });
  confirmRemix({ homeDir: fixture.homeDir, plan, approver: 'creator', issueRef: 'ISSUE-114' });
  const applied = applyRemix({
    homeDir: fixture.homeDir,
    repoDir: fixture.repoDir,
    plan,
    requestId: 'req-patch-1',
  });

  // Change record written
  assert.equal(fs.existsSync(path.join(fixture.repoDir, applied.changeRecordPath)), true);
  assert.ok(applied.sourceLfsRetention.length > 0);

  // Mapped start_seconds from V1 (0, 9, 18.5) — NOT hardcoded i * 10
  const patchedEd = JSON.parse(fs.readFileSync(edPath, 'utf8')) as {
    untouched: { keep: string; count: number };
    audio: { narration: { segments: Array<{ start_seconds: number }> } };
  };
  assert.deepEqual(patchedEd.untouched, { keep: 'exact-value', count: 42 });
  assert.deepEqual(
    patchedEd.audio.narration.segments.map((s) => s.start_seconds),
    [0, 9, 18.5],
  );

  // Unknown-source branch
  const unknownHits = traceRemixSource({
    repoDir: fixture.repoDir,
    sourceQuery: 'assets/does-not-exist.wav',
    includeUnknown: true,
  });
  assert.equal(unknownHits.length, 1);
  assert.equal(unknownHits[0]!.note, 'content identical, selection source unknown');
});
