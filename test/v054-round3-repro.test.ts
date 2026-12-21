import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { matchApprovalComment } from '../src/archive/approval.js';
import { runCli } from '../src/cli.js';

const omDir = process.env.OPENMONTAGE_DIR ?? '/Users/labuser/VideoFlowProjects/OpenMontage';
const hasLiveOm = fs.existsSync(path.join(omDir, 'lib', 'checkpoint.py'));

function setupDirectProject(options?: {
  withExistingTag?: string;
  pipelineType?: string;
  withReview?: boolean;
}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-v054-r3-'));
  const homeDir = path.join(root, 'home');
  const repoDir = path.join(root, 'proj-r3');
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(path.join(repoDir, 'artifacts'), { recursive: true });
  fs.mkdirSync(path.join(repoDir, 'exports'), { recursive: true });
  fs.mkdirSync(path.join(repoDir, 'videoflow', 'authorizations'), { recursive: true });
  fs.mkdirSync(path.join(repoDir, 'videoflow', 'candidates'), { recursive: true });

  fs.writeFileSync(
    path.join(homeDir, 'config.json'),
    JSON.stringify({ approval: { mode: 'direct' } }),
    'utf8',
  );

  execFileSync('git', ['init', '-b', 'attempt/att-r3'], { cwd: repoDir });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir });
  execFileSync('git', ['lfs', 'install', '--local'], { cwd: repoDir });
  execFileSync('git', ['lfs', 'track', '*.mp4'], { cwd: repoDir });

  const finalRel = 'exports/final.mp4';
  const finalBytes = Buffer.from('r3-mp4-bytes');
  const finalSha256 = crypto.createHash('sha256').update(finalBytes).digest('hex');
  fs.writeFileSync(path.join(repoDir, finalRel), finalBytes);

  // Add a minimal valid stage record covering exports/final.mp4 so coverage passes
  const stageDir = path.join(repoDir, 'videoflow', 'stages');
  fs.mkdirSync(stageDir, { recursive: true });
  fs.writeFileSync(
    path.join(stageDir, 'run-publish.json'),
    JSON.stringify({
      format: 1,
      projectId: 'proj-r3',
      pipeline: 'default',
      changeId: 'chg-r3',
      attemptId: 'att-r3',
      taskId: 'task-r3',
      archiveTaskId: 'arch-publish',
      stage: 'publish',
      runId: 'run-publish',
      retryCount: 0,
      baseSha: '0'.repeat(40),
      events: [
        {
          eventId: 'evt-r3-1',
          action: 'generate',
          path: finalRel,
          content: {
            storage: 'lfs',
            oid: `sha256:${finalSha256}`,
            bytes: finalBytes.length,
          },
          inputs: [],
          evidence: ['receipt:evt-r3-1'],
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
    path.join(repoDir, 'videoflow', 'authorizations', 'auth-001.json'),
    JSON.stringify({
      format: 1,
      authorizationId: 'auth-001',
      projectId: 'proj-r3',
      issueRef: 'ISSUE-118',
      scope: ['release', 'publish', 'edit', 'compose'],
      authorizedBy: 'member-1',
      authorizedAt: new Date().toISOString(),
      planVersion: '1',
      providers: [],
      localRelease: true,
      externalPublish: false,
      createdAt: new Date().toISOString(),
      budgetUsd: 100,
    }),
    'utf8',
  );
  const ckptArtifacts = {
    publish_log: {
      version: '1.0',
      entries: [
        {
          platform: 'local',
          status: 'exported',
          export_path: finalRel,
          timestamp: '2026-12-21T00:00:00Z',
        },
      ],
    },
  };
  const pyBin = hasLiveOm
    ? path.join(omDir, '.venv', 'bin', 'python')
    : null;
  if (pyBin && fs.existsSync(pyBin)) {
    const pyScript = [
      'import sys, types',
      'from pathlib import Path',
      `sys.path.insert(0, ${JSON.stringify(omDir)})`,
      'sys.modules.setdefault("pytest", types.ModuleType("pytest"))',
      'from lib.checkpoint import CANONICAL_STAGE_ARTIFACTS, write_checkpoint',
      'from tests.contracts.test_phase0_contracts import sample_artifact',
      `pipeline_dir = Path(${JSON.stringify(root)})`,
      `pipeline_type = ${JSON.stringify(options?.pipelineType ?? 'animated-explainer')}`,
      'for st in ["research", "proposal", "script", "scene_plan", "assets", "edit", "compose"]:',
      '    name = CANONICAL_STAGE_ARTIFACTS[st]',
      '    art = sample_artifact(name)',
      '    if name == "edit_decisions": art.setdefault("render_runtime", "remotion")',
      '    write_checkpoint(pipeline_dir, "proj-r3", st, "completed", artifacts={name: art}, pipeline_type=pipeline_type, human_approved=True)',
    ].join('\n');
    execFileSync(pyBin, ['-c', pyScript], { cwd: repoDir, stdio: 'pipe' });
  }
  fs.writeFileSync(
    path.join(repoDir, 'checkpoint_publish.json'),
    JSON.stringify(
      {
        project_id: 'proj-r3',
        pipeline_type: options?.pipelineType ?? 'animated-explainer',
        stage: 'publish',
        status: 'awaiting_human',
        human_approved: false,
        artifacts: ckptArtifacts,
        ...(options?.withReview ? { review: { notes: 'looks good' } } : {}),
        metadata: { prior_note: 'keep-me' },
        timestamp: '2026-12-21T00:00:00Z',
      },
      null,
      2,
    ),
    'utf8',
  );

  execFileSync('git', ['add', '.'], { cwd: repoDir });
  execFileSync('git', ['commit', '-m', 'init r3'], { cwd: repoDir });
  const baseSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoDir, encoding: 'utf8' }).trim();

  if (options?.withExistingTag) {
    execFileSync('git', ['tag', '-a', options.withExistingTag, '-m', 'existing'], { cwd: repoDir });
  }

  return { root, homeDir, repoDir, baseSha, finalRel, finalSha256 };
}

function makeStubMulticaCli(root: string, comments: unknown[]): string {
  const dataFile = path.join(root, 'comments.json');
  const cli = path.join(root, 'multica-stub.sh');
  fs.writeFileSync(dataFile, JSON.stringify(comments), 'utf8');
  fs.writeFileSync(cli, `#!/usr/bin/env bash\ncat "${dataFile}"\n`, { mode: 0o755 });
  return cli;
}

test('R3-1: matchApprovalComment rejects refusal without space after name and accepts mention link without space before 批准', () => {
  assert.equal(matchApprovalComment('@Mika不要 批准 C1', 'C1'), false);
  assert.equal(matchApprovalComment('@Mika，先别 批准 C1', 'C1'), false);
  assert.equal(matchApprovalComment('[@Mika](mention://agent/123)批准 C1', 'C1'), true);
});

test(
  'R3-2: default vf pipeline release verifies the returned auto-allocated releaseId instead of literal "auto"',
  { skip: !hasLiveOm ? 'OPENMONTAGE_DIR not available' : false },
  async () => {
    const p = setupDirectProject({ withExistingTag: 'V8' });
    try {
      const cli = makeStubMulticaCli(p.root, [
        { id: 'cmt-1', author_id: 'member-1', author_type: 'member', content: '批准 C1', revision: 1, created_at: new Date().toISOString() },
      ]);
      const linksDir = path.join(p.homeDir, 'approval-codes');
      fs.mkdirSync(linksDir, { recursive: true });
      fs.writeFileSync(
        path.join(linksDir, 'ISSUE-118-links.json'),
        JSON.stringify({ C1: { format: 1, code: 'C1', issueRef: 'ISSUE-118', taskId: 'task-r3', digest: p.baseSha, createdAt: new Date(Date.now() - 5000).toISOString() } }),
        'utf8',
      );
      fs.writeFileSync(
        path.join(p.repoDir, 'videoflow', 'candidates', 'C1.json'),
        JSON.stringify({ format: 1, candidate: 'C1', issue: 'ISSUE-118', taskId: 'task-r3', attemptId: 'att-r3', changeId: 'chg-r3', snapshotSha: p.baseSha, finalPath: p.finalRel, finalSha256: p.finalSha256, resultId: 'res-r3', invalidated: false }),
        'utf8',
      );
      const env = { ...process.env, VIDEOFLOW_HOME: p.homeDir, OPENMONTAGE_DIR: omDir, VF_AUTHORIZED_AUTHORS: 'member-1', MULTICA_CLI_PATH: cli };
      const res = await runCli(['pipeline', 'release', '--repo', p.repoDir, '--project', 'proj-r3', '--candidate', 'C1', '--json'], { env });
      assert.equal(res.exitCode, 0, res.stderr);
    } finally {
      fs.rmSync(p.root, { recursive: true, force: true });
    }
  },
);

test(
  'R3-3: default vf pipeline release works for the first release when no prior tags exist',
  { skip: !hasLiveOm ? 'OPENMONTAGE_DIR not available' : false },
  async () => {
    const p = setupDirectProject();
    try {
      const cli = makeStubMulticaCli(p.root, [
        { id: 'cmt-1', author_id: 'member-1', author_type: 'member', content: '批准 C1', revision: 1, created_at: new Date().toISOString() },
      ]);
      const linksDir = path.join(p.homeDir, 'approval-codes');
      fs.mkdirSync(linksDir, { recursive: true });
      fs.writeFileSync(
        path.join(linksDir, 'ISSUE-118-links.json'),
        JSON.stringify({ C1: { format: 1, code: 'C1', issueRef: 'ISSUE-118', taskId: 'task-r3', digest: p.baseSha, createdAt: new Date(Date.now() - 5000).toISOString() } }),
        'utf8',
      );
      fs.writeFileSync(
        path.join(p.repoDir, 'videoflow', 'candidates', 'C1.json'),
        JSON.stringify({ format: 1, candidate: 'C1', issue: 'ISSUE-118', taskId: 'task-r3', attemptId: 'att-r3', changeId: 'chg-r3', snapshotSha: p.baseSha, finalPath: p.finalRel, finalSha256: p.finalSha256, resultId: 'res-r3', invalidated: false }),
        'utf8',
      );
      const env = { ...process.env, VIDEOFLOW_HOME: p.homeDir, OPENMONTAGE_DIR: omDir, VF_AUTHORIZED_AUTHORS: 'member-1', MULTICA_CLI_PATH: cli };
      const res = await runCli(['pipeline', 'release', '--repo', p.repoDir, '--project', 'proj-r3', '--candidate', 'C1', '--json'], { env });
      assert.equal(res.exitCode, 0, res.stderr);
    } finally {
      fs.rmSync(p.root, { recursive: true, force: true });
    }
  },
);

test(
  'R3-5: vf pipeline release preserves pipeline_type and review when promoting checkpoint_publish.json',
  { skip: !hasLiveOm ? 'OPENMONTAGE_DIR not available' : false },
  async () => {
    const p = setupDirectProject({ withExistingTag: 'V8', pipelineType: 'animated-explainer', withReview: true });
    try {
      const cli = makeStubMulticaCli(p.root, [
        { id: 'cmt-1', author_id: 'member-1', author_type: 'member', content: '批准 C1', revision: 1, created_at: new Date().toISOString() },
      ]);
      const linksDir = path.join(p.homeDir, 'approval-codes');
      fs.mkdirSync(linksDir, { recursive: true });
      fs.writeFileSync(
        path.join(linksDir, 'ISSUE-118-links.json'),
        JSON.stringify({ C1: { format: 1, code: 'C1', issueRef: 'ISSUE-118', taskId: 'task-r3', digest: p.baseSha, createdAt: new Date(Date.now() - 5000).toISOString() } }),
        'utf8',
      );
      fs.writeFileSync(
        path.join(p.repoDir, 'videoflow', 'candidates', 'C1.json'),
        JSON.stringify({ format: 1, candidate: 'C1', issue: 'ISSUE-118', taskId: 'task-r3', attemptId: 'att-r3', changeId: 'chg-r3', snapshotSha: p.baseSha, finalPath: p.finalRel, finalSha256: p.finalSha256, resultId: 'res-r3', invalidated: false }),
        'utf8',
      );
      const env = { ...process.env, VIDEOFLOW_HOME: p.homeDir, OPENMONTAGE_DIR: omDir, VF_AUTHORIZED_AUTHORS: 'member-1', MULTICA_CLI_PATH: cli };
      const res = await runCli(['pipeline', 'release', '--repo', p.repoDir, '--project', 'proj-r3', '--candidate', 'C1', '--release', 'V9', '--json'], { env });
      assert.equal(res.exitCode, 0, res.stderr);
      const after = JSON.parse(fs.readFileSync(path.join(p.repoDir, 'checkpoint_publish.json'), 'utf8')) as {
        pipeline_type?: string;
        review?: unknown;
      };
      assert.equal(after.pipeline_type, 'animated-explainer');
      assert.deepEqual(after.review, { notes: 'looks good' });
    } finally {
      fs.rmSync(p.root, { recursive: true, force: true });
    }
  },
);

test('R3-4: rerunning vf pipeline prepare after commit fails with BASE_DRIFT', async () => {
  const p = setupDirectProject();
  try {
    const specPath = path.join(p.root, 'handoff.json');
    fs.writeFileSync(
      specPath,
      JSON.stringify({
        format: 1,
        projectId: 'proj-r3',
        issue: 'ISSUE-118',
        taskId: 'task-r3',
        attemptId: 'att-r3',
        changeId: 'chg-r3',
        authorizationId: 'auth-001',
        seq: 1,
        baseSha: p.baseSha,
        finalPath: p.finalRel,
        stages: [
          { stage: 'publish', runId: 'run-r3-prep', files: [{ path: p.finalRel, sha256: p.finalSha256 }] },
        ],
      }),
      'utf8',
    );
    // Simulate HEAD having moved after the first prepare/archive commit
    fs.writeFileSync(path.join(p.repoDir, 'videoflow', 'stages', 'after-first.txt'), 'moved\n', 'utf8');
    execFileSync('git', ['add', 'videoflow/stages/after-first.txt'], { cwd: p.repoDir });
    execFileSync('git', ['commit', '-m', 'simulated prepare archive commit'], { cwd: p.repoDir });

    const env = { ...process.env, VIDEOFLOW_HOME: p.homeDir };
    const rerun = await runCli(
      ['pipeline', 'prepare', '--repo', p.repoDir, '--project', 'proj-r3', '--file', specPath, '--json'],
      { env },
    );
    assert.equal(rerun.exitCode, 28, rerun.stderr);
    assert.match(rerun.stderr, /BASE_DRIFT/);
  } finally {
    fs.rmSync(p.root, { recursive: true, force: true });
  }
});
