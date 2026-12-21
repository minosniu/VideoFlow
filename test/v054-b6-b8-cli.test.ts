import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { readApprovalCodeLink } from '../src/archive/approval.js';
import { runCli } from '../src/cli.js';

function stubMultica(root: string, comments: unknown[]): string {
  const dataFile = path.join(root, 'comments.json');
  const cli = path.join(root, 'multica-stub.sh');
  fs.writeFileSync(dataFile, JSON.stringify(comments), 'utf8');
  fs.writeFileSync(cli, `#!/usr/bin/env bash\ncat "${dataFile}"\n`, { mode: 0o755 });
  return cli;
}

function setupHome(mode: 'direct' | 'issuer', snapshotSha: string) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-v054-b6-b8-'));
  const homeDir = path.join(root, 'home');
  const repoDir = path.join(root, 'repo');
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(repoDir, { recursive: true });
  if (mode === 'direct') {
    fs.writeFileSync(path.join(homeDir, 'config.json'), JSON.stringify({ approval: { mode: 'direct' } }), 'utf8');
  }
  const linksDir = path.join(homeDir, 'approval-codes');
  fs.mkdirSync(linksDir, { recursive: true });
  fs.writeFileSync(
    path.join(linksDir, 'ISSUE-118-links.json'),
    JSON.stringify({
      C1: { format: 1, code: 'C1', issueRef: 'ISSUE-118', taskId: 'task-b6', digest: snapshotSha, createdAt: new Date(Date.now() - 5000).toISOString() },
    }),
    'utf8',
  );
  return { root, homeDir, repoDir };
}

test('B6 checkpoint-verify (direct): explicit refusal fails without writing ledger', async () => {
  const sha = 'b'.repeat(40);
  const f = setupHome('direct', sha);
  try {
    const cli = stubMultica(f.root, [{ id: 'cmt-ref', author_id: 'member-1', author_type: 'member', content: '@Mika不要 批准 C1', revision: 1, created_at: new Date().toISOString() }]);
    const res = await runCli(
      ['remix', 'checkpoint-verify', '--repo', f.repoDir, '--issue', 'ISSUE-118', '--task', 'task-b6', '--at', sha, '--json'],
      { env: { ...process.env, VIDEOFLOW_HOME: f.homeDir, VF_AUTHORIZED_AUTHORS: 'member-1', MULTICA_CLI_PATH: cli } },
    );
    assert.equal(res.exitCode, 28, res.stderr);
    assert.match(res.stderr, /APPROVAL_COMMENT_NOT_FOUND/);
    const ledgerDir = path.join(f.homeDir, 'consumed-credentials');
    assert.equal(fs.existsSync(ledgerDir) ? fs.readdirSync(ledgerDir).length : 0, 0);
  } finally {
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});

test('B6 checkpoint-verify (direct): valid member approval succeeds and consumes ledger once', async () => {
  const sha = 'c'.repeat(40);
  const f = setupHome('direct', sha);
  try {
    const cli = stubMultica(f.root, [{ id: 'cmt-ok', author_id: 'member-1', author_type: 'member', content: '批准 C1', revision: 1, created_at: new Date().toISOString() }]);
    const env = { ...process.env, VIDEOFLOW_HOME: f.homeDir, VF_AUTHORIZED_AUTHORS: 'member-1', MULTICA_CLI_PATH: cli };
    const r1 = await runCli(['remix', 'checkpoint-verify', '--repo', f.repoDir, '--issue', 'ISSUE-118', '--task', 'task-b6', '--at', sha, '--json'], { env });
    assert.equal(r1.exitCode, 0, r1.stderr);
    const ledgerDir = path.join(f.homeDir, 'consumed-credentials');
    assert.equal(fs.readdirSync(ledgerDir).length, 1);

    // Second call fails with APPROVAL_ALREADY_CONSUMED
    const r2 = await runCli(['remix', 'checkpoint-verify', '--repo', f.repoDir, '--issue', 'ISSUE-118', '--task', 'task-b6', '--at', sha, '--json'], { env });
    assert.equal(r2.exitCode, 28, r2.stderr);
    assert.match(r2.stderr, /APPROVAL_ALREADY_CONSUMED/);
  } finally {
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});

test('B6 checkpoint-verify (issuer): omitting --credential-file fails closed', async () => {
  const sha = 'd'.repeat(40);
  const f = setupHome('issuer', sha);
  try {
    const res = await runCli(
      ['remix', 'checkpoint-verify', '--repo', f.repoDir, '--issue', 'ISSUE-118', '--task', 'task-b6', '--at', sha, '--json'],
      { env: { ...process.env, VIDEOFLOW_HOME: f.homeDir, VF_AUTHORIZED_AUTHORS: 'member-1' } },
    );
    assert.notEqual(res.exitCode, 0);
    assert.match(res.stderr, /--credential-file/);
  } finally {
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});

test('B8 cross-command: code-alloc --plan-file binds planDigest and never collides with subsequent allocations', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-v054-b8-'));
  const homeDir = path.join(root, 'home');
  const repoDir = path.join(root, 'repo');
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(repoDir, { recursive: true });
  try {
    const planFile = path.join(root, 'plan.json');
    fs.writeFileSync(planFile, JSON.stringify({ planId: 'plan-b8', planDigest: 'e'.repeat(64) }), 'utf8');
    const env = { ...process.env, VIDEOFLOW_HOME: homeDir };

    const a1 = await runCli(
      ['remix', 'code-alloc', '--repo', repoDir, '--project', 'proj-b8', '--issue', 'ISSUE-118', '--prefix', 'C', '--task', 'task-b8', '--plan-file', planFile, '--json'],
      { env },
    );
    assert.equal(a1.exitCode, 0, a1.stderr);
    const c1 = (JSON.parse(a1.stdout) as { code: string }).code;
    assert.equal(c1, 'C1');
    const link = readApprovalCodeLink({ stateDir: homeDir, issueRef: 'ISSUE-118', code: c1 });
    assert.ok(link);
    assert.equal(link.digest, 'e'.repeat(64));

    // Next allocation shares the same counter and returns C2 (no collision)
    const a2 = await runCli(
      ['remix', 'code-alloc', '--repo', repoDir, '--project', 'proj-b8', '--issue', 'ISSUE-118', '--prefix', 'C', '--task', 'task-b8', '--json'],
      { env },
    );
    assert.equal(a2.exitCode, 0, a2.stderr);
    assert.equal((JSON.parse(a2.stdout) as { code: string }).code, 'C2');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('B6 remix confirm (direct): explicit refusal fails without writing ledger', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-v054-b6-conf-ref-'));
  const homeDir = path.join(root, 'home');
  const repoDir = path.join(root, 'repo');
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(repoDir, { recursive: true });
  try {
    fs.writeFileSync(path.join(homeDir, 'config.json'), JSON.stringify({ approval: { mode: 'direct' } }), 'utf8');
    const planDigest = 'f'.repeat(64);
    const planFile = path.join(root, 'plan.json');
    fs.writeFileSync(planFile, JSON.stringify({ format: 1, projectId: 'proj-c', planId: 'plan-c', planDigest, baseRef: 'a'.repeat(40), blockers: [], decisions: [], selections: [] }), 'utf8');
    const linksDir = path.join(homeDir, 'approval-codes');
    fs.mkdirSync(linksDir, { recursive: true });
    fs.writeFileSync(path.join(linksDir, 'ISSUE-118-links.json'), JSON.stringify({ P1: { format: 1, code: 'P1', issueRef: 'ISSUE-118', taskId: 'task-c', digest: planDigest, createdAt: new Date(Date.now() - 5000).toISOString() } }), 'utf8');
    const cli = stubMultica(root, [{ id: 'cmt-ref', author_id: 'member-1', author_type: 'member', content: '@Mika不要 批准 P1', revision: 1, created_at: new Date().toISOString() }]);
    const res = await runCli(
      ['remix', 'confirm', '--repo', repoDir, '--plan-file', planFile, '--issue', 'ISSUE-118', '--approver', 'member-1', '--task', 'task-c', '--json'],
      { env: { ...process.env, VIDEOFLOW_HOME: homeDir, VF_MANAGED_MODE: '1', VF_AUTHORIZED_AUTHORS: 'member-1', MULTICA_CLI_PATH: cli } },
    );
    assert.equal(res.exitCode, 28, res.stderr);
    assert.match(res.stderr, /APPROVAL_COMMENT_NOT_FOUND/);
    const ledgerDir = path.join(homeDir, 'consumed-credentials');
    assert.equal(fs.existsSync(ledgerDir) ? fs.readdirSync(ledgerDir).length : 0, 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('B6 remix confirm (direct): valid member approval succeeds and consumes ledger once', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-v054-b6-conf-ok-'));
  const homeDir = path.join(root, 'home');
  const repoDir = path.join(root, 'repo');
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(repoDir, { recursive: true });
  try {
    fs.writeFileSync(path.join(homeDir, 'config.json'), JSON.stringify({ approval: { mode: 'direct' } }), 'utf8');
    const planDigest = '1'.repeat(64);
    const planFile = path.join(root, 'plan.json');
    fs.writeFileSync(planFile, JSON.stringify({ format: 1, projectId: 'proj-c', planId: 'plan-c', planDigest, baseRef: 'a'.repeat(40), blockers: [], decisions: [], selections: [] }), 'utf8');
    const linksDir = path.join(homeDir, 'approval-codes');
    fs.mkdirSync(linksDir, { recursive: true });
    fs.writeFileSync(path.join(linksDir, 'ISSUE-118-links.json'), JSON.stringify({ P1: { format: 1, code: 'P1', issueRef: 'ISSUE-118', taskId: 'task-c', digest: planDigest, createdAt: new Date(Date.now() - 5000).toISOString() } }), 'utf8');
    const cli = stubMultica(root, [{ id: 'cmt-ok', author_id: 'member-1', author_type: 'member', content: '批准 P1', revision: 1, created_at: new Date().toISOString() }]);
    const env = { ...process.env, VIDEOFLOW_HOME: homeDir, VF_MANAGED_MODE: '1', VF_AUTHORIZED_AUTHORS: 'member-1', MULTICA_CLI_PATH: cli };
    const r1 = await runCli(['remix', 'confirm', '--repo', repoDir, '--plan-file', planFile, '--issue', 'ISSUE-118', '--approver', 'member-1', '--task', 'task-c', '--json'], { env });
    assert.equal(r1.exitCode, 0, r1.stderr);
    assert.equal(fs.readdirSync(path.join(homeDir, 'consumed-credentials')).length, 1);

    const r2 = await runCli(['remix', 'confirm', '--repo', repoDir, '--plan-file', planFile, '--issue', 'ISSUE-118', '--approver', 'member-1', '--task', 'task-c', '--json'], { env });
    assert.equal(r2.exitCode, 28, r2.stderr);
    assert.match(r2.stderr, /APPROVAL_ALREADY_CONSUMED/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('B6 remix confirm (issuer): omitting --credential-file fails with MANAGED_FLAG_REQUIRED', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-v054-b6-conf-iss-'));
  const homeDir = path.join(root, 'home');
  const repoDir = path.join(root, 'repo');
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(repoDir, { recursive: true });
  try {
    const planFile = path.join(root, 'plan.json');
    fs.writeFileSync(planFile, JSON.stringify({ format: 1, projectId: 'proj-c', planId: 'plan-c', planDigest: '2'.repeat(64), baseRef: 'a'.repeat(40), items: [] }), 'utf8');
    const res = await runCli(
      ['remix', 'confirm', '--repo', repoDir, '--plan-file', planFile, '--issue', 'ISSUE-118', '--approver', 'member-1', '--task', 'task-c', '--json'],
      { env: { ...process.env, VIDEOFLOW_HOME: homeDir, VF_MANAGED_MODE: '1', VF_AUTHORIZED_AUTHORS: 'member-1' } },
    );
    assert.equal(res.exitCode, 28, res.stderr);
    assert.match(res.stderr, /MANAGED_FLAG_REQUIRED/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
