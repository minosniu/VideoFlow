import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { assertExportDirInsideRepo } from '../src/archive/export-guard.js';
import { BlockedError } from '../src/errors.js';
import {
  initReadyProject,
  makeTempProject,
  vf,
  writeBytes,
  writeCheckpoint,
} from './helpers/archive.js';

describe('R7 export boundary', () => {
  it('rejects out-of-root paths and symlink escape', async () => {
    const project = makeTempProject();
    await initReadyProject(project);
    assert.throws(
      () => assertExportDirInsideRepo(project.repoDir, path.join(project.root, 'outside')),
      BlockedError,
    );
    const outside = path.join(project.root, 'outside-real');
    fs.mkdirSync(outside, { recursive: true });
    fs.symlinkSync(outside, path.join(project.repoDir, 'exports-link'));
    assert.throws(
      () => assertExportDirInsideRepo(project.repoDir, 'exports-link'),
      BlockedError,
    );
  });

  it('blocks an ignored export bundle and accepts an in-repo bundle', async () => {
    const project = makeTempProject();
    const base = await initReadyProject(project);
    writeCheckpoint(project.repoDir, project.projectId, 'publish');
    writeBytes(project.repoDir, 'exports/run-01/video/output.mp4', Buffer.from('mp4-bytes'));
    writeBytes(
      project.repoDir,
      'artifacts/publish_log.json',
      `${JSON.stringify({
        version: '1.0',
        entries: [{ platform: 'local', status: 'exported', timestamp: '2026-12-19T00:00:00Z', export_path: 'exports/run-01' }],
      })}\n`,
    );
    fs.appendFileSync(path.join(project.repoDir, '.gitignore'), 'exports/\n');
    const ignored = await vf(project, [
      'archive',
      '--repo',
      project.repoDir,
      '--project',
      project.projectId,
      '--stage',
      'publish',
      '--task',
      'task-publish-ignore',
      '--archive-task',
      'archive-publish-ignore',
      '--run',
      'publish-ignore',
      '--base',
      base,
      '--paths',
      'artifacts/publish_log.json,checkpoint_publish.json,.gitignore',
    ]);
    assert.equal(ignored.exitCode, 28);
    assert.match(ignored.stderr, /EXPORT_IGNORED|IGNORED_MEDIA/);

    fs.writeFileSync(
      path.join(project.repoDir, '.gitignore'),
      fs.readFileSync(path.join(project.repoDir, '.gitignore'), 'utf8').replace('exports/\n', ''),
    );
    const receipt = {
      format: 1,
      projectId: project.projectId,
      runId: 'publish-01',
      opId: 'export-01',
      tool: 'export_bundle',
      inputs: [],
      outputs: [{ path: 'exports/run-01/video/output.mp4' }],
      status: 'succeeded',
      provider: 'local-ffmpeg',
      cost: { status: 'known', amountMillionths: 0, currency: 'USD' },
    };
    const receiptFile = path.join(project.root, 'receipt-export.json');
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
    const ok = await vf(project, [
      'archive',
      '--repo',
      project.repoDir,
      '--project',
      project.projectId,
      '--stage',
      'publish',
      '--task',
      'task-publish-01',
      '--archive-task',
      'archive-publish-01',
      '--run',
      'publish-01',
      '--base',
      base,
      '--paths',
      'artifacts/publish_log.json,checkpoint_publish.json,exports/run-01/video/output.mp4,videoflow/receipts/publish-01/export-01.json,.gitignore',
      '--json',
    ]);
    assert.equal(ok.exitCode, 0, ok.stderr);
  });
});
