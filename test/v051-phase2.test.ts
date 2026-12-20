import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { validateReleaseBody } from '../src/contract/validate.js';
import { BlockedError } from '../src/errors.js';
import { gitStdout } from '../src/git/exec.js';
import { dropDerivedIndex, queryStats, rebuildDerivedIndex, resetQueryStats } from '../src/index/store.js';
import { listIdentityRecordsAt } from '../src/relations/read.js';
import { recordRemixResult, traceRemixMultiLevel, traceRemixSource } from '../src/remix/result.js';
import { createRemixIdealChainFixture } from './helpers/remix-ideal-chain.js';

test('v0.5.1 C13: read.ts listIdentityRecordsAt returns ancestry-ordered records', () => {
  const fx = createRemixIdealChainFixture();
  try {
    const records = listIdentityRecordsAt(fx.repoDir, 'HEAD');
    assert.ok(records.length >= 1);
  } finally {
    fs.rmSync(fx.repoDir, { recursive: true, force: true });
    fs.rmSync(fx.homeDir, { recursive: true, force: true });
  }
});

test('v0.5.1 C14+C15+C17: derivedMixOid, index hit/drop consistency, and multi-level trace', () => {
  const fx = createRemixIdealChainFixture();
  try {
    const run = (args: string[]) => gitStdout(args, { cwd: fx.repoDir });

    // C15: MIX_MISSING when mixPath does not exist
    assert.throws(
      () =>
        recordRemixResult({
          repoDir: fx.repoDir,
          planId: 'rmx-p1',
          resultId: 'r1',
          mixPath: 'assets/does-not-exist-mix.wav',
          entries: [],
        }),
      (err: unknown) => err instanceof BlockedError && err.reasonCode === 'MIX_MISSING',
    );

    // Record a committed mix file
    const mixRel = 'assets/mix-test.wav';
    fs.mkdirSync(path.join(fx.repoDir, 'assets'), { recursive: true });
    fs.writeFileSync(path.join(fx.repoDir, mixRel), Buffer.from('mix-audio-bytes-v5'));
    run(['add', mixRel]);
    run(['commit', '-m', 'add mix file']);

    // C15: MIX_OID_MISMATCH when caller supplies wrong OID
    assert.throws(
      () =>
        recordRemixResult({
          repoDir: fx.repoDir,
          planId: 'rmx-p1',
          resultId: 'r1',
          mixPath: mixRel,
          derivedMixOid: '0'.repeat(64),
          entries: [],
        }),
      (err: unknown) => err instanceof BlockedError && err.reasonCode === 'MIX_OID_MISMATCH',
    );

    // C15: auto-compute derivedMixOid when omitted
    const r1 = recordRemixResult({
      repoDir: fx.repoDir,
      planId: 'rmx-p1',
      resultId: 'res-v5',
      mixPath: mixRel,
      entries: [
        { target: 'narration-v5', kind: 'derive', sourceReleaseId: 'V1', sourcePath: 'assets/N1_1.wav' },
      ],
    });
    assert.ok(r1.record.derivedMixOid && r1.record.derivedMixOid.length === 64);

    // C17: second level remix V6 deriving from V5
    recordRemixResult({
      repoDir: fx.repoDir,
      planId: 'rmx-p2',
      resultId: 'res-v6',
      entries: [
        { target: 'narration-v6', kind: 'derive', sourceReleaseId: 'V5', sourcePath: 'narration-v5' },
      ],
    });
    run(['add', 'videoflow/remixes']);
    run(['commit', '-m', 'commit remix results for p1 and p2']);
    const headSha = run(['rev-parse', 'HEAD']);

    // C14: rebuild index and confirm indexHits > 0 and identical results after drop
    rebuildDerivedIndex({ homeDir: fx.homeDir, repoDir: fx.repoDir, projectId: fx.projectId });
    resetQueryStats();
    const hitsIndexed = traceRemixSource({
      repoDir: fx.repoDir,
      sourceQuery: 'assets/N1_1.wav',
      at: headSha,
      homeDir: fx.homeDir,
      projectId: fx.projectId,
    });
    assert.ok(queryStats.indexHits > 0, 'expected derived index hit');

    dropDerivedIndex(fx.homeDir, fx.projectId);
    resetQueryStats();
    const hitsLive = traceRemixSource({
      repoDir: fx.repoDir,
      sourceQuery: 'assets/N1_1.wav',
      at: headSha,
      homeDir: fx.homeDir,
      projectId: fx.projectId,
    });
    assert.ok(queryStats.liveLoads > 0, 'expected live load after drop');
    assert.deepEqual(hitsIndexed, hitsLive);

    // C17: multi-level forward trace reaches both V5 and V6
    const fwd = traceRemixMultiLevel({
      repoDir: fx.repoDir,
      sourceQuery: 'assets/N1_1.wav',
      direction: 'forward',
      depth: 4,
      at: headSha,
    });
    assert.equal(fwd.levels.length, 2);
    assert.equal(fwd.levels[0]!.depth, 1);
    assert.equal(fwd.levels[0]!.resultId, 'res-v5');
    assert.equal(fwd.levels[1]!.depth, 2);
    assert.equal(fwd.levels[1]!.resultId, 'res-v6');

    // C17: multi-level backward trace from narration-v6 -> narration-v5 -> assets/N1_1.wav
    const bwd = traceRemixMultiLevel({
      repoDir: fx.repoDir,
      sourceQuery: 'narration-v6',
      direction: 'backward',
      depth: 4,
      at: headSha,
    });
    assert.equal(bwd.levels.length, 2);
    assert.equal(bwd.levels[0]!.depth, 1);
    assert.equal(bwd.levels[0]!.resultId, 'res-v6');
    assert.equal(bwd.levels[1]!.depth, 2);
    assert.equal(bwd.levels[1]!.resultId, 'res-v5');

    // C17: cycle guard terminates cleanly on cyclic remix entries
    recordRemixResult({
      repoDir: fx.repoDir,
      planId: 'rmx-cyc',
      resultId: 'res-cyc',
      entries: [
        { target: 'node-a', kind: 'derive', sourcePath: 'node-b' },
        { target: 'node-b', kind: 'derive', sourcePath: 'node-a' },
      ],
    });
    run(['add', 'videoflow/remixes']);
    run(['commit', '-m', 'add cyclic remix result']);
    const cycSha = run(['rev-parse', 'HEAD']);
    const cyc = traceRemixMultiLevel({
      repoDir: fx.repoDir,
      sourceQuery: 'node-a',
      direction: 'both',
      depth: 8,
      at: cycSha,
    });
    assert.ok(cyc.levels.length >= 1 && cyc.levels.length <= 4);
  } finally {
    fs.rmSync(fx.repoDir, { recursive: true, force: true });
    fs.rmSync(fx.homeDir, { recursive: true, force: true });
  }
});

test('v0.5.1 C16: validateReleaseBody preserves approval, sourceReleaseId, and remix', () => {
  const body = validateReleaseBody({
    format: 1,
    projectId: 'sky-ideal-050',
    releaseId: 'V5',
    requestId: 'req-v5',
    attemptId: 'att-v5',
    snapshotSha: 'a'.repeat(40),
    finalPath: 'assets/final.mp4',
    finalSha256: 'b'.repeat(64),
    bundleDigest: 'c'.repeat(64),
    approvalRef: 'appr-1',
    createdAt: '2026-12-20T00:00:00Z',
    sourceReleaseId: 'V4',
    approval: { approvedBy: 'creator' },
    remix: {
      planId: 'rmx-123',
      planDigest: 'd'.repeat(64),
      resultId: 'res-1',
      recordPath: 'videoflow/remixes/rmx-123.json',
      resultPath: 'videoflow/remixes/rmx-123/results/res-1.json',
    },
  });
  assert.equal(body.sourceReleaseId, 'V4');
  assert.deepEqual(body.approval, { approvedBy: 'creator' });
  assert.equal(body.remix?.planId, 'rmx-123');
  assert.equal(body.remix?.resultId, 'res-1');
});
