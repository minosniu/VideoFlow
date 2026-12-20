import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { runCli } from '../src/cli.js';
import { BlockedError } from '../src/errors.js';
import { commitSnapshot, forEachRef, headSha, prepareRepo, stagePaths } from '../src/git/repo.js';
import { restoreRelease } from '../src/release/restore.js';
import { diffSnapshots } from '../src/relations/diff.js';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeFixtureRepo(): { repoDir: string; homeDir: string; sha1: string; sha2: string } {
  const repoDir = makeTempDir('vf-v043-full-repo-');
  const homeDir = makeTempDir('vf-v043-full-home-');
  prepareRepo(repoDir);
  fs.mkdirSync(path.join(repoDir, 'artifacts'), { recursive: true });
  fs.mkdirSync(path.join(repoDir, 'checkpoints'), { recursive: true });
  fs.writeFileSync(
    path.join(repoDir, 'artifacts', 'scene_plan.json'),
    JSON.stringify({
      scenes: [
        { id: 's01', script_section_id: 'sec_01', start_seconds: 0, end_seconds: 10 },
        { id: 's02', script_section_id: 'sec_02', start_seconds: 10, end_seconds: 20 },
      ],
    }),
    'utf8',
  );
  fs.writeFileSync(
    path.join(repoDir, 'checkpoints', 'scene_plan.json'),
    JSON.stringify({ status: 'completed', metadata: { vf_change_id: 'chg-1' } }),
    'utf8',
  );
  stagePaths(repoDir, ['artifacts/scene_plan.json', 'checkpoints/scene_plan.json']);
  const sha1 = commitSnapshot(repoDir, 'snap 1', {});

  fs.writeFileSync(
    path.join(repoDir, 'artifacts', 'scene_plan.json'),
    JSON.stringify({
      scenes: [
        { id: 's01', script_section_id: 'sec_01', start_seconds: 0, end_seconds: 10 },
        { id: 's02', script_section_id: 'sec_02', start_seconds: 10, end_seconds: 21 },
      ],
    }),
    'utf8',
  );
  stagePaths(repoDir, ['artifacts/scene_plan.json']);
  const sha2 = commitSnapshot(repoDir, 'snap 2', {});
  return { repoDir, homeDir, sha1, sha2 };
}

test('AC-T1..T9 CLI wiring: attempt, impact, change, rework, releases, attempts, diff, trace, restore', async () => {
  const { repoDir, homeDir, sha1, sha2 } = makeFixtureRepo();
  const env = { ...process.env, VIDEOFLOW_HOME: homeDir };

  const startRes = await runCli(
    [
      'attempt', 'start',
      '--repo', repoDir,
      '--project', 'proj-cli',
      '--attempt', 'att-1',
      '--from', sha1,
      '--task', 't-1',
      '--json',
    ],
    { homeDir, env },
  );
  assert.equal(startRes.exitCode, 0, startRes.stderr);
  const startJson = JSON.parse(startRes.stdout) as { ok: boolean; attempt: { worktreePath: string; startSha: string } };
  assert.equal(startJson.ok, true);
  assert.equal(startJson.attempt.startSha, sha1);

  const statusRes = await runCli(
    ['attempt', 'status', '--project', 'proj-cli', '--attempt', 'att-1', '--json'],
    { homeDir, env },
  );
  assert.equal(statusRes.exitCode, 0);

  const pauseRes = await runCli(
    ['attempt', 'pause', '--project', 'proj-cli', '--attempt', 'att-1', '--reason', 'hold', '--json'],
    { homeDir, env },
  );
  assert.equal(pauseRes.exitCode, 0);
  assert.equal(JSON.parse(pauseRes.stdout).attempt.status, 'paused');

  const abandonRes = await runCli(
    ['attempt', 'abandon', '--project', 'proj-cli', '--attempt', 'att-1', '--reason', 'superseded', '--json'],
    { homeDir, env },
  );
  assert.equal(abandonRes.exitCode, 0);
  assert.equal(JSON.parse(abandonRes.stdout).attempt.status, 'abandoned');

  const attemptsRes = await runCli(['attempts', '--project', 'proj-cli', '--json'], { homeDir, env });
  assert.equal(attemptsRes.exitCode, 0);
  assert.equal(JSON.parse(attemptsRes.stdout).items.length, 1);

  const releasesRes = await runCli(['releases', '--repo', repoDir, '--project', 'proj-cli', '--json'], { homeDir, env });
  assert.equal(releasesRes.exitCode, 0);
  assert.equal(JSON.parse(releasesRes.stdout).format, 1);

  const planFile = path.join(makeTempDir('vf-plan-'), 'plan.json');
  fs.writeFileSync(
    planFile,
    JSON.stringify({
      planSummary: 'rework assets',
      todo: [{ stage: 'assets', action: 'modify', reason: 'swap visual' }],
    }),
    'utf8',
  );
  const chgRes = await runCli(
    [
      'change', 'begin',
      '--repo', startJson.attempt.worktreePath,
      '--project', 'proj-cli',
      '--attempt', 'att-1',
      '--change', 'chg-2',
      '--task', 't-2',
      '--plan-file', planFile,
      '--json',
    ],
    { homeDir, env },
  );
  assert.equal(chgRes.exitCode, 0, chgRes.stderr);

  const nextRes = await runCli(
    ['rework', 'next', '--repo', startJson.attempt.worktreePath, '--change', 'chg-2', '--json'],
    { homeDir, env },
  );
  assert.equal(nextRes.exitCode, 0);
  assert.equal(JSON.parse(nextRes.stdout).next.stage, 'assets');

  const reverifyRes = await runCli(
    [
      'rework', 'reverify',
      '--repo', startJson.attempt.worktreePath,
      '--project', 'proj-cli',
      '--change', 'chg-2',
      '--stage', 'assets',
      '--evidence', 'sha256 verified',
      '--json',
    ],
    { homeDir, env },
  );
  assert.notEqual(reverifyRes.exitCode, 0);
  assert.match(reverifyRes.stderr, /REVERIFY_NOT_ALLOWED/);

  const reqFile = path.join(makeTempDir('vf-req-'), 'req.json');
  fs.writeFileSync(
    reqFile,
    JSON.stringify({ edits: [{ scene: 'logical-s02', role: 'visual', kind: 'reselect' }] }),
    'utf8',
  );
  const impactRes = await runCli(
    ['impact', '--repo', repoDir, '--project', 'proj-cli', '--at', sha1, '--request', reqFile, '--json'],
    { homeDir, env },
  );
  assert.equal(impactRes.exitCode, 0, impactRes.stderr);
  assert.equal(JSON.parse(impactRes.stdout).format, 1);

  const diffRes = await runCli(
    ['diff', '--repo', repoDir, '--project', 'proj-cli', '--from', sha1, '--to', sha2, '--json'],
    { homeDir, env },
  );
  assert.equal(diffRes.exitCode, 0, diffRes.stderr);
  assert.equal(JSON.parse(diffRes.stdout).fromSha, sha1);

  const histRes = await runCli(
    ['trace', '--repo', repoDir, '--project', 'proj-cli', '--scene', 'logical-s02', '--history', '--json'],
    { homeDir, env },
  );
  assert.equal(histRes.exitCode, 0, histRes.stderr);
  assert.equal(JSON.parse(histRes.stdout).logicalSceneId, 'logical-s02');

  const restoreDest = path.join(makeTempDir('vf-restore-'), 'out');
  const refsBefore = forEachRef(repoDir);
  const restoreRes = await runCli(
    ['restore', '--repo', repoDir, '--project', 'proj-cli', '--at', sha1, '--dest', restoreDest, '--json'],
    { homeDir, env },
  );
  assert.equal(restoreRes.exitCode, 0, restoreRes.stderr);
  assert.equal(JSON.parse(restoreRes.stdout).refsUnchanged, true);
  assert.equal(forEachRef(repoDir), refsBefore);
  assert.equal(headSha(repoDir), sha2);
});

test('AC-T7: diffSnapshots returns format-1 envelope', () => {
  const { repoDir, sha1, sha2 } = makeFixtureRepo();
  const diff = diffSnapshots({
    repoDir,
    projectId: 'proj-diff',
    fromSha: sha1,
    toSha: sha2,
    regeneratedPaths: new Set(['artifacts/scene_plan.json']),
  });
  assert.equal(diff.format, 1);
  assert.equal(diff.fromSha, sha1);
  assert.equal(diff.toSha, sha2);
});

test('AC-T8: restoreRelease blocks unresolvable absolute paths in checkpoint', () => {
  const repoDir = makeTempDir('vf-unres-repo-');
  prepareRepo(repoDir);
  fs.mkdirSync(path.join(repoDir, 'checkpoints'), { recursive: true });
  fs.writeFileSync(
    path.join(repoDir, 'checkpoints', 'bad.json'),
    JSON.stringify({ output_path: '/nonexistent/machine/path/video.mp4' }),
    'utf8',
  );
  stagePaths(repoDir, ['checkpoints/bad.json']);
  const sha = commitSnapshot(repoDir, 'bad absolute path', {});

  const dest = path.join(makeTempDir('vf-unres-dest-'), 'out');
  assert.throws(
    () => restoreRelease({ repoDir, projectId: 'proj-unres', at: sha, destDir: dest }),
    (err: unknown) => err instanceof BlockedError && err.message.includes('RESTORE_UNRESOLVABLE'),
  );
});
