import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const CLI_BIN = path.resolve('dist/cli.js');
const OM_DIR = process.env.OPENMONTAGE_DIR ?? '/Users/labuser/VideoFlowProjects/OpenMontage';

function sha256File(p: string): string {
  return crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
}

function initRepo(name: string, withPlan = true) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `vf-es-${name}-`));
  const homeDir = path.join(root, 'home');
  const repoDir = path.join(root, 'repo');
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(path.join(repoDir, 'artifacts'), { recursive: true });
  fs.mkdirSync(path.join(repoDir, 'exports'), { recursive: true });
  fs.mkdirSync(path.join(repoDir, 'videoflow', 'authorizations'), { recursive: true });
  fs.mkdirSync(path.join(repoDir, 'videoflow', 'changes'), { recursive: true });
  fs.mkdirSync(path.join(repoDir, 'videoflow', 'remixes'), { recursive: true });
  fs.mkdirSync(path.join(repoDir, 'videoflow', 'receipts', 'run-es'), { recursive: true });

  execFileSync('git', ['init', '-b', 'attempt/att-es'], { cwd: repoDir });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir });
  execFileSync('git', ['lfs', 'install', '--local'], { cwd: repoDir });
  execFileSync('git', ['lfs', 'track', '*.mp4'], { cwd: repoDir });

  const finalPath = path.join(repoDir, 'exports', 'final.mp4');
  fs.writeFileSync(finalPath, Buffer.from(`bytes-${name}`));
  const finalSha256 = sha256File(finalPath);
  fs.writeFileSync(path.join(repoDir, 'checkpoint_publish.json'), JSON.stringify({ stage: 'publish', status: 'completed', human_approved: true }), 'utf8');
  fs.writeFileSync(path.join(repoDir, 'decision_log.json'), JSON.stringify({ decisions: [{ category: 'approval_policy', selected: 'preauth' }] }), 'utf8');
  fs.writeFileSync(path.join(repoDir, 'artifacts', 'publish_log.json'), JSON.stringify({ version: '1.0', entries: [{ platform: 'local', status: 'exported', export_path: 'exports', timestamp: '2026-12-21T00:00:00Z' }] }), 'utf8');
  fs.writeFileSync(path.join(repoDir, 'videoflow', 'authorizations', 'auth-001.json'), JSON.stringify({ format: 1, authorizationId: 'auth-001', projectId: 'proj-es', issueRef: 'ISSUE-118', scope: ['release', 'publish'], budgetUsd: 100, planVersion: '1', providers: ['local'], localRelease: true, externalPublish: false, createdAt: '2026-12-21T00:00:00Z', authorizedBy: 'member-1', authorizedAt: '2026-12-21T00:00:00Z' }), 'utf8');
  fs.writeFileSync(path.join(repoDir, 'videoflow', 'changes', 'chg-es.json'), JSON.stringify({ format: 1, projectId: 'proj-es', changeId: 'chg-es', attemptId: 'att-es', requestId: 'req-chg-es', baseRef: 'attempt/att-es', summary: 'es', touchedStages: ['publish'], reusableStages: [], todo: [], createdAt: '2026-12-21T00:00:00Z' }), 'utf8');
  if (withPlan) {
    fs.writeFileSync(path.join(repoDir, 'videoflow', 'remixes', 'plan-es.json'), JSON.stringify({ format: 1, planId: 'plan-es', attemptId: 'att-es', planDigest: 'sha256:es' }), 'utf8');
  }
  fs.writeFileSync(path.join(repoDir, 'videoflow', 'receipts', 'run-es', 'r1.json'), JSON.stringify({ format: 1, projectId: 'proj-es', runId: 'run-es', opId: 'op-1', provider: 'local', tool: 'ffmpeg', status: 'succeeded', inputs: [], outputs: [{ path: 'exports/final.mp4', contentId: `sha256:${finalSha256}` }] }), 'utf8');
  fs.writeFileSync(path.join(homeDir, 'config.json'), JSON.stringify({ approval: { mode: 'direct' } }), 'utf8');
  execFileSync('git', ['add', '.'], { cwd: repoDir });
  execFileSync('git', ['commit', '-m', `init ${name}`], { cwd: repoDir });
  const baseSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoDir, encoding: 'utf8' }).trim();
  const specPath = path.join(root, 'handoff.json');
  fs.writeFileSync(specPath, JSON.stringify({
    format: 1, projectId: 'proj-es', issue: 'ISSUE-118', taskId: 'task-es',
    attemptId: 'att-es', changeId: 'chg-es', authorizationId: 'auth-001',
    seq: 1, baseSha, finalPath: 'exports/final.mp4',
    result: { planId: 'plan-es', resultId: 'res-es', entries: [{ target: 'scene-01', kind: 'reuse' }] },
    stages: [{ stage: 'publish', runId: 'run-es', files: [{ path: 'exports/final.mp4', sha256: finalSha256 }] }],
  }), 'utf8');
  const env: NodeJS.ProcessEnv = { ...process.env, VIDEOFLOW_HOME: homeDir, OPENMONTAGE_DIR: OM_DIR, VF_MANAGED_MODE: '1', VF_APPROVAL_MODE: 'direct', VF_AUTHORIZED_AUTHORS: 'member-1' };
  return { root, homeDir, repoDir, specPath, baseSha, finalSha256, env };
}

function runVf(args: string[], env: NodeJS.ProcessEnv) {
  return spawnSync(process.execPath, [CLI_BIN, ...args], { env, encoding: 'utf8' });
}

test('E8-1: prepare missing final video reports step=candidate_create and completed includes restore_check', () => {
  const ctx = initRepo('missing-final');
  try {
    const spec = JSON.parse(fs.readFileSync(ctx.specPath, 'utf8')) as Record<string, unknown>;
    spec.finalPath = 'exports/does-not-exist.mp4';
    fs.writeFileSync(ctx.specPath, JSON.stringify(spec), 'utf8');
    const r = runVf(['pipeline', 'prepare', '--repo', ctx.repoDir, '--project', 'proj-es', '--file', ctx.specPath, '--json'], ctx.env);
    assert.notEqual(r.status, 0);
    const j = JSON.parse(r.stdout) as { code: string; step: string; completed: string[] };
    console.log('E8_1=' + JSON.stringify({ code: j.code, step: j.step, completed: j.completed }));
    assert.equal(j.code, 'FINAL_MISSING');
    assert.equal(j.step, 'candidate_create');
    assert.ok(j.completed.includes('restore_check'));
  } finally {
    fs.rmSync(ctx.root, { recursive: true, force: true });
  }
});

test('E8-2: prepare rerun with dirty worktree reports step=verify_worktree (not archive)', () => {
  const ctx = initRepo('dirty-rerun');
  try {
    const p1 = runVf(['pipeline', 'prepare', '--repo', ctx.repoDir, '--project', 'proj-es', '--file', ctx.specPath, '--json'], ctx.env);
    assert.equal(p1.status, 0, p1.stderr);
    fs.writeFileSync(path.join(ctx.repoDir, 'stray-after-prepare.txt'), 'dirty\n', 'utf8');
    const p2 = runVf(['pipeline', 'prepare', '--repo', ctx.repoDir, '--project', 'proj-es', '--file', ctx.specPath, '--json'], ctx.env);
    assert.notEqual(p2.status, 0);
    const j = JSON.parse(p2.stdout) as { code: string; step: string; completed: string[] };
    console.log('E8_2=' + JSON.stringify({ code: j.code, step: j.step, completed: j.completed }));
    assert.equal(j.code, 'WORKTREE_DIRTY');
    assert.equal(j.step, 'verify_worktree');
    assert.ok(j.completed.includes('archive:publish'));
  } finally {
    fs.rmSync(ctx.root, { recursive: true, force: true });
  }
});

test('E8-3: release missing candidate reports step=load_candidate', () => {
  const ctx = initRepo('missing-cand');
  try {
    const r = runVf(['pipeline', 'release', '--repo', ctx.repoDir, '--project', 'proj-es', '--candidate', 'C99', '--json'], ctx.env);
    assert.notEqual(r.status, 0);
    const j = JSON.parse(r.stdout) as { code: string; step: string; completed: string[] };
    console.log('E8_3=' + JSON.stringify({ code: j.code, step: j.step, completed: j.completed }));
    assert.equal(j.code, 'CANDIDATE_NOT_FOUND');
    assert.equal(j.step, 'load_candidate');
  } finally {
    fs.rmSync(ctx.root, { recursive: true, force: true });
  }
});

test('E8-4: release invalidated candidate reports step=load_candidate', () => {
  const ctx = initRepo('inv-cand');
  try {
    const p1 = runVf(['pipeline', 'prepare', '--repo', ctx.repoDir, '--project', 'proj-es', '--file', ctx.specPath, '--json'], ctx.env);
    assert.equal(p1.status, 0, p1.stderr);
    const candPath = path.join(ctx.repoDir, 'videoflow', 'candidates', 'C1.json');
    const c = JSON.parse(fs.readFileSync(candPath, 'utf8')) as Record<string, unknown>;
    c.invalidated = true;
    fs.writeFileSync(candPath, JSON.stringify(c), 'utf8');
    const r = runVf(['pipeline', 'release', '--repo', ctx.repoDir, '--project', 'proj-es', '--candidate', 'C1', '--json'], ctx.env);
    assert.notEqual(r.status, 0);
    const j = JSON.parse(r.stdout) as { code: string; step: string; completed: string[] };
    console.log('E8_4=' + JSON.stringify({ code: j.code, step: j.step, completed: j.completed }));
    assert.equal(j.code, 'CANDIDATE_INVALIDATED');
    assert.equal(j.step, 'load_candidate');
  } finally {
    fs.rmSync(ctx.root, { recursive: true, force: true });
  }
});

test('E8-5: release missing change record reports step=verify_gates', () => {
  const ctx = initRepo('missing-chg');
  try {
    const p1 = runVf(['pipeline', 'prepare', '--repo', ctx.repoDir, '--project', 'proj-es', '--file', ctx.specPath, '--json'], ctx.env);
    assert.equal(p1.status, 0, p1.stderr);
    fs.rmSync(path.join(ctx.repoDir, 'videoflow', 'changes', 'chg-es.json'));
    const r = runVf(['pipeline', 'release', '--repo', ctx.repoDir, '--project', 'proj-es', '--candidate', 'C1', '--json'], ctx.env);
    assert.notEqual(r.status, 0);
    const j = JSON.parse(r.stdout) as { code: string; step: string; completed: string[] };
    console.log('E8_5=' + JSON.stringify({ code: j.code, step: j.step, completed: j.completed }));
    assert.equal(j.code, 'CHANGE_NOT_FOUND');
    assert.equal(j.step, 'verify_gates');
    assert.deepEqual(j.completed, ['load_candidate']);
  } finally {
    fs.rmSync(ctx.root, { recursive: true, force: true });
  }
});

test('E8-6: release missing remix result reports step=verify_remix', () => {
  const ctx = initRepo('missing-res');
  try {
    const p1 = runVf(['pipeline', 'prepare', '--repo', ctx.repoDir, '--project', 'proj-es', '--file', ctx.specPath, '--json'], ctx.env);
    assert.equal(p1.status, 0, p1.stderr);
    const candPath = path.join(ctx.repoDir, 'videoflow', 'candidates', 'C1.json');
    const c = JSON.parse(fs.readFileSync(candPath, 'utf8')) as Record<string, unknown>;
    c.resultId = 'res-missing';
    fs.writeFileSync(candPath, JSON.stringify(c), 'utf8');
    const r = runVf(['pipeline', 'release', '--repo', ctx.repoDir, '--project', 'proj-es', '--candidate', 'C1', '--json'], ctx.env);
    assert.notEqual(r.status, 0);
    const j = JSON.parse(r.stdout) as { code: string; step: string; completed: string[] };
    console.log('E8_6=' + JSON.stringify({ code: j.code, step: j.step, completed: j.completed }));
    assert.equal(j.code, 'REMIX_RESULT_NOT_FOUND');
    assert.equal(j.step, 'verify_remix');
    assert.deepEqual(j.completed, ['load_candidate']);
  } finally {
    fs.rmSync(ctx.root, { recursive: true, force: true });
  }
});

test('E8-7: prepare coverage failure reports step=coverage_gate and completed includes rework_gate', () => {
  const ctx = initRepo('cov-fail');
  try {
    // Commit an extra uncovered MP4 so archive succeeds for final.mp4, then coverage_gate fails
    fs.writeFileSync(path.join(ctx.repoDir, 'exports', 'uncovered.mp4'), Buffer.from('uncovered-bytes'));
    execFileSync('git', ['add', 'exports/uncovered.mp4'], { cwd: ctx.repoDir });
    execFileSync('git', ['commit', '-m', 'add uncovered media'], { cwd: ctx.repoDir });
    const newBase = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: ctx.repoDir, encoding: 'utf8' }).trim();
    const spec = JSON.parse(fs.readFileSync(ctx.specPath, 'utf8')) as Record<string, unknown>;
    spec.baseSha = newBase;
    fs.writeFileSync(ctx.specPath, JSON.stringify(spec), 'utf8');

    const r = runVf(['pipeline', 'prepare', '--repo', ctx.repoDir, '--project', 'proj-es', '--file', ctx.specPath, '--json'], ctx.env);
    assert.notEqual(r.status, 0);
    const j = JSON.parse(r.stdout) as { code: string; step: string; completed: string[] };
    console.log('E8_7=' + JSON.stringify({ code: j.code, step: j.step, completed: j.completed }));
    assert.equal(j.code, 'COVERAGE_INCOMPLETE');
    assert.equal(j.step, 'coverage_gate');
    assert.ok(j.completed.includes('rework_gate'));
  } finally {
    fs.rmSync(ctx.root, { recursive: true, force: true });
  }
});

test('E8-8: release createRelease failure reports step=release_create and completed includes native_checkpoint', () => {
  const ctx = initRepo('rel-create-fail');
  try {
    const p1 = runVf(['pipeline', 'prepare', '--repo', ctx.repoDir, '--project', 'proj-es', '--file', ctx.specPath, '--json'], ctx.env);
    assert.equal(p1.status, 0, p1.stderr);
    const prepJson = JSON.parse(p1.stdout) as { candidate: string; snapshotSha: string };
    // Create a conflicting tag V2 pointing to a different commit/object to make createRelease fail
    execFileSync('git', ['tag', '-a', 'V2', '-m', 'existing conflict', ctx.baseSha], { cwd: ctx.repoDir });
    const stubMultica = path.join(ctx.root, 'stub-multica.sh');
    const ts = new Date(Date.now() + 2000).toISOString();
    fs.writeFileSync(
      stubMultica,
      `#!/usr/bin/env bash\ncat <<'EOF'\n[{"id":"cmt-e8-8","author_id":"member-1","author_type":"member","content":"批准 ${prepJson.candidate}","body":"批准 ${prepJson.candidate}","created_at":"${ts}"}]\nEOF\n`,
      { mode: 0o755 },
    );
    const r = runVf(
      ['pipeline', 'release', '--repo', ctx.repoDir, '--project', 'proj-es', '--candidate', prepJson.candidate, '--release', 'V2', '--json'],
      { ...ctx.env, MULTICA_CLI_PATH: stubMultica },
    );
    assert.notEqual(r.status, 0);
    const j = JSON.parse(r.stdout) as { code: string; step: string; completed: string[] };
    console.log('E8_8=' + JSON.stringify({ code: j.code, step: j.step, completed: j.completed }));
    assert.equal(j.step, 'release_create');
    assert.ok(j.completed.includes('native_checkpoint'));
  } finally {
    fs.rmSync(ctx.root, { recursive: true, force: true });
  }
});
