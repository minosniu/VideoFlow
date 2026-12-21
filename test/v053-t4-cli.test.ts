import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { runCli } from '../src/cli.js';
import { createOrGetRemixTask } from '../src/state/remix-task.js';
import { ensureProjectState, writeGeneration } from '../src/state/store.js';

function makeTmp(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'vf-v053-t4-cli-'));
}

test('v0.5.3 T4 CLI: remix status, handoff, accept work end-to-end', async () => {
  const root = makeTmp();
  const homeDir = path.join(root, 'home');
  const repoDir = path.join(root, 'repo');
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(repoDir, { recursive: true });
  try {
    const projectId = 'proj-cli';
    ensureProjectState(homeDir, projectId);
    writeGeneration(homeDir, projectId, 1);
    createOrGetRemixTask({
      homeDir,
      projectId,
      issueRef: 'ISSUE-116',
      requestCommentId: 'cmt-cli',
      taskId: 'task-cli',
      owner: 'engineering',
      step: 'plan',
      generation: 1,
      headSha: 'a'.repeat(40),
    });

    const env = { ...process.env, VIDEOFLOW_HOME: homeDir };
    const statusRes = await runCli(
      ['remix', 'status', '--repo', repoDir, '--project', projectId, '--issue', 'ISSUE-116', '--task', 'task-cli', '--json'],
      { env },
    );
    assert.equal(statusRes.exitCode, 0);
    const status = JSON.parse(statusRes.stdout) as { owner: string; step: string; handoffSeq: number };
    assert.equal(status.owner, 'engineering');
    assert.equal(status.handoffSeq, 0);

    const handoffRes = await runCli(
      [
        'remix', 'handoff',
        '--repo', repoDir,
        '--project', projectId,
        '--task', 'task-cli',
        '--from', 'engineering',
        '--to', 'production',
        '--stage', 'compose',
        '--seq', '0',
        '--at', 'b'.repeat(40),
        '--json',
      ],
      { env },
    );
    assert.equal(handoffRes.exitCode, 0);
    const handed = JSON.parse(handoffRes.stdout) as { task: { owner: string; handoffSeq: number } };
    assert.equal(handed.task.owner, 'production');
    assert.equal(handed.task.handoffSeq, 1);

    const acceptRes = await runCli(
      [
        'remix', 'accept',
        '--repo', repoDir,
        '--project', projectId,
        '--task', 'task-cli',
        '--to', 'production',
        '--stage', 'compose',
        '--seq', '1',
        '--at', 'b'.repeat(40),
        '--json',
      ],
      { env },
    );
    assert.equal(acceptRes.exitCode, 0);
    const accepted = JSON.parse(acceptRes.stdout) as { task: { handoffSeq: number } };
    assert.equal(accepted.task.handoffSeq, 2);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('v0.5.3 T4/T5 CLI: VF_MANAGED_MODE=1 rejects missing required flags with MANAGED_FLAG_REQUIRED', async () => {
  const root = makeTmp();
  const homeDir = path.join(root, 'home');
  const repoDir = path.join(root, 'repo');
  const planFile = path.join(root, 'plan.json');
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(repoDir, { recursive: true });
  fs.writeFileSync(
    planFile,
    JSON.stringify({
      format: 1,
      planId: 'rmx-m1',
      projectId: 'proj-m',
      baseRef: 'a'.repeat(40),
      baseSha: 'a'.repeat(40),
      generation: 1,
      selections: [],
      decisions: [],
      blockers: [],
      issues: [],
      remaps: [],
      rebuildScope: ['edit'],
      planDigest: 'c'.repeat(64),
      createdAt: new Date().toISOString(),
    }),
    'utf8',
  );
  try {
    const env = { ...process.env, VIDEOFLOW_HOME: homeDir, VF_MANAGED_MODE: '1' };

    const handoffNoSeq = await runCli(
      ['remix', 'handoff', '--repo', repoDir, '--project', 'proj-m', '--task', 't1', '--from', 'a', '--to', 'b', '--stage', 's'],
      { env },
    );
    assert.notEqual(handoffNoSeq.exitCode, 0);
    assert.match(handoffNoSeq.stderr, /MANAGED_FLAG_REQUIRED/);

    const confirmNoIssue = await runCli(
      ['remix', 'confirm', '--repo', repoDir, '--plan-file', planFile],
      { env },
    );
    assert.notEqual(confirmNoIssue.exitCode, 0);
    assert.match(confirmNoIssue.stderr, /MANAGED_FLAG_REQUIRED/);

    const releaseNoAttempt = await runCli(
      ['release', 'create', '--repo', repoDir, '--project', 'proj-m', '--release', 'auto', '--request', 'r1', '--at', 'a'.repeat(40), '--final-path', 'final.mp4'],
      { env },
    );
    assert.notEqual(releaseNoAttempt.exitCode, 0);
    assert.match(releaseNoAttempt.stderr, /MANAGED_FLAG_REQUIRED/);

    const applyNoAttempt = await runCli(
      ['remix', 'apply', '--repo', repoDir, '--plan-file', planFile, '--request', 'r1'],
      { env },
    );
    assert.notEqual(applyNoAttempt.exitCode, 0);
    assert.match(applyNoAttempt.stderr, /MANAGED_FLAG_REQUIRED/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
