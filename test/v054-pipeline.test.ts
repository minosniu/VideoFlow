import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { execFileSync } from 'node:child_process';
import { BlockedError, toErrorJson } from '../src/errors.js';
import { runCli } from '../src/cli.js';
import { loadAndValidateHandoffSpec } from '../src/pipeline/spec.js';

test('toErrorJson emits structured JSON with next action', () => {
  const err = new BlockedError('RECEIPT_MISSING', ['edit/mix.wav'], 'BLOCKED RECEIPT_MISSING: edit/mix.wav');
  const json = toErrorJson(err, { step: 'prepare', stage: 'edit', runId: 'edit-1', completed: ['validate_spec'] });
  assert.equal(json.ok, false);
  assert.equal(json.step, 'prepare');
  assert.equal(json.code, 'RECEIPT_MISSING');
  assert.equal(json.exitCode, 28);
  assert.deepEqual(json.items, ['edit/mix.wav']);
  assert.equal(json.stage, 'edit');
  assert.equal(json.runId, 'edit-1');
  assert.deepEqual(json.completed, ['validate_spec']);
  assert.equal(json.next, 'fix_input');
});

test('toErrorJson suggests escalate for APPROVAL_ALREADY_CONSUMED', () => {
  const err = new BlockedError('APPROVAL_ALREADY_CONSUMED', ['C1'], 'BLOCKED APPROVAL_ALREADY_CONSUMED: C1');
  const json = toErrorJson(err, { step: 'release' });
  assert.equal(json.next, 'escalate');
});

test('loadAndValidateHandoffSpec rejects unsafe paths containing $ or ~', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-v054-spec-'));
  try {
    const specPath = path.join(dir, 'handoff.json');
    fs.writeFileSync(
      specPath,
      JSON.stringify({
        format: 1,
        projectId: 'proj-1',
        issue: 'ISSUE-118',
        taskId: 'task-1',
        attemptId: 'att-1',
        changeId: 'chg-1',
        authorizationId: 'auth-1',
        seq: 1,
        baseSha: 'a'.repeat(40),
        finalPath: 'exports/final.mp4',
        stages: [
          { stage: 'edit', runId: 'edit-1', files: [{ path: 'edit/$bad.wav', sha256: '' }] },
        ],
      }),
      'utf8',
    );
    assert.throws(
      () => loadAndValidateHandoffSpec({ specPath, repoDir: dir }),
      /UNSAFE_PATH/,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('B5 CLI: vf pipeline prepare rejects fake authorizationId with AUTHORIZATION_MISSING', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-v054-b5-auth-'));
  const homeDir = path.join(root, 'home');
  const repoDir = path.join(root, 'repo');
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(path.join(repoDir, 'exports'), { recursive: true });
  try {
    execFileSync('git', ['init', '-b', 'attempt/att-b5'], { cwd: repoDir });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir });
    fs.writeFileSync(path.join(repoDir, 'exports', 'final.mp4'), 'bytes', 'utf8');
    execFileSync('git', ['add', '.'], { cwd: repoDir });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir });
    const baseSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoDir, encoding: 'utf8' }).trim();
    const specPath = path.join(root, 'handoff.json');
    fs.writeFileSync(
      specPath,
      JSON.stringify({
        format: 1,
        projectId: 'proj-b5',
        issue: 'ISSUE-118',
        taskId: 'task-b5',
        attemptId: 'att-b5',
        changeId: 'chg-b5',
        authorizationId: 'fake-auth-does-not-exist',
        seq: 1,
        baseSha,
        finalPath: 'exports/final.mp4',
        stages: [{ stage: 'publish', runId: 'run-b5', files: [{ path: 'exports/final.mp4', sha256: '' }] }],
      }),
      'utf8',
    );
    const res = await runCli(
      ['pipeline', 'prepare', '--repo', repoDir, '--project', 'proj-b5', '--file', specPath, '--json'],
      { env: { ...process.env, VIDEOFLOW_HOME: homeDir } },
    );
    assert.equal(res.exitCode, 28, res.stderr);
    assert.match(res.stderr, /AUTHORIZATION_MISSING/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('B5 CLI: vf pipeline prepare with valid authorization rejects stale seq with HANDOFF_STALE', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-v054-b5-seq-'));
  const homeDir = path.join(root, 'home');
  const repoDir = path.join(root, 'repo');
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(path.join(repoDir, 'exports'), { recursive: true });
  fs.mkdirSync(path.join(repoDir, 'videoflow', 'authorizations'), { recursive: true });
  try {
    execFileSync('git', ['init', '-b', 'attempt/att-b5'], { cwd: repoDir });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir });
    fs.writeFileSync(path.join(repoDir, 'exports', 'final.mp4'), 'bytes', 'utf8');
    fs.writeFileSync(
      path.join(repoDir, 'videoflow', 'authorizations', 'auth-b5.json'),
      JSON.stringify({
        format: 1,
        authorizationId: 'auth-b5',
        projectId: 'proj-b5',
        issueRef: 'ISSUE-118',
        scope: ['release', 'publish'],
        authorizedBy: 'member-1',
        authorizedAt: new Date().toISOString(),
        planVersion: '1',
        providers: ['local'],
        localRelease: true,
        externalPublish: false,
        createdAt: new Date().toISOString(),
        budgetUsd: 100,
      }),
      'utf8',
    );
    execFileSync('git', ['add', '.'], { cwd: repoDir });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir });
    const baseSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoDir, encoding: 'utf8' }).trim();

    // Seed remix task at handoffSeq: 2
    const taskDir = path.join(homeDir, 'projects', 'proj-b5', 'remix-tasks');
    fs.mkdirSync(taskDir, { recursive: true });
    fs.writeFileSync(
      path.join(taskDir, 'task-b5.json'),
      JSON.stringify({
        format: 1,
        projectId: 'proj-b5',
        taskId: 'task-b5',
        issueRef: 'ISSUE-118',
        owner: 'engineering',
        stage: 'publish',
        handoffSeq: 2,
        executionEpoch: 1,
        ops: [],
      }),
      'utf8',
    );

    const specPath = path.join(root, 'handoff.json');
    fs.writeFileSync(
      specPath,
      JSON.stringify({
        format: 1,
        projectId: 'proj-b5',
        issue: 'ISSUE-118',
        taskId: 'task-b5',
        attemptId: 'att-b5',
        changeId: 'chg-b5',
        authorizationId: 'auth-b5',
        seq: 1,
        baseSha,
        finalPath: 'exports/final.mp4',
        stages: [{ stage: 'publish', runId: 'run-b5', files: [{ path: 'exports/final.mp4', sha256: '' }] }],
      }),
      'utf8',
    );
    const res = await runCli(
      ['pipeline', 'prepare', '--repo', repoDir, '--project', 'proj-b5', '--file', specPath, '--json'],
      { env: { ...process.env, VIDEOFLOW_HOME: homeDir } },
    );
    assert.equal(res.exitCode, 28, res.stderr);
    assert.match(res.stderr, /HANDOFF_STALE/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('B5 CLI: rerun after production->engineering handoff increments seq must not falsely throw HANDOFF_STALE', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-v054-b5-rerun-seq-'));
  const homeDir = path.join(root, 'home');
  const repoDir = path.join(root, 'repo');
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(path.join(repoDir, 'exports'), { recursive: true });
  fs.mkdirSync(path.join(repoDir, 'videoflow', 'authorizations'), { recursive: true });
  try {
    execFileSync('git', ['init', '-b', 'attempt/att-b5'], { cwd: repoDir });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir });
    fs.writeFileSync(path.join(repoDir, 'exports', 'final.mp4'), 'bytes', 'utf8');
    fs.writeFileSync(
      path.join(repoDir, 'videoflow', 'authorizations', 'auth-b5.json'),
      JSON.stringify({
        format: 1,
        authorizationId: 'auth-b5',
        projectId: 'proj-b5',
        issueRef: 'ISSUE-118',
        scope: ['release', 'publish'],
        authorizedBy: 'member-1',
        authorizedAt: new Date().toISOString(),
        planVersion: '1',
        providers: ['local'],
        localRelease: true,
        externalPublish: false,
        createdAt: new Date().toISOString(),
        budgetUsd: 100,
      }),
      'utf8',
    );
    execFileSync('git', ['add', '.'], { cwd: repoDir });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir });
    const baseSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoDir, encoding: 'utf8' }).trim();

    // Seed remix task owned by production at handoffSeq: 1
    const taskDir = path.join(homeDir, 'projects', 'proj-b5', 'remix-tasks');
    fs.mkdirSync(taskDir, { recursive: true });
    fs.writeFileSync(
      path.join(taskDir, 'task-b5.json'),
      JSON.stringify({
        format: 1,
        projectId: 'proj-b5',
        taskId: 'task-b5',
        issueRef: 'ISSUE-118',
        owner: 'production',
        stage: 'publish',
        handoffSeq: 1,
        executionEpoch: 1,
        generation: 1,
        ops: [],
      }),
      'utf8',
    );

    const specPath = path.join(root, 'handoff.json');
    fs.writeFileSync(
      specPath,
      JSON.stringify({
        format: 1,
        projectId: 'proj-b5',
        issue: 'ISSUE-118',
        taskId: 'task-b5',
        attemptId: 'att-b5',
        changeId: 'chg-b5',
        authorizationId: 'auth-b5',
        seq: 1,
        baseSha,
        finalPath: 'exports/final.mp4',
        stages: [{ stage: 'publish', runId: 'run-b5', files: [{ path: 'exports/final.mp4', sha256: '' }] }],
      }),
      'utf8',
    );

    const env = { ...process.env, VIDEOFLOW_HOME: homeDir };
    // First call triggers production -> engineering handoff (increments handoffSeq from 1 to 2), then stops at archive checkpoint check
    await runCli(['pipeline', 'prepare', '--repo', repoDir, '--project', 'proj-b5', '--file', specPath, '--json'], { env });

    // Second call with the SAME handoff.json (seq: 1) must NOT fail with HANDOFF_STALE
    const second = await runCli(['pipeline', 'prepare', '--repo', repoDir, '--project', 'proj-b5', '--file', specPath, '--json'], { env });
    assert.doesNotMatch(second.stderr, /HANDOFF_STALE/, `Unexpected HANDOFF_STALE on rerun: ${second.stderr}`);

    // Modified content with SAME seq (1) and baseSha must be rejected with HANDOFF_STALE
    const tamperedSpecPath = path.join(root, 'handoff-tampered.json');
    fs.writeFileSync(
      tamperedSpecPath,
      JSON.stringify({
        format: 1,
        projectId: 'proj-b5',
        issue: 'ISSUE-118',
        taskId: 'task-b5',
        attemptId: 'att-b5',
        changeId: 'chg-b5-different',
        authorizationId: 'auth-b5',
        seq: 1,
        baseSha,
        finalPath: 'exports/final.mp4',
        stages: [{ stage: 'publish', runId: 'run-b5', files: [{ path: 'exports/final.mp4', sha256: '' }] }],
      }),
      'utf8',
    );
    const tampered = await runCli(['pipeline', 'prepare', '--repo', repoDir, '--project', 'proj-b5', '--file', tamperedSpecPath, '--json'], { env });
    assert.equal(tampered.exitCode, 28, tampered.stderr);
    assert.match(tampered.stderr, /HANDOFF_STALE/);

    // After task advances to handoffSeq: 3, replaying original handoff.json (seq: 1) must be rejected with HANDOFF_STALE
    const taskFile = path.join(taskDir, 'task-b5.json');
    const taskData = JSON.parse(fs.readFileSync(taskFile, 'utf8')) as Record<string, unknown>;
    fs.writeFileSync(taskFile, JSON.stringify({ ...taskData, handoffSeq: 3 }), 'utf8');
    const replayed = await runCli(['pipeline', 'prepare', '--repo', repoDir, '--project', 'proj-b5', '--file', specPath, '--json'], { env });
    assert.equal(replayed.exitCode, 28, replayed.stderr);
    assert.match(replayed.stderr, /HANDOFF_STALE/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('B5 CLI happy path: missing receipt -> repair -> prepare succeeds -> rerun keeps same candidate & snapshotSha with no duplicate handoff', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-v054-b5-happy-'));
  const homeDir = path.join(root, 'home');
  const repoDir = path.join(root, 'repo');
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(path.join(repoDir, 'exports'), { recursive: true });
  fs.mkdirSync(path.join(repoDir, 'videoflow', 'authorizations'), { recursive: true });
  fs.mkdirSync(path.join(repoDir, 'videoflow', 'receipts', 'run-b5-happy'), { recursive: true });
  try {
    execFileSync('git', ['init', '-b', 'attempt/att-b5'], { cwd: repoDir });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir });
    execFileSync('git', ['lfs', 'install', '--local'], { cwd: repoDir });
    execFileSync('git', ['lfs', 'track', '*.mp4'], { cwd: repoDir });

    const finalRel = 'exports/final.mp4';
    const finalBytes = Buffer.from('b5-happy-mp4-bytes');
    const finalSha256 = crypto.createHash('sha256').update(finalBytes).digest('hex');
    fs.writeFileSync(path.join(repoDir, finalRel), finalBytes);
    fs.mkdirSync(path.join(repoDir, 'artifacts'), { recursive: true });
    fs.writeFileSync(
      path.join(repoDir, 'artifacts', 'publish_log.json'),
      JSON.stringify({
        version: '1.0',
        entries: [
          {
            platform: 'local',
            status: 'exported',
            export_path: 'exports',
            timestamp: '2026-12-21T00:00:00Z',
          },
        ],
      }),
      'utf8',
    );
    fs.writeFileSync(
      path.join(repoDir, 'decision_log.json'),
      JSON.stringify({ decisions: [{ category: 'approval_policy', selected: 'preauth' }] }),
      'utf8',
    );
    fs.writeFileSync(
      path.join(repoDir, 'checkpoint_publish.json'),
      JSON.stringify({ stage: 'publish', status: 'completed', human_approved: true }),
      'utf8',
    );
    fs.writeFileSync(
      path.join(repoDir, 'videoflow', 'authorizations', 'auth-b5.json'),
      JSON.stringify({
        format: 1,
        authorizationId: 'auth-b5',
        projectId: 'proj-b5',
        issueRef: 'ISSUE-118',
        scope: ['release', 'publish'],
        authorizedBy: 'member-1',
        authorizedAt: new Date().toISOString(),
        planVersion: '1',
        providers: ['local'],
        localRelease: true,
        externalPublish: false,
        createdAt: new Date().toISOString(),
        budgetUsd: 100,
      }),
      'utf8',
    );
    execFileSync('git', ['add', '.'], { cwd: repoDir });
    execFileSync('git', ['commit', '-m', 'init b5 happy'], { cwd: repoDir });
    const baseSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoDir, encoding: 'utf8' }).trim();

    const taskDir = path.join(homeDir, 'projects', 'proj-b5', 'remix-tasks');
    fs.mkdirSync(taskDir, { recursive: true });
    const taskFile = path.join(taskDir, 'task-b5.json');
    fs.writeFileSync(
      taskFile,
      JSON.stringify({
        format: 1,
        projectId: 'proj-b5',
        taskId: 'task-b5',
        issueRef: 'ISSUE-118',
        owner: 'production',
        stage: 'publish',
        handoffSeq: 1,
        executionEpoch: 1,
        generation: 1,
        ops: [],
      }),
      'utf8',
    );

    const specPath = path.join(root, 'handoff.json');
    fs.writeFileSync(
      specPath,
      JSON.stringify({
        format: 1,
        projectId: 'proj-b5',
        issue: 'ISSUE-118',
        taskId: 'task-b5',
        attemptId: 'att-b5',
        changeId: 'chg-b5',
        authorizationId: 'auth-b5',
        seq: 1,
        baseSha,
        finalPath: finalRel,
        stages: [{ stage: 'publish', runId: 'run-b5-happy', files: [{ path: finalRel, sha256: finalSha256 }] }],
      }),
      'utf8',
    );

    const env = { ...process.env, VIDEOFLOW_HOME: homeDir };

    // 1. Missing receipt -> exit 28 RECEIPT_MISSING
    const first = await runCli(['pipeline', 'prepare', '--repo', repoDir, '--project', 'proj-b5', '--file', specPath, '--json'], { env });
    assert.equal(first.exitCode, 28, first.stderr);
    assert.match(first.stderr, /RECEIPT_MISSING/);

    // 2. Repair missing receipt and retry -> exit 0
    fs.writeFileSync(
      path.join(repoDir, 'videoflow', 'receipts', 'run-b5-happy', 'r1.json'),
      JSON.stringify({
        format: 1,
        projectId: 'proj-b5',
        runId: 'run-b5-happy',
        opId: 'op-1',
        provider: 'local',
        tool: 'ffmpeg',
        status: 'succeeded',
        inputs: [],
        outputs: [{ path: finalRel, contentId: `sha256:${finalSha256}` }],
      }),
      'utf8',
    );
    const second = await runCli(['pipeline', 'prepare', '--repo', repoDir, '--project', 'proj-b5', '--file', specPath, '--json'], { env });
    assert.equal(second.exitCode, 0, second.stderr);
    const r2 = JSON.parse(second.stdout) as { ok: boolean; candidate: string; snapshotSha: string };
    assert.equal(r2.ok, true);

    // 3. Rerun -> exit 0, same candidate & snapshotSha, handoffSeq still 2 (no duplicate handoff)
    const third = await runCli(['pipeline', 'prepare', '--repo', repoDir, '--project', 'proj-b5', '--file', specPath, '--json'], { env });
    assert.equal(third.exitCode, 0, third.stderr);
    const r3 = JSON.parse(third.stdout) as { ok: boolean; candidate: string; snapshotSha: string };
    assert.equal(r3.ok, true);
    assert.equal(r3.candidate, r2.candidate);
    assert.equal(r3.snapshotSha, r2.snapshotSha);
    const taskAfter = JSON.parse(fs.readFileSync(taskFile, 'utf8')) as { handoffSeq: number };
    assert.equal(taskAfter.handoffSeq, 2);

    // 4. Unrelated receipt file under another runId must be rejected by archive/worktree checks
    const otherRunDir = path.join(repoDir, 'videoflow', 'receipts', 'other-unrelated-run');
    fs.mkdirSync(otherRunDir, { recursive: true });
    fs.writeFileSync(path.join(otherRunDir, 'stray.json'), '{}', 'utf8');
    const stray = await runCli(['pipeline', 'prepare', '--repo', repoDir, '--project', 'proj-b5', '--file', specPath, '--json'], { env });
    assert.equal(stray.exitCode, 28, stray.stderr);
    assert.match(stray.stderr, /WORKTREE_DIRTY|UNKNOWN_FILE/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('B8 cross-command: code-alloc --plan-file -> prepare -> prepare rerun -> code-alloc yields C1, C2, C2, C3 and preserves C1 planDigest', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-v054-b8-seq-'));
  const homeDir = path.join(root, 'home');
  const repoDir = path.join(root, 'repo');
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(path.join(repoDir, 'artifacts'), { recursive: true });
  fs.mkdirSync(path.join(repoDir, 'exports'), { recursive: true });
  fs.mkdirSync(path.join(repoDir, 'videoflow', 'authorizations'), { recursive: true });
  fs.mkdirSync(path.join(repoDir, 'videoflow', 'receipts', 'run-b8'), { recursive: true });
  try {
    execFileSync('git', ['init', '-b', 'attempt/att-b8'], { cwd: repoDir });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir });
    execFileSync('git', ['lfs', 'install', '--local'], { cwd: repoDir });
    execFileSync('git', ['lfs', 'track', '*.mp4'], { cwd: repoDir });

    const finalRel = 'exports/final.mp4';
    const finalBytes = Buffer.from('b8-mp4-bytes');
    const finalSha256 = crypto.createHash('sha256').update(finalBytes).digest('hex');
    fs.writeFileSync(path.join(repoDir, finalRel), finalBytes);
    fs.writeFileSync(path.join(repoDir, 'artifacts', 'publish_log.json'), JSON.stringify({ version: '1.0', entries: [{ platform: 'local', status: 'exported', export_path: 'exports', timestamp: '2026-12-21T00:00:00Z' }] }), 'utf8');
    fs.writeFileSync(path.join(repoDir, 'decision_log.json'), JSON.stringify({ decisions: [{ category: 'approval_policy', selected: 'preauth' }] }), 'utf8');
    fs.writeFileSync(path.join(repoDir, 'checkpoint_publish.json'), JSON.stringify({ stage: 'publish', status: 'completed', human_approved: true }), 'utf8');
    fs.writeFileSync(path.join(repoDir, 'videoflow', 'authorizations', 'auth-b8.json'), JSON.stringify({ format: 1, authorizationId: 'auth-b8', projectId: 'proj-b8', issueRef: 'ISSUE-118', scope: ['release', 'publish'], authorizedBy: 'member-1', authorizedAt: new Date().toISOString(), planVersion: '1', providers: ['local'], localRelease: true, externalPublish: false, createdAt: new Date().toISOString(), budgetUsd: 100 }), 'utf8');
    fs.writeFileSync(path.join(repoDir, 'videoflow', 'receipts', 'run-b8', 'r1.json'), JSON.stringify({ format: 1, projectId: 'proj-b8', runId: 'run-b8', opId: 'op-1', provider: 'local', tool: 'ffmpeg', status: 'succeeded', inputs: [], outputs: [{ path: finalRel, contentId: `sha256:${finalSha256}` }] }), 'utf8');
    execFileSync('git', ['add', '.'], { cwd: repoDir });
    execFileSync('git', ['commit', '-m', 'init b8'], { cwd: repoDir });
    const baseSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoDir, encoding: 'utf8' }).trim();

    const planDigest = '9'.repeat(64);
    const planFile = path.join(root, 'plan.json');
    fs.writeFileSync(planFile, JSON.stringify({ planId: 'plan-b8', planDigest }), 'utf8');
    const specPath = path.join(root, 'handoff.json');
    fs.writeFileSync(specPath, JSON.stringify({ format: 1, projectId: 'proj-b8', issue: 'ISSUE-118', taskId: 'task-b8', attemptId: 'att-b8', changeId: 'chg-b8', authorizationId: 'auth-b8', seq: 1, baseSha, finalPath: finalRel, stages: [{ stage: 'publish', runId: 'run-b8', files: [{ path: finalRel, sha256: finalSha256 }] }] }), 'utf8');

    const env = { ...process.env, VIDEOFLOW_HOME: homeDir };

    // 1. code-alloc --plan-file -> C1
    const s1 = await runCli(['remix', 'code-alloc', '--repo', repoDir, '--project', 'proj-b8', '--issue', 'ISSUE-118', '--prefix', 'C', '--task', 'task-b8', '--plan-file', planFile, '--json'], { env });
    assert.equal(s1.exitCode, 0, s1.stderr);
    const c1 = (JSON.parse(s1.stdout) as { code: string }).code;

    // 2. pipeline prepare -> C2
    const s2 = await runCli(['pipeline', 'prepare', '--repo', repoDir, '--project', 'proj-b8', '--file', specPath, '--json'], { env });
    assert.equal(s2.exitCode, 0, s2.stderr);
    const c2a = (JSON.parse(s2.stdout) as { candidate: string }).candidate;

    // 3. same handoff pipeline prepare rerun -> C2
    const s3 = await runCli(['pipeline', 'prepare', '--repo', repoDir, '--project', 'proj-b8', '--file', specPath, '--json'], { env });
    assert.equal(s3.exitCode, 0, s3.stderr);
    const c2b = (JSON.parse(s3.stdout) as { candidate: string }).candidate;

    // 4. code-alloc -> C3
    const s4 = await runCli(['remix', 'code-alloc', '--repo', repoDir, '--project', 'proj-b8', '--issue', 'ISSUE-118', '--prefix', 'C', '--task', 'task-b8', '--json'], { env });
    assert.equal(s4.exitCode, 0, s4.stderr);
    const c3 = (JSON.parse(s4.stdout) as { code: string }).code;

    assert.deepEqual([c1, c2a, c2b, c3], ['C1', 'C2', 'C2', 'C3']);
    const links = JSON.parse(fs.readFileSync(path.join(homeDir, 'approval-codes', 'ISSUE-118-links.json'), 'utf8')) as Record<string, { digest: string }>;
    assert.equal(links.C1?.digest, planDigest);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('B5 managed E2E: VF_MANAGED_MODE=1 prepare -> member approval -> default pipeline release -> idempotent retry', async () => {
  const omDir = process.env.OPENMONTAGE_DIR ?? '/Users/labuser/VideoFlowProjects/OpenMontage';
  const hasLiveOm = fs.existsSync(path.join(omDir, 'lib', 'checkpoint.py'));
  if (!hasLiveOm) return;

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-v054-b5-e2e-'));
  const homeDir = path.join(root, 'home');
  const repoDir = path.join(root, 'proj-b5-e2e');
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(path.join(repoDir, 'artifacts'), { recursive: true });
  fs.mkdirSync(path.join(repoDir, 'exports'), { recursive: true });
  fs.mkdirSync(path.join(repoDir, 'videoflow', 'authorizations'), { recursive: true });
  fs.mkdirSync(path.join(repoDir, 'videoflow', 'changes'), { recursive: true });
  fs.mkdirSync(path.join(repoDir, 'videoflow', 'receipts', 'run-b5-e2e'), { recursive: true });

  try {
    fs.writeFileSync(path.join(homeDir, 'config.json'), JSON.stringify({ approval: { mode: 'direct' } }), 'utf8');
    execFileSync('git', ['init', '-b', 'attempt/att-b5'], { cwd: repoDir });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir });
    execFileSync('git', ['lfs', 'install', '--local'], { cwd: repoDir });
    execFileSync('git', ['lfs', 'track', '*.mp4'], { cwd: repoDir });

    const finalRel = 'exports/final.mp4';
    const finalBytes = Buffer.from('b5-e2e-mp4-bytes');
    const finalSha256 = crypto.createHash('sha256').update(finalBytes).digest('hex');
    fs.writeFileSync(path.join(repoDir, finalRel), finalBytes);
    fs.writeFileSync(
      path.join(repoDir, 'artifacts', 'publish_log.json'),
      JSON.stringify({ version: '1.0', entries: [{ platform: 'local', status: 'exported', export_path: 'exports', timestamp: '2026-12-21T00:00:00Z' }] }),
      'utf8',
    );
    fs.writeFileSync(path.join(repoDir, 'decision_log.json'), JSON.stringify({ decisions: [{ category: 'approval_policy', selected: 'preauth' }] }), 'utf8');
    fs.writeFileSync(
      path.join(repoDir, 'videoflow', 'authorizations', 'auth-001.json'),
      JSON.stringify({
        format: 1, authorizationId: 'auth-001', projectId: 'proj-b5-e2e', issueRef: 'ISSUE-118',
        scope: ['release', 'publish'], authorizedBy: 'member-1', authorizedAt: new Date().toISOString(),
        planVersion: '1', providers: ['local'], localRelease: true, externalPublish: false,
        createdAt: new Date().toISOString(), budgetUsd: 100,
      }),
      'utf8',
    );
    fs.writeFileSync(
      path.join(repoDir, 'videoflow', 'receipts', 'run-b5-e2e', 'r1.json'),
      JSON.stringify({
        format: 1, projectId: 'proj-b5-e2e', runId: 'run-b5-e2e', opId: 'op-1',
        provider: 'local', tool: 'ffmpeg', status: 'succeeded', inputs: [],
        outputs: [{ path: finalRel, contentId: `sha256:${finalSha256}` }],
      }),
      'utf8',
    );
    // Write native prerequisite checkpoints + awaiting_human publish checkpoint
    const pyScript = [
      'import sys, types',
      'from pathlib import Path',
      `sys.path.insert(0, ${JSON.stringify(omDir)})`,
      'sys.modules.setdefault("pytest", types.ModuleType("pytest"))',
      'from lib.checkpoint import CANONICAL_STAGE_ARTIFACTS, write_checkpoint',
      'from tests.contracts.test_phase0_contracts import sample_artifact',
      `pipeline_dir = Path(${JSON.stringify(root)})`,
      'for st in ["research", "proposal", "script", "scene_plan", "assets", "edit", "compose"]:',
      '    name = CANONICAL_STAGE_ARTIFACTS[st]',
      '    art = sample_artifact(name)',
      '    if name == "edit_decisions": art.setdefault("render_runtime", "remotion")',
      '    write_checkpoint(pipeline_dir, "proj-b5-e2e", st, "completed", artifacts={name: art}, pipeline_type="animated-explainer", human_approved=True)',
    ].join('\n');
    execFileSync(path.join(omDir, '.venv', 'bin', 'python'), ['-c', pyScript], { cwd: repoDir, stdio: 'pipe' });
    fs.writeFileSync(
      path.join(repoDir, 'checkpoint_publish.json'),
      JSON.stringify({
        project_id: 'proj-b5-e2e', pipeline_type: 'animated-explainer', stage: 'publish', status: 'awaiting_human', human_approved: false,
        artifacts: { publish_log: { version: '1.0', entries: [{ platform: 'local', status: 'exported', export_path: 'exports', timestamp: '2026-12-21T00:00:00Z' }] } },
        timestamp: '2026-12-21T00:00:00Z',
      }, null, 2),
      'utf8',
    );
    fs.writeFileSync(
      path.join(repoDir, 'videoflow', 'changes', 'chg-b5-e2e.json'),
      JSON.stringify({
        format: 1,
        projectId: 'proj-b5-e2e',
        changeId: 'chg-b5-e2e',
        attemptId: 'att-b5',
        requestId: 'req-chg-b5',
        baseRef: 'attempt/att-b5',
        summary: 'b5 managed e2e change',
        touchedStages: ['publish'],
        reusableStages: [],
        todo: [],
        createdAt: '2026-12-21T00:00:00Z',
      }),
      'utf8',
    );
    fs.mkdirSync(path.join(repoDir, 'videoflow', 'remixes'), { recursive: true });
    fs.writeFileSync(
      path.join(repoDir, 'videoflow', 'remixes', 'plan-b5-e2e.json'),
      JSON.stringify({
        format: 1,
        planId: 'plan-b5-e2e',
        attemptId: 'att-b5',
        planDigest: 'sha256:b5e2e',
      }),
      'utf8',
    );
    execFileSync('git', ['add', '.'], { cwd: repoDir });
    execFileSync('git', ['commit', '-m', 'init b5 e2e'], { cwd: repoDir });
    const baseSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoDir, encoding: 'utf8' }).trim();

    const specPath = path.join(root, 'handoff.json');
    fs.writeFileSync(
      specPath,
      JSON.stringify({
        format: 1, projectId: 'proj-b5-e2e', issue: 'ISSUE-118', taskId: 'task-b5-e2e',
        attemptId: 'att-b5', changeId: 'chg-b5-e2e', authorizationId: 'auth-001',
        seq: 1, baseSha, finalPath: finalRel,
        result: { planId: 'plan-b5-e2e', resultId: 'res-b5-e2e', entries: [{ target: 'scene-01', kind: 'reuse' }] },
        stages: [{ stage: 'publish', runId: 'run-b5-e2e', files: [{ path: finalRel, sha256: finalSha256 }] }],
      }),
      'utf8',
    );

    const env = { ...process.env, VIDEOFLOW_HOME: homeDir, OPENMONTAGE_DIR: omDir, VF_MANAGED_MODE: '1', VF_AUTHORIZED_AUTHORS: 'member-1' };

    // 1. Run prepare
    const prep = await runCli(['pipeline', 'prepare', '--repo', repoDir, '--project', 'proj-b5-e2e', '--file', specPath, '--json'], { env });
    assert.equal(prep.exitCode, 0, prep.stderr);
    const prepJson = JSON.parse(prep.stdout) as { ok: boolean; candidate: string; snapshotSha: string };
    assert.equal(prepJson.ok, true);

    // 2. Stub member approval comment for the generated candidate
    const commentsFile = path.join(root, 'comments.json');
    const stubCli = path.join(root, 'multica-stub.sh');
    fs.writeFileSync(commentsFile, JSON.stringify([{ id: 'cmt-b5-e2e', author_id: 'member-1', author_type: 'member', content: `批准 ${prepJson.candidate}`, revision: 1, created_at: new Date().toISOString() }]), 'utf8');
    fs.writeFileSync(stubCli, `#!/usr/bin/env bash\ncat "${commentsFile}"\n`, { mode: 0o755 });
    const relEnv = { ...env, MULTICA_CLI_PATH: stubCli };

    // 3. Run default-arg pipeline release
    const rel1 = await runCli(['pipeline', 'release', '--repo', repoDir, '--project', 'proj-b5-e2e', '--candidate', prepJson.candidate, '--json'], { env: relEnv });
    assert.equal(rel1.exitCode, 0, rel1.stderr);
    const r1 = JSON.parse(rel1.stdout) as { ok: boolean; releaseId: string; tagObjectId: string; snapshotSha: string };
    assert.equal(r1.ok, true);
    assert.equal(r1.snapshotSha, prepJson.snapshotSha);

    // 4. Retry returns same releaseId and tagObjectId with reused: true
    const rel2 = await runCli(['pipeline', 'release', '--repo', repoDir, '--project', 'proj-b5-e2e', '--candidate', prepJson.candidate, '--json'], { env: relEnv });
    assert.equal(rel2.exitCode, 0, rel2.stderr);
    const r2 = JSON.parse(rel2.stdout) as { ok: boolean; releaseId: string; tagObjectId: string; reused: boolean };
    assert.equal(r2.ok, true);
    assert.equal(r2.releaseId, r1.releaseId);
    assert.equal(r2.tagObjectId, r1.tagObjectId);
    assert.equal(r2.reused, true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
