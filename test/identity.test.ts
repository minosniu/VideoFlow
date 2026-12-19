import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  initReadyProject,
  makeTempProject,
  vf,
  writeBytes,
  writeCheckpoint,
} from './helpers/archive.js';

async function archiveScenePlan(
  project: ReturnType<typeof makeTempProject>,
  base: string,
  runId: string,
  scenes: Array<Record<string, unknown>>,
) {
  writeCheckpoint(project.repoDir, project.projectId, 'scene_plan');
  writeBytes(
    project.repoDir,
    'artifacts/scene_plan.json',
    `${JSON.stringify({ version: '1.0', scenes })}\n`,
  );
  return vf(project, [
    'archive',
    '--repo',
    project.repoDir,
    '--project',
    project.projectId,
    '--stage',
    'scene_plan',
    '--task',
    `task-${runId}`,
    '--archive-task',
    `archive-${runId}`,
    '--run',
    runId,
    '--base',
    base,
    '--paths',
    'artifacts/scene_plan.json,checkpoint_scene_plan.json',
    '--json',
  ]);
}

describe('R9 identity mapping', () => {
  it('writes a golden mapping and keeps logical IDs after reorder', async () => {
    const project = makeTempProject();
    const base = await initReadyProject(project);
    const first = await archiveScenePlan(project, base, 'scene-plan-01', [
      { id: 'scene_01', type: 'animation', description: 'one', start_seconds: 0, end_seconds: 10, script_section_id: 'sec_01' },
      { id: 'scene_02', type: 'animation', description: 'two', start_seconds: 10, end_seconds: 20, script_section_id: 'sec_02' },
    ]);
    assert.equal(first.exitCode, 0, first.stderr);
    const identity = JSON.parse(
      fs.readFileSync(path.join(project.repoDir, 'videoflow/identity/initial-production/scene-plan-01.json'), 'utf8'),
    ) as { mappings: Array<{ logicalSceneId: string; sceneId: string; sectionId: string }> };
    assert.equal(identity.mappings[1]?.logicalSceneId, 'logical-sec_02');
    assert.equal(identity.mappings[1]?.sceneId, 'scene_02');
    const sha = (JSON.parse(first.stdout) as { snapshotSha: string }).snapshotSha;

    const reordered = await archiveScenePlan(project, sha, 'scene-plan-02', [
      { id: 'scene_02', type: 'animation', description: 'two', start_seconds: 0, end_seconds: 10, script_section_id: 'sec_02' },
      { id: 'scene_01', type: 'animation', description: 'one', start_seconds: 10, end_seconds: 20, script_section_id: 'sec_01' },
    ]);
    assert.equal(reordered.exitCode, 0, reordered.stderr);
    const next = JSON.parse(
      fs.readFileSync(path.join(project.repoDir, 'videoflow/identity/initial-production/scene-plan-02.json'), 'utf8'),
    ) as { mappings: Array<{ logicalSceneId: string; sceneId: string }> };
    assert.equal(next.mappings.find((item) => item.sceneId === 'scene_02')?.logicalSceneId, 'logical-sec_02');
  });

  it('blocks an ambiguous script_section_id', async () => {
    const project = makeTempProject();
    const base = await initReadyProject(project);
    const blocked = await archiveScenePlan(project, base, 'scene-plan-amb', [
      { id: 'scene_01', type: 'animation', description: 'one', start_seconds: 0, end_seconds: 10, script_section_id: 'sec_02' },
      { id: 'scene_02', type: 'animation', description: 'two', start_seconds: 10, end_seconds: 20, script_section_id: 'sec_02' },
    ]);
    assert.equal(blocked.exitCode, 28);
    assert.match(blocked.stderr, /IDENTITY_AMBIGUOUS/);
  });
});
