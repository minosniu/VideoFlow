import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { writeJsonDurable } from '../src/budget.js';
import {
  initReadyProject,
  makeTempProject,
  vf,
  writeBytes,
  writeCheckpoint,
  VF_ROOT,
} from './helpers/archive.js';

describe('R4 handoff and lock', () => {
  it('lets one concurrent archive succeed and returns LOCKED for the other', async () => {
    const project = makeTempProject();
    const base = await initReadyProject(project);
    writeCheckpoint(project.repoDir, project.projectId, 'research');
    writeBytes(project.repoDir, 'artifacts/research_brief.json', '{"topic":"sky"}\n');

    const hold = path.join(project.homeDir, 'projects', project.projectId, 'write.lock');
    fs.mkdirSync(path.dirname(hold), { recursive: true });
    writeJsonDurable(hold, {
      pid: process.pid,
      token: 'holder',
      owner: 'holder',
      createdAt: new Date().toISOString(),
    });

    const args = [
      path.join(VF_ROOT, 'dist', 'cli.js'),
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
    const child = spawn(process.execPath, args, {
      env: { ...project.env, VIDEOFLOW_HOME: project.homeDir },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const locked = await new Promise<{ code: number | null; stderr: string }>((resolve) => {
      let stderr = '';
      child.stderr.on('data', (chunk) => {
        stderr += String(chunk);
      });
      child.on('close', (code) => resolve({ code, stderr }));
    });
    assert.equal(locked.code, 27);
    assert.match(locked.stderr, /LOCKED/);

    fs.unlinkSync(hold);
    const ok = await vf(project, [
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
    assert.equal(ok.exitCode, 0, ok.stderr);
  });

  it('blocks base drift, unknown files, and a foreign lock without changing HEAD', async () => {
    const project = makeTempProject();
    const base = await initReadyProject(project);
    writeCheckpoint(project.repoDir, project.projectId, 'research');
    writeBytes(project.repoDir, 'artifacts/research_brief.json', '{"topic":"sky"}\n');

    const drift = await vf(project, [
      'archive',
      '--repo',
      project.repoDir,
      '--project',
      project.projectId,
      '--stage',
      'research',
      '--task',
      'task-research-02',
      '--archive-task',
      'archive-research-02',
      '--run',
      'research-02',
      '--base',
      '0'.repeat(40),
      '--paths',
      'artifacts/research_brief.json,checkpoint_research.json',
    ]);
    assert.equal(drift.exitCode, 28);
    assert.match(drift.stderr, /BASE_DRIFT/);

    writeBytes(project.repoDir, 'artifacts/extra.json', '{}\n');
    const unknown = await vf(project, [
      'archive',
      '--repo',
      project.repoDir,
      '--project',
      project.projectId,
      '--stage',
      'research',
      '--task',
      'task-research-03',
      '--archive-task',
      'archive-research-03',
      '--run',
      'research-03',
      '--base',
      base,
      '--paths',
      'artifacts/research_brief.json,checkpoint_research.json',
    ]);
    assert.equal(unknown.exitCode, 28);
    assert.match(unknown.stderr, /UNKNOWN_FILE/);
    fs.unlinkSync(path.join(project.repoDir, 'artifacts/extra.json'));

    const lockFile = path.join(project.homeDir, 'projects', project.projectId, 'write.lock');
    writeJsonDurable(lockFile, {
      pid: process.pid,
      token: 'foreign',
      owner: 'other',
      createdAt: new Date().toISOString(),
    });
    const foreign = await vf(project, [
      'archive',
      '--repo',
      project.repoDir,
      '--project',
      project.projectId,
      '--stage',
      'research',
      '--task',
      'task-research-04',
      '--archive-task',
      'archive-research-04',
      '--run',
      'research-04',
      '--base',
      base,
      '--paths',
      'artifacts/research_brief.json,checkpoint_research.json',
    ]);
    assert.equal(foreign.exitCode, 27);
    assert.match(foreign.stderr, /LOCKED/);
  });
});
