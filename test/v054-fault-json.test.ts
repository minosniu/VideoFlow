import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { runCli } from '../src/cli.js';

test('Fault 1: preflight failure (AUTHORIZATION_MISSING) does not hand off or archive', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-v054-flt1-'));
  const homeDir = path.join(root, 'home');
  const repoDir = path.join(root, 'repo');
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(path.join(repoDir, 'exports'), { recursive: true });
  try {
    execFileSync('git', ['init', '-b', 'attempt/att-f1'], { cwd: repoDir });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir });
    fs.writeFileSync(path.join(repoDir, 'exports', 'final.mp4'), 'bytes', 'utf8');
    execFileSync('git', ['add', '.'], { cwd: repoDir });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir });
    const baseSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoDir, encoding: 'utf8' }).trim();

    const taskDir = path.join(homeDir, 'projects', 'proj-f1', 'remix-tasks');
    fs.mkdirSync(taskDir, { recursive: true });
    const taskFile = path.join(taskDir, 'task-f1.json');
    fs.writeFileSync(
      taskFile,
      JSON.stringify({
        format: 1, projectId: 'proj-f1', taskId: 'task-f1', issueRef: 'ISSUE-118',
        owner: 'production', stage: 'publish', handoffSeq: 1, executionEpoch: 1, generation: 1, ops: [],
      }),
      'utf8',
    );

    const specPath = path.join(root, 'handoff.json');
    fs.writeFileSync(
      specPath,
      JSON.stringify({
        format: 1, projectId: 'proj-f1', issue: 'ISSUE-118', taskId: 'task-f1',
        attemptId: 'att-f1', changeId: 'chg-f1', authorizationId: 'missing-auth',
        seq: 1, baseSha, finalPath: 'exports/final.mp4',
        stages: [{ stage: 'publish', runId: 'run-f1', files: [{ path: 'exports/final.mp4', sha256: '' }] }],
      }),
      'utf8',
    );

    const res = await runCli(
      ['pipeline', 'prepare', '--repo', repoDir, '--project', 'proj-f1', '--file', specPath, '--json'],
      { env: { ...process.env, VIDEOFLOW_HOME: homeDir } },
    );
    assert.equal(res.exitCode, 28, res.stderr);
    assert.match(res.stderr, /AUTHORIZATION_MISSING/);
    const json = JSON.parse(res.stdout) as { ok: boolean; code: string; exitCode: number; next: string };
    assert.equal(json.ok, false);
    assert.equal(json.code, 'AUTHORIZATION_MISSING');
    assert.equal(json.exitCode, 28);

    // No handoff occurred, HEAD unchanged, no archive task record created
    const taskAfter = JSON.parse(fs.readFileSync(taskFile, 'utf8')) as { owner: string; handoffSeq: number };
    assert.equal(taskAfter.owner, 'production');
    assert.equal(taskAfter.handoffSeq, 1);
    const headAfter = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoDir, encoding: 'utf8' }).trim();
    assert.equal(headAfter, baseSha);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Fault 2: JSON error output on prepare failure contains ok, step, code, exitCode, items, completed, next', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-v054-flt2-'));
  const homeDir = path.join(root, 'home');
  const repoDir = path.join(root, 'repo');
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(repoDir, { recursive: true });
  try {
    const res = await runCli(
      ['pipeline', 'prepare', '--repo', repoDir, '--project', 'proj-f2', '--file', path.join(root, 'missing.json'), '--json'],
      { env: { ...process.env, VIDEOFLOW_HOME: homeDir } },
    );
    assert.notEqual(res.exitCode, 0);
    const json = JSON.parse(res.stdout) as { ok: boolean; step: string; code: string; exitCode: number; items: unknown[]; completed: unknown[]; next: string };
    assert.equal(json.ok, false);
    assert.equal(typeof json.step, 'string');
    assert.equal(typeof json.code, 'string');
    assert.equal(json.exitCode, res.exitCode);
    assert.ok(Array.isArray(json.items));
    assert.ok(Array.isArray(json.completed));
    assert.ok(['retry', 'fix_input', 'await_approval', 'escalate'].includes(json.next));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Fault 3: two-stage prepare --json reports step=archive, stage/runId of failing stage 2, completed includes stage 1 only', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-v054-flt3-'));
  const homeDir = path.join(root, 'home');
  const repoDir = path.join(root, 'repo');
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(path.join(repoDir, 'artifacts'), { recursive: true });
  fs.mkdirSync(path.join(repoDir, 'edit'), { recursive: true });
  fs.mkdirSync(path.join(repoDir, 'exports'), { recursive: true });
  fs.mkdirSync(path.join(repoDir, 'videoflow', 'authorizations'), { recursive: true });
  try {
    execFileSync('git', ['init', '-b', 'attempt/att-f3'], { cwd: repoDir });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir });
    execFileSync('git', ['lfs', 'install', '--local'], { cwd: repoDir });
    execFileSync('git', ['lfs', 'track', '*.mp4'], { cwd: repoDir });

    fs.writeFileSync(path.join(repoDir, 'edit', 'notes.txt'), 'edit stage ok\n', 'utf8');
    fs.writeFileSync(path.join(repoDir, 'exports', 'final.mp4'), Buffer.from('f3-mp4-bytes'));
    fs.writeFileSync(path.join(repoDir, 'decision_log.json'), JSON.stringify({ decisions: [{ category: 'approval_policy', selected: 'preauth' }] }), 'utf8');
    fs.writeFileSync(path.join(repoDir, 'checkpoint_edit.json'), JSON.stringify({ stage: 'edit', status: 'completed', human_approved: true }), 'utf8');
    fs.writeFileSync(path.join(repoDir, 'checkpoint_publish.json'), JSON.stringify({ stage: 'publish', status: 'completed', human_approved: true }), 'utf8');
    fs.writeFileSync(
      path.join(repoDir, 'videoflow', 'authorizations', 'auth-f3.json'),
      JSON.stringify({
        format: 1, authorizationId: 'auth-f3', projectId: 'proj-f3', issueRef: 'ISSUE-118',
        scope: ['release', 'publish', 'edit'], authorizedBy: 'member-1', authorizedAt: new Date().toISOString(),
        planVersion: '1', providers: ['local'], localRelease: true, externalPublish: false,
        createdAt: new Date().toISOString(), budgetUsd: 100,
      }),
      'utf8',
    );
    execFileSync('git', ['add', '.'], { cwd: repoDir });
    execFileSync('git', ['commit', '-m', 'init f3'], { cwd: repoDir });
    const baseSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoDir, encoding: 'utf8' }).trim();

    const specPath = path.join(root, 'handoff.json');
    fs.writeFileSync(
      specPath,
      JSON.stringify({
        format: 1, projectId: 'proj-f3', issue: 'ISSUE-118', taskId: 'task-f3',
        attemptId: 'att-f3', changeId: 'chg-f3', authorizationId: 'auth-f3',
        seq: 1, baseSha, finalPath: 'exports/final.mp4',
        stages: [
          { stage: 'edit', runId: 'run-edit-1', files: [{ path: 'edit/notes.txt', sha256: '' }] },
          { stage: 'publish', runId: 'run-pub-2', files: [{ path: 'exports/final.mp4', sha256: '' }] },
        ],
      }),
      'utf8',
    );

    const res = await runCli(
      ['pipeline', 'prepare', '--repo', repoDir, '--project', 'proj-f3', '--file', specPath, '--json'],
      { env: { ...process.env, VIDEOFLOW_HOME: homeDir } },
    );
    assert.equal(res.exitCode, 28, res.stderr);
    const json = JSON.parse(res.stdout) as {
      ok: boolean;
      step: string;
      code: string;
      stage?: string;
      runId?: string;
      completed: string[];
      items: string[];
      next: string;
    };
    console.log('FAULT3_JSON=' + JSON.stringify(json));
    assert.equal(json.ok, false);
    assert.equal(json.step, 'archive');
    assert.equal(json.code, 'RECEIPT_MISSING');
    assert.equal(json.stage, 'publish');
    assert.equal(json.runId, 'run-pub-2');
    assert.ok(json.completed.includes('archive:edit'));
    assert.ok(!json.completed.includes('archive:publish'));
    assert.equal(json.next, 'fix_input');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
