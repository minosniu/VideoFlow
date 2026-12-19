import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { readLedger } from '../src/state/store.js';
import {
  initReadyProject,
  makeTempProject,
  vf,
  writeBytes,
  writeCheckpoint,
} from './helpers/archive.js';

function receipt(projectId: string, runId: string, opId: string, extra: Record<string, unknown> = {}) {
  return {
    format: 1,
    projectId,
    runId,
    opId,
    tool: 'tts',
    inputs: extra.inputs ?? [],
    outputs: extra.outputs ?? [{ path: 'assets/audio/voice_02.wav' }],
    status: extra.status ?? 'succeeded',
    provider: extra.provider ?? 'local-ffmpeg',
    account: extra.account,
    cost: extra.cost ?? { status: 'known', amountMillionths: 0, currency: 'USD' },
  };
}

describe('R8 receipts and cost', () => {
  it('archives from receipts when native events are absent, and blocks a missing receipt', async () => {
    const project = makeTempProject();
    const base = await initReadyProject(project);
    writeCheckpoint(project.repoDir, project.projectId, 'assets');
    writeBytes(project.repoDir, 'assets/audio/voice_02.wav', Buffer.from('voice'));
    const missing = await vf(project, [
      'archive',
      '--repo',
      project.repoDir,
      '--project',
      project.projectId,
      '--stage',
      'assets',
      '--task',
      'task-assets-missing',
      '--archive-task',
      'archive-assets-missing',
      '--run',
      'assets-missing',
      '--base',
      base,
      '--paths',
      'assets/audio/voice_02.wav,checkpoint_assets.json',
    ]);
    assert.equal(missing.exitCode, 28);
    assert.match(missing.stderr, /RECEIPT_MISSING/);

    const file = path.join(project.root, 'receipt.json');
    fs.writeFileSync(file, `${JSON.stringify(receipt(project.projectId, 'assets-01', 'voice-02'), null, 2)}\n`);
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
          file,
        ])
      ).exitCode,
      0,
    );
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
    assert.equal(fs.existsSync(path.join(project.repoDir, 'events.jsonl')), false);
  });

  it('keeps cache reuse, two identical-content transactions, unsettled timeout, and redacts secrets', async () => {
    const project = makeTempProject();
    await initReadyProject(project);
    const authPath = path.join(project.repoDir, 'videoflow/authorizations/auth-001.json');
    const auth = JSON.parse(fs.readFileSync(authPath, 'utf8')) as { providers: string[] };
    auth.providers = [...auth.providers, 'acme'];
    fs.writeFileSync(authPath, `${JSON.stringify(auth, null, 2)}\n`);
    const first = receipt(project.projectId, 'assets-01', 'gen-1', {
      provider: 'acme',
      account: 'acct-1',
      cost: { status: 'known', amountMillionths: 150000, currency: 'USD', transactionId: 'txn-1' },
    });
    const reuse = receipt(project.projectId, 'assets-02', 'reuse-1', {
      inputs: [{ path: 'assets/audio/voice_02.wav', contentId: 'sha256:abc' }],
      provider: 'acme',
      cost: { status: 'known', amountMillionths: 0, currency: 'USD' },
    });
    const secondTxn = receipt(project.projectId, 'assets-03', 'gen-2', {
      provider: 'acme',
      account: 'acct-1',
      cost: { status: 'known', amountMillionths: 150000, currency: 'USD', transactionId: 'txn-2' },
    });
    for (const [name, body] of [
      ['r1.json', first],
      ['r2.json', reuse],
      ['r3.json', secondTxn],
    ] as const) {
      const file = path.join(project.root, name);
      fs.writeFileSync(file, `${JSON.stringify(body, null, 2)}\n`);
      const result = await vf(project, [
        'receipt',
        'end',
        '--repo',
        project.repoDir,
        '--project',
        project.projectId,
        '--file',
        file,
      ]);
      assert.equal(result.exitCode, 0, result.stderr);
    }
    const ledger = readLedger(project.homeDir, project.projectId);
    assert.equal(ledger.entries.length, 3);
    assert.equal(ledger.entries[1]?.reused, true);
    assert.equal(ledger.entries[0]?.transactionId, 'txn-1');
    assert.equal(ledger.entries[2]?.transactionId, 'txn-2');

    const timeout = receipt(project.projectId, 'assets-04', 'paid-timeout', {
      status: 'timeout',
      provider: 'acme',
      cost: { status: 'unsettled', currency: 'USD' },
    });
    const timeoutFile = path.join(project.root, 'timeout.json');
    fs.writeFileSync(timeoutFile, `${JSON.stringify(timeout, null, 2)}\n`);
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
          timeoutFile,
        ])
      ).exitCode,
      0,
    );
    writeCheckpoint(project.repoDir, project.projectId, 'research');
    writeBytes(project.repoDir, 'artifacts/research_brief.json', '{"topic":"sky"}\n');
    const blocked = await vf(project, [
      'archive',
      '--repo',
      project.repoDir,
      '--project',
      project.projectId,
      '--stage',
      'research',
      '--task',
      'task-research-timeout',
      '--archive-task',
      'archive-research-timeout',
      '--run',
      'research-timeout',
      '--base',
      '0'.repeat(40),
      '--paths',
      'artifacts/research_brief.json',
    ]);
    assert.equal(blocked.exitCode, 24);
    assert.match(blocked.stderr, /RECONCILIATION_REQUIRED/);

    const leak = {
      ...receipt(project.projectId, 'assets-05', 'leak'),
      account: 'sk-abcdefghijklmnop',
    };
    const leakFile = path.join(project.root, 'leak.json');
    fs.writeFileSync(leakFile, `${JSON.stringify(leak, null, 2)}\n`);
    const redacted = await vf(project, [
      'receipt',
      'end',
      '--repo',
      project.repoDir,
      '--project',
      project.projectId,
      '--file',
      leakFile,
      '--json',
    ]);
    assert.equal(redacted.exitCode, 0, redacted.stderr);
    const written = fs.readFileSync(
      path.join(project.repoDir, 'videoflow/receipts/assets-05/leak.json'),
      'utf8',
    );
    assert.equal(written.includes('sk-abcdefghijklmnop'), false);
    assert.match(written, /\[redacted\]/);
  });
});
