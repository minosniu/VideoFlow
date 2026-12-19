import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  initReadyProject,
  makeTempProject,
  vf,
  writeBytes,
  writeCheckpoint,
} from './helpers/archive.js';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(TEST_DIR, '../..');

function readDoc(rel: string): string {
  return fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
}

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
    status: extra.status ?? 'succeeded',
    provider: extra.provider ?? 'local-ffmpeg',
    cost: extra.cost ?? { status: 'known', amountMillionths: 0, currency: 'USD' },
  };
}

describe('N5 receipt handoff', () => {
  it('requires begin/end receipts in the production brief and handoff template', () => {
    const production = readDoc('integrations/multica/production.md');
    const handoff = readDoc('integrations/multica/handoff.md');
    const workflow = readDoc('integrations/multica/workflow.md');
    const engineering = readDoc('integrations/multica/engineering.md');

    for (const text of [production, handoff, workflow, engineering]) {
      assert.match(text, /vf receipt begin/);
      assert.match(text, /vf receipt end/);
    }
    assert.match(production, /unknown/i);
    assert.match(production, /budget/i);
    assert.match(production, /unsettled/i);
    assert.match(production, /Do not start a paid call/i);
    assert.match(production, /automatically retry/i);
    assert.match(handoff, /cannot hand off/i);
    assert.match(handoff, /does not authorize a second paid call/i);
    assert.match(workflow, /Generic prerequisites/);
    assert.match(workflow, /Selected option B scope/);
    assert.match(workflow, /US\$5 media cap/);
    assert.match(workflow, /does not by itself configure providers/);
  });

  it('blocks handoff archive when a generated media receipt is missing', async () => {
    const project = makeTempProject();
    const base = await initReadyProject(project);
    writeCheckpoint(project.repoDir, project.projectId, 'assets');
    writeBytes(project.repoDir, 'assets/audio/voice_02.wav', Buffer.from('voice-two'));

    const missing = await vf(project, [
      'archive',
      '--repo',
      project.repoDir,
      '--project',
      project.projectId,
      '--stage',
      'assets',
      '--task',
      'task-assets-n5-missing',
      '--archive-task',
      'archive-assets-n5-missing',
      '--run',
      'assets-n5',
      '--base',
      base,
      '--paths',
      'assets/audio/voice_02.wav,checkpoint_assets.json',
    ]);
    assert.equal(missing.exitCode, 28);
    assert.match(missing.stderr, /RECEIPT_MISSING/);

    const beginFile = path.join(project.root, 'begin.json');
    fs.writeFileSync(
      beginFile,
      `${JSON.stringify(
        receipt(project.projectId, 'assets-n5', 'voice-02', {
          status: 'started',
          outputs: [],
        }),
        null,
        2,
      )}\n`,
    );
    const began = await vf(project, [
      'receipt',
      'begin',
      '--repo',
      project.repoDir,
      '--project',
      project.projectId,
      '--file',
      beginFile,
    ]);
    assert.equal(began.exitCode, 0, began.stderr);

    const stillMissing = await vf(project, [
      'archive',
      '--repo',
      project.repoDir,
      '--project',
      project.projectId,
      '--stage',
      'assets',
      '--task',
      'task-assets-n5-begin-only',
      '--archive-task',
      'archive-assets-n5-begin-only',
      '--run',
      'assets-n5',
      '--base',
      base,
      '--paths',
      'assets/audio/voice_02.wav,checkpoint_assets.json,videoflow/receipts/assets-n5/voice-02.json',
    ]);
    assert.equal(stillMissing.exitCode, 28);
    assert.match(stillMissing.stderr, /RECEIPT_UNFINISHED/);

    const endFile = path.join(project.root, 'end.json');
    fs.writeFileSync(
      endFile,
      `${JSON.stringify(receipt(project.projectId, 'assets-n5', 'voice-02'), null, 2)}\n`,
    );
    const ended = await vf(project, [
      'receipt',
      'end',
      '--repo',
      project.repoDir,
      '--project',
      project.projectId,
      '--file',
      endFile,
    ]);
    assert.equal(ended.exitCode, 0, ended.stderr);

    const archived = await vf(project, [
      'archive',
      '--repo',
      project.repoDir,
      '--project',
      project.projectId,
      '--stage',
      'assets',
      '--task',
      'task-assets-n5',
      '--archive-task',
      'archive-assets-n5',
      '--run',
      'assets-n5',
      '--base',
      base,
      '--paths',
      'assets/audio/voice_02.wav,checkpoint_assets.json,videoflow/receipts/assets-n5/voice-02.json',
      '--json',
    ]);
    assert.equal(archived.exitCode, 0, archived.stderr);
  });

  it('blocks handoff archive when a paid call is unsettled', async () => {
    const project = makeTempProject();
    const base = await initReadyProject(project);
    const authPath = path.join(project.repoDir, 'videoflow/authorizations/auth-001.json');
    const auth = JSON.parse(fs.readFileSync(authPath, 'utf8')) as { providers: string[] };
    auth.providers = [...auth.providers, 'acme'];
    fs.writeFileSync(authPath, `${JSON.stringify(auth, null, 2)}\n`);
    writeCheckpoint(project.repoDir, project.projectId, 'assets');
    writeBytes(project.repoDir, 'assets/audio/voice_02.wav', Buffer.from('voice-two'));

    const timeoutFile = path.join(project.root, 'timeout.json');
    fs.writeFileSync(
      timeoutFile,
      `${JSON.stringify(
        receipt(project.projectId, 'assets-n5-timeout', 'voice-02', {
          status: 'timeout',
          provider: 'acme',
          cost: { status: 'unsettled', currency: 'USD' },
        }),
        null,
        2,
      )}\n`,
    );
    const ended = await vf(project, [
      'receipt',
      'end',
      '--repo',
      project.repoDir,
      '--project',
      project.projectId,
      '--file',
      timeoutFile,
    ]);
    assert.equal(ended.exitCode, 0, ended.stderr);

    const blocked = await vf(project, [
      'archive',
      '--repo',
      project.repoDir,
      '--project',
      project.projectId,
      '--stage',
      'assets',
      '--task',
      'task-assets-n5-timeout',
      '--archive-task',
      'archive-assets-n5-timeout',
      '--run',
      'assets-n5-timeout',
      '--base',
      base,
      '--paths',
      'assets/audio/voice_02.wav,checkpoint_assets.json,videoflow/receipts/assets-n5-timeout/voice-02.json',
    ]);
    assert.equal(blocked.exitCode, 24);
    assert.match(blocked.stderr, /RECONCILIATION_REQUIRED/);
  });
});
