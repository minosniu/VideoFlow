import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { spawnSync } from 'node:child_process';
import { inspectRestoredMedia } from '../src/release/restore.js';
import {
  git,
  initReadyProject,
  makeTempProject,
  vf,
  writeBytes,
  writeCheckpoint,
} from './helpers/archive.js';
import { buildSkyBlueChain } from './helpers/sky-blue-chain.js';

describe('R13 restore-check', () => {
  it('restores media bytes into a fresh root and reports a missing LFS object', async () => {
    const project = makeTempProject();
    const base = await initReadyProject(project);
    writeCheckpoint(project.repoDir, project.projectId, 'assets');
    writeBytes(project.repoDir, 'assets/audio/voice_02.wav', Buffer.from('restore-me'));
    const receipt = {
      format: 1,
      projectId: project.projectId,
      runId: 'assets-01',
      opId: 'voice-02',
      tool: 'tts',
      inputs: [],
      outputs: [{ path: 'assets/audio/voice_02.wav' }],
      status: 'succeeded',
      provider: 'local-ffmpeg',
      cost: { status: 'known', amountMillionths: 0, currency: 'USD' },
    };
    const receiptFile = path.join(project.root, 'receipt.json');
    fs.writeFileSync(receiptFile, `${JSON.stringify(receipt, null, 2)}\n`);
    await vf(project, [
      'receipt',
      'end',
      '--repo',
      project.repoDir,
      '--project',
      project.projectId,
      '--file',
      receiptFile,
    ]);
    const archived = await vf(project, [
      'archive',
      '--repo',
      project.repoDir,
      '--project',
      project.projectId,
      '--stage',
      'assets',
      '--task',
      'task-assets-01',
      '--archive-task',
      'archive-assets-01',
      '--run',
      'assets-01',
      '--base',
      base,
      '--paths',
      'assets/audio/voice_02.wav,checkpoint_assets.json,videoflow/receipts/assets-01/voice-02.json',
      '--json',
    ]);
    assert.equal(archived.exitCode, 0, archived.stderr);
    const sha = (JSON.parse(archived.stdout) as { snapshotSha: string }).snapshotSha;

    const dest = path.join(project.root, 'restore-ok');
    const sourceRenamed = `${project.repoDir}-hidden`;
    const restored = await vf(project, [
      'restore-check',
      '--repo',
      project.repoDir,
      '--at',
      sha,
      '--dest',
      dest,
      '--json',
    ]);
    assert.equal(restored.exitCode, 0, restored.stderr);
    fs.renameSync(project.repoDir, sourceRenamed);
    assert.equal(fs.readFileSync(path.join(dest, 'assets/audio/voice_02.wav'), 'utf8'), 'restore-me');

    const pointer = git(dest, ['show', `${sha}:assets/audio/voice_02.wav`], project.env);
    const oid = /oid sha256:([0-9a-f]{64})/.exec(pointer)?.[1];
    assert.ok(oid);
    fs.unlinkSync(path.join(dest, '.git', 'lfs', 'objects', oid!.slice(0, 2), oid!.slice(2, 4), oid!));
    fs.unlinkSync(path.join(dest, 'assets/audio/voice_02.wav'));
    spawnSync('git', ['checkout', sha, '--', 'assets/audio/voice_02.wav'], {
      cwd: dest,
      env: project.env,
      encoding: 'utf8',
    });
    const items = inspectRestoredMedia(dest, sha, project.env);
    assert.equal(items.some((item) => item.availability !== 'present'), true);
    fs.renameSync(sourceRenamed, project.repoDir);
  });

  it('restores script, assets, and final snapshots into a fresh root', async () => {
    const { project, shas } = await buildSkyBlueChain();
    const cases = [
      { sha: shas.script!, file: 'artifacts/script.json' },
      { sha: shas.assets!, file: 'assets/audio/voice_02.wav' },
      { sha: shas.compose!, file: 'renders/output.mp4' },
    ];
    for (const item of cases) {
      const dest = path.join(project.root, `restore-${item.sha.slice(0, 8)}`);
      const restored = await vf(project, [
        'restore-check',
        '--repo',
        project.repoDir,
        '--at',
        item.sha,
        '--dest',
        dest,
        '--json',
      ]);
      assert.equal(restored.exitCode, 0, restored.stderr);
      assert.equal(fs.existsSync(path.join(dest, item.file)), true, item.file);
    }
    assert.equal(fs.readFileSync(path.join(project.root, `restore-${shas.assets!.slice(0, 8)}`, 'assets/audio/voice_02.wav'), 'utf8'), 'voice-two');
    assert.equal(fs.readFileSync(path.join(project.root, `restore-${shas.compose!.slice(0, 8)}`, 'renders/output.mp4'), 'utf8'), 'final-bytes');
  });
});
