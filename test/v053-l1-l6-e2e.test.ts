import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { runCli } from '../src/cli.js';

test('v0.5.3 L1-L2 CLI-only E2E: task-init -> status -> op -> handoff -> accept -> code-alloc -> candidate', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-v053-l1l6-'));
  const homeDir = path.join(root, 'home');
  const repoDir = path.join(root, 'repo');
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(repoDir, { recursive: true });
  const env = { ...process.env, VIDEOFLOW_HOME: homeDir };
  const sha = 'a'.repeat(40);
  try {
    const init = await runCli(
      ['remix', 'task-init', '--repo', repoDir, '--project', 'proj-e2e', '--issue', 'ISSUE-116', '--request', 'cmt-1', '--task', 'task-e2e', '--to', 'engineering', '--stage', 'plan', '--at', sha, '--json'],
      { env },
    );
    assert.equal(init.exitCode, 0);

    const status = await runCli(
      ['remix', 'status', '--repo', repoDir, '--project', 'proj-e2e', '--issue', 'ISSUE-116', '--task', 'task-e2e', '--json'],
      { env },
    );
    assert.equal(status.exitCode, 0);
    assert.equal((JSON.parse(status.stdout) as { owner: string }).owner, 'engineering');

    const op = await runCli(
      ['remix', 'op', '--repo', repoDir, '--project', 'proj-e2e', '--task', 'task-e2e', '--action', 'comment', '--target', 'ISSUE-116', '--phase', 'receipted', '--receipt', 'rcpt-1', '--json'],
      { env },
    );
    assert.equal(op.exitCode, 0);

    const handoff = await runCli(
      ['remix', 'handoff', '--repo', repoDir, '--project', 'proj-e2e', '--task', 'task-e2e', '--from', 'engineering', '--to', 'production', '--stage', 'compose', '--seq', '0', '--at', sha, '--json'],
      { env },
    );
    assert.equal(handoff.exitCode, 0);

    const accept = await runCli(
      ['remix', 'accept', '--repo', repoDir, '--project', 'proj-e2e', '--task', 'task-e2e', '--to', 'production', '--stage', 'compose', '--seq', '1', '--at', sha, '--json'],
      { env },
    );
    assert.equal(accept.exitCode, 0);

    const p1 = await runCli(
      ['remix', 'code-alloc', '--repo', repoDir, '--project', 'proj-e2e', '--issue', 'ISSUE-116', '--stage', 'P', '--json'],
      { env },
    );
    assert.equal((JSON.parse(p1.stdout) as { code: string }).code, 'P1');

    const c1 = await runCli(
      ['remix', 'code-alloc', '--repo', repoDir, '--project', 'proj-e2e', '--issue', 'ISSUE-116', '--stage', 'C', '--json'],
      { env },
    );
    assert.equal((JSON.parse(c1.stdout) as { code: string }).code, 'C1');

    const cand = await runCli(
      ['remix', 'candidate-create', '--repo', repoDir, '--candidate', 'C1', '--attempt', 'att-1', '--plan-digest', 'p'.repeat(64), '--remix-result', 'res-1', '--at', sha, '--final-path', 'exports/final.mp4', '--final-sha256', 'f'.repeat(64), '--change', 'chg-1', '--json'],
      { env },
    );
    assert.equal(cand.exitCode, 0);

    const inv = await runCli(
      ['remix', 'candidate-invalidate', '--repo', repoDir, '--candidate', 'C1', '--reason', 'rework', '--json'],
      { env },
    );
    assert.equal(inv.exitCode, 0);
    assert.ok((JSON.parse(inv.stdout) as { invalidated?: { reason: string } }).invalidated?.reason === 'rework');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
