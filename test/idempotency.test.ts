import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  git,
  initReadyProject,
  makeTempProject,
  vf,
  writeBytes,
  writeCheckpoint,
} from './helpers/archive.js';

describe('R5 idempotency and recovery', () => {
  it('reuses the same snapshot for the same task digest and blocks a changed digest', async () => {
    const project = makeTempProject();
    const base = await initReadyProject(project);
    writeCheckpoint(project.repoDir, project.projectId, 'research');
    writeBytes(project.repoDir, 'artifacts/research_brief.json', '{"topic":"sky"}\n');
    const args = [
      'archive',
      '--repo',
      project.repoDir,
      '--project',
      project.projectId,
      '--stage',
      'research',
      '--task',
      'task-research-01',
      '--archive-task',
      'archive-research-01',
      '--run',
      'research-01',
      '--base',
      base,
      '--paths',
      'artifacts/research_brief.json,checkpoint_research.json',
      '--json',
    ];
    const first = await vf(project, args);
    assert.equal(first.exitCode, 0, first.stderr);
    const firstSha = (JSON.parse(first.stdout) as { snapshotSha: string }).snapshotSha;
    const second = await vf(project, args);
    assert.equal(second.exitCode, 0, second.stderr);
    const secondPayload = JSON.parse(second.stdout) as { snapshotSha: string; reused: boolean };
    assert.equal(secondPayload.snapshotSha, firstSha);
    assert.equal(secondPayload.reused, true);
    assert.equal(git(project.repoDir, ['rev-parse', 'HEAD'], project.env), firstSha);

    writeBytes(project.repoDir, 'artifacts/research_brief.json', '{"topic":"changed"}\n');
    const mismatch = await vf(project, args);
    assert.equal(mismatch.exitCode, 28);
    assert.match(mismatch.stderr, /TASK_DIGEST_MISMATCH/);
  });

  it('recovers the snapshot SHA from the stage record after home state is removed', async () => {
    const project = makeTempProject();
    const base = await initReadyProject(project);
    writeCheckpoint(project.repoDir, project.projectId, 'research');
    writeBytes(project.repoDir, 'artifacts/research_brief.json', '{"topic":"sky"}\n');
    const archived = await vf(project, [
      'archive',
      '--repo',
      project.repoDir,
      '--project',
      project.projectId,
      '--stage',
      'research',
      '--task',
      'task-research-01',
      '--archive-task',
      'archive-research-01',
      '--run',
      'research-01',
      '--base',
      base,
      '--paths',
      'artifacts/research_brief.json,checkpoint_research.json',
      '--json',
    ]);
    const sha = (JSON.parse(archived.stdout) as { snapshotSha: string }).snapshotSha;
    fs.rmSync(path.join(project.homeDir, 'projects', project.projectId, 'tasks'), {
      recursive: true,
      force: true,
    });
    const status = await vf(project, [
      'status',
      '--repo',
      project.repoDir,
      '--project',
      project.projectId,
      '--task',
      'task-research-01',
      '--run',
      'research-01',
      '--json',
    ]);
    assert.equal(status.exitCode, 0, status.stderr);
    const payload = JSON.parse(status.stdout) as { snapshotSha: string; recovered: boolean };
    assert.equal(payload.snapshotSha, sha);
    assert.equal(payload.recovered, true);
  });
});
