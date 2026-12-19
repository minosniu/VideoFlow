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

function buildFixture(extraArgs: string[] = []) {
  const built = run(process.execPath, ['scripts/acceptance/make-temp-v9.mjs', ...extraArgs]);
  assert.equal(built.status, 0, built.stderr);
  return JSON.parse(built.stdout) as { repo: string; releaseId: string; root: string };
}

function emptyDest(prefix: string) {
  const dest = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  fs.rmSync(dest, { recursive: true, force: true });
  return dest;
}

function verify(repo: string, releaseId: string, dest: string) {
  return run('bash', [
    'scripts/acceptance/v042-verify.sh',
    repo,
    releaseId,
    dest,
  ], { VF_ACCEPTANCE_SIMULATION: '1' });
}

describe('P0-5 read-only acceptance script', () => {
  it('verifies a temporary V9 fixture and fails on a non-empty restore dir', () => {
    const fixture = buildFixture();
    const dest = emptyDest('vf-accept-restore-');

    const verified = verify(fixture.repo, fixture.releaseId, dest);
    assert.equal(verified.status, 0, verified.stderr);
    const report = JSON.parse(verified.stdout) as {
      ok: boolean;
      releaseId: string;
      countsTowardR18: boolean;
      scene2Pointer: string;
      scene2Path: string;
      ffprobe: { video: boolean; audio: boolean };
      decode: { ok: boolean };
      durationSeconds: number;
      shaList: { stages: Array<{ snapshotSha: string }> };
    };
    assert.equal(report.ok, true);
    assert.equal(report.releaseId, 'V9');
    assert.equal(report.countsTowardR18, false);
    assert.equal(report.scene2Path, 'assets/audio/voice_02.wav');
    assert.equal(report.scene2Pointer, '/audio/narration/segments/1/asset_id');
    assert.equal(report.ffprobe.video, true);
    assert.equal(report.ffprobe.audio, true);
    assert.equal(report.decode.ok, true);
    assert.equal(report.durationSeconds > 29, true);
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

    const missingDest = emptyDest('vf-accept-missing-');
    const missing = run('bash', [
      'scripts/acceptance/v042-verify.sh',
      fixture.repo,
      'V8',
      missingDest,
    ]);
    assert.notEqual(missing.status, 0);
  });

  it('fails a placeholder MP4, a missing LFS object, and cut or sped-up narration', () => {
    const placeholder = buildFixture(['--placeholder-mp4']);
    const placeholderResult = verify(placeholder.repo, placeholder.releaseId, emptyDest('vf-accept-placeholder-'));
    assert.notEqual(placeholderResult.status, 0);
    assert.match(placeholderResult.stderr, /ACCEPTANCE_FAIL: (ffprobe found no (video|audio) stream|full decode failed|full decode produced error output)/);

    const missingLfs = buildFixture();
    const objects = path.join(missingLfs.repo, '.git', 'lfs', 'objects');
    const found: string[] = [];
    const walk = (dir: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const abs = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(abs);
        else found.push(abs);
      }
    };
    walk(objects);
    assert.equal(found.length > 0, true);
    fs.rmSync(found[0]!);
    const missingResult = verify(missingLfs.repo, missingLfs.releaseId, emptyDest('vf-accept-lfs-miss-'));
    assert.notEqual(missingResult.status, 0);
    assert.match(missingResult.stderr, /ACCEPTANCE_FAIL: restore-check (failed|reported missing media)/);

    const cut = buildFixture(['--cut-narration']);
    const cutResult = verify(cut.repo, cut.releaseId, emptyDest('vf-accept-cut-'));
    assert.notEqual(cutResult.status, 0);
    assert.match(cutResult.stderr, /ACCEPTANCE_FAIL: duration, frame, audio, or narration checks failed/);

    const sped = buildFixture(['--sped-narration']);
    const spedResult = verify(sped.repo, sped.releaseId, emptyDest('vf-accept-sped-'));
    assert.notEqual(spedResult.status, 0);
    assert.match(spedResult.stderr, /ACCEPTANCE_FAIL: duration, frame, audio, or narration checks failed/);
  });

  it('lists the V9 sample from a new Git/LFS root without the original worktree', () => {
    const fixture = buildFixture();
    const checkout = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-v5-checkout-'));
    const projects = path.join(checkout, 'projects');
    fs.mkdirSync(projects, { recursive: true });
    const parkedRepo = path.join(projects, 'sky-blue');
    fs.renameSync(fixture.repo, parkedRepo);

    const newRoot = emptyDest('vf-v5-root-');
    const listed = run('bash', [
      'scripts/acceptance/v5-readonly.sh',
      parkedRepo,
      'V9',
      newRoot,
    ]);
    assert.equal(listed.status, 0, listed.stderr);
    const report = JSON.parse(listed.stdout) as {
      ok: boolean;
      shots: Array<{ visual: { path: string }; narration: { path: string } }>;
      music: { path: string };
      subtitles: { path: string; chinese: boolean };
      logicalIdentities: Array<{ logicalSceneId: string }>;
      evidence: Array<{ logicalSceneId: string }>;
      checkpoints: Array<{ status: string }>;
    };
    assert.equal(report.ok, true);
    assert.equal(report.shots.length, 3);
    assert.equal(report.shots.every((shot) => shot.visual.path.length > 0 && shot.narration.path.length > 0), true);
    assert.equal(report.music.path, 'assets/audio/music_01.wav');
    assert.equal(report.subtitles.path, 'assets/subtitles/zh.srt');
    assert.equal(report.subtitles.chinese, true);
    assert.equal(report.logicalIdentities.some((item) => item.logicalSceneId === 'logical-sec_02'), true);
    assert.equal(report.evidence.length, 3);
    assert.equal(report.checkpoints.every((item) => item.status === 'completed'), true);
    assert.equal(fs.existsSync(parkedRepo), true);
    assert.equal(fs.existsSync(`${parkedRepo}.parked`), false);
  });
});
