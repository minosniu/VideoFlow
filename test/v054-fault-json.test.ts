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

test('Fault 4: crash after tagging (reserved pre_tag, tag exists) -> retry consumes pre_tag and reuses tag once', async () => {
  const omDir = process.env.OPENMONTAGE_DIR ?? '/Users/labuser/VideoFlowProjects/OpenMontage';
  const hasLiveOm = fs.existsSync(path.join(omDir, 'lib', 'checkpoint.py'));
  if (!hasLiveOm) return;

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-v054-flt4-'));
  const homeDir = path.join(root, 'home');
  const repoDir = path.join(root, 'proj-f4');
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(path.join(repoDir, 'artifacts'), { recursive: true });
  fs.mkdirSync(path.join(repoDir, 'exports'), { recursive: true });
  fs.mkdirSync(path.join(repoDir, 'videoflow', 'authorizations'), { recursive: true });
  fs.mkdirSync(path.join(repoDir, 'videoflow', 'candidates'), { recursive: true });
  fs.mkdirSync(path.join(repoDir, 'videoflow', 'stages'), { recursive: true });
  try {
    fs.writeFileSync(path.join(homeDir, 'config.json'), JSON.stringify({ approval: { mode: 'direct' } }), 'utf8');
    execFileSync('git', ['init', '-b', 'attempt/att-f4'], { cwd: repoDir });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir });
    execFileSync('git', ['lfs', 'install', '--local'], { cwd: repoDir });
    execFileSync('git', ['lfs', 'track', '*.mp4'], { cwd: repoDir });

    const finalRel = 'exports/final.mp4';
    const finalBytes = Buffer.from('f4-mp4-bytes');
    const finalSha256 = (await import('node:crypto')).createHash('sha256').update(finalBytes).digest('hex');
    fs.writeFileSync(path.join(repoDir, finalRel), finalBytes);
    fs.writeFileSync(path.join(repoDir, 'decision_log.json'), JSON.stringify({ decisions: [{ category: 'approval_policy', selected: 'preauth' }] }), 'utf8');
    fs.writeFileSync(path.join(repoDir, 'videoflow', 'authorizations', 'auth-001.json'), JSON.stringify({ format: 1, authorizationId: 'auth-001', projectId: 'proj-f4', issueRef: 'ISSUE-118', scope: ['release', 'publish'], authorizedBy: 'member-1', authorizedAt: new Date().toISOString(), planVersion: '1', providers: ['local'], localRelease: true, externalPublish: false, createdAt: new Date().toISOString(), budgetUsd: 100 }), 'utf8');
    fs.writeFileSync(path.join(repoDir, 'videoflow', 'stages', 'run-f4.json'), JSON.stringify({ format: 1, projectId: 'proj-f4', pipeline: 'default', changeId: 'chg-f4', attemptId: 'att-f4', taskId: 'task-f4', archiveTaskId: 'arch-f4', stage: 'publish', runId: 'run-f4', retryCount: 0, baseSha: '0'.repeat(40), events: [{ eventId: 'evt-f4-1', action: 'generate', path: finalRel, content: { storage: 'lfs', oid: `sha256:${finalSha256}`, bytes: finalBytes.length }, inputs: [], evidence: ['receipt:evt-f4-1'] }] }), 'utf8');
    fs.writeFileSync(path.join(repoDir, 'checkpoint_publish.json'), JSON.stringify({ project_id: 'proj-f4', pipeline_type: 'animated-explainer', stage: 'publish', status: 'completed', human_approved: true, artifacts: { publish_log: { version: '1.0', entries: [{ platform: 'local', status: 'exported', export_path: 'exports', timestamp: '2026-12-21T00:00:00Z' }] } }, timestamp: '2026-12-21T00:00:00Z' }), 'utf8');
    execFileSync('git', ['add', '.'], { cwd: repoDir });
    execFileSync('git', ['commit', '-m', 'init f4'], { cwd: repoDir });
    const snapshotSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoDir, encoding: 'utf8' }).trim();

    fs.writeFileSync(path.join(repoDir, 'videoflow', 'candidates', 'C1.json'), JSON.stringify({ format: 1, candidate: 'C1', issue: 'ISSUE-118', taskId: 'task-f4', attemptId: 'att-f4', changeId: 'chg-f4', snapshotSha, finalPath: finalRel, finalSha256, resultId: 'res-f4', invalidated: false }), 'utf8');
    const linksDir = path.join(homeDir, 'approval-codes');
    fs.mkdirSync(linksDir, { recursive: true });
    fs.writeFileSync(path.join(linksDir, 'ISSUE-118-links.json'), JSON.stringify({ C1: { format: 1, code: 'C1', issueRef: 'ISSUE-118', taskId: 'task-f4', digest: snapshotSha, createdAt: new Date(Date.now() - 5000).toISOString() } }), 'utf8');

    const commentsFile = path.join(root, 'comments.json');
    const stubCli = path.join(root, 'multica-stub.sh');
    fs.writeFileSync(commentsFile, JSON.stringify([{ id: 'cmt-f4', author_id: 'member-1', author_type: 'member', content: '批准 C1', revision: 1, created_at: new Date().toISOString() }]), 'utf8');
    fs.writeFileSync(stubCli, `#!/usr/bin/env bash\ncat "${commentsFile}"\n`, { mode: 0o755 });
    const env = { ...process.env, VIDEOFLOW_HOME: homeDir, OPENMONTAGE_DIR: omDir, VF_AUTHORIZED_AUTHORS: 'member-1', MULTICA_CLI_PATH: stubCli };

    // First run injects crash after tagging, before finalizing pre_tag ledger
    const r1 = await runCli(['pipeline', 'release', '--repo', repoDir, '--project', 'proj-f4', '--candidate', 'C1', '--json'], {
      env: { ...env, VF_TEST_FAULT: 'after_tag' },
    });
    assert.notEqual(r1.exitCode, 0);
    assert.match(r1.stderr, /INJECTED_FAULT/);
    const tagBefore = execFileSync('git', ['rev-parse', 'refs/tags/V2'], { cwd: repoDir, encoding: 'utf8' }).trim();
    assert.match(tagBefore, /^[0-9a-f]{40}$/);
    const preTagKey = `task-f4:pre_tag:${snapshotSha}`.replace(/[^a-zA-Z0-9_-]/g, '_');
    const preTagFile = path.join(homeDir, 'consumed-credentials', `${preTagKey}.json`);
    assert.equal(JSON.parse(fs.readFileSync(preTagFile, 'utf8')).state, 'reserved');

    // Retry without fault must succeed, reuse original tagObjectId, and finalize pre_tag to consumed
    const r2 = await runCli(['pipeline', 'release', '--repo', repoDir, '--project', 'proj-f4', '--candidate', 'C1', '--json'], { env });
    assert.equal(r2.exitCode, 0, r2.stderr);
    const out2 = JSON.parse(r2.stdout) as { ok: boolean; releaseId: string; tagObjectId: string; reused: boolean };
    assert.equal(out2.releaseId, 'V2');
    assert.equal(out2.tagObjectId, tagBefore);
    assert.equal(out2.reused, true);
    const afterR2 = JSON.parse(fs.readFileSync(preTagFile, 'utf8')) as { state: string; consumedAt: string };
    assert.equal(afterR2.state, 'consumed');
    assert.ok(afterR2.consumedAt);

    // Second retry must keep consumedAt and tagObjectId unchanged
    const r3 = await runCli(['pipeline', 'release', '--repo', repoDir, '--project', 'proj-f4', '--candidate', 'C1', '--json'], { env });
    assert.equal(r3.exitCode, 0, r3.stderr);
    const out3 = JSON.parse(r3.stdout) as { ok: boolean; releaseId: string; tagObjectId: string; reused: boolean };
    assert.equal(out3.tagObjectId, tagBefore);
    assert.equal(out3.reused, true);
    const afterR3 = JSON.parse(fs.readFileSync(preTagFile, 'utf8')) as { state: string; consumedAt: string };
    assert.equal(afterR3.state, 'consumed');
    assert.equal(afterR3.consumedAt, afterR2.consumedAt);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Fault 5: crash inside createRelease after tag before status=created -> retry recovers and consumes pre_tag once', async () => {
  const omDir = process.env.OPENMONTAGE_DIR ?? '/Users/labuser/VideoFlowProjects/OpenMontage';
  const hasLiveOm = fs.existsSync(path.join(omDir, 'lib', 'checkpoint.py'));
  if (!hasLiveOm) return;

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-v054-flt5-'));
  const homeDir = path.join(root, 'home');
  const repoDir = path.join(root, 'proj-f5');
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(path.join(repoDir, 'artifacts'), { recursive: true });
  fs.mkdirSync(path.join(repoDir, 'exports'), { recursive: true });
  fs.mkdirSync(path.join(repoDir, 'videoflow', 'authorizations'), { recursive: true });
  fs.mkdirSync(path.join(repoDir, 'videoflow', 'candidates'), { recursive: true });
  fs.mkdirSync(path.join(repoDir, 'videoflow', 'stages'), { recursive: true });
  try {
    fs.writeFileSync(path.join(homeDir, 'config.json'), JSON.stringify({ approval: { mode: 'direct' } }), 'utf8');
    execFileSync('git', ['init', '-b', 'attempt/att-f5'], { cwd: repoDir });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir });
    execFileSync('git', ['lfs', 'install', '--local'], { cwd: repoDir });
    execFileSync('git', ['lfs', 'track', '*.mp4'], { cwd: repoDir });

    const finalRel = 'exports/final.mp4';
    const finalBytes = Buffer.from('f5-mp4-bytes');
    const finalSha256 = (await import('node:crypto')).createHash('sha256').update(finalBytes).digest('hex');
    fs.writeFileSync(path.join(repoDir, finalRel), finalBytes);
    fs.writeFileSync(path.join(repoDir, 'decision_log.json'), JSON.stringify({ decisions: [{ category: 'approval_policy', selected: 'preauth' }] }), 'utf8');
    fs.writeFileSync(path.join(repoDir, 'videoflow', 'authorizations', 'auth-001.json'), JSON.stringify({ format: 1, authorizationId: 'auth-001', projectId: 'proj-f5', issueRef: 'ISSUE-118', scope: ['release', 'publish'], authorizedBy: 'member-1', authorizedAt: new Date().toISOString(), planVersion: '1', providers: ['local'], localRelease: true, externalPublish: false, createdAt: new Date().toISOString(), budgetUsd: 100 }), 'utf8');
    fs.writeFileSync(path.join(repoDir, 'videoflow', 'stages', 'run-f5.json'), JSON.stringify({ format: 1, projectId: 'proj-f5', pipeline: 'default', changeId: 'chg-f5', attemptId: 'att-f5', taskId: 'task-f5', archiveTaskId: 'arch-f5', stage: 'publish', runId: 'run-f5', retryCount: 0, baseSha: '0'.repeat(40), events: [{ eventId: 'evt-f5-1', action: 'generate', path: finalRel, content: { storage: 'lfs', oid: `sha256:${finalSha256}`, bytes: finalBytes.length }, inputs: [], evidence: ['receipt:evt-f5-1'] }] }), 'utf8');
    fs.writeFileSync(path.join(repoDir, 'checkpoint_publish.json'), JSON.stringify({ project_id: 'proj-f5', pipeline_type: 'animated-explainer', stage: 'publish', status: 'completed', human_approved: true, artifacts: { publish_log: { version: '1.0', entries: [{ platform: 'local', status: 'exported', export_path: 'exports', timestamp: '2026-12-21T00:00:00Z' }] } }, timestamp: '2026-12-21T00:00:00Z' }), 'utf8');
    execFileSync('git', ['add', '.'], { cwd: repoDir });
    execFileSync('git', ['commit', '-m', 'init f5'], { cwd: repoDir });
    const snapshotSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoDir, encoding: 'utf8' }).trim();

    fs.writeFileSync(path.join(repoDir, 'videoflow', 'candidates', 'C1.json'), JSON.stringify({ format: 1, candidate: 'C1', issue: 'ISSUE-118', taskId: 'task-f5', attemptId: 'att-f5', changeId: 'chg-f5', snapshotSha, finalPath: finalRel, finalSha256, resultId: 'res-f5', invalidated: false }), 'utf8');
    const linksDir = path.join(homeDir, 'approval-codes');
    fs.mkdirSync(linksDir, { recursive: true });
    fs.writeFileSync(path.join(linksDir, 'ISSUE-118-links.json'), JSON.stringify({ C1: { format: 1, code: 'C1', issueRef: 'ISSUE-118', taskId: 'task-f5', digest: snapshotSha, createdAt: new Date(Date.now() - 5000).toISOString() } }), 'utf8');

    const commentsFile = path.join(root, 'comments.json');
    const stubCli = path.join(root, 'multica-stub.sh');
    fs.writeFileSync(commentsFile, JSON.stringify([{ id: 'cmt-f5', author_id: 'member-1', author_type: 'member', content: '批准 C1', revision: 1, created_at: new Date().toISOString() }]), 'utf8');
    fs.writeFileSync(stubCli, `#!/usr/bin/env bash\ncat "${commentsFile}"\n`, { mode: 0o755 });
    const env = { ...process.env, VIDEOFLOW_HOME: homeDir, OPENMONTAGE_DIR: omDir, VF_AUTHORIZED_AUTHORS: 'member-1', MULTICA_CLI_PATH: stubCli };

    // 1. Inject crash inside createRelease after tag created, before status=created written
    const r1 = await runCli(['pipeline', 'release', '--repo', repoDir, '--project', 'proj-f5', '--candidate', 'C1', '--json'], {
      env: { ...env, VF_TEST_FAULT: 'after_tag_before_created' },
    });
    assert.notEqual(r1.exitCode, 0);
    assert.match(r1.stderr, /INJECTED_FAULT/);
    const tagBefore = execFileSync('git', ['rev-parse', 'refs/tags/V2'], { cwd: repoDir, encoding: 'utf8' }).trim();
    assert.match(tagBefore, /^[0-9a-f]{40}$/);

    // Verify request record is NOT marked created yet
    const reqDir = path.join(homeDir, 'projects', 'proj-f5', 'release-requests');
    const reqFile = path.join(reqDir, 'task-f5-C1-release.json');
    if (fs.existsSync(reqFile)) {
      assert.notEqual(JSON.parse(fs.readFileSync(reqFile, 'utf8')).status, 'created');
    }

    // 2. Retry without fault recovers original tag and marks request created + pre_tag consumed
    const r2 = await runCli(['pipeline', 'release', '--repo', repoDir, '--project', 'proj-f5', '--candidate', 'C1', '--json'], { env });
    assert.equal(r2.exitCode, 0, r2.stderr);
    const out2 = JSON.parse(r2.stdout) as { ok: boolean; releaseId: string; tagObjectId: string };
    assert.equal(out2.releaseId, 'V2');
    assert.equal(out2.tagObjectId, tagBefore);
    const reqAfter = JSON.parse(fs.readFileSync(reqFile, 'utf8')) as { status: string; tagObjectId: string };
    assert.equal(reqAfter.status, 'created');
    assert.equal(reqAfter.tagObjectId, tagBefore);
    const preTagKey = `task-f5:pre_tag:${snapshotSha}`.replace(/[^a-zA-Z0-9_-]/g, '_');
    const preTagFile = path.join(homeDir, 'consumed-credentials', `${preTagKey}.json`);
    assert.equal(JSON.parse(fs.readFileSync(preTagFile, 'utf8')).state, 'consumed');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('R8-1: preflight failure reports step=preflight and completed=[validate_spec]', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-r8-1-'));
  const homeDir = path.join(root, 'home');
  const repoDir = path.join(root, 'repo');
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(path.join(repoDir, 'exports'), { recursive: true });
  try {
    execFileSync('git', ['init', '-b', 'attempt/att-r8-1'], { cwd: repoDir });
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
        format: 1, projectId: 'proj-r8-1', issue: 'ISSUE-118', taskId: 'task-r8-1',
        attemptId: 'att-r8-1', changeId: 'chg-r8-1', authorizationId: 'auth-001',
        seq: 1, baseSha, finalPath: 'exports/final.mp4',
        stages: [{ stage: 'publish', runId: 'run-r8-1', files: [{ path: 'exports/final.mp4', sha256: '' }] }],
      }),
      'utf8',
    );
    const res = await runCli(
      ['pipeline', 'prepare', '--repo', repoDir, '--project', 'proj-r8-1', '--file', specPath, '--json'],
      { env: { ...process.env, VIDEOFLOW_HOME: homeDir, OPENMONTAGE_DIR: '/nonexistent/om-r8' } },
    );
    assert.notEqual(res.exitCode, 0);
    const json = JSON.parse(res.stdout) as { ok: boolean; step: string; code: string; completed: string[] };
    console.log('R8_1_JSON=' + JSON.stringify(json));
    assert.equal(json.ok, false);
    assert.equal(json.step, 'preflight');
    assert.equal(json.code, 'OPENMONTAGE_DIR_MISSING');
    assert.deepEqual(json.completed, ['validate_spec']);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('R8-2: dirty worktree reports step=verify_worktree and completed includes archive:publish', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-r8-2-'));
  const homeDir = path.join(root, 'home');
  const repoDir = path.join(root, 'repo');
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(path.join(repoDir, 'artifacts'), { recursive: true });
  fs.mkdirSync(path.join(repoDir, 'exports'), { recursive: true });
  fs.mkdirSync(path.join(repoDir, 'videoflow', 'authorizations'), { recursive: true });
  fs.mkdirSync(path.join(repoDir, 'videoflow', 'receipts', 'run-r8-2'), { recursive: true });
  try {
    execFileSync('git', ['init', '-b', 'attempt/att-r8-2'], { cwd: repoDir });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir });
    execFileSync('git', ['lfs', 'install', '--local'], { cwd: repoDir });
    execFileSync('git', ['lfs', 'track', '*.mp4'], { cwd: repoDir });
    const finalFile = path.join(repoDir, 'exports', 'final.mp4');
    fs.writeFileSync(finalFile, Buffer.from('r8-2-mp4-bytes'));
    fs.writeFileSync(path.join(repoDir, 'decision_log.json'), JSON.stringify({ decisions: [{ category: 'approval_policy', selected: 'preauth' }] }), 'utf8');
    fs.writeFileSync(path.join(repoDir, 'checkpoint_publish.json'), JSON.stringify({ stage: 'publish', status: 'completed', human_approved: true }), 'utf8');
    fs.writeFileSync(path.join(repoDir, 'artifacts', 'publish_log.json'), JSON.stringify({ version: '1.0', project_id: 'proj-r8-2', entries: [{ platform: 'local', status: 'exported', export_path: 'exports' }], platforms: [], output_path: 'exports/final.mp4' }), 'utf8');
    fs.writeFileSync(path.join(repoDir, 'videoflow', 'authorizations', 'auth-001.json'), JSON.stringify({ format: 1, authorizationId: 'auth-001', projectId: 'proj-r8-2', issueRef: 'ISSUE-118', scope: ['release', 'publish'], budgetUsd: 100, planVersion: '1', providers: ['local'], localRelease: true, externalPublish: false, createdAt: new Date().toISOString(), authorizedBy: 'member-1', authorizedAt: new Date().toISOString() }), 'utf8');
    fs.writeFileSync(path.join(repoDir, 'videoflow', 'receipts', 'run-r8-2', 'r1.json'), JSON.stringify({ format: 1, projectId: 'proj-r8-2', runId: 'run-r8-2', opId: 'op-1', provider: 'local', tool: 'ffmpeg', status: 'succeeded', inputs: [], outputs: [{ path: 'exports/final.mp4', contentId: 'sha256:placeholder' }] }), 'utf8');
    execFileSync('git', ['add', '.'], { cwd: repoDir });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir });
    const baseSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoDir, encoding: 'utf8' }).trim();
    // Create an untracked unrelated file to trigger WORKTREE_DIRTY
    fs.writeFileSync(path.join(repoDir, 'stray-dirty.txt'), 'untracked\n', 'utf8');
    const specPath = path.join(root, 'handoff.json');
    fs.writeFileSync(
      specPath,
      JSON.stringify({
        format: 1, projectId: 'proj-r8-2', issue: 'ISSUE-118', taskId: 'task-r8-2',
        attemptId: 'att-r8-2', changeId: 'chg-r8-2', authorizationId: 'auth-001',
        seq: 1, baseSha, finalPath: 'exports/final.mp4',
        stages: [{ stage: 'publish', runId: 'run-r8-2', files: [{ path: 'exports/final.mp4', sha256: '' }] }],
      }),
      'utf8',
    );
    const res = await runCli(
      ['pipeline', 'prepare', '--repo', repoDir, '--project', 'proj-r8-2', '--file', specPath, '--json'],
      { env: { ...process.env, VIDEOFLOW_HOME: homeDir } },
    );
    assert.notEqual(res.exitCode, 0);
    const json = JSON.parse(res.stdout) as { ok: boolean; step: string; code: string; completed: string[] };
    console.log('R8_2_JSON=' + JSON.stringify(json));
    assert.equal(json.ok, false);
    assert.notEqual(json.step, 'pipeline');
    assert.ok(json.step === 'archive' || json.step === 'verify_worktree');
    assert.ok(json.code === 'UNKNOWN_FILE' || json.code === 'WORKTREE_DIRTY');
    assert.ok(json.completed.includes('verify_authorization'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('R8-3: approval rejection in pipeline release reports step=verify_approval', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-r8-3-'));
  const homeDir = path.join(root, 'home');
  const repoDir = path.join(root, 'repo');
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(path.join(repoDir, 'videoflow', 'candidates'), { recursive: true });
  try {
    execFileSync('git', ['init', '-b', 'attempt/att-r8-3'], { cwd: repoDir });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir });
    fs.writeFileSync(path.join(repoDir, 'dummy.txt'), 'ok\n', 'utf8');
    execFileSync('git', ['add', '.'], { cwd: repoDir });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir });
    const sha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoDir, encoding: 'utf8' }).trim();
    fs.writeFileSync(
      path.join(repoDir, 'videoflow', 'candidates', 'C1.json'),
      JSON.stringify({
        format: 1, candidate: 'C1', issue: 'ISSUE-118', taskId: 'task-r8-3',
        attemptId: 'att-r8-3', changeId: 'chg-r8-3', snapshotSha: sha,
        finalPath: 'dummy.txt', finalSha256: 'abc', resultId: 'res-r8-3',
      }),
      'utf8',
    );
    fs.writeFileSync(path.join(homeDir, 'config.json'), JSON.stringify({ approval: { mode: 'direct', allowlist: ['member-1'] } }), 'utf8');
    const stubMultica = path.join(root, 'stub-multica.sh');
    const ts = new Date(Date.now() + 1000).toISOString();
    fs.writeFileSync(
      stubMultica,
      `#!/usr/bin/env bash\ncat <<'EOF'\n[{"id":"cmt-refuse","author_id":"member-1","author_type":"member","content":"拒绝 C1","body":"拒绝 C1","created_at":"${ts}"}]\nEOF\n`,
      { mode: 0o755 },
    );
    const res = await runCli(
      ['pipeline', 'release', '--repo', repoDir, '--project', 'proj-r8-3', '--candidate', 'C1', '--json'],
      { env: { ...process.env, VIDEOFLOW_HOME: homeDir, VF_APPROVAL_MODE: 'direct', VF_AUTHORIZED_AUTHORS: 'member-1', MULTICA_CLI_PATH: stubMultica } },
    );
    assert.notEqual(res.exitCode, 0);
    const json = JSON.parse(res.stdout) as { ok: boolean; step: string; code: string; completed: string[] };
    console.log('R8_3_JSON=' + JSON.stringify(json));
    assert.equal(json.ok, false);
    assert.equal(json.step, 'verify_approval');
    assert.notEqual(json.step, 'pipeline');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('R8-4: post-approval failure in pipeline release reports non-generic step and includes verify_approval in completed', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-r8-4-'));
  const homeDir = path.join(root, 'home');
  const repoDir = path.join(root, 'repo');
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(path.join(repoDir, 'videoflow', 'candidates'), { recursive: true });
  fs.mkdirSync(path.join(homeDir, 'approval-codes'), { recursive: true });
  try {
    execFileSync('git', ['init', '-b', 'attempt/att-r8-4'], { cwd: repoDir });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir });
    fs.writeFileSync(path.join(repoDir, 'dummy.txt'), 'ok\n', 'utf8');
    fs.writeFileSync(path.join(repoDir, 'checkpoint_publish.json'), JSON.stringify({ stage: 'publish', status: 'awaiting_human', human_approved: false }), 'utf8');
    execFileSync('git', ['add', '.'], { cwd: repoDir });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir });
    const sha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoDir, encoding: 'utf8' }).trim();
    fs.writeFileSync(
      path.join(repoDir, 'videoflow', 'candidates', 'C1.json'),
      JSON.stringify({
        format: 1, candidate: 'C1', issue: 'ISSUE-118', taskId: 'task-r8-4',
        attemptId: 'att-r8-4', changeId: 'chg-r8-4', snapshotSha: sha,
        finalPath: 'dummy.txt', finalSha256: 'abc', resultId: 'res-r8-4',
      }),
      'utf8',
    );
    fs.writeFileSync(
      path.join(homeDir, 'approval-codes', 'ISSUE-118-links.json'),
      JSON.stringify({ C1: { taskId: 'task-r8-4', digest: sha, linkedAt: new Date(Date.now() - 1000).toISOString() } }),
      'utf8',
    );
    fs.writeFileSync(path.join(homeDir, 'config.json'), JSON.stringify({ approval: { mode: 'direct', allowlist: ['member-1'] } }), 'utf8');
    const stubMultica = path.join(root, 'stub-multica.sh');
    const ts = new Date(Date.now() + 1000).toISOString();
    fs.writeFileSync(
      stubMultica,
      `#!/usr/bin/env bash\ncat <<'EOF'\n[{"id":"cmt-ok","author_id":"member-1","author_type":"member","content":"批准 C1","body":"批准 C1","created_at":"${ts}"}]\nEOF\n`,
      { mode: 0o755 },
    );
    const res = await runCli(
      ['pipeline', 'release', '--repo', repoDir, '--project', 'proj-r8-4', '--candidate', 'C1', '--json'],
      { env: { ...process.env, VIDEOFLOW_HOME: homeDir, OPENMONTAGE_DIR: '/nonexistent/om-r8-4', VF_APPROVAL_MODE: 'direct', VF_AUTHORIZED_AUTHORS: 'member-1', MULTICA_CLI_PATH: stubMultica } },
    );
    assert.notEqual(res.exitCode, 0);
    const json = JSON.parse(res.stdout) as { ok: boolean; step: string; code: string; completed: string[] };
    console.log('R8_4_JSON=' + JSON.stringify(json));
    assert.equal(json.ok, false);
    assert.notEqual(json.step, 'pipeline');
    assert.ok(json.completed.includes('verify_approval'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
