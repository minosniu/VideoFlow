import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { git, vf } from './helpers/archive.js';
import { buildEightStageProject } from './helpers/eight-stage.js';

const STAGES = [
  'research',
  'proposal',
  'script',
  'scene_plan',
  'assets',
  'edit',
  'compose',
  'publish',
] as const;

describe('P0-4 eight-stage handoff rehearsal', () => {
  it('archives all eight stages on a temporary repo and creates test release V9', async () => {
    const { project, shas } = await buildEightStageProject();
    for (const stage of STAGES) {
      assert.equal(typeof shas[stage], 'string');
      assert.equal(shas[stage]!.length, 40);
      const record = path.join(project.repoDir, 'videoflow', 'stages', `${stage === 'scene_plan' ? 'scene-plan' : stage}-01.json`);
      assert.equal(fs.existsSync(record), true, record);
    }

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
      'rel-eight-stage',
      '--at',
      shas.publish!,
      '--final-path',
      'renders/output.mp4',
      '--json',
    ]);
    assert.equal(released.exitCode, 0, released.stderr);
    assert.equal(git(project.repoDir, ['tag', '-l', 'V1'], project.env), '');
    assert.equal(git(project.repoDir, ['rev-parse', 'V9^{commit}'], project.env), shas.publish);

    const dest = path.join(project.root, 'restore-final');
    const restored = await vf(project, [
      'restore-check',
      '--repo',
      project.repoDir,
      '--at',
      shas.publish!,
      '--dest',
      dest,
      '--json',
    ]);
    assert.equal(restored.exitCode, 0, restored.stderr);
    assert.equal(fs.readFileSync(path.join(dest, 'renders/output.mp4'), 'utf8'), 'final-bytes');
  });
});
