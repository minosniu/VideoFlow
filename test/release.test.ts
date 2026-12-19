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

async function archiveFinal(project: ReturnType<typeof makeTempProject>): Promise<string> {
  let base = await initReadyProject(project);
  writeCheckpoint(project.repoDir, project.projectId, 'compose');
  writeBytes(project.repoDir, 'renders/output.mp4', Buffer.from('final-bytes'));
  const receipt = {
    format: 1,
    projectId: project.projectId,
    runId: 'compose-01',
    opId: 'render-01',
    tool: 'ffmpeg',
    inputs: [],
    outputs: [{ path: 'renders/output.mp4' }],
    status: 'succeeded',
    provider: 'local-ffmpeg',
    cost: { status: 'known', amountMillionths: 0, currency: 'USD' },
  };
  const receiptFile = path.join(project.root, 'compose.json');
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
    'compose',
    '--task',
    'task-compose-01',
    '--archive-task',
    'archive-compose-01',
    '--run',
    'compose-01',
    '--base',
    base,
    '--paths',
    'renders/output.mp4,checkpoint_compose.json,videoflow/receipts/compose-01/render-01.json',
    '--json',
  ]);
  assert.equal(archived.exitCode, 0, archived.stderr);
  base = (JSON.parse(archived.stdout) as { snapshotSha: string }).snapshotSha;

  writeCheckpoint(project.repoDir, project.projectId, 'publish');
  writeBytes(project.repoDir, 'exports/run-01/video/output.mp4', Buffer.from('final-bytes'));
  writeBytes(
    project.repoDir,
    'artifacts/publish_log.json',
    `${JSON.stringify({
      version: '1.0',
      entries: [{ platform: 'local', status: 'exported', timestamp: '2026-12-19T00:00:00Z', export_path: 'exports/run-01' }],
    })}\n`,
  );
  const exportReceipt = {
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
  const exportFile = path.join(project.root, 'publish.json');
  fs.writeFileSync(exportFile, `${JSON.stringify(exportReceipt, null, 2)}\n`);
  await vf(project, [
    'receipt',
    'end',
    '--repo',
    project.repoDir,
    '--project',
    project.projectId,
    '--file',
    exportFile,
  ]);
  const published = await vf(project, [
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
    'exports/run-01/video/output.mp4,artifacts/publish_log.json,checkpoint_publish.json,videoflow/receipts/publish-01/export-01.json',
    '--json',
  ]);
  assert.equal(published.exitCode, 0, published.stderr);
  return (JSON.parse(published.stdout) as { snapshotSha: string }).snapshotSha;
}

describe('R12 test release', () => {
  it('creates a test release, treats retry as receipt-only, and conflicts on a different target', async () => {
    const project = makeTempProject();
    const sha = await archiveFinal(project);
    const created = await vf(project, [
      'release',
      'create',
      '--repo',
      project.repoDir,
      '--project',
      project.projectId,
      '--release',
      'V9',
      '--request',
      'rel-req-1',
      '--at',
      sha,
      '--final-path',
      'renders/output.mp4',
      '--json',
    ]);
    assert.equal(created.exitCode, 0, created.stderr);
    const first = JSON.parse(created.stdout) as { tagObjectId: string; reused: boolean };
    assert.equal(first.reused, false);

    const retry = await vf(project, [
      'release',
      'create',
      '--repo',
      project.repoDir,
      '--project',
      project.projectId,
      '--release',
      'V9',
      '--request',
      'rel-req-1',
      '--at',
      sha,
      '--final-path',
      'renders/output.mp4',
      '--json',
    ]);
    assert.equal(retry.exitCode, 0, retry.stderr);
    assert.equal((JSON.parse(retry.stdout) as { reused: boolean }).reused, true);

    writeCheckpoint(project.repoDir, project.projectId, 'research');
    writeBytes(project.repoDir, 'artifacts/research_brief.json', '{"topic":"later"}\n');
    const later = await vf(project, [
      'archive',
      '--repo',
      project.repoDir,
      '--project',
      project.projectId,
      '--stage',
      'research',
      '--task',
      'task-research-later',
      '--archive-task',
      'archive-research-later',
      '--run',
      'research-later',
      '--base',
      sha,
      '--paths',
      'artifacts/research_brief.json,checkpoint_research.json',
      '--json',
    ]);
    assert.equal(later.exitCode, 0, later.stderr);
    const laterSha = (JSON.parse(later.stdout) as { snapshotSha: string }).snapshotSha;
    const conflict = await vf(project, [
      'release',
      'create',
      '--repo',
      project.repoDir,
      '--project',
      project.projectId,
      '--release',
      'V9',
      '--request',
      'rel-req-2',
      '--at',
      laterSha,
      '--final-path',
      'renders/output.mp4',
    ]);
    assert.equal(conflict.exitCode, 30);
    assert.match(conflict.stderr, /CONFLICT/);
    assert.equal(git(project.repoDir, ['rev-parse', 'V9^{commit}'], project.env), sha);

    git(project.repoDir, ['tag', '-d', 'V9'], project.env);
    git(project.repoDir, ['tag', '-a', 'V9', laterSha, '-m', '{"moved":true}'], project.env);
    const moved = await vf(project, [
      'release',
      'verify',
      '--repo',
      project.repoDir,
      '--release',
      'V9',
    ]);
    assert.equal(moved.exitCode, 28);
    assert.match(moved.stderr, /RELEASE_MOVED|RELEASE_BODY/);
  });

  it('refuses real V1 and export-only authorization', async () => {
    const project = makeTempProject();
    const sha = await archiveFinal(project);
    const reserved = await vf(project, [
      'release',
      'create',
      '--repo',
      project.repoDir,
      '--project',
      project.projectId,
      '--release',
      'V1',
      '--request',
      'rel-v1',
      '--at',
      sha,
      '--final-path',
      'renders/output.mp4',
    ]);
    assert.equal(reserved.exitCode, 28);
    assert.match(reserved.stderr, /REAL_V1_RESERVED/);

    const authPath = path.join(project.repoDir, 'videoflow/authorizations/auth-001.json');
    const auth = JSON.parse(fs.readFileSync(authPath, 'utf8')) as { localRelease: boolean };
    auth.localRelease = false;
    fs.writeFileSync(authPath, `${JSON.stringify(auth, null, 2)}\n`);
    const denied = await vf(project, [
      'release',
      'create',
      '--repo',
      project.repoDir,
      '--project',
      project.projectId,
      '--release',
      'V8',
      '--request',
      'rel-export-only',
      '--at',
      sha,
      '--final-path',
      'renders/output.mp4',
    ]);
    assert.equal(denied.exitCode, 28);
    assert.match(denied.stderr, /LOCAL_RELEASE_UNAUTHORIZED/);
  });
});
