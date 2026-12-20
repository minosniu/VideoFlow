import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { BlockedError } from '../src/errors.js';
import { gitStdout } from '../src/git/exec.js';
import { listAssets } from '../src/relations/query.js';
import { applyRemix, confirmRemix, planRemix, recoverOpLog } from '../src/remix/index.js';
import { createRemixIdealChainFixture } from './helpers/remix-ideal-chain.js';

function withTempFixture(fn: (ctx: { repo: string; home: string }) => void): void {
  const fixture = createRemixIdealChainFixture();
  try {
    fn({
      repo: fixture.repoDir,
      home: fixture.homeDir,
    });
  } finally {
    fs.rmSync(fixture.repoDir, { recursive: true, force: true });
    fs.rmSync(fixture.homeDir, { recursive: true, force: true });
  }
}

test('v0.5.1 T2: REF_NOT_FOUND, MIXED_TRACK_NARRATION, and DECISION_UNRESOLVED blockers', () => {
  withTempFixture(({ repo, home }) => {
    const missingBase = planRemix({
      repoDir: repo,
      homeDir: home,
      intent: {
        format: 1,
        projectId: 'sky-ideal-050',
        baseRef: 'does-not-exist-ref',
        selections: [],
      },
    });
    assert.ok(missingBase.blockers.some((b) => b.code === 'REF_NOT_FOUND'));

    const mixed = planRemix({
      repoDir: repo,
      homeDir: home,
      intent: {
        format: 1,
        projectId: 'sky-ideal-050',
        baseRef: 'V4',
        selections: [
          { kind: 'fullNarration', target: 'narration', sourceRef: 'V1' },
          { kind: 'shotNarration', target: 'scene-01', sourceRef: 'V2' },
        ],
      },
    });
    assert.ok(mixed.blockers.some((b) => b.code === 'MIXED_TRACK_NARRATION'));

    const unresolved = planRemix({
      repoDir: repo,
      homeDir: home,
      intent: {
        format: 1,
        projectId: 'sky-ideal-050',
        baseRef: 'V4',
        selections: [
          { kind: 'shotClip', target: 'scene-02', sourceRef: 'V2', sourceSelector: { ordinal: 2 } },
          { kind: 'shotClip', target: 'scene-03', sourceRef: 'V3', sourceSelector: { ordinal: 3 } },
          { kind: 'fullNarration', target: 'narration', sourceRef: 'V1' },
        ],
      },
    });
    assert.ok(unresolved.decisions.some((d) => d.code === 'AV_OVERRUN'));
    assert.ok(unresolved.blockers.some((b) => b.code === 'DECISION_UNRESOLVED'));

    assert.throws(
      () => confirmRemix({ homeDir: home, plan: unresolved, approver: 'alice', issueRef: 'ISSUE-115' }),
      (err: unknown) => err instanceof BlockedError && err.reasonCode === 'PLAN_HAS_BLOCKERS',
    );
  });
});

test('v0.5.1 T2: resolution changes planDigest and same intent is deterministic', () => {
  withTempFixture(({ repo, home }) => {
    const baseSelections = [
      { kind: 'shotClip' as const, target: 'scene-02', sourceRef: 'V2', sourceSelector: { ordinal: 2 } },
      { kind: 'shotClip' as const, target: 'scene-03', sourceRef: 'V3', sourceSelector: { ordinal: 3 } },
      { kind: 'fullNarration' as const, target: 'narration', sourceRef: 'V1' },
    ];
    const p1a = planRemix({
      repoDir: repo,
      homeDir: home,
      intent: {
        format: 1,
        projectId: 'sky-ideal-050',
        baseRef: 'V4',
        selections: baseSelections,
        resolutions: {
          'AV_OVERRUN:scene-03': 'extend_still',
          SUBTITLES: 'reuse_source_subtitles',
          TEXT_CHANGE: 'keep_source_text',
        },
      },
    });
    const p1b = planRemix({
      repoDir: repo,
      homeDir: home,
      intent: {
        format: 1,
        projectId: 'sky-ideal-050',
        baseRef: 'V4',
        selections: baseSelections,
        resolutions: {
          'AV_OVERRUN:scene-03': 'extend_still',
          SUBTITLES: 'reuse_source_subtitles',
          TEXT_CHANGE: 'keep_source_text',
        },
      },
    });
    const p2 = planRemix({
      repoDir: repo,
      homeDir: home,
      intent: {
        format: 1,
        projectId: 'sky-ideal-050',
        baseRef: 'V4',
        selections: baseSelections,
        resolutions: {
          'AV_OVERRUN:scene-03': 'adjust_narration',
          SUBTITLES: 'reuse_source_subtitles',
          TEXT_CHANGE: 'keep_source_text',
        },
      },
    });
    assert.equal(p1a.blockers.length, 0);
    assert.equal(p1a.planDigest, p1b.planDigest);
    assert.equal(p1a.planId, p1b.planId);
    assert.notEqual(p1a.planDigest, p2.planDigest);
    assert.notEqual(p1a.planId, p2.planId);
  });
});

test('v0.5.1 C9/C12: supersedes revokes old confirm, VF_TEST_FAULT triggers OP_INTERRUPTED, listAssets at HEAD', () => {
  withTempFixture(({ repo, home }) => {
    // C12: --at HEAD should resolve to commit SHA without RELEASE_MISSING
    const headAssets = listAssets({ repoDir: repo, at: 'HEAD' });
    assert.equal(headAssets.snapshotSha, gitStdout(['rev-parse', 'HEAD'], { cwd: repo }));

    const baseSelections = [
      { kind: 'shotClip' as const, target: 'scene-02', sourceRef: 'V2', sourceSelector: { ordinal: 2 } },
      { kind: 'shotClip' as const, target: 'scene-03', sourceRef: 'V3', sourceSelector: { ordinal: 3 } },
      { kind: 'fullNarration' as const, target: 'narration', sourceRef: 'V1' },
    ];
    const p1 = planRemix({
      repoDir: repo,
      homeDir: home,
      intent: {
        format: 1,
        projectId: 'sky-ideal-050',
        baseRef: 'V4',
        selections: baseSelections,
        resolutions: {
          'AV_OVERRUN:scene-03': 'extend_still',
          SUBTITLES: 'reuse_source_subtitles',
          TEXT_CHANGE: 'keep_source_text',
        },
      },
    });
    const p2 = planRemix({
      repoDir: repo,
      homeDir: home,
      intent: {
        format: 1,
        projectId: 'sky-ideal-050',
        baseRef: 'V4',
        selections: baseSelections,
        resolutions: {
          'AV_OVERRUN:scene-03': 'adjust_narration',
          SUBTITLES: 'reuse_source_subtitles',
          TEXT_CHANGE: 'keep_source_text',
        },
      },
    });

    confirmRemix({ homeDir: home, plan: p1, approver: 'alice', issueRef: 'ISSUE-115' });
    confirmRemix({ homeDir: home, plan: p2, approver: 'alice', issueRef: 'ISSUE-115', supersedes: p1.planId });

    assert.throws(
      () => applyRemix({ homeDir: home, repoDir: repo, plan: p1, requestId: 'req-revoked' }),
      (err: unknown) => err instanceof BlockedError && err.reasonCode === 'CONFIRMATION_REVOKED',
    );

    // Fault injection + recover
    assert.throws(
      () =>
        applyRemix({
          homeDir: home,
          repoDir: repo,
          plan: p2,
          requestId: 'req-fault',
          env: { ...process.env, VF_TEST_FAULT: 'remix-apply:after-refs' },
        }),
      (err: unknown) => err instanceof BlockedError && err.reasonCode === 'OP_INTERRUPTED',
    );
    const rec = recoverOpLog({ homeDir: home, projectId: 'sky-ideal-050', repoDir: repo });
    assert.equal(rec.recovered, 0); // already rolled back and marked failed in catch
  });
});
