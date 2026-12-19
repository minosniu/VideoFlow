import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { readLedger } from '../src/state/store.js';
import {
  git,
  initReadyProject,
  makeTempProject,
  vf,
  writeBytes,
  writeCheckpoint,
} from './helpers/archive.js';

function receipt(
  projectId: string,
  runId: string,
  opId: string,
  extra: Record<string, unknown> = {},
) {
  return {
    format: 1,
    projectId,
    runId,
    opId,
    tool: extra.tool ?? 'tts',
    inputs: extra.inputs ?? [],
    outputs: extra.outputs ?? [{ path: 'assets/audio/voice_02.wav' }],
    status: extra.status ?? 'started',
    provider: extra.provider ?? 'local-ffmpeg',
    cost: extra.cost ?? { status: 'known', amountMillionths: 0, currency: 'USD' },
  };
}

async function writeReceiptFile(
  project: ReturnType<typeof makeTempProject>,
  name: string,
  body: Record<string, unknown>,
  phase: 'begin' | 'end',
) {
  const file = path.join(project.root, name);
  fs.writeFileSync(file, `${JSON.stringify(body, null, 2)}\n`);
  return vf(project, [
    'receipt',
    phase,
    '--repo',
    project.repoDir,
    '--project',
    project.projectId,
    '--file',
    file,
  ]);
}

async function archiveAssets(
  project: ReturnType<typeof makeTempProject>,
  base: string,
  runId: string,
) {
  return vf(project, [
    'archive',
    '--repo',
    project.repoDir,
    '--project',
    project.projectId,
    '--stage',
    'assets',
    '--task',
    `task-${runId}`,
    '--archive-task',
    `archive-${runId}`,
    '--run',
    runId,
    '--base',
    base,
    '--paths',
    `assets/audio/voice_02.wav,checkpoint_assets.json,videoflow/receipts/${runId}/voice-02.json`,
    '--json',
  ]);
}

async function archivePublishReady(project: ReturnType<typeof makeTempProject>): Promise<string> {
  let base = await initReadyProject(project);
  writeCheckpoint(project.repoDir, project.projectId, 'compose');
  writeBytes(project.repoDir, 'renders/output.mp4', Buffer.from('final-bytes'));
  const compose = await writeReceiptFile(
    project,
    'compose.json',
    receipt(project.projectId, 'compose-01', 'render-01', {
      tool: 'ffmpeg',
      outputs: [{ path: 'renders/output.mp4' }],
      status: 'succeeded',
    }),
    'end',
  );
  assert.equal(compose.exitCode, 0, compose.stderr);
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
  const exported = await writeReceiptFile(
    project,
    'publish.json',
    receipt(project.projectId, 'publish-01', 'export-01', {
      tool: 'export_bundle',
      outputs: [{ path: 'exports/run-01/video/output.mp4' }],
      status: 'succeeded',
    }),
    'end',
  );
  assert.equal(exported.exitCode, 0, exported.stderr);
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

describe('provider authorization', () => {
  it('allows a listed provider through begin, archive, and a test release', async () => {
    const project = makeTempProject();
    const sha = await archivePublishReady(project);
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
      'rel-provider-allow',
      '--at',
      sha,
      '--final-path',
      'renders/output.mp4',
      '--json',
    ]);
    assert.equal(created.exitCode, 0, created.stderr);
    assert.equal(git(project.repoDir, ['tag', '--list', 'V1'], project.env), '');
  });

  it('refuses an unlisted provider at receipt begin even when cost is zero, with no side effects', async () => {
    const project = makeTempProject();
    await initReadyProject(project);
    const head = git(project.repoDir, ['rev-parse', 'HEAD'], project.env);
    const denied = await writeReceiptFile(
      project,
      'denied.json',
      receipt(project.projectId, 'assets-deny', 'voice-02', {
        provider: 'unlisted-tts',
        cost: { status: 'known', amountMillionths: 0, currency: 'USD' },
      }),
      'begin',
    );
    assert.equal(denied.exitCode, 28);
    assert.match(denied.stderr, /PROVIDER_UNAUTHORIZED/);
    assert.equal(
      fs.existsSync(path.join(project.repoDir, 'videoflow/receipts/assets-deny/voice-02.json')),
      false,
    );
    assert.equal(readLedger(project.homeDir, project.projectId).entries.length, 0);
    assert.equal(git(project.repoDir, ['rev-parse', 'HEAD'], project.env), head);
    assert.equal(git(project.repoDir, ['tag', '--list'], project.env), '');
  });

  it('blocks archive when an authorized receipt is replaced with an unlisted provider', async () => {
    const project = makeTempProject();
    const base = await initReadyProject(project);
    writeCheckpoint(project.repoDir, project.projectId, 'assets');
    writeBytes(project.repoDir, 'assets/audio/voice_02.wav', Buffer.from('voice-two'));
    const began = await writeReceiptFile(
      project,
      'begin.json',
      receipt(project.projectId, 'assets-replace', 'voice-02'),
      'begin',
    );
    assert.equal(began.exitCode, 0, began.stderr);
    const ended = await writeReceiptFile(
      project,
      'end.json',
      receipt(project.projectId, 'assets-replace', 'voice-02', { status: 'succeeded' }),
      'end',
    );
    assert.equal(ended.exitCode, 0, ended.stderr);

    const receiptPath = path.join(
      project.repoDir,
      'videoflow/receipts/assets-replace/voice-02.json',
    );
    const replaced = JSON.parse(fs.readFileSync(receiptPath, 'utf8')) as { provider: string };
    replaced.provider = 'unlisted-tts';
    fs.writeFileSync(receiptPath, `${JSON.stringify(replaced, null, 2)}\n`);

    const head = git(project.repoDir, ['rev-parse', 'HEAD'], project.env);
    const archived = await archiveAssets(project, base, 'assets-replace');
    assert.equal(archived.exitCode, 28);
    assert.match(archived.stderr, /PROVIDER_UNAUTHORIZED/);
    assert.equal(git(project.repoDir, ['rev-parse', 'HEAD'], project.env), head);
  });

  it('blocks release when a snapshot receipt is replaced, and writes no tag', async () => {
    const project = makeTempProject();
    const sha = await archivePublishReady(project);
    const receiptPath = path.join(project.repoDir, 'videoflow/receipts/publish-01/export-01.json');
    const replaced = JSON.parse(fs.readFileSync(receiptPath, 'utf8')) as { provider: string };
    replaced.provider = 'unlisted-tts';
    fs.writeFileSync(receiptPath, `${JSON.stringify(replaced, null, 2)}\n`);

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
      'rel-provider-replaced',
      '--at',
      sha,
      '--final-path',
      'renders/output.mp4',
      '--json',
    ]);
    assert.equal(created.exitCode, 28);
    assert.match(created.stderr, /PROVIDER_UNAUTHORIZED/);
    assert.equal(git(project.repoDir, ['tag', '--list', 'V9'], project.env), '');
    assert.equal(git(project.repoDir, ['tag', '--list', 'V1'], project.env), '');
    assert.equal(git(project.repoDir, ['rev-parse', 'HEAD'], project.env), sha);
  });
});
