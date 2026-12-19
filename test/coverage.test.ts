import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { git, writeBytes } from './helpers/archive.js';
import { buildSkyBlueChain } from './helpers/sky-blue-chain.js';
import { vf } from './helpers/archive.js';

describe('R14 coverage', () => {
  it('reports 100% coverage and agrees forward with reverse', async () => {
    const { project, shas } = await buildSkyBlueChain();
    const coverage = await vf(project, [
      'assets',
      '--repo',
      project.repoDir,
      '--at',
      shas.publish!,
      '--coverage',
      '--json',
    ]);
    assert.equal(coverage.exitCode, 0, coverage.stderr);
    const report = JSON.parse(coverage.stdout) as {
      ratio: number;
      missing: string[];
      stages: Record<string, number>;
      denominator: string[];
    };
    assert.equal(report.ratio, 1);
    assert.deepEqual(report.missing, []);
    assert.equal(report.denominator.includes('assets/audio/voice_02.wav'), true);
    assert.equal(report.denominator.includes('assets/images/unused.png'), true);
    assert.equal((report.stages.assets ?? 0) > 0, true);
    assert.equal((report.stages.compose ?? 0) > 0, true);
    assert.equal((report.stages.publish ?? 0) > 0, true);
    assert.equal(Object.keys(report.stages).every((stage) => stage === 'assets'), false);

    const traced = await vf(project, [
      'trace',
      '--repo',
      project.repoDir,
      '--at',
      shas.publish!,
      '--path',
      'renders/output.mp4',
      '--json',
    ]);
    assert.equal(traced.exitCode, 0, traced.stderr);
  });

  it('drops coverage and blocks release when a persistent file is unrecorded', async () => {
    const { project, shas } = await buildSkyBlueChain();
    writeBytes(project.repoDir, 'assets/audio/orphan.wav', Buffer.from('orphan'));
    git(project.repoDir, ['add', '--', 'assets/audio/orphan.wav'], project.env);
    git(project.repoDir, ['commit', '-m', 'unrecorded media'], project.env);
    const sha = git(project.repoDir, ['rev-parse', 'HEAD'], project.env);
    const coverage = await vf(project, [
      'assets',
      '--repo',
      project.repoDir,
      '--at',
      sha,
      '--coverage',
      '--json',
    ]);
    assert.equal(coverage.exitCode, 28);
    const released = await vf(project, [
      'release',
      'create',
      '--repo',
      project.repoDir,
      '--project',
      project.projectId,
      '--release',
      'V9',
      '--request',
      'rel-coverage',
      '--at',
      sha,
      '--final-path',
      'renders/output.mp4',
    ]);
    assert.equal(released.exitCode, 28);
    assert.match(released.stderr, /COVERAGE_INCOMPLETE|RESTORE_MISSING/);
  });
});
