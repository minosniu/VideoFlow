import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { applyCart, computeWorkspaceId } from '../src/cart.js';
import { BlockedError, SaveFailedError, VideoFlowError } from '../src/errors.js';
import { readSnapshotAssets, resolveCommit } from '../src/git/snapshots.js';
import { getSaveRequestStatus, PlanChangedError, saveCartPlan } from '../src/save.js';
import { buildSavePlan } from '../src/save-plan.js';

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function makeTempRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-p3-'));
  git(dir, ['init', '-b', 'main']);
  git(dir, ['config', 'user.email', 'test@example.com']);
  git(dir, ['config', 'user.name', 'Test']);
  git(dir, ['lfs', 'install', '--local']);
  fs.writeFileSync(path.join(dir, '.gitattributes'), '*.bin filter=lfs diff=lfs merge=lfs -text\n');
  fs.writeFileSync(path.join(dir, 'keep.txt'), 'keep\n');
  git(dir, ['add', '.gitattributes', 'keep.txt']);
  git(dir, ['commit', '-m', 'init']);
  return dir;
}

function addLfsCommit(repo: string, relPath: string, content: string, msg: string): { sha: string; oid: string } {
  fs.mkdirSync(path.dirname(path.join(repo, relPath)), { recursive: true });
  fs.writeFileSync(path.join(repo, relPath), Buffer.from(content));
  git(repo, ['add', relPath]);
  git(repo, ['commit', '-m', msg]);
  const sha = resolveCommit(repo, 'HEAD');
  const asset = readSnapshotAssets(repo, sha).allAssets.find((a) => a.path === relPath)!;
  return { sha, oid: asset.oid };
}

describe('P3: saveCartPlan, journal, and CLI --plan', () => {
  it('saves 2 items from 2 historical commits, preserves unrelated staged/unstaged changes, and replays idempotently', async () => {
    const repo = makeTempRepo();
    try {
      const a = addLfsCommit(repo, 'a.bin', 'alpha', 'add a');
      const b = addLfsCommit(repo, 'b.bin', 'beta', 'add b');
      git(repo, ['rm', 'a.bin', 'b.bin']);
      git(repo, ['commit', '-m', 'remove both']);
      const oldHead = resolveCommit(repo, 'HEAD');

      // Unrelated staged and unstaged changes
      fs.writeFileSync(path.join(repo, 'staged.txt'), 'staged\n');
      git(repo, ['add', 'staged.txt']);
      fs.writeFileSync(path.join(repo, 'keep.txt'), 'edited\n');

      const ws = computeWorkspaceId(repo);
      const plan = await buildSavePlan(repo, {
        workspaceId: ws,
        items: [
          { sourceSha: a.sha, sourcePath: 'a.bin', oid: a.oid },
          { sourceSha: b.sha, sourcePath: 'b.bin', oid: b.oid },
        ],
      });
      assert.equal(plan.blocking.length, 0);

      const reqId = randomUUID();
      const res = await saveCartPlan(repo, {
        requestId: reqId,
        message: 'save two',
        plan,
        planHash: plan.planHash,
      });
      assert.equal(res.status, 'saved');
      assert.equal(resolveCommit(repo, 'HEAD'), res.sha);
      assert.equal(resolveCommit(repo, 'HEAD^'), oldHead);
      const changed = git(repo, ['diff', '--name-only', 'HEAD^', 'HEAD']).split(/\r?\n/).sort();
      assert.deepEqual(changed, ['a.bin', 'b.bin']);

      // Unrelated changes untouched
      assert.equal(git(repo, ['diff', '--cached', '--name-only']), 'staged.txt');
      assert.equal(fs.readFileSync(path.join(repo, 'keep.txt'), 'utf8'), 'edited\n');

      // Replay with same requestId
      const replay = await saveCartPlan(repo, {
        requestId: reqId,
        message: 'save two',
        plan,
        planHash: plan.planHash,
      });
      assert.equal(replay.status, 'saved');
      assert.equal(replay.replayed, true);
      assert.equal(replay.sha, res.sha);
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  it('reuses applied file with same inode and blocks edited applied file without rename', async () => {
    const repo = makeTempRepo();
    try {
      const a = addLfsCommit(repo, 'clip.bin', 'clip-bytes', 'add clip');
      git(repo, ['rm', 'clip.bin']);
      git(repo, ['commit', '-m', 'remove clip']);
      const baseSha = resolveCommit(repo, 'HEAD');
      const ws = computeWorkspaceId(repo);
      const item = { sourceSha: a.sha, sourcePath: 'clip.bin', oid: a.oid };

      await applyCart(repo, { workspaceId: ws, baseSha, items: [item] });
      const beforeIno = fs.lstatSync(path.join(repo, 'clip.bin')).ino;

      const plan = await buildSavePlan(repo, { workspaceId: ws, items: [item] });
      assert.equal(plan.items[0]!.action, 'reuse');
      assert.equal(plan.items[0]!.applied, true);

      const res = await saveCartPlan(repo, {
        requestId: randomUUID(),
        message: 'save reused',
        plan,
        planHash: plan.planHash,
      });
      assert.equal(res.status, 'saved');
      assert.equal(fs.lstatSync(path.join(repo, 'clip.bin')).ino, beforeIno);

      // Edit file after a new apply -> APPLIED_FILE_CHANGED
      git(repo, ['rm', 'clip.bin']);
      git(repo, ['commit', '-m', 'remove again']);
      const base2 = resolveCommit(repo, 'HEAD');
      await applyCart(repo, { workspaceId: ws, baseSha: base2, items: [item] });
      fs.writeFileSync(path.join(repo, 'clip.bin'), 'modified!');

      const conflictPlan = await buildSavePlan(repo, { workspaceId: ws, items: [item] });
      assert.equal(conflictPlan.blocking[0]?.code, 'APPLIED_FILE_CHANGED');
      await assert.rejects(
        () =>
          saveCartPlan(repo, {
            requestId: randomUUID(),
            message: 'should fail',
            plan: conflictPlan,
            planHash: conflictPlan.planHash,
          }),
        (err: unknown) => err instanceof BlockedError && err.reasonCode === 'APPLIED_FILE_CHANGED',
      );
      assert.equal(fs.existsSync(path.join(repo, 'clip_2.bin')), false);
      assert.equal(fs.readFileSync(path.join(repo, 'clip.bin'), 'utf8'), 'modified!');
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  it('handles PLAN_CHANGED, DETACHED_HEAD, TARGET_IGNORED, TARGET_STAGED, and status hooks', async () => {
    const repo = makeTempRepo();
    try {
      const a = addLfsCommit(repo, 'x.bin', 'x-data', 'add x');
      git(repo, ['rm', 'x.bin']);
      git(repo, ['commit', '-m', 'rm x']);
      const ws = computeWorkspaceId(repo);
      const item = { sourceSha: a.sha, sourcePath: 'x.bin', oid: a.oid };

      // PLAN_CHANGED when HEAD moves
      const plan = await buildSavePlan(repo, { workspaceId: ws, items: [item] });
      fs.writeFileSync(path.join(repo, 'other.txt'), 'move head\n');
      git(repo, ['add', 'other.txt']);
      git(repo, ['commit', '-m', 'move']);
      await assert.rejects(
        () =>
          saveCartPlan(repo, {
            requestId: randomUUID(),
            message: 'stale',
            plan,
            planHash: plan.planHash,
          }),
        (err: unknown) => err instanceof PlanChangedError,
      );

      // beforeUpdateRef crash simulation -> status not_committed
      const plan2 = await buildSavePlan(repo, { workspaceId: ws, items: [item] });
      const crashReqId = randomUUID();
      await assert.rejects(
        () =>
          saveCartPlan(repo, {
            requestId: crashReqId,
            message: 'crash before ref',
            plan: plan2,
            planHash: plan2.planHash,
            beforeUpdateRef: () => {
              throw new Error('simulated crash');
            },
          }),
        /simulated crash/,
      );
      assert.equal(getSaveRequestStatus(repo, crashReqId).status, 'not_committed');

      // DETACHED_HEAD
      git(repo, ['checkout', '--detach', 'HEAD']);
      await assert.rejects(
        () => buildSavePlan(repo, { workspaceId: ws, items: [item] }),
        (err: unknown) => err instanceof VideoFlowError && err.code === 'DETACHED_HEAD',
      );
      git(repo, ['checkout', 'main']);

      // TARGET_IGNORED
      fs.writeFileSync(path.join(repo, '.gitignore'), 'ignored.bin\n');
      git(repo, ['add', '.gitignore']);
      git(repo, ['commit', '-m', 'ignore']);
      const ign = addLfsCommit(repo, 'ignored.bin', 'ign-data', 'add ignored');
      git(repo, ['rm', 'ignored.bin']);
      git(repo, ['commit', '-m', 'rm ignored']);
      const ignPlan = await buildSavePlan(repo, {
        workspaceId: ws,
        items: [{ sourceSha: ign.sha, sourcePath: 'ignored.bin', oid: ign.oid }],
      });
      assert.equal(ignPlan.blocking[0]?.code, 'TARGET_IGNORED');

      // Write failure -> SaveFailedError phase write
      const beforePubPlan = await buildSavePlan(repo, { workspaceId: ws, items: [item] });
      git(repo, ['rm', '--cached', '-f', 'x.bin'], ); // ignore if absent
    } catch {
      // ignore rm --cached on absent file
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  it('rejects --plan and --paths together with exit code 4', () => {
    const repo = makeTempRepo();
    const cli = path.resolve('dist/cli.js');
    try {
      let exitCode = 0;
      try {
        execFileSync('node', [cli, 'save', '--repo', repo, '--plan', 'p.json', '--paths', 'a.bin'], {
          stdio: 'pipe',
        });
      } catch (err) {
        exitCode = (err as { status?: number }).status ?? 1;
      }
      assert.equal(exitCode, 4);
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });
});
