import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const CLI_BIN = path.resolve('dist/cli.js');

const MATRIX_CASES = [
  {
    name: 'plan-other-attempt',
    plan: { format: 1, planId: 'plan-rc', attemptId: 'att-OTHER', planDigest: 'sha256:rc' },
    result: { format: 1, planId: 'plan-rc', resultId: 'res-rc', attemptId: 'att-ok', entries: [] },
  },
  {
    name: 'result-other-attempt',
    plan: { format: 1, planId: 'plan-rc', attemptId: 'att-ok', planDigest: 'sha256:rc' },
    result: { format: 1, planId: 'plan-rc', resultId: 'res-rc', attemptId: 'att-OTHER', entries: [] },
  },
  {
    name: 'plan-missing',
    plan: null,
    result: { format: 1, planId: 'plan-rc', resultId: 'res-rc', attemptId: 'att-ok', entries: [] },
  },
  {
    name: 'plan-no-attempt-id',
    plan: { format: 1, planId: 'plan-rc', planDigest: 'sha256:rc' },
    result: { format: 1, planId: 'plan-rc', resultId: 'res-rc', attemptId: 'att-ok', entries: [] },
  },
] as const;

function sha256File(p: string): string {
  return crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
}

function setupPreparedReleaseFixture(
  name: string,
  managed: boolean,
  override?: (repoDir: string) => void,
) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `vf-rcm-${name}-${managed ? 'm' : 'u'}-`));
  const homeDir = path.join(root, 'home');
  const repoDir = path.join(root, 'repo');
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(path.join(repoDir, 'artifacts'), { recursive: true });
  fs.mkdirSync(path.join(repoDir, 'exports'), { recursive: true });
  fs.mkdirSync(path.join(repoDir, 'videoflow', 'authorizations'), { recursive: true });
  fs.mkdirSync(path.join(repoDir, 'videoflow', 'changes'), { recursive: true });
  fs.mkdirSync(path.join(repoDir, 'videoflow', 'remixes'), { recursive: true });
  fs.mkdirSync(path.join(repoDir, 'videoflow', 'receipts', 'run-rc'), { recursive: true });

  execFileSync('git', ['init', '-b', 'attempt/att-ok'], { cwd: repoDir });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir });
  execFileSync('git', ['lfs', 'install', '--local'], { cwd: repoDir });
  execFileSync('git', ['lfs', 'track', '*.mp4'], { cwd: repoDir });

  const finalPath = path.join(repoDir, 'exports', 'final.mp4');
  fs.writeFileSync(finalPath, Buffer.from(`bytes-${name}`));
  const finalSha256 = sha256File(finalPath);
  const ckpt = JSON.stringify({ stage: 'publish', status: 'completed', human_approved: true });
  fs.writeFileSync(path.join(repoDir, 'checkpoint_publish.json'), ckpt, 'utf8');
  fs.writeFileSync(
    path.join(repoDir, 'decision_log.json'),
    JSON.stringify({ decisions: [{ category: 'approval_policy', selected: 'preauth' }] }),
    'utf8',
  );
  fs.writeFileSync(
    path.join(repoDir, 'artifacts', 'publish_log.json'),
    JSON.stringify({
      version: '1.0',
      entries: [{ platform: 'local', status: 'exported', export_path: 'exports', timestamp: '2026-12-21T00:00:00Z' }],
    }),
    'utf8',
  );
  fs.writeFileSync(
    path.join(repoDir, 'videoflow', 'authorizations', 'auth-001.json'),
    JSON.stringify({
      format: 1,
      authorizationId: 'auth-001',
      projectId: 'proj-rc',
      issueRef: 'ISSUE-118',
      scope: ['release', 'publish'],
      budgetUsd: 100,
      planVersion: '1',
      providers: ['local'],
      localRelease: true,
      externalPublish: false,
      createdAt: '2026-12-21T00:00:00Z',
      authorizedBy: 'member-1',
      authorizedAt: '2026-12-21T00:00:00Z',
    }),
    'utf8',
  );
  fs.writeFileSync(
    path.join(repoDir, 'videoflow', 'changes', 'chg-rc.json'),
    JSON.stringify({
      format: 1,
      projectId: 'proj-rc',
      changeId: 'chg-rc',
      attemptId: 'att-ok',
      requestId: 'req-chg-rc',
      baseRef: 'attempt/att-ok',
      summary: 'rc matrix change',
      touchedStages: ['publish'],
      reusableStages: [],
      todo: [],
      createdAt: '2026-12-21T00:00:00Z',
    }),
    'utf8',
  );
  fs.writeFileSync(
    path.join(repoDir, 'videoflow', 'remixes', 'plan-rc.json'),
    JSON.stringify({ format: 1, planId: 'plan-rc', attemptId: 'att-ok', planDigest: 'sha256:rc' }),
    'utf8',
  );
  fs.writeFileSync(
    path.join(repoDir, 'videoflow', 'receipts', 'run-rc', 'r1.json'),
    JSON.stringify({
      format: 1,
      projectId: 'proj-rc',
      runId: 'run-rc',
      opId: 'op-rc-1',
      provider: 'local',
      tool: 'ffmpeg',
      status: 'succeeded',
      inputs: [],
      outputs: [{ path: 'exports/final.mp4', contentId: `sha256:${finalSha256}` }],
    }),
    'utf8',
  );
  execFileSync('git', ['add', '.'], { cwd: repoDir });
  execFileSync('git', ['commit', '-m', `init ${name}`], { cwd: repoDir });
  const baseSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoDir, encoding: 'utf8' }).trim();

  const specPath = path.join(root, 'handoff.json');
  fs.writeFileSync(
    specPath,
    JSON.stringify({
      format: 1,
      projectId: 'proj-rc',
      issue: 'ISSUE-118',
      taskId: 'task-rc',
      attemptId: 'att-ok',
      changeId: 'chg-rc',
      authorizationId: 'auth-001',
      seq: 1,
      baseSha,
      finalPath: 'exports/final.mp4',
      result: { planId: 'plan-rc', resultId: 'res-rc', entries: [{ target: 'scene-01', kind: 'reuse' }] },
      stages: [{ stage: 'publish', runId: 'run-rc', files: [{ path: 'exports/final.mp4', sha256: finalSha256 }] }],
    }),
    'utf8',
  );
  fs.writeFileSync(path.join(homeDir, 'config.json'), JSON.stringify({ approval: { mode: 'direct' } }), 'utf8');

  const baseEnv: NodeJS.ProcessEnv = {
    ...process.env,
    VIDEOFLOW_HOME: homeDir,
    OPENMONTAGE_DIR: process.env.OPENMONTAGE_DIR ?? '/Users/labuser/VideoFlowProjects/OpenMontage',
  };

  // Run real `vf pipeline prepare` to generate a coverageRatio=1 snapshot
  const prep = spawnSync(
    process.execPath,
    [CLI_BIN, 'pipeline', 'prepare', '--repo', repoDir, '--project', 'proj-rc', '--file', specPath, '--json'],
    { env: baseEnv, encoding: 'utf8' },
  );
  assert.equal(prep.status, 0, `prepare failed: ${prep.stderr}\n${prep.stdout}`);
  const prepJson = JSON.parse(prep.stdout) as { candidate: string; snapshotSha: string; coverageRatio: number };
  assert.equal(prepJson.coverageRatio, 1);

  let snapshotSha = prepJson.snapshotSha;
  if (override) {
    override(repoDir);
    execFileSync('git', ['add', '-A', 'videoflow/remixes'], { cwd: repoDir });
    execFileSync('git', ['commit', '-m', `override ${name}`], { cwd: repoDir });
    snapshotSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoDir, encoding: 'utf8' }).trim();
    const candPath = path.join(repoDir, 'videoflow', 'candidates', `${prepJson.candidate}.json`);
    const cand = JSON.parse(fs.readFileSync(candPath, 'utf8')) as Record<string, unknown>;
    cand.snapshotSha = snapshotSha;
    fs.writeFileSync(candPath, JSON.stringify(cand, null, 2), 'utf8');
    const linksPath = path.join(homeDir, 'approval-codes', 'ISSUE-118-links.json');
    const links = JSON.parse(fs.readFileSync(linksPath, 'utf8')) as Record<string, Record<string, unknown>>;
    links[prepJson.candidate] = { ...links[prepJson.candidate], digest: snapshotSha };
    fs.writeFileSync(linksPath, JSON.stringify(links, null, 2), 'utf8');
  }

  const approvalFile = path.join(root, 'approval.json');
  fs.writeFileSync(
    approvalFile,
    JSON.stringify({
      projectId: 'proj-rc',
      approvalRef: 'auth-001',
      snapshotSha,
      finalSha256,
      approver: 'member-1',
      approvedAt: new Date().toISOString(),
      commentId: 'cmt-rc',
    }),
    'utf8',
  );
  const stubMultica = path.join(root, 'stub-multica.sh');
  const ts = new Date(Date.now() + 1000).toISOString();
  fs.writeFileSync(
    stubMultica,
    `#!/usr/bin/env bash\ncat <<'EOF'\n[{"id":"cmt-rc","author_id":"member-1","author_type":"member","content":"批准 ${prepJson.candidate}","body":"批准 ${prepJson.candidate}","created_at":"${ts}"}]\nEOF\n`,
    { mode: 0o755 },
  );
  fs.mkdirSync(path.join(homeDir, 'consumed-credentials'), { recursive: true });
  if (managed) {
    const ncKey = `task-rc:native_checkpoint:${snapshotSha}`.replace(/[^a-zA-Z0-9_-]/g, '_');
    fs.writeFileSync(
      path.join(homeDir, 'consumed-credentials', `${ncKey}.json`),
      JSON.stringify({ opKey: `task-rc:native_checkpoint:${snapshotSha}`, decisionType: 'native_checkpoint', state: 'consumed', consumedAt: new Date().toISOString() }),
      'utf8',
    );
  }
  const env: NodeJS.ProcessEnv = {
    ...baseEnv,
    VF_MANAGED_MODE: managed ? '1' : '0',
    VF_APPROVAL_MODE: 'direct',
    VF_AUTHORIZED_AUTHORS: 'member-1',
    MULTICA_CLI_PATH: stubMultica,
  };
  return { root, homeDir, repoDir, snapshotSha, candidate: prepJson.candidate, coverageRatio: prepJson.coverageRatio, ckptBefore: ckpt, approvalFile, env };
}

for (const managed of [true, false]) {
  const modeLabel = managed ? 'managed' : 'unmanaged';
  test(`release create CLI (${modeLabel}): valid baseline succeeds with coverageRatio=1`, () => {
    const ctx = setupPreparedReleaseFixture('baseline', managed);
    try {
      const res = spawnSync(
        process.execPath,
        [
          CLI_BIN, 'release', 'create', '--repo', ctx.repoDir, '--project', 'proj-rc',
          '--release', 'V9', '--request', 'req-base', '--attempt', 'att-ok',
          '--at', ctx.snapshotSha, '--final-path', 'exports/final.mp4',
          '--approval-file', ctx.approvalFile, '--remix-result', 'res-rc',
          '--candidate', ctx.candidate, '--issue', 'ISSUE-118', '--task', 'task-rc', '--json',
        ],
        { env: ctx.env, encoding: 'utf8' },
      );
      assert.equal(res.status, 0, `${modeLabel} baseline failed: ${res.stderr}\n${res.stdout}`);
      const tagTarget = execFileSync('git', ['rev-list', '-n', '1', 'V9'], { cwd: ctx.repoDir, encoding: 'utf8' }).trim();
      assert.equal(tagTarget, ctx.snapshotSha);
    } finally {
      fs.rmSync(ctx.root, { recursive: true, force: true });
    }
  });
}

for (const managed of [true, false]) {
  const modeLabel = managed ? 'managed' : 'unmanaged';
  for (const c of MATRIX_CASES) {
    test(`release create CLI (${modeLabel}): ${c.name} -> REMIX_ATTEMPT_MISMATCH with no side effects`, () => {
      const ctx = setupPreparedReleaseFixture(c.name, managed, (repoDir) => {
        const planPath = path.join(repoDir, 'videoflow', 'remixes', 'plan-rc.json');
        const resPath = path.join(repoDir, 'videoflow', 'remixes', 'plan-rc', 'results', 'res-rc.json');
        if (c.plan === null) {
          fs.rmSync(planPath, { force: true });
        } else {
          fs.writeFileSync(planPath, JSON.stringify(c.plan), 'utf8');
        }
        fs.writeFileSync(resPath, JSON.stringify(c.result), 'utf8');
      });
      try {
        const res = spawnSync(
          process.execPath,
          [
            CLI_BIN, 'release', 'create', '--repo', ctx.repoDir, '--project', 'proj-rc',
            '--release', 'V9', '--request', `req-${c.name}`, '--attempt', 'att-ok',
            '--at', ctx.snapshotSha, '--final-path', 'exports/final.mp4',
            '--approval-file', ctx.approvalFile, '--remix-result', 'res-rc',
            '--candidate', ctx.candidate, '--issue', 'ISSUE-118', '--task', 'task-rc', '--json',
          ],
          { env: ctx.env, encoding: 'utf8' },
        );
        const combined = `${res.stdout ?? ''}\n${res.stderr ?? ''}`;
        assert.notEqual(res.status, 0, `${modeLabel}:${c.name} unexpectedly succeeded: ${combined}`);
        assert.match(combined, /REMIX_ATTEMPT_MISMATCH/, `${modeLabel}:${c.name} wrong error: ${combined}`);

        const tags = execFileSync('git', ['tag', '--list'], { cwd: ctx.repoDir, encoding: 'utf8' }).trim();
        assert.equal(tags, '', `${modeLabel}:${c.name} created tag: ${tags}`);

        const reqDir = path.join(ctx.homeDir, 'projects', 'proj-rc', 'release-requests');
        const reqFiles = fs.existsSync(reqDir) ? fs.readdirSync(reqDir) : [];
        assert.equal(reqFiles.length, 0, `${modeLabel}:${c.name} wrote release request: ${reqFiles.join(',')}`);

        const ledgerDir = path.join(ctx.homeDir, 'consumed-credentials');
        const ledgerFiles = fs.existsSync(ledgerDir) ? fs.readdirSync(ledgerDir) : [];
        const preTagFiles = ledgerFiles.filter((f) => f.includes('pre_tag'));
        assert.equal(preTagFiles.length, 0, `${modeLabel}:${c.name} wrote pre_tag ledger: ${preTagFiles.join(',')}`);

        const ckptAfter = fs.readFileSync(path.join(ctx.repoDir, 'checkpoint_publish.json'), 'utf8');
        assert.equal(ckptAfter, ctx.ckptBefore, `${modeLabel}:${c.name} modified checkpoint`);
      } finally {
        fs.rmSync(ctx.root, { recursive: true, force: true });
      }
    });
  }
}
