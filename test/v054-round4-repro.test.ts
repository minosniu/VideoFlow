import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { runCli } from '../src/cli.js';

function sha256File(p: string): string {
  return crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
}

function initPreparedRepo(prefix: string, opts: {
  projectId: string;
  taskId: string;
  attemptId: string;
  changeId: string;
  authId: string;
  runId: string;
  issue?: string;
  includeTask?: boolean;
  includeResult?: boolean;
  seq?: number;
}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const homeDir = path.join(root, 'home');
  const repoDir = path.join(root, 'repo');
  const issue = opts.issue ?? 'ISSUE-118';
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(path.join(repoDir, 'artifacts'), { recursive: true });
  fs.mkdirSync(path.join(repoDir, 'exports'), { recursive: true });
  fs.mkdirSync(path.join(repoDir, 'videoflow', 'authorizations'), { recursive: true });
  fs.mkdirSync(path.join(repoDir, 'videoflow', 'changes'), { recursive: true });

  execFileSync('git', ['init', '-b', `attempt/${opts.attemptId}`], { cwd: repoDir });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir });
  execFileSync('git', ['lfs', 'install', '--local'], { cwd: repoDir });
  execFileSync('git', ['lfs', 'track', '*.mp4'], { cwd: repoDir });

  const finalFile = path.join(repoDir, 'exports', 'final.mp4');
  fs.writeFileSync(finalFile, Buffer.from(`${prefix}-mp4-bytes`));
  const finalSha256 = sha256File(finalFile);
  fs.mkdirSync(path.join(repoDir, 'videoflow', 'receipts', opts.runId), { recursive: true });
  fs.writeFileSync(
    path.join(repoDir, 'videoflow', 'receipts', opts.runId, 'r1.json'),
    JSON.stringify({
      format: 1,
      projectId: opts.projectId,
      runId: opts.runId,
      opId: 'op-1',
      provider: 'local',
      tool: 'ffmpeg',
      status: 'succeeded',
      inputs: [],
      outputs: [{ path: 'exports/final.mp4', contentId: `sha256:${finalSha256}` }],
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
    path.join(repoDir, 'artifacts', 'publish_log.json'),
    JSON.stringify({
      version: '1.0',
      project_id: opts.projectId,
      entries: [{ platform: 'local', status: 'exported', export_path: 'exports' }],
      platforms: [],
      output_path: 'exports/final.mp4',
    }),
    'utf8',
  );
  fs.writeFileSync(
    path.join(repoDir, 'videoflow', 'authorizations', `${opts.authId}.json`),
    JSON.stringify({
      format: 1,
      authorizationId: opts.authId,
      projectId: opts.projectId,
      issueRef: issue,
      scope: ['release', 'publish'],
      budgetUsd: 100,
      planVersion: '1',
      providers: ['local'],
      localRelease: true,
      externalPublish: false,
      createdAt: new Date().toISOString(),
      authorizedBy: 'member-1',
      authorizedAt: new Date().toISOString(),
    }),
    'utf8',
  );
  fs.writeFileSync(
    path.join(repoDir, 'videoflow', 'changes', `${opts.changeId}.json`),
    JSON.stringify({
      format: 1,
      changeId: opts.changeId,
      projectId: opts.projectId,
      issueRef: issue,
      attemptId: opts.attemptId,
      summary: `${prefix} change`,
      createdAt: new Date().toISOString(),
    }),
    'utf8',
  );
  execFileSync('git', ['add', '.'], { cwd: repoDir });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir });
  const baseSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoDir, encoding: 'utf8' }).trim();

  const taskFile = path.join(homeDir, 'projects', opts.projectId, 'remix-tasks', `${opts.taskId}.json`);
  if (opts.includeTask !== false) {
    fs.mkdirSync(path.dirname(taskFile), { recursive: true });
    fs.writeFileSync(
      taskFile,
      JSON.stringify({
        format: 1,
        projectId: opts.projectId,
        taskId: opts.taskId,
        issueRef: issue,
        owner: 'production',
        stage: 'publish',
        handoffSeq: opts.seq ?? 1,
        executionEpoch: 1,
        generation: 1,
        ops: [],
      }),
      'utf8',
    );
  }

  const specPath = path.join(root, 'handoff.json');
  const spec: Record<string, unknown> = {
    format: 1,
    projectId: opts.projectId,
    issue,
    taskId: opts.taskId,
    attemptId: opts.attemptId,
    changeId: opts.changeId,
    authorizationId: opts.authId,
    seq: opts.seq ?? 1,
    baseSha,
    finalPath: 'exports/final.mp4',
    stages: [
      {
        stage: 'publish',
        runId: opts.runId,
        files: [
          { path: 'exports/final.mp4', sha256: finalSha256 },
          { path: 'artifacts/publish_log.json', sha256: sha256File(path.join(repoDir, 'artifacts', 'publish_log.json')) },
        ],
      },
    ],
  };
  if (opts.includeResult) {
    spec.result = {
      planId: 'plan-r4-2',
      resultId: 'res-r4-2',
      status: 'completed',
      summary: 'remix completed',
      outputs: [{ path: 'exports/final.mp4', sha256: finalSha256 }],
    };
  }
  fs.writeFileSync(specPath, JSON.stringify(spec, null, 2), 'utf8');

  return { root, homeDir, repoDir, specPath, taskFile, baseSha, finalSha256, spec };
}

test('R4-2: prepare rerun with result in handoff.json succeeds without BASE_DRIFT', async () => {
  const ctx = initPreparedRepo('vf-r4-2-', {
    projectId: 'proj-r4-2',
    taskId: 'task-r4-2',
    attemptId: 'att-r4-2',
    changeId: 'chg-r4-2',
    authId: 'auth-r4-2',
    runId: 'run-r4-2',
    includeResult: true,
  });
  try {
    const first = await runCli(
      ['pipeline', 'prepare', '--repo', ctx.repoDir, '--project', 'proj-r4-2', '--file', ctx.specPath, '--json'],
      { env: { ...process.env, VIDEOFLOW_HOME: ctx.homeDir } },
    );
    assert.equal(first.exitCode, 0, `first prepare failed: ${first.stderr}`);
    const firstJson = JSON.parse(first.stdout) as { ok: boolean; candidate: string; snapshotSha: string };
    assert.equal(firstJson.ok, true);

    const second = await runCli(
      ['pipeline', 'prepare', '--repo', ctx.repoDir, '--project', 'proj-r4-2', '--file', ctx.specPath, '--json'],
      { env: { ...process.env, VIDEOFLOW_HOME: ctx.homeDir } },
    );
    assert.equal(second.exitCode, 0, `second prepare failed: ${second.stderr}`);
    const secondJson = JSON.parse(second.stdout) as { ok: boolean; candidate: string; snapshotSha: string };
    assert.equal(secondJson.candidate, firstJson.candidate);
    assert.equal(secondJson.snapshotSha, firstJson.snapshotSha);
  } finally {
    fs.rmSync(ctx.root, { recursive: true, force: true });
  }
});

test('R4-3: pipeline release rejects cross-attempt remix plan and cross-attempt remix result with REMIX_ATTEMPT_MISMATCH', async () => {
  const ctx = initPreparedRepo('vf-r4-3-', {
    projectId: 'proj-r4-3',
    taskId: 'task-r4-3',
    attemptId: 'att-r4-3',
    changeId: 'chg-r4-3',
    authId: 'auth-001',
    runId: 'run-r4-3',
  });
  try {
    const prep = await runCli(
      ['pipeline', 'prepare', '--repo', ctx.repoDir, '--project', 'proj-r4-3', '--file', ctx.specPath, '--json'],
      { env: { ...process.env, VIDEOFLOW_HOME: ctx.homeDir } },
    );
    assert.equal(prep.exitCode, 0, prep.stderr);
    const prepJson = JSON.parse(prep.stdout) as { candidate: string; snapshotSha: string };

    // Commit both cross-attempt cases into a new snapshot commit
    const remixDir = path.join(ctx.repoDir, 'videoflow', 'remixes');
    fs.mkdirSync(path.join(remixDir, 'plan-cross', 'results'), { recursive: true });
    fs.mkdirSync(path.join(remixDir, 'plan-ok', 'results'), { recursive: true });
    // Case A: plan belongs to att-OTHER, result belongs to att-r4-3
    fs.writeFileSync(
      path.join(remixDir, 'plan-cross.json'),
      JSON.stringify({ format: 1, planId: 'plan-cross', attemptId: 'att-OTHER', planDigest: 'sha256:aaa' }),
      'utf8',
    );
    fs.writeFileSync(
      path.join(remixDir, 'plan-cross', 'results', 'res-cross.json'),
      JSON.stringify({ format: 1, planId: 'plan-cross', resultId: 'res-cross', attemptId: 'att-r4-3', entries: [] }),
      'utf8',
    );
    // Case B: plan belongs to att-r4-3, result belongs to att-OTHER
    fs.writeFileSync(
      path.join(remixDir, 'plan-ok.json'),
      JSON.stringify({ format: 1, planId: 'plan-ok', attemptId: 'att-r4-3', planDigest: 'sha256:bbb' }),
      'utf8',
    );
    fs.writeFileSync(
      path.join(remixDir, 'plan-ok', 'results', 'res-other.json'),
      JSON.stringify({ format: 1, planId: 'plan-ok', resultId: 'res-other', attemptId: 'att-OTHER', entries: [] }),
      'utf8',
    );
    execFileSync('git', ['add', 'videoflow/remixes'], { cwd: ctx.repoDir });
    execFileSync('git', ['commit', '-m', 'add cross-attempt remix fixtures'], { cwd: ctx.repoDir });
    const crossSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: ctx.repoDir, encoding: 'utf8' }).trim();

    fs.writeFileSync(
      path.join(ctx.homeDir, 'config.json'),
      JSON.stringify({ approval: { mode: 'direct', allowlist: ['member-1'] } }),
      'utf8',
    );
    const stubMultica = path.join(ctx.root, 'stub-multica.sh');
    const commentTs = new Date(Date.now() + 1000).toISOString();
    fs.writeFileSync(
      stubMultica,
      `#!/usr/bin/env bash
cat <<'EOF'
[{"id":"cmt-r4-3","author_id":"member-1","author_type":"member","content":"批准 ${prepJson.candidate}","body":"批准 ${prepJson.candidate}","created_at":"${commentTs}"}]
EOF
`,
      { mode: 0o755 },
    );
    const env = {
      ...process.env,
      VIDEOFLOW_HOME: ctx.homeDir,
      VF_APPROVAL_MODE: 'direct',
      VF_AUTHORIZED_AUTHORS: 'member-1',
      MULTICA_CLI_PATH: stubMultica,
    };
    const linksPath = path.join(ctx.homeDir, 'approval-codes', 'ISSUE-118-links.json');
    const links = JSON.parse(fs.readFileSync(linksPath, 'utf8')) as Record<string, Record<string, unknown>>;
    links[prepJson.candidate] = { ...links[prepJson.candidate], digest: crossSha };
    fs.writeFileSync(linksPath, JSON.stringify(links, null, 2), 'utf8');

    const candPath = path.join(ctx.repoDir, 'videoflow', 'candidates', `${prepJson.candidate}.json`);
    const baseCand = JSON.parse(fs.readFileSync(candPath, 'utf8')) as Record<string, unknown>;

    for (const [label, resultId] of [
      ['plan-cross', 'res-cross'],
      ['result-cross', 'res-other'],
    ] as const) {
      fs.writeFileSync(
        candPath,
        JSON.stringify({ ...baseCand, snapshotSha: crossSha, resultId }, null, 2),
        'utf8',
      );
      const rel = await runCli(
        ['pipeline', 'release', '--repo', ctx.repoDir, '--project', 'proj-r4-3', '--candidate', prepJson.candidate, '--json'],
        { env },
      );
      assert.notEqual(rel.exitCode, 0, `${label}: expected cross-attempt release to fail`);
      assert.match(rel.stderr + rel.stdout, /REMIX_ATTEMPT_MISMATCH/, `${label}: wrong error`);
      const tags = execFileSync('git', ['tag', '--list'], { cwd: ctx.repoDir, encoding: 'utf8' }).trim();
      assert.equal(tags, '', `${label}: expected no release tag, got ${tags}`);
    }
  } finally {
    fs.rmSync(ctx.root, { recursive: true, force: true });
  }
});

test('R4-4: rerunning prepare after invalidating candidate C1 fails with CANDIDATE_INVALIDATED', async () => {
  const ctx = initPreparedRepo('vf-r4-4-', {
    projectId: 'proj-r4-4',
    taskId: 'task-r4-4',
    attemptId: 'att-r4-4',
    changeId: 'chg-r4-4',
    authId: 'auth-r4-4',
    runId: 'run-r4-4',
  });
  try {
    const first = await runCli(
      ['pipeline', 'prepare', '--repo', ctx.repoDir, '--project', 'proj-r4-4', '--file', ctx.specPath, '--json'],
      { env: { ...process.env, VIDEOFLOW_HOME: ctx.homeDir } },
    );
    assert.equal(first.exitCode, 0, first.stderr);
    const firstJson = JSON.parse(first.stdout) as { candidate: string };

    const candPath = path.join(ctx.repoDir, 'videoflow', 'candidates', `${firstJson.candidate}.json`);
    assert.ok(fs.existsSync(candPath), `candidate file missing at ${candPath}`);
    const candData = JSON.parse(fs.readFileSync(candPath, 'utf8')) as Record<string, unknown>;
    candData.invalidated = true;
    fs.writeFileSync(candPath, JSON.stringify(candData, null, 2), 'utf8');

    const second = await runCli(
      ['pipeline', 'prepare', '--repo', ctx.repoDir, '--project', 'proj-r4-4', '--file', ctx.specPath, '--json'],
      { env: { ...process.env, VIDEOFLOW_HOME: ctx.homeDir } },
    );
    assert.notEqual(second.exitCode, 0, 'expected invalidated candidate rerun to fail');
    assert.match(second.stderr + second.stdout, /CANDIDATE_INVALIDATED/);
  } finally {
    fs.rmSync(ctx.root, { recursive: true, force: true });
  }
});

test('R4-5: wrong baseSha fails with BASE_DRIFT without moving task ownership', async () => {
  const ctx = initPreparedRepo('vf-r4-5-', {
    projectId: 'proj-r4-5',
    taskId: 'task-r4-5',
    attemptId: 'att-r4-5',
    changeId: 'chg-r4-5',
    authId: 'auth-r4-5',
    runId: 'run-r4-5',
  });
  try {
    const badSpec = { ...ctx.spec, baseSha: '0'.repeat(40) };
    const badSpecPath = path.join(ctx.root, 'handoff-bad-base.json');
    fs.writeFileSync(badSpecPath, JSON.stringify(badSpec, null, 2), 'utf8');

    const res = await runCli(
      ['pipeline', 'prepare', '--repo', ctx.repoDir, '--project', 'proj-r4-5', '--file', badSpecPath, '--json'],
      { env: { ...process.env, VIDEOFLOW_HOME: ctx.homeDir } },
    );
    assert.notEqual(res.exitCode, 0);
    assert.match(res.stderr + res.stdout, /BASE_DRIFT/);

    const taskAfter = JSON.parse(fs.readFileSync(ctx.taskFile, 'utf8')) as { owner: string; handoffSeq: number };
    assert.equal(taskAfter.owner, 'production');
    assert.equal(taskAfter.handoffSeq, 1);
  } finally {
    fs.rmSync(ctx.root, { recursive: true, force: true });
  }
});

test('R4-6a: OPENMONTAGE_DIR=/nonexistent fails with OPENMONTAGE_DIR_MISSING', async () => {
  const ctx = initPreparedRepo('vf-r4-6a-', {
    projectId: 'proj-r4-6a',
    taskId: 'task-r4-6a',
    attemptId: 'att-r4-6a',
    changeId: 'chg-r4-6a',
    authId: 'auth-r4-6a',
    runId: 'run-r4-6a',
  });
  try {
    const res = await runCli(
      ['pipeline', 'prepare', '--repo', ctx.repoDir, '--project', 'proj-r4-6a', '--file', ctx.specPath, '--json'],
      { env: { ...process.env, VIDEOFLOW_HOME: ctx.homeDir, OPENMONTAGE_DIR: '/nonexistent/openmontage-r4-6' } },
    );
    assert.notEqual(res.exitCode, 0);
    assert.match(res.stderr + res.stdout, /OPENMONTAGE_DIR_MISSING/);
  } finally {
    fs.rmSync(ctx.root, { recursive: true, force: true });
  }
});

test('R4-6b: seq=99 is rejected with HANDOFF_STALE when remix task is at seq=2', async () => {
  const ctx = initPreparedRepo('vf-r4-6b-', {
    projectId: 'proj-r4-6b',
    taskId: 'task-r4-6b',
    attemptId: 'att-r4-6b',
    changeId: 'chg-r4-6b',
    authId: 'auth-r4-6b',
    runId: 'run-r4-6b',
    seq: 2,
  });
  try {
    const badSpec = { ...ctx.spec, seq: 99 };
    const badSpecPath = path.join(ctx.root, 'handoff-seq99.json');
    fs.writeFileSync(badSpecPath, JSON.stringify(badSpec, null, 2), 'utf8');

    const res = await runCli(
      ['pipeline', 'prepare', '--repo', ctx.repoDir, '--project', 'proj-r4-6b', '--file', badSpecPath, '--json'],
      { env: { ...process.env, VIDEOFLOW_HOME: ctx.homeDir } },
    );
    assert.notEqual(res.exitCode, 0);
    assert.match(res.stderr + res.stdout, /HANDOFF_STALE/);
  } finally {
    fs.rmSync(ctx.root, { recursive: true, force: true });
  }
});

test('R4-6c: seq=99 is rejected with HANDOFF_STALE when no remix task exists', async () => {
  const ctx = initPreparedRepo('vf-r4-6c-', {
    projectId: 'proj-r4-6c',
    taskId: 'task-r4-6c',
    attemptId: 'att-r4-6c',
    changeId: 'chg-r4-6c',
    authId: 'auth-r4-6c',
    runId: 'run-r4-6c',
    includeTask: false,
    seq: 99,
  });
  try {
    const res = await runCli(
      ['pipeline', 'prepare', '--repo', ctx.repoDir, '--project', 'proj-r4-6c', '--file', ctx.specPath, '--json'],
      { env: { ...process.env, VIDEOFLOW_HOME: ctx.homeDir } },
    );
    assert.notEqual(res.exitCode, 0, 'expected seq=99 with no remix task to be rejected');
    assert.match(res.stderr + res.stdout, /HANDOFF_STALE/);
  } finally {
    fs.rmSync(ctx.root, { recursive: true, force: true });
  }
});

test('R4-7: old approval-code counter at C2 migrates so next code-alloc returns C3', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-r4-7-'));
  const homeDir = path.join(root, 'home');
  const repoDir = path.join(root, 'repo');
  fs.mkdirSync(repoDir, { recursive: true });
  try {
    const legacyFile = path.join(homeDir, 'projects', 'proj-r4-7', 'approval-codes', 'ISSUE-118.json');
    fs.mkdirSync(path.dirname(legacyFile), { recursive: true });
    fs.writeFileSync(
      legacyFile,
      JSON.stringify({
        format: 1,
        issueRef: 'ISSUE-118',
        next: 3,
        codes: { C1: 'digest-1', C2: 'digest-2' },
      }),
      'utf8',
    );

    const res = await runCli(
      [
        'remix',
        'code-alloc',
        '--repo',
        repoDir,
        '--project',
        'proj-r4-7',
        '--issue',
        'ISSUE-118',
        '--prefix',
        'C',
        '--task',
        'task-r4-7',
        '--json',
      ],
      { env: { ...process.env, VIDEOFLOW_HOME: homeDir } },
    );
    assert.equal(res.exitCode, 0, res.stderr);
    const out = res.stdout.trim();
    assert.match(out, /\bC3\b/, `expected C3 after migrating legacy C2 counter, got: ${out}`);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
