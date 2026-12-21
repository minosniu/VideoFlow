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

  it('rejects fake evidence and digest-mismatched records', async () => {
    const { project, shas } = await buildSkyBlueChain();
    // 1. Fake evidence with no content digest
    writeBytes(project.repoDir, 'assets/audio/fake.wav', Buffer.from('fake-audio'));
    git(project.repoDir, ['add', '--', 'assets/audio/fake.wav'], project.env);
    git(project.repoDir, ['commit', '-m', 'add fake audio'], project.env);
    const baseSha = git(project.repoDir, ['rev-parse', 'HEAD'], project.env);
    const fakeStage = {
      format: 1,
      projectId: project.projectId,
      pipeline: 'animated-explainer',
      stage: 'evidence.import',
      attemptId: 'att-fake',
      changeId: 'chg-fake',
      taskId: 'task-fake',
      archiveTaskId: 'evidence-import-fake',
      runId: 'evidence-import-fake',
      retryCount: 0,
      baseSha,
      events: [
        {
          eventId: 'evidence-import-fake:1',
          action: 'import',
          inputs: [],
          path: 'assets/audio/fake.wav',
          evidence: ['x'],
        },
      ],
    };
    writeBytes(
      project.repoDir,
      'videoflow/stages/evidence-import-fake.json',
      Buffer.from(JSON.stringify(fakeStage, null, 2)),
    );
    git(project.repoDir, ['add', '--', 'videoflow/stages/evidence-import-fake.json'], project.env);
    git(project.repoDir, ['commit', '-m', 'add fake evidence'], project.env);
    const fakeSha = git(project.repoDir, ['rev-parse', 'HEAD'], project.env);
    const fakeCov = await vf(project, [
      'assets',
      '--repo',
      project.repoDir,
      '--at',
      fakeSha,
      '--coverage',
      '--json',
    ]);
    assert.equal(fakeCov.exitCode, 28);
    assert.equal(JSON.parse(fakeCov.stdout).missing.includes('assets/audio/fake.wav'), true);

    // 2. Digest mismatch (git blobId)
    const mismatchStage = {
      ...fakeStage,
      archiveTaskId: 'evidence-import-mismatch',
      runId: 'evidence-import-mismatch',
      events: [
        {
          eventId: 'evidence-import-mismatch:1',
          action: 'import',
          inputs: [],
          path: 'assets/audio/fake.wav',
          evidence: [`${baseSha}:assets/audio/fake.wav`],
          content: {
            storage: 'git',
            blobId: '0'.repeat(40),
            bytes: 10,
          },
        },
      ],
    };
    writeBytes(
      project.repoDir,
      'videoflow/stages/evidence-import-mismatch.json',
      Buffer.from(JSON.stringify(mismatchStage, null, 2)),
    );
    git(project.repoDir, ['add', '--', 'videoflow/stages/evidence-import-mismatch.json'], project.env);
    git(project.repoDir, ['commit', '-m', 'add mismatch evidence'], project.env);
    const mismatchSha = git(project.repoDir, ['rev-parse', 'HEAD'], project.env);
    const mismatchCov = await vf(project, [
      'assets',
      '--repo',
      project.repoDir,
      '--at',
      mismatchSha,
      '--coverage',
      '--json',
    ]);
    assert.equal(mismatchCov.exitCode, 28);
    assert.equal(JSON.parse(mismatchCov.stdout).missing.includes('assets/audio/fake.wav'), true);

    // 3. Valid commit:path evidence matching the blob passes
    const validStage = {
      ...fakeStage,
      archiveTaskId: 'evidence-import-valid',
      runId: 'evidence-import-valid',
      events: [
        {
          eventId: 'evidence-import-valid:1',
          action: 'import',
          inputs: [],
          path: 'assets/audio/fake.wav',
          evidence: [`${baseSha}:assets/audio/fake.wav`],
        },
      ],
    };
    writeBytes(
      project.repoDir,
      'videoflow/stages/evidence-import-valid.json',
      Buffer.from(JSON.stringify(validStage, null, 2)),
    );
    git(project.repoDir, ['add', '--', 'videoflow/stages/evidence-import-valid.json'], project.env);
    git(project.repoDir, ['commit', '-m', 'add valid evidence'], project.env);
    const validSha = git(project.repoDir, ['rev-parse', 'HEAD'], project.env);
    const validCov = await vf(project, [
      'assets',
      '--repo',
      project.repoDir,
      '--at',
      validSha,
      '--coverage',
      '--json',
    ]);
    assert.equal(validCov.exitCode, 0, validCov.stderr);
    assert.equal(JSON.parse(validCov.stdout).ratio, 1);
  });
});
