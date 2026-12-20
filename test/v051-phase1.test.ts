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

test('v0.5.1 T2/C6: SCHEMA_MISMATCH, SUBTITLES, TEXT_CHANGE, TRANSITIONS, and same-path remap', () => {
  withTempFixture(({ repo, home }) => {
    const run = (args: string[]) => gitStdout(args, { cwd: repo });

    // Create a branch from V4 with:
    //  - native edit_decisions (so mixing with legacy V4 triggers SCHEMA_MISMATCH)
    //  - subtitles enabled (triggers SUBTITLES)
    //  - modified cut transition (triggers TRANSITIONS)
    //  - same-path different bytes for assets/B2.mp4 (triggers C6 remap)
    const v4Sha = run(['rev-parse', 'V4^{commit}']);
    run(['checkout', '-b', 'native-base', v4Sha]);
    const nativeEd = {
      version: '1.0',
      cuts: [
        { id: 'cut1', source: 'assets/A1.mp4', in_seconds: 0, out_seconds: 10, layer: 'primary', speed: 1, transition_in: 'cut', transition_duration: 0 },
        { id: 'cut2', source: 'assets/B2.mp4', in_seconds: 0, out_seconds: 10, layer: 'primary', speed: 1, transition_in: 'fade', transition_duration: 0.5 },
        { id: 'cut3', source: 'assets/C4.mp4', in_seconds: 0, out_seconds: 10, layer: 'primary', speed: 1, transition_in: 'cut', transition_duration: 0 },
      ],
      audio: {
        narration: {
          segments: [{ asset_id: 'n1-1', start_seconds: 0, end_seconds: 8.5 }],
        },
        music: { asset_id: 'music-1' },
      },
      subtitles: { enabled: true, source: 'assets/subtitles.srt' },
    };
    const artifactsEdPath = path.join(repo, 'artifacts/edit_decisions.json');
    fs.mkdirSync(path.dirname(artifactsEdPath), { recursive: true });
    fs.writeFileSync(artifactsEdPath, `${JSON.stringify(nativeEd, null, 2)}\n`, 'utf8');
    const b2Path = path.join(repo, 'assets/B2.mp4');
    const originalB2 = fs.existsSync(b2Path) ? fs.readFileSync(b2Path) : null;
    fs.mkdirSync(path.dirname(b2Path), { recursive: true });
    fs.writeFileSync(b2Path, Buffer.from('different-b2-bytes-for-remap-test'));
    run(['add', 'artifacts/edit_decisions.json', 'assets/B2.mp4']);
    run(['commit', '-m', 'native base with fade transition and modified B2']);

    // Create a legacy-src branch from V2 with legacy edit_decisions.json shape
    const v2Sha = run(['rev-parse', 'V2^{commit}']);
    run(['checkout', '-b', 'legacy-src', v2Sha]);
    fs.mkdirSync(path.dirname(artifactsEdPath), { recursive: true });
    fs.writeFileSync(
      artifactsEdPath,
      `${JSON.stringify({
        cuts: [
          { scene_id: 'scene-01', path: 'assets/A1.mp4', start_seconds: 0, duration_seconds: 10 },
          { scene_id: 'scene-02', path: 'assets/B2.mp4', start_seconds: 10, duration_seconds: 10 },
        ],
      }, null, 2)}\n`,
      'utf8',
    );
    run(['add', 'artifacts/edit_decisions.json']);
    run(['commit', '-m', 'legacy edit_decisions']);

    const plan = planRemix({
      repoDir: repo,
      homeDir: home,
      intent: {
        format: 1,
        projectId: 'sky-ideal-050',
        baseRef: 'native-base',
        selections: [
          { kind: 'shotClip', target: 'scene-02', sourceRef: 'legacy-src', sourceSelector: { ordinal: 2 } },
          { kind: 'fullNarration', target: 'narration', sourceRef: 'V1' },
        ],
      },
    });
    assert.ok(plan.blockers.some((b) => b.code === 'SCHEMA_MISMATCH'));
    assert.ok(plan.decisions.some((d) => d.code === 'SUBTITLES'));
    assert.ok(plan.decisions.some((d) => d.code === 'TEXT_CHANGE'));
    assert.ok(plan.decisions.some((d) => d.code === 'TRANSITIONS'));
    assert.ok(plan.remaps.some((r) => r.sourcePath === 'assets/B2.mp4' && r.targetPath.startsWith('assets/remix/rmx-')));
    // Restore file expectation for clarity
    assert.ok(originalB2 === null || fs.existsSync(b2Path));
  });
});

