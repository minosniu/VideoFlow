import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { VF_ROOT, testEnv } from './helpers/archive.js';

function run(command: string, args: string[], extraEnv: NodeJS.ProcessEnv = {}) {
  return spawnSync(command, args, {
    cwd: VF_ROOT,
    env: testEnv(extraEnv),
    encoding: 'utf8',
  });
}

describe('P0-5 read-only acceptance script', () => {
  it('verifies a temporary V9 fixture and fails on a non-empty restore dir', () => {
    const built = run(process.execPath, ['scripts/acceptance/make-temp-v9.mjs']);
    assert.equal(built.status, 0, built.stderr);
    const fixture = JSON.parse(built.stdout) as { repo: string; releaseId: string };
    const dest = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-accept-restore-'));
    fs.rmSync(dest, { recursive: true, force: true });

    const verified = run('bash', [
      'scripts/acceptance/v042-verify.sh',
      fixture.repo,
      fixture.releaseId,
      dest,
    ], { VF_ACCEPTANCE_SIMULATION: '1' });
    assert.equal(verified.status, 0, verified.stderr);
    const report = JSON.parse(verified.stdout) as {
      ok: boolean;
      releaseId: string;
      countsTowardR18: boolean;
      scene2Pointer: string;
      ffprobe: { video: boolean; audio: boolean };
      shaList: { stages: Array<{ snapshotSha: string }> };
    };
    assert.equal(report.ok, true);
    assert.equal(report.releaseId, 'V9');
    assert.equal(report.countsTowardR18, false);
    assert.equal(report.scene2Pointer, '/audio/narration/segments/1/asset_id');
    assert.equal(report.ffprobe.video, true);
    assert.equal(report.ffprobe.audio, true);
    assert.equal(report.shaList.stages.length > 0, true);
    assert.equal(report.shaList.stages.every((item) => item.snapshotSha.length === 40), true);

    const blockedDest = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-accept-blocked-'));
    fs.writeFileSync(path.join(blockedDest, 'keep.txt'), 'nope');
    const failed = run('bash', [
      'scripts/acceptance/v042-verify.sh',
      fixture.repo,
      fixture.releaseId,
      blockedDest,
    ]);
    assert.notEqual(failed.status, 0);
    assert.match(failed.stderr, /not empty/);

    const missingDest = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-accept-missing-'));
    fs.rmSync(missingDest, { recursive: true, force: true });
    const missing = run('bash', [
      'scripts/acceptance/v042-verify.sh',
      fixture.repo,
      'V8',
      missingDest,
    ]);
    assert.notEqual(missing.status, 0);
  });
});
