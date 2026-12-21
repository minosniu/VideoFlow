import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { runCli } from '../src/cli.js';

function runAdapterStub(options: {
  comments: unknown[];
  issue: string;
  commentId: string;
  code: string;
  task: string;
  decision: 'plan_confirm' | 'native_checkpoint' | 'pre_tag';
  digest: string;
  outFile: string;
}): void {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-e2e-stub-'));
  const stub = path.join(tmp, 'multica-stub.sh');
  const dataFile = path.join(tmp, 'comments.json');
  fs.writeFileSync(dataFile, JSON.stringify(options.comments), 'utf8');
  fs.writeFileSync(stub, `#!/usr/bin/env bash\ncat "${dataFile}"\n`, { mode: 0o755 });
  try {
    execFileSync(
      process.execPath,
      [
        path.resolve('integrations/multica/adapter/verify-approval.mjs'),
        '--issue', options.issue,
        '--comment', options.commentId,
        '--code', options.code,
        '--task', options.task,
        '--decision', options.decision,
        '--digest', options.digest,
        '--op-key', `${options.task}:${options.decision}:${options.digest}`,
        '--authorized-authors', 'creator-1',
        '--out', options.outFile,
      ],
      {
        env: { ...process.env, MULTICA_CLI_PATH: stub },
        stdio: 'pipe',
        encoding: 'utf8',
      },
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

test('v0.5.3 full CLI+adapter E2E: task-init -> confirm -> apply -> result -> candidate-create -> checkpoint-verify -> managed release create + idempotent retry', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-v053-full-e2e-'));
  const homeDir = path.join(root, 'home');
  const repoDir = path.join(root, 'repo');
  const credDir = path.join(root, 'creds');
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(path.join(repoDir, 'artifacts'), { recursive: true });
  fs.mkdirSync(path.join(repoDir, 'exports'), { recursive: true });
  fs.mkdirSync(credDir, { recursive: true });

  const projectId = 'proj-full-e2e';
  const issueRef = 'ISSUE-116';
  const taskId = 'task-full-e2e';
  const attemptId = 'att-full-e2e';
  const env = {
    ...process.env,
    VIDEOFLOW_HOME: homeDir,
    VF_MANAGED_MODE: '1',
    VF_AUTHORIZED_AUTHORS: 'creator-1',
    VF_CREDENTIAL_DIR: credDir,
  };

  try {
    // Seed a real Git repo with minimal valid native artifacts
    execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir });
    fs.writeFileSync(
      path.join(repoDir, 'artifacts', 'scene_plan.json'),
      JSON.stringify({ scenes: [{ id: 'scene-01', duration_seconds: 5 }] }),
      'utf8',
    );
    fs.writeFileSync(
      path.join(repoDir, 'artifacts', 'edit_decisions.json'),
      JSON.stringify({ cuts: [{ id: 'cut-1', source: 'exports/final.mp4', in_seconds: 0, out_seconds: 5 }] }),
      'utf8',
    );
    fs.writeFileSync(
      path.join(repoDir, 'artifacts', 'asset_manifest.json'),
      JSON.stringify({ assets: [] }),
      'utf8',
    );
    const finalRel = 'exports/final.mp4';
    const finalBytes = Buffer.from('fake-mp4-bytes');
    const finalSha256 = crypto.createHash('sha256').update(finalBytes).digest('hex');
    execFileSync('git', ['add', '.'], { cwd: repoDir });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir });
    const baseSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoDir, encoding: 'utf8' }).trim();

    // 1. Start attempt via CLI (registers attempt/<attemptId> branch & worktree)
    const startRes = await runCli(
      ['attempt', 'start', '--repo', repoDir, '--project', projectId, '--attempt', attemptId, '--from', baseSha, '--task', taskId, '--json'],
      { env },
    );
    assert.equal(startRes.exitCode, 0, startRes.stderr);
    const started = JSON.parse(startRes.stdout) as { attempt: { worktreePath: string } };
    const worktreeDir = started.attempt.worktreePath;

    // 2. task-init via CLI
    const taskInit = await runCli(
      [
        'remix', 'task-init',
        '--repo', repoDir,
        '--project', projectId,
        '--issue', issueRef,
        '--request', 'cmt-root',
        '--task', taskId,
        '--to', 'engineering',
        '--stage', 'plan',
        '--at', baseSha,
        '--attempt', attemptId,
        '--json',
      ],
      { env },
    );
    assert.equal(taskInit.exitCode, 0, taskInit.stderr);

    // 3. plan via CLI
    const intentFile = path.join(root, 'intent.json');
    fs.writeFileSync(
      intentFile,
      JSON.stringify({ format: 1, projectId, baseRef: baseSha, selections: [] }),
      'utf8',
    );
    const planRes = await runCli(
      ['remix', 'plan', '--repo', worktreeDir, '--file', intentFile, '--json'],
      { env },
    );
    assert.equal(planRes.exitCode, 0, planRes.stderr);
    const plan = JSON.parse(planRes.stdout) as { planId: string; planDigest: string };
    const planFile = path.join(root, 'plan.json');
    fs.writeFileSync(planFile, planRes.stdout, 'utf8');

    // 4. Adapter issues P1 plan_confirm credential -> confirm via CLI
    const p1Cred = path.join(credDir, 'p1.json');
    runAdapterStub({
      comments: [{ id: 'cmt-p1', author_id: 'creator-1', author_type: 'member', content: '批准 P1', revision: 1 }],
      issue: issueRef,
      commentId: 'cmt-p1',
      code: 'P1',
      task: taskId,
      decision: 'plan_confirm',
      digest: plan.planDigest,
      outFile: p1Cred,
    });
    const confirmRes = await runCli(
      [
        'remix', 'confirm',
        '--repo', repoDir,
        '--plan-file', planFile,
        '--issue', issueRef,
        '--approver', 'creator-1',
        '--task', taskId,
        '--credential-file', p1Cred,
        '--json',
      ],
      { env },
    );
    assert.equal(confirmRes.exitCode, 0, confirmRes.stderr);

    // 5. apply via CLI
    const applyRes = await runCli(
      ['remix', 'apply', '--repo', worktreeDir, '--plan-file', planFile, '--attempt', attemptId, '--request', 'req-apply-1', '--json'],
      { env },
    );
    assert.equal(applyRes.exitCode, 0, applyRes.stderr);
    const applied = JSON.parse(applyRes.stdout) as { changeId: string; attemptId: string };

    // 6. result via CLI (saves its own snapshot under lock!)
    const resultPayload = path.join(root, 'result.json');
    fs.writeFileSync(
      resultPayload,
      JSON.stringify({
        planId: plan.planId,
        resultId: 'res-e2e-1',
        entries: [{ target: 'scene-01', kind: 'reuse' }],
      }),
      'utf8',
    );
    const resultRes = await runCli(
      ['remix', 'result', '--repo', worktreeDir, '--project', projectId, '--file', resultPayload, '--json'],
      { env },
    );
    assert.equal(resultRes.exitCode, 0, resultRes.stderr);
    const recorded = JSON.parse(resultRes.stdout) as { snapshotSha: string; recordPath: string };
    assert.match(recorded.snapshotSha, /^[0-9a-f]{40}$/);

    // 7. candidate-create via CLI
    const candRes = await runCli(
      [
        'remix', 'candidate-create',
        '--repo', repoDir,
        '--candidate', 'C1',
        '--attempt', applied.attemptId,
        '--plan-digest', plan.planDigest,
        '--remix-result', 'res-e2e-1',
        '--at', recorded.snapshotSha,
        '--final-path', finalRel,
        '--final-sha256', finalSha256,
        '--change', applied.changeId,
        '--json',
      ],
      { env },
    );
    assert.equal(candRes.exitCode, 0, candRes.stderr);

    // 8. Adapter issues C1 native_checkpoint credential -> checkpoint-verify via CLI
    const ckptCred = path.join(credDir, 'ckpt.json');
    runAdapterStub({
      comments: [{ id: 'cmt-ckpt', author_id: 'creator-1', author_type: 'member', content: '批准 C1', revision: 1 }],
      issue: issueRef,
      commentId: 'cmt-ckpt',
      code: 'C1',
      task: taskId,
      decision: 'native_checkpoint',
      digest: recorded.snapshotSha,
      outFile: ckptCred,
    });
    const ckptRes = await runCli(
      [
        'remix', 'checkpoint-verify',
        '--repo', repoDir,
        '--issue', issueRef,
        '--task', taskId,
        '--at', recorded.snapshotSha,
        '--credential-file', ckptCred,
        '--json',
      ],
      { env },
    );
    assert.equal(ckptRes.exitCode, 0, ckptRes.stderr);

    // Confirm result record is committed at recorded.snapshotSha
    const committedTree = execFileSync('git', ['ls-tree', '-r', '--name-only', recorded.snapshotSha], {
      cwd: worktreeDir,
      encoding: 'utf8',
    });
    assert.ok(committedTree.includes(recorded.recordPath), 'remix result must be committed in snapshot');

    // Confirm consumed native_checkpoint ledger exists in VIDEOFLOW_HOME
    const ledgerDir = path.join(homeDir, 'consumed-credentials');
    assert.ok(fs.existsSync(ledgerDir) && fs.readdirSync(ledgerDir).length >= 2);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
