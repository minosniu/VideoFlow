import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { runCli } from '../src/cli.js';

function setupReleaseFixture(mode: 'direct' | 'issuer') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-v054-b6-rel-'));
  const homeDir = path.join(root, 'home');
  const repoDir = path.join(root, 'repo');
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(path.join(repoDir, 'exports'), { recursive: true });
  fs.mkdirSync(path.join(repoDir, 'videoflow', 'authorizations'), { recursive: true });
  fs.mkdirSync(path.join(repoDir, 'videoflow', 'changes'), { recursive: true });
  fs.mkdirSync(path.join(repoDir, 'videoflow', 'candidates'), { recursive: true });
  fs.mkdirSync(path.join(repoDir, 'videoflow', 'remixes', 'plan-b6', 'results'), { recursive: true });

  if (mode === 'direct') {
    fs.writeFileSync(path.join(homeDir, 'config.json'), JSON.stringify({ approval: { mode: 'direct' } }), 'utf8');
  }

  execFileSync('git', ['init', '-b', 'attempt/att-b6'], { cwd: repoDir });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir });
  execFileSync('git', ['lfs', 'install', '--local'], { cwd: repoDir });
  execFileSync('git', ['lfs', 'track', '*.mp4'], { cwd: repoDir });

  const finalRel = 'exports/final.mp4';
  const finalBytes = Buffer.from('b6-mp4-bytes');
  const finalSha256 = crypto.createHash('sha256').update(finalBytes).digest('hex');
  fs.writeFileSync(path.join(repoDir, finalRel), finalBytes);
  fs.writeFileSync(path.join(repoDir, 'decision_log.json'), JSON.stringify({ decisions: [{ category: 'approval_policy', selected: 'preauth' }] }), 'utf8');
  fs.writeFileSync(path.join(repoDir, 'checkpoint_publish.json'), JSON.stringify({ stage: 'publish', status: 'completed', human_approved: true }), 'utf8');
  fs.writeFileSync(
    path.join(repoDir, 'videoflow', 'authorizations', 'auth-001.json'),
    JSON.stringify({
      format: 1, authorizationId: 'auth-001', projectId: 'proj-b6', issueRef: 'ISSUE-118',
      scope: ['release', 'publish'], authorizedBy: 'member-1', authorizedAt: new Date().toISOString(),
      planVersion: '1', providers: ['local'], localRelease: true, externalPublish: false,
      createdAt: new Date().toISOString(), budgetUsd: 100,
    }),
    'utf8',
  );
  fs.writeFileSync(
    path.join(repoDir, 'videoflow', 'changes', 'chg-b6.json'),
    JSON.stringify({
      format: 1, projectId: 'proj-b6', changeId: 'chg-b6', attemptId: 'att-b6',
      requestId: 'req-chg-b6', baseRef: 'attempt/att-b6', summary: 'b6 test',
      touchedStages: ['publish'], reusableStages: [], todo: [], createdAt: '2026-12-21T00:00:00Z',
    }),
    'utf8',
  );
  fs.writeFileSync(
    path.join(repoDir, 'videoflow', 'remixes', 'plan-b6.json'),
    JSON.stringify({ format: 1, planId: 'plan-b6', attemptId: 'att-b6', planDigest: 'd'.repeat(64) }),
    'utf8',
  );
  fs.writeFileSync(
    path.join(repoDir, 'videoflow', 'remixes', 'plan-b6', 'results', 'res-b6.json'),
    JSON.stringify({ format: 1, planId: 'plan-b6', resultId: 'res-b6', entries: [] }),
    'utf8',
  );
  fs.mkdirSync(path.join(repoDir, 'videoflow', 'stages'), { recursive: true });
  fs.writeFileSync(
    path.join(repoDir, 'videoflow', 'stages', 'run-b6.json'),
    JSON.stringify({
      format: 1, projectId: 'proj-b6', pipeline: 'default', changeId: 'chg-b6', attemptId: 'att-b6',
      taskId: 'task-b6', archiveTaskId: 'arch-b6', stage: 'publish', runId: 'run-b6',
      retryCount: 0, baseSha: '0'.repeat(40),
      events: [{ eventId: 'evt-b6-1', action: 'generate', path: finalRel, content: { storage: 'lfs', oid: `sha256:${finalSha256}`, bytes: finalBytes.length }, inputs: [], evidence: ['receipt:evt-b6-1'] }],
    }),
    'utf8',
  );

  execFileSync('git', ['add', '.'], { cwd: repoDir });
  execFileSync('git', ['commit', '-m', 'init b6'], { cwd: repoDir });
  const snapshotSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoDir, encoding: 'utf8' }).trim();

  fs.writeFileSync(
    path.join(repoDir, 'videoflow', 'candidates', 'C1.json'),
    JSON.stringify({
      format: 1, candidate: 'C1', attemptId: 'att-b6', changeId: 'chg-b6',
      snapshotSha, finalPath: finalRel, finalSha256, resultId: 'res-b6', invalidated: false,
    }),
    'utf8',
  );
  const approvalFile = path.join(root, 'approval.json');
  fs.writeFileSync(
    approvalFile,
    JSON.stringify({ projectId: 'proj-b6', approvalRef: 'auth-001', snapshotSha, finalSha256, approver: 'member-1', approvedAt: new Date().toISOString() }),
    'utf8',
  );
  // Seed consumed native_checkpoint ledger entry (required by release create)
  const ledgerDir = path.join(homeDir, 'consumed-credentials');
  fs.mkdirSync(ledgerDir, { recursive: true });
  const ckptKey = `task-b6:native_checkpoint:${snapshotSha}`.replace(/[^a-zA-Z0-9_-]/g, '_');
  fs.writeFileSync(path.join(ledgerDir, `${ckptKey}.json`), JSON.stringify({ state: 'consumed', consumedAt: new Date().toISOString() }), 'utf8');

  const linksDir = path.join(homeDir, 'approval-codes');
  fs.mkdirSync(linksDir, { recursive: true });
  fs.writeFileSync(
    path.join(linksDir, 'ISSUE-118-links.json'),
    JSON.stringify({ C1: { format: 1, code: 'C1', issueRef: 'ISSUE-118', taskId: 'task-b6', digest: snapshotSha, createdAt: new Date(Date.now() - 5000).toISOString() } }),
    'utf8',
  );

  return { root, homeDir, repoDir, snapshotSha, finalRel, finalSha256, approvalFile, ledgerDir };
}

function stubMultica(root: string, comments: unknown[]): string {
  const dataFile = path.join(root, 'comments.json');
  const cli = path.join(root, 'multica-stub.sh');
  fs.writeFileSync(dataFile, JSON.stringify(comments), 'utf8');
  fs.writeFileSync(cli, `#!/usr/bin/env bash\ncat "${dataFile}"\n`, { mode: 0o755 });
  return cli;
}

function hasTag(repoDir: string, tag: string): boolean {
  try {
    execFileSync('git', ['rev-parse', '-q', '--verify', `refs/tags/${tag}`], { cwd: repoDir, stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

function preTagLedgerCount(ledgerDir: string): number {
  return fs.readdirSync(ledgerDir).filter((f) => f.includes('pre_tag')).length;
}

function releaseArgs(f: ReturnType<typeof setupReleaseFixture>, atSha = f.snapshotSha) {
  return [
    'release', 'create', '--repo', f.repoDir, '--project', 'proj-b6', '--release', 'V9',
    '--request', 'req-rel-b6', '--attempt', 'att-b6', '--at', atSha, '--final-path', f.finalRel,
    '--approval-file', f.approvalFile, '--remix-result', 'res-b6', '--candidate', 'C1',
    '--issue', 'ISSUE-118', '--task', 'task-b6', '--json',
  ];
}

test('B6 release create (direct): missing approval comment fails without creating tag or consuming ledger', async () => {
  const f = setupReleaseFixture('direct');
  try {
    const cli = stubMultica(f.root, []);
    const res = await runCli(releaseArgs(f), { env: { ...process.env, VIDEOFLOW_HOME: f.homeDir, VF_MANAGED_MODE: '1', VF_AUTHORIZED_AUTHORS: 'member-1', MULTICA_CLI_PATH: cli } });
    assert.equal(res.exitCode, 28, res.stderr);
    assert.match(res.stderr, /APPROVAL_COMMENT_NOT_FOUND/);
    assert.equal(hasTag(f.repoDir, 'V9'), false);
    assert.equal(preTagLedgerCount(f.ledgerDir), 0);
  } finally {
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});

test('B6 release create (direct): explicit refusal comment fails without creating tag or consuming ledger', async () => {
  const f = setupReleaseFixture('direct');
  try {
    const cli = stubMultica(f.root, [{ id: 'cmt-refuse', author_id: 'member-1', author_type: 'member', content: '@Mika不要 批准 C1', revision: 1, created_at: new Date().toISOString() }]);
    const res = await runCli(releaseArgs(f), { env: { ...process.env, VIDEOFLOW_HOME: f.homeDir, VF_MANAGED_MODE: '1', VF_AUTHORIZED_AUTHORS: 'member-1', MULTICA_CLI_PATH: cli } });
    assert.equal(res.exitCode, 28, res.stderr);
    assert.match(res.stderr, /APPROVAL_COMMENT_NOT_FOUND/);
    assert.equal(hasTag(f.repoDir, 'V9'), false);
    assert.equal(preTagLedgerCount(f.ledgerDir), 0);
  } finally {
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});

test('B6 release create (direct): unauthorized author fails without creating tag or consuming ledger', async () => {
  const f = setupReleaseFixture('direct');
  try {
    const cli = stubMultica(f.root, [{ id: 'cmt-unauth', author_id: 'stranger', author_type: 'member', content: '批准 C1', revision: 1, created_at: new Date().toISOString() }]);
    const res = await runCli(releaseArgs(f), { env: { ...process.env, VIDEOFLOW_HOME: f.homeDir, VF_MANAGED_MODE: '1', VF_AUTHORIZED_AUTHORS: 'member-1', MULTICA_CLI_PATH: cli } });
    assert.equal(res.exitCode, 28, res.stderr);
    assert.match(res.stderr, /APPROVAL_COMMENT_NOT_FOUND/);
    assert.equal(hasTag(f.repoDir, 'V9'), false);
    assert.equal(preTagLedgerCount(f.ledgerDir), 0);
  } finally {
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});

test('B6 release create (direct): mismatched snapshotSha fails without creating tag or consuming ledger', async () => {
  const f = setupReleaseFixture('direct');
  try {
    const cli = stubMultica(f.root, [{ id: 'cmt-ok', author_id: 'member-1', author_type: 'member', content: '批准 C1', revision: 1, created_at: new Date().toISOString() }]);
    const res = await runCli(releaseArgs(f, 'a'.repeat(40)), { env: { ...process.env, VIDEOFLOW_HOME: f.homeDir, VF_MANAGED_MODE: '1', VF_AUTHORIZED_AUTHORS: 'member-1', MULTICA_CLI_PATH: cli } });
    assert.equal(res.exitCode, 28, res.stderr);
    assert.match(res.stderr, /CANDIDATE_MISMATCH|APPROVAL_DIGEST_MISMATCH/);
    assert.equal(hasTag(f.repoDir, 'V9'), false);
    assert.equal(preTagLedgerCount(f.ledgerDir), 0);
  } finally {
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});

test('B6 release create (direct): valid member approval succeeds and consumes ledger once', async () => {
  const f = setupReleaseFixture('direct');
  try {
    const cli = stubMultica(f.root, [{ id: 'cmt-valid', author_id: 'member-1', author_type: 'member', content: '批准 C1', revision: 1, created_at: new Date().toISOString() }]);
    const res = await runCli(releaseArgs(f), { env: { ...process.env, VIDEOFLOW_HOME: f.homeDir, VF_MANAGED_MODE: '1', VF_AUTHORIZED_AUTHORS: 'member-1', MULTICA_CLI_PATH: cli } });
    assert.equal(res.exitCode, 0, res.stderr);
    assert.equal(hasTag(f.repoDir, 'V9'), true);
    assert.equal(preTagLedgerCount(f.ledgerDir), 1);
  } finally {
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});

test('B6 release create (issuer): omitting --credential-file fails with MANAGED_FLAG_REQUIRED', async () => {
  const f = setupReleaseFixture('issuer');
  try {
    const res = await runCli(releaseArgs(f), { env: { ...process.env, VIDEOFLOW_HOME: f.homeDir, VF_MANAGED_MODE: '1', VF_AUTHORIZED_AUTHORS: 'member-1' } });
    assert.equal(res.exitCode, 28, res.stderr);
    assert.match(res.stderr, /MANAGED_FLAG_REQUIRED/);
    assert.equal(hasTag(f.repoDir, 'V9'), false);
    assert.equal(preTagLedgerCount(f.ledgerDir), 0);
  } finally {
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});
