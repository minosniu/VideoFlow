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

async function archiveResearch(project: ReturnType<typeof makeTempProject>, base: string) {
  writeCheckpoint(project.repoDir, project.projectId, 'research');
  writeBytes(project.repoDir, 'artifacts/research_brief.json', '{"topic":"sky"}\n');
  const result = await vf(project, [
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
  assert.equal(result.exitCode, 0, result.stderr);
  return (JSON.parse(result.stdout) as { snapshotSha: string }).snapshotSha;
}

describe('R6 stage archive', () => {
  it('archives text, then media, then same-path replace, then rename reuse', async () => {
    const project = makeTempProject();
    let base = await initReadyProject(project);
    base = await archiveResearch(project, base);

    const textShow = git(project.repoDir, ['show', `${base}:artifacts/research_brief.json`], project.env);
    assert.match(textShow, /sky/);

    writeCheckpoint(project.repoDir, project.projectId, 'assets');
    writeBytes(project.repoDir, 'assets/audio/voice_02.wav', Buffer.from('voice-one'));
    const receipt = {
      format: 1,
      projectId: project.projectId,
      runId: 'assets-01',
      opId: 'voice-02',
      tool: 'tts',
      inputs: [],
      outputs: [{ path: 'assets/audio/voice_02.wav', contentId: 'sha256:pending' }],
      status: 'succeeded',
      provider: 'local-ffmpeg',
      cost: { status: 'known', amountMillionths: 0, currency: 'USD' },
    };
    const receiptFile = path.join(project.root, 'receipt-voice.json');
    fs.writeFileSync(receiptFile, `${JSON.stringify(receipt, null, 2)}\n`);
    const ended = await vf(project, [
      'receipt',
      'end',
      '--repo',
      project.repoDir,
      '--project',
      project.projectId,
      '--file',
      receiptFile,
    ]);
    assert.equal(ended.exitCode, 0, ended.stderr);

    const media = await vf(project, [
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
    assert.equal(media.exitCode, 0, media.stderr);
    const mediaSha = (JSON.parse(media.stdout) as { snapshotSha: string }).snapshotSha;
    const pointer = git(project.repoDir, ['show', `${mediaSha}:assets/audio/voice_02.wav`], project.env);
    assert.match(pointer, /git-lfs.github.com\/spec\/v1/);
    const restored = git(project.repoDir, ['checkout', mediaSha, '--', 'assets/audio/voice_02.wav'], project.env);
    void restored;
    assert.equal(fs.readFileSync(path.join(project.repoDir, 'assets/audio/voice_02.wav'), 'utf8'), 'voice-one');

    writeBytes(project.repoDir, 'assets/audio/voice_02.wav', Buffer.from('voice-two'));
    const receipt2 = { ...receipt, runId: 'assets-02', opId: 'voice-02b' };
    const receiptFile2 = path.join(project.root, 'receipt-voice2.json');
    fs.writeFileSync(receiptFile2, `${JSON.stringify(receipt2, null, 2)}\n`);
    assert.equal(
      (
        await vf(project, [
          'receipt',
          'end',
          '--repo',
          project.repoDir,
          '--project',
          project.projectId,
          '--file',
          receiptFile2,
        ])
      ).exitCode,
      0,
    );
    const replaced = await vf(project, [
      'archive',
      '--repo',
      project.repoDir,
      '--project',
      project.projectId,
      '--stage',
      'assets',
      '--task',
      'task-assets-02',
      '--archive-task',
      'archive-assets-02',
      '--run',
      'assets-02',
      '--base',
      mediaSha,
      '--paths',
      'assets/audio/voice_02.wav,videoflow/receipts/assets-02/voice-02b.json',
      '--json',
    ]);
    assert.equal(replaced.exitCode, 0, replaced.stderr);
    const replacedSha = (JSON.parse(replaced.stdout) as { snapshotSha: string }).snapshotSha;
    git(project.repoDir, ['checkout', replacedSha, '--', 'assets/audio/voice_02.wav'], project.env);
    assert.equal(fs.readFileSync(path.join(project.repoDir, 'assets/audio/voice_02.wav'), 'utf8'), 'voice-two');
    git(project.repoDir, ['checkout', mediaSha, '--', 'assets/audio/voice_02.wav'], project.env);
    assert.equal(fs.readFileSync(path.join(project.repoDir, 'assets/audio/voice_02.wav'), 'utf8'), 'voice-one');
    git(project.repoDir, ['checkout', replacedSha, '--', 'assets/audio/voice_02.wav'], project.env);

    fs.renameSync(
      path.join(project.repoDir, 'assets/audio/voice_02.wav'),
      path.join(project.repoDir, 'assets/audio/voice_02_take2.wav'),
    );
    const receipt3 = {
      ...receipt,
      runId: 'assets-03',
      opId: 'voice-02c',
      outputs: [{ path: 'assets/audio/voice_02_take2.wav' }],
    };
    const receiptFile3 = path.join(project.root, 'receipt-voice3.json');
    fs.writeFileSync(receiptFile3, `${JSON.stringify(receipt3, null, 2)}\n`);
    assert.equal(
      (
        await vf(project, [
          'receipt',
          'end',
          '--repo',
          project.repoDir,
          '--project',
          project.projectId,
          '--file',
          receiptFile3,
        ])
      ).exitCode,
      0,
    );
    const renamed = await vf(project, [
      'archive',
      '--repo',
      project.repoDir,
      '--project',
      project.projectId,
      '--stage',
      'assets',
      '--task',
      'task-assets-03',
      '--archive-task',
      'archive-assets-03',
      '--run',
      'assets-03',
      '--base',
      replacedSha,
      '--paths',
      'assets/audio/voice_02.wav,assets/audio/voice_02_take2.wav,videoflow/receipts/assets-03/voice-02c.json',
      '--json',
    ]);
    assert.equal(renamed.exitCode, 0, renamed.stderr);
  });

  it('blocks ignored media, tampered LFS objects, and never stages .env', async () => {
    const project = makeTempProject();
    const base = await initReadyProject(project);
    writeCheckpoint(project.repoDir, project.projectId, 'assets');
    writeBytes(project.repoDir, 'assets/audio/hidden.wav', Buffer.from('hidden'));
    fs.appendFileSync(path.join(project.repoDir, '.gitignore'), '*.wav\n');
    const ignored = await vf(project, [
      'archive',
      '--repo',
      project.repoDir,
      '--project',
      project.projectId,
      '--stage',
      'assets',
      '--task',
      'task-assets-ignore',
      '--archive-task',
      'archive-assets-ignore',
      '--run',
      'assets-ignore',
      '--base',
      base,
      '--paths',
      'checkpoint_assets.json,.gitignore',
    ]);
    assert.equal(ignored.exitCode, 28);
    assert.match(ignored.stderr, /IGNORED_MEDIA/);

    fs.unlinkSync(path.join(project.repoDir, 'assets/audio/hidden.wav'));
    fs.writeFileSync(path.join(project.repoDir, '.gitignore'), fs.readFileSync(path.join(project.repoDir, '.gitignore'), 'utf8').replace('*.wav\n', ''));
    writeBytes(project.repoDir, '.env', 'SECRET=1\n');
    writeBytes(project.repoDir, 'assets/audio/voice_02.wav', Buffer.from('voice-one'));
    const receipt = {
      format: 1,
      projectId: project.projectId,
      runId: 'assets-env',
      opId: 'voice-02',
      tool: 'tts',
      inputs: [],
      outputs: [{ path: 'assets/audio/voice_02.wav' }],
      status: 'succeeded',
      provider: 'local-ffmpeg',
      cost: { status: 'known', amountMillionths: 0, currency: 'USD' },
    };
    const receiptFile = path.join(project.root, 'receipt-env.json');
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
      'task-assets-env',
      '--archive-task',
      'archive-assets-env',
      '--run',
      'assets-env',
      '--base',
      base,
      '--paths',
      'assets/audio/voice_02.wav,checkpoint_assets.json,videoflow/receipts/assets-env/voice-02.json,.gitignore',
      '--json',
    ]);
    assert.equal(archived.exitCode, 0, archived.stderr);
    const tracked = git(project.repoDir, ['ls-files'], project.env);
    assert.equal(tracked.split('\n').includes('.env'), false);

    const sha = (JSON.parse(archived.stdout) as { snapshotSha: string }).snapshotSha;
    const pointer = git(project.repoDir, ['show', `${sha}:assets/audio/voice_02.wav`], project.env);
    const oid = /oid sha256:([0-9a-f]{64})/.exec(pointer)?.[1];
    assert.ok(oid);
    const objectPath = path.join(project.repoDir, '.git', 'lfs', 'objects', oid!.slice(0, 2), oid!.slice(2, 4), oid!);
    fs.writeFileSync(objectPath, 'tampered');
    writeBytes(project.repoDir, 'assets/audio/voice_03.wav', Buffer.from('voice-three'));
    const receiptTamper = {
      ...receipt,
      runId: 'assets-tamper',
      opId: 'voice-03',
      outputs: [{ path: 'assets/audio/voice_03.wav' }],
    };
    const tamperFile = path.join(project.root, 'receipt-tamper.json');
    fs.writeFileSync(tamperFile, `${JSON.stringify(receiptTamper, null, 2)}\n`);
    await vf(project, [
      'receipt',
      'end',
      '--repo',
      project.repoDir,
      '--project',
      project.projectId,
      '--file',
      tamperFile,
    ]);
    // Tamper is detected on the previously archived object when verifying a new add of the same bytes is not required;
    // verify the existing object mismatch by re-adding the original path after rewrite.
    writeBytes(project.repoDir, 'assets/audio/voice_02.wav', Buffer.from('voice-one'));
    const tampered = await vf(project, [
      'archive',
      '--repo',
      project.repoDir,
      '--project',
      project.projectId,
      '--stage',
      'assets',
      '--task',
      'task-assets-tamper',
      '--archive-task',
      'archive-assets-tamper',
      '--run',
      'assets-tamper',
      '--base',
      sha,
      '--paths',
      'assets/audio/voice_02.wav,assets/audio/voice_03.wav,videoflow/receipts/assets-tamper/voice-03.json',
    ]);
    assert.equal(tampered.exitCode, 28);
    assert.match(tampered.stderr, /LFS_OBJECT_TAMPERED|LFS_DIGEST_MISMATCH/);
  });
});
