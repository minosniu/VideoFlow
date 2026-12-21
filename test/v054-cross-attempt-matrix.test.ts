import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { runCli } from '../src/cli.js';
import { assertRemixOwnershipMatchesAttempt } from '../src/release/release.js';
import { listTree } from '../src/git/repo.js';

const CASES = [
  { name: 'plan-other-attempt', plan: { format: 1, planId: 'plan-x', attemptId: 'att-OTHER', planDigest: 'sha256:x' }, result: { format: 1, planId: 'plan-x', resultId: 'res-x', attemptId: 'att-ok', entries: [] } },
  { name: 'result-other-attempt', plan: { format: 1, planId: 'plan-x', attemptId: 'att-ok', planDigest: 'sha256:x' }, result: { format: 1, planId: 'plan-x', resultId: 'res-x', attemptId: 'att-OTHER', entries: [] } },
  { name: 'plan-missing', plan: null, result: { format: 1, planId: 'plan-x', resultId: 'res-x', attemptId: 'att-ok', entries: [] } },
  { name: 'plan-no-attempt-id', plan: { format: 1, planId: 'plan-x', planDigest: 'sha256:x' }, result: { format: 1, planId: 'plan-x', resultId: 'res-x', attemptId: 'att-ok', entries: [] } },
] as const;

function setupMatrixCase(c: (typeof CASES)[number]) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `vf-mx-${c.name}-`));
  const homeDir = path.join(root, 'home');
  const repoDir = path.join(root, 'repo');
  fs.mkdirSync(path.join(homeDir, 'approval-codes'), { recursive: true });
  fs.mkdirSync(path.join(repoDir, 'exports'), { recursive: true });
  fs.mkdirSync(path.join(repoDir, 'videoflow', 'candidates'), { recursive: true });
  fs.mkdirSync(path.join(repoDir, 'videoflow', 'remixes', 'plan-x', 'results'), { recursive: true });

  execFileSync('git', ['init', '-b', 'attempt/att-ok'], { cwd: repoDir });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir });
  const finalBytes = Buffer.from(`bytes-${c.name}`);
  const finalSha256 = crypto.createHash('sha256').update(finalBytes).digest('hex');
  fs.writeFileSync(path.join(repoDir, 'exports', 'final.mp4'), finalBytes);
  const ckptBefore = JSON.stringify({ stage: 'publish', status: 'awaiting_human', human_approved: false });
  fs.writeFileSync(path.join(repoDir, 'checkpoint_publish.json'), ckptBefore, 'utf8');
  if (c.plan) {
    fs.writeFileSync(path.join(repoDir, 'videoflow', 'remixes', 'plan-x.json'), JSON.stringify(c.plan), 'utf8');
  }
  fs.writeFileSync(path.join(repoDir, 'videoflow', 'remixes', 'plan-x', 'results', 'res-x.json'), JSON.stringify(c.result), 'utf8');
  execFileSync('git', ['add', '.'], { cwd: repoDir });
  execFileSync('git', ['commit', '-m', `init ${c.name}`], { cwd: repoDir });
  const snapshotSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoDir, encoding: 'utf8' }).trim();

  fs.writeFileSync(
    path.join(repoDir, 'videoflow', 'candidates', 'C1.json'),
    JSON.stringify({
      format: 1, candidate: 'C1', issue: 'ISSUE-118', taskId: 'task-mx',
      attemptId: 'att-ok', changeId: 'chg-mx', snapshotSha,
      finalPath: 'exports/final.mp4', finalSha256, resultId: 'res-x',
    }),
    'utf8',
  );
  fs.writeFileSync(path.join(homeDir, 'config.json'), JSON.stringify({ approval: { mode: 'direct' } }), 'utf8');
  fs.writeFileSync(
    path.join(homeDir, 'approval-codes', 'ISSUE-118-links.json'),
    JSON.stringify({ C1: { taskId: 'task-mx', digest: snapshotSha, linkedAt: new Date(Date.now() - 1000).toISOString() } }),
    'utf8',
  );
  const stubMultica = path.join(root, 'stub-multica.sh');
  const ts = new Date(Date.now() + 1000).toISOString();
  fs.writeFileSync(
    stubMultica,
    `#!/usr/bin/env bash\ncat <<'EOF'\n[{"id":"cmt-mx","author_id":"member-1","author_type":"member","content":"批准 C1","body":"批准 C1","created_at":"${ts}"}]\nEOF\n`,
    { mode: 0o755 },
  );
  const env = {
    ...process.env,
    VIDEOFLOW_HOME: homeDir,
    VF_APPROVAL_MODE: 'direct',
    VF_AUTHORIZED_AUTHORS: 'member-1',
    MULTICA_CLI_PATH: stubMultica,
  };
  return { root, homeDir, repoDir, snapshotSha, ckptBefore, env };
}

function assertNoSideEffects(ctx: { repoDir: string; homeDir: string; ckptBefore: string }, label: string) {
  const tags = execFileSync('git', ['tag', '--list'], { cwd: ctx.repoDir, encoding: 'utf8' }).trim();
  assert.equal(tags, '', `${label}: expected no git tags, got ${tags}`);
  const ledgerDir = path.join(ctx.homeDir, 'consumed-credentials');
  const ledgerFiles = fs.existsSync(ledgerDir) ? fs.readdirSync(ledgerDir) : [];
  assert.equal(ledgerFiles.length, 0, `${label}: expected empty ledger, got ${ledgerFiles.join(',')}`);
  const ckptAfter = fs.readFileSync(path.join(ctx.repoDir, 'checkpoint_publish.json'), 'utf8');
  assert.equal(ckptAfter, ctx.ckptBefore, `${label}: checkpoint was modified`);
}

for (const c of CASES) {
  test(`matrix pipeline release: ${c.name} -> REMIX_ATTEMPT_MISMATCH with no side effects`, async () => {
    const ctx = setupMatrixCase(c);
    try {
      const res = await runCli(
        ['pipeline', 'release', '--repo', ctx.repoDir, '--project', 'proj-mx', '--candidate', 'C1', '--json'],
        { env: ctx.env },
      );
      assert.notEqual(res.exitCode, 0);
      assert.match(res.stderr + res.stdout, /REMIX_ATTEMPT_MISMATCH/);
      assertNoSideEffects(ctx, `pipeline-release:${c.name}`);
    } finally {
      fs.rmSync(ctx.root, { recursive: true, force: true });
    }
  });

  test(`matrix release create (shared guard): ${c.name} -> REMIX_ATTEMPT_MISMATCH with no side effects`, async () => {
    const ctx = setupMatrixCase(c);
    try {
      const tree = listTree(ctx.repoDir, ctx.snapshotSha, ctx.env);
      assert.throws(
        () =>
          assertRemixOwnershipMatchesAttempt({
            repoDir: ctx.repoDir,
            snapshotSha: ctx.snapshotSha,
            attemptId: 'att-ok',
            resultPath: 'videoflow/remixes/plan-x/results/res-x.json',
            snapshotTree: tree,
            env: ctx.env,
          }),
        /REMIX_ATTEMPT_MISMATCH/,
      );
      assertNoSideEffects(ctx, `release-create:${c.name}`);
    } finally {
      fs.rmSync(ctx.root, { recursive: true, force: true });
    }
  });
}
