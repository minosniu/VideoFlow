import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { appliedRecordKey, readAppliedRecords } from '../src/apply-records.js';
import { applyCart, computeWorkspaceId, releaseStaleAppliedRecords } from '../src/features/cart/index.js';
import { BlockedError, SaveFailedError, VideoFlowError } from '../src/errors.js';
import { checkoutCommit } from '../src/git/checkout.js';
import { lfsObjectPath } from '../src/git/lfs.js';
import { readSnapshotAssets, resolveCommit } from '../src/git/snapshots.js';
import { getSaveRequestStatus, PlanChangedError, saveCartPlan } from '../src/save.js';
import { buildSavePlan, computePlanHash, validateSavePlanRequest } from '../src/save-plan.js';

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
  it('#1 & #9: saves 2 items from 2 historical commits, preserves unrelated staged/unstaged changes, and replays idempotently', async () => {
    const repo = makeTempRepo();
    try {
      const a = addLfsCommit(repo, 'a.bin', 'alpha', 'add a');
      const b = addLfsCommit(repo, 'b.bin', 'beta', 'add b');
      git(repo, ['rm', 'a.bin', 'b.bin']);
      git(repo, ['commit', '-m', 'remove both']);
      const oldHead = resolveCommit(repo, 'HEAD');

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
      assert.deepEqual(changed, ['.videoflow/sources.json', 'a.bin', 'b.bin']);

      assert.equal(git(repo, ['diff', '--cached', '--name-only']), 'staged.txt');
      assert.equal(fs.readFileSync(path.join(repo, 'keep.txt'), 'utf8'), 'edited\n');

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

  it('#2 & #3: reuses applied file with same inode and blocks edited applied file leaving HEAD and bytes unchanged', async () => {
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

      // #3: edit file after a new apply -> APPLIED_FILE_CHANGED, HEAD and bytes unchanged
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
      assert.equal(resolveCommit(repo, 'HEAD'), base2);
      assert.equal(fs.existsSync(path.join(repo, 'clip_2.bin')), false);
      assert.equal(fs.readFileSync(path.join(repo, 'clip.bin'), 'utf8'), 'modified!');
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  it('#4: same OID to two paths writes 2 files; conflicting plan entry raises CONFLICT', async () => {
    const repo = makeTempRepo();
    try {
      const a1 = addLfsCommit(repo, 'p1.bin', 'shared-oid-content', 'add p1');
      const a2 = addLfsCommit(repo, 'p2.bin', 'shared-oid-content', 'add p2');
      const other = addLfsCommit(repo, 'other.bin', 'different-content', 'add other');
      git(repo, ['rm', 'p1.bin', 'p2.bin', 'other.bin']);
      git(repo, ['commit', '-m', 'remove all']);
      const ws = computeWorkspaceId(repo);

      assert.equal(a1.oid, a2.oid);
      const plan = await buildSavePlan(repo, {
        workspaceId: ws,
        items: [
          { sourceSha: a1.sha, sourcePath: 'p1.bin', oid: a1.oid },
          { sourceSha: a2.sha, sourcePath: 'p2.bin', oid: a2.oid },
        ],
      });
      assert.equal(plan.blocking.length, 0);
      const res = await saveCartPlan(repo, {
        requestId: randomUUID(),
        message: 'two paths same oid',
        plan,
        planHash: plan.planHash,
      });
      assert.equal(res.status, 'saved');
      assert.equal(fs.existsSync(path.join(repo, 'p1.bin')), true);
      assert.equal(fs.existsSync(path.join(repo, 'p2.bin')), true);

      // Conflicting incoming plan: same target, different OID
      const badPlan = {
        ...plan,
        items: [
          { ...plan.items[0]!, target: 'p1.bin', oid: a1.oid },
          { ...plan.items[1]!, target: 'p1.bin', oid: other.oid },
        ],
      };
      await assert.rejects(
        () =>
          saveCartPlan(repo, {
            requestId: randomUUID(),
            message: 'conflict',
            plan: badPlan,
            planHash: badPlan.planHash,
          }),
        (err: unknown) => err instanceof VideoFlowError && err.code === 'CONFLICT',
      );
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  it('#5, #6, #13: PLAN_CHANGED, TARGET_IGNORED, TARGET_STAGED, and DETACHED_HEAD', async () => {
    const repo = makeTempRepo();
    try {
      const a = addLfsCommit(repo, 'x.bin', 'x-data', 'add x');
      git(repo, ['rm', 'x.bin']);
      git(repo, ['commit', '-m', 'rm x']);
      const ws = computeWorkspaceId(repo);
      const item = { sourceSha: a.sha, sourcePath: 'x.bin', oid: a.oid };

      // #5: PLAN_CHANGED when HEAD moves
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

      // #13: detached HEAD proposes a draft/* branch instead of throwing DETACHED_HEAD
      git(repo, ['checkout', '--detach', 'HEAD']);
      const detachedPlan = await buildSavePlan(repo, { workspaceId: ws, items: [item] });
      assert.equal(detachedPlan.detached, true);
      assert.equal(detachedPlan.headRef, 'HEAD');
      assert.ok(detachedPlan.newBranch && detachedPlan.newBranch.startsWith('draft/'));
      git(repo, ['checkout', 'main']);

      // #6a: TARGET_IGNORED
      const ign = addLfsCommit(repo, 'ignored.bin', 'ign-data', 'add ignored');
      git(repo, ['rm', 'ignored.bin']);
      fs.writeFileSync(path.join(repo, '.gitignore'), 'ignored.bin\n');
      git(repo, ['add', '.gitignore']);
      git(repo, ['commit', '-m', 'rm ignored and ignore']);
      const ignPlan = await buildSavePlan(repo, {
        workspaceId: ws,
        items: [{ sourceSha: ign.sha, sourcePath: 'ignored.bin', oid: ign.oid }],
      });
      assert.equal(ignPlan.blocking[0]?.code, 'TARGET_IGNORED');

      // #6b: TARGET_STAGED
      fs.writeFileSync(path.join(repo, 'x.bin'), 'x-data');
      git(repo, ['add', 'x.bin']);
      const stagedPlan = await buildSavePlan(repo, { workspaceId: ws, items: [item] });
      assert.equal(stagedPlan.blocking.some((b) => b.code === 'TARGET_STAGED'), true);
      git(repo, ['reset', '-q', 'HEAD', '--', 'x.bin']);
      fs.rmSync(path.join(repo, 'x.bin'));
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  it('#7 & #8: missing local object blocks whole batch; unchanged reused file returns no_change', async () => {
    const repo = makeTempRepo();
    try {
      const ok = addLfsCommit(repo, 'ok.bin', 'ok-bytes', 'add ok');
      const miss = addLfsCommit(repo, 'miss.bin', 'miss-bytes', 'add miss');

      // #8: saving ok.bin when it is already identical in HEAD -> no_change
      const ws = computeWorkspaceId(repo);
      const noopPlan = await buildSavePlan(repo, {
        workspaceId: ws,
        items: [{ sourceSha: ok.sha, sourcePath: 'ok.bin', oid: ok.oid }],
      });
      const noopRes = await saveCartPlan(repo, {
        requestId: randomUUID(),
        message: 'noop',
        plan: noopPlan,
        planHash: noopPlan.planHash,
      });
      assert.equal(noopRes.status, 'no_change');

      // #7: missing local object blocks the whole batch
      git(repo, ['rm', 'ok.bin', 'miss.bin']);
      git(repo, ['commit', '-m', 'remove both']);
      fs.unlinkSync(lfsObjectPath(repo, miss.oid));

      const blockPlan = await buildSavePlan(repo, {
        workspaceId: ws,
        items: [
          { sourceSha: ok.sha, sourcePath: 'ok.bin', oid: ok.oid },
          { sourceSha: miss.sha, sourcePath: 'miss.bin', oid: miss.oid },
        ],
      });
      assert.equal(blockPlan.blocking.some((b) => b.code === 'OBJECT_MISSING' && b.target === 'miss.bin'), true);
      await assert.rejects(
        () =>
          saveCartPlan(repo, {
            requestId: randomUUID(),
            message: 'blocked batch',
            plan: blockPlan,
            planHash: blockPlan.planHash,
          }),
        (err: unknown) => err instanceof BlockedError && err.reasonCode === 'OBJECT_MISSING',
      );
      assert.equal(fs.existsSync(path.join(repo, 'ok.bin')), false);
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  it('#10a, #10b, #11, #12: crash hooks, CAS failure, and write rollback', async () => {
    const repo = makeTempRepo();
    try {
      const a = addLfsCommit(repo, 'c1.bin', 'c1-bytes', 'add c1');
      const b = addLfsCommit(repo, 'c2.bin', 'c2-bytes', 'add c2');
      git(repo, ['rm', 'c1.bin', 'c2.bin']);
      git(repo, ['commit', '-m', 'rm both']);
      const ws = computeWorkspaceId(repo);
      const itemA = { sourceSha: a.sha, sourcePath: 'c1.bin', oid: a.oid };
      const itemB = { sourceSha: b.sha, sourcePath: 'c2.bin', oid: b.oid };

      // #10a: crash after journal, before update-ref -> not_committed
      const plan1 = await buildSavePlan(repo, { workspaceId: ws, items: [itemA] });
      const req1 = randomUUID();
      await assert.rejects(
        () =>
          saveCartPlan(repo, {
            requestId: req1,
            message: 'crash before ref',
            plan: plan1,
            planHash: plan1.planHash,
            beforeUpdateRef: () => {
              throw new Error('simulated crash before ref');
            },
          }),
        /simulated crash before ref/,
      );
      assert.equal(getSaveRequestStatus(repo, req1).status, 'not_committed');

      // #10b: crash after update-ref, before journal committed -> committed
      const plan2 = await buildSavePlan(repo, { workspaceId: ws, items: [itemA] });
      const req2 = randomUUID();
      await assert.rejects(
        () =>
          saveCartPlan(repo, {
            requestId: req2,
            message: 'crash after ref',
            plan: plan2,
            planHash: plan2.planHash,
            afterUpdateRef: () => {
              throw new Error('simulated crash after ref');
            },
          }),
        /simulated crash after ref/,
      );
      assert.equal(getSaveRequestStatus(repo, req2).status, 'committed');

      // #11: CAS update-ref failure -> phase: 'commit', files and apply records kept
      const plan3 = await buildSavePlan(repo, { workspaceId: ws, items: [itemB] });
      const req3 = randomUUID();
      await assert.rejects(
        () =>
          saveCartPlan(repo, {
            requestId: req3,
            message: 'cas fail',
            plan: plan3,
            planHash: plan3.planHash,
            beforeUpdateRef: () => {
              const cur = resolveCommit(repo, 'HEAD');
              const tree = git(repo, ['rev-parse', `${cur}^{tree}`]);
              const raced = git(repo, ['commit-tree', tree, '-p', cur, '-m', 'raced']);
              git(repo, ['update-ref', 'refs/heads/main', raced, cur]);
            },
          }),
        (err: unknown) => err instanceof SaveFailedError && err.phase === 'commit',
      );
      assert.equal(fs.existsSync(path.join(repo, 'c2.bin')), true);
      assert.ok(readAppliedRecords(repo)[appliedRecordKey(itemB)]);

      // #12: write interruption (beforePublish throws) -> phase: 'write', rolledBack/leftBehind present
      fs.rmSync(path.join(repo, 'c2.bin'));
      const d = addLfsCommit(repo, 'd1.bin', 'd1-bytes', 'add d1');
      const e = addLfsCommit(repo, 'd2.bin', 'd2-bytes', 'add d2');
      git(repo, ['rm', 'd1.bin', 'd2.bin']);
      git(repo, ['commit', '-m', 'rm d1 d2']);
      const plan4 = await buildSavePlan(repo, {
        workspaceId: ws,
        items: [
          { sourceSha: d.sha, sourcePath: 'd1.bin', oid: d.oid },
          { sourceSha: e.sha, sourcePath: 'd2.bin', oid: e.oid },
        ],
      });
      await assert.rejects(
        () =>
          saveCartPlan(repo, {
            requestId: randomUUID(),
            message: 'write fail',
            plan: plan4,
            planHash: plan4.planHash,
            beforePublish: (target) => {
              if (target === 'd2.bin') {
                throw new Error('simulated write interruption');
              }
            },
          }),
        (err: unknown) =>
          err instanceof SaveFailedError &&
          err.phase === 'write' &&
          err.rolledBack.includes('d1.bin') &&
          Array.isArray(err.leftBehind),
      );
      assert.equal(fs.existsSync(path.join(repo, 'd1.bin')), false);
      assert.equal(fs.existsSync(path.join(repo, 'd2.bin')), false);
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  it('#14: rejects --plan and --paths together with exit code 4', () => {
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

  it('T1 & T3: marks applied lock stale after HEAD switch, releases it, reassigns target, and preserves disk bytes', async () => {
    const repo = makeTempRepo();
    try {
      const v2 = addLfsCommit(repo, 'clip1.bin', 'v2-bytes', 'v2');
      const v2Head = resolveCommit(repo, 'HEAD');
      const ws = computeWorkspaceId(repo);
      const item = { sourceSha: v2.sha, sourcePath: 'clip1.bin', oid: v2.oid };

      await applyCart(repo, { workspaceId: ws, baseSha: v2Head, items: [item] });
      assert.ok(readAppliedRecords(repo)[appliedRecordKey(item)]);

      // Switch/advance HEAD so clip1.bin now holds V3 content
      addLfsCommit(repo, 'clip1.bin', 'v3-bytes', 'v3');
      const v3Bytes = fs.readFileSync(path.join(repo, 'clip1.bin'), 'utf8');
      assert.equal(v3Bytes, 'v3-bytes');

      // T1: stale APPLIED_FILE_CHANGED
      const stalePlan = await buildSavePlan(repo, { workspaceId: ws, items: [item] });
      assert.equal(stalePlan.blocking.length, 1);
      assert.equal(stalePlan.items[0]!.issue, 'APPLIED_FILE_CHANGED');
      assert.equal(stalePlan.items[0]!.appliedStale, true);

      // T3: release stale record -> re-plan assigns clip1_2.bin -> commit succeeds without touching clip1.bin
      const rel = await releaseStaleAppliedRecords(repo, { workspaceId: ws, items: [item] });
      assert.equal(rel.released.length, 1);
      assert.equal(rel.skipped.length, 0);
      assert.equal(readAppliedRecords(repo)[appliedRecordKey(item)], undefined);

      const newPlan = await buildSavePlan(repo, { workspaceId: ws, items: [item] });
      assert.equal(newPlan.blocking.length, 0);
      assert.equal(newPlan.items[0]!.target, 'clip1_2.bin');
      assert.equal(newPlan.items[0]!.action, 'new');
      assert.equal(newPlan.items[0]!.renamed, true);

      const saved = await saveCartPlan(repo, {
        requestId: randomUUID(),
        message: 'save reassigned v2',
        plan: newPlan,
        planHash: newPlan.planHash,
      });
      assert.equal(saved.status, 'saved');
      assert.equal(fs.readFileSync(path.join(repo, 'clip1.bin'), 'utf8'), 'v3-bytes');
      assert.equal(fs.readFileSync(path.join(repo, 'clip1_2.bin'), 'utf8'), 'v2-bytes');
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  it('T4: refuses to release user-edited applied file and leaves record, bytes, and HEAD intact', async () => {
    const repo = makeTempRepo();
    try {
      const a = addLfsCommit(repo, 'clip1.bin', 'orig-bytes', 'add clip1');
      git(repo, ['rm', 'clip1.bin']);
      git(repo, ['commit', '-m', 'remove clip1']);
      const baseSha = resolveCommit(repo, 'HEAD');
      const ws = computeWorkspaceId(repo);
      const item = { sourceSha: a.sha, sourcePath: 'clip1.bin', oid: a.oid };

      await applyCart(repo, { workspaceId: ws, baseSha, items: [item] });
      fs.writeFileSync(path.join(repo, 'clip1.bin'), Buffer.from('user-edited-bytes'));

      await assert.rejects(
        () => releaseStaleAppliedRecords(repo, { workspaceId: ws, items: [item] }),
        (err: unknown) => err instanceof VideoFlowError && err.code === 'APPLIED_RELEASE_REJECTED',
      );
      assert.ok(readAppliedRecords(repo)[appliedRecordKey(item)]);
      assert.equal(fs.readFileSync(path.join(repo, 'clip1.bin'), 'utf8'), 'user-edited-bytes');
      assert.equal(resolveCommit(repo, 'HEAD'), baseSha);
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  it('syncs .videoflow/sources.json into the working tree so checkout and follow-up Save succeed', async () => {
    const repo = makeTempRepo();
    try {
      const v1 = addLfsCommit(repo, 'clip1.bin', 'v1-bytes', 'v1');
      const v2 = addLfsCommit(repo, 'clip1.bin', 'v2-bytes', 'v2');
      const c2 = addLfsCommit(repo, 'clip2.bin', 'c2-bytes', 'c2');
      git(repo, ['rm', 'clip2.bin']);
      git(repo, ['commit', '-m', 'remove clip2']);
      const ws = computeWorkspaceId(repo);

      const plan1 = await buildSavePlan(repo, {
        workspaceId: ws,
        items: [{ sourceSha: v1.sha, sourcePath: 'clip1.bin', oid: v1.oid }],
      });
      const saved1 = await saveCartPlan(repo, {
        requestId: randomUUID(),
        message: 'save v1',
        plan: plan1,
        planHash: plan1.planHash,
      });
      assert.equal(saved1.status, 'saved');
      assert.equal(saved1.warning, undefined);

      // (a) clean tracked working tree
      assert.equal(git(repo, ['status', '--porcelain', '--untracked-files=no']), '');
      // (b) disk file equals HEAD:.videoflow/sources.json
      const diskBytes = fs.readFileSync(path.join(repo, '.videoflow/sources.json'));
      const headBytes = execFileSync('git', ['show', 'HEAD:.videoflow/sources.json'], { cwd: repo });
      assert.deepEqual(diskBytes, headBytes);

      // (d) second cart Save on top produces a new commit without SOURCES_PATH_CONFLICT
      const plan2 = await buildSavePlan(repo, {
        workspaceId: ws,
        items: [{ sourceSha: c2.sha, sourcePath: 'clip2.bin', oid: c2.oid }],
      });
      const saved2 = await saveCartPlan(repo, {
        requestId: randomUUID(),
        message: 'save clip2',
        plan: plan2,
        planHash: plan2.planHash,
      });
      assert.equal(saved2.status, 'saved');
      assert.equal(saved2.warning, undefined);
      assert.equal(git(repo, ['status', '--porcelain', '--untracked-files=no']), '');

      // (c) checkoutCommit to parent commit succeeds
      const co = await checkoutCommit(repo, { sha: saved2.parent! });
      assert.equal(co.headSha, saved2.parent);
      void v2;
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  it('v0.5.23: validateSavePlanRequest drops/mixed/limits/duplicate/.videoflow/unknown keys and computePlanHash golden compatibility', () => {
    const ws = '0123456789abcdef';
    const sha = 'a'.repeat(40);
    const oid = '1'.repeat(64);
    const item = { sourceSha: sha, sourcePath: 'a.bin', oid };
    const drop = { path: 'old.bin', expectedOid: oid };

    assert.ok(validateSavePlanRequest({ workspaceId: ws, items: [item] }));
    assert.ok(validateSavePlanRequest({ workspaceId: ws, drops: [drop] }));
    assert.ok(validateSavePlanRequest({ workspaceId: ws, items: [item], drops: [drop] }));
    assert.throws(() => validateSavePlanRequest({ workspaceId: ws, items: [], drops: [] }));
    assert.throws(() => validateSavePlanRequest({ workspaceId: ws, items: Array(501).fill(item) }));
    assert.throws(() => validateSavePlanRequest({ workspaceId: ws, drops: [drop, drop] }));
    assert.throws(() => validateSavePlanRequest({ workspaceId: ws, drops: [{ path: '.videoflow/sources.json', expectedOid: oid }] }));
    assert.throws(() => validateSavePlanRequest({ workspaceId: ws, items: [item], extra: true }));
    assert.throws(() => validateSavePlanRequest({ workspaceId: ws, drops: [drop] }, { allowDrops: false }));

    const h1 = computePlanHash({
      workspaceId: ws,
      headRef: 'refs/heads/main',
      headSha: sha,
      items: [{ ...item, target: 'a.bin', action: 'new' }],
    });
    const h2 = computePlanHash({
      workspaceId: ws,
      headRef: 'refs/heads/main',
      headSha: sha,
      items: [{ ...item, target: 'a.bin', action: 'new' }],
      drops: [],
    });
    assert.equal(h1, h2);
  });

  it('v0.5.23: pure drop, replace (no _2), DROP_* blocking, worktree modified, and replay after afterUpdateRef & beforeAppliedRecordCleanup', async () => {
    const repo = makeTempRepo();
    try {
      const a = addLfsCommit(repo, 'clip.bin', 'v1-data', 'add clip v1');
      const b = addLfsCommit(repo, 'other.bin', 'other-data', 'add other');
      const v2 = addLfsCommit(repo, 'clip.bin', 'v2-data', 'update clip v2');
      const ws = computeWorkspaceId(repo);

      // Pure drop of other.bin
      const dropPlan = await buildSavePlan(repo, {
        workspaceId: ws,
        items: [],
        drops: [{ path: 'other.bin', expectedOid: b.oid }],
      });
      assert.equal(dropPlan.blocking.length, 0);
      assert.equal(dropPlan.drops?.length, 1);

      const reqDrop = randomUUID();
      await assert.rejects(
        () => saveCartPlan(repo, {
          requestId: reqDrop,
          message: 'drop other crash afterUpdateRef',
          plan: dropPlan,
          planHash: dropPlan.planHash,
          afterUpdateRef: () => { throw new Error('crash-after-ref'); },
        }),
        /crash-after-ref/,
      );
      const replayDrop = await saveCartPlan(repo, {
        requestId: reqDrop,
        message: 'drop other crash afterUpdateRef',
        plan: dropPlan,
        planHash: dropPlan.planHash,
      });
      assert.equal(replayDrop.replayed, true);
      assert.equal(replayDrop.warning, undefined);
      assert.equal(fs.existsSync(path.join(repo, 'other.bin')), false);
      assert.equal(git(repo, ['status', '--porcelain', '--untracked-files=no']), '');

      // Replace clip.bin v2 -> v1 (no _2 rename)
      const replacePlan = await buildSavePlan(repo, {
        workspaceId: ws,
        items: [{ sourceSha: a.sha, sourcePath: 'clip.bin', oid: a.oid }],
        drops: [{ path: 'clip.bin', expectedOid: v2.oid }],
      });
      assert.equal(replacePlan.blocking.length, 0);
      assert.equal(replacePlan.items[0]!.action, 'replace');
      assert.equal(replacePlan.items[0]!.target, 'clip.bin');
      assert.equal(replacePlan.drops?.[0]?.replacedBy?.oid, a.oid);

      const reqRepl = randomUUID();
      await assert.rejects(
        () => saveCartPlan(repo, {
          requestId: reqRepl,
          message: 'replace crash beforeAppliedRecordCleanup',
          plan: replacePlan,
          planHash: replacePlan.planHash,
          beforeAppliedRecordCleanup: () => { throw new Error('crash-before-cleanup'); },
        }),
        /crash-before-cleanup/,
      );
      const replayRepl = await saveCartPlan(repo, {
        requestId: reqRepl,
        message: 'replace crash beforeAppliedRecordCleanup',
        plan: replacePlan,
        planHash: replacePlan.planHash,
      });
      assert.equal(replayRepl.replayed, true);
      assert.equal(replayRepl.warning, undefined);
      assert.equal(fs.readFileSync(path.join(repo, 'clip.bin'), 'utf8'), 'v1-data');
      assert.equal(fs.existsSync(path.join(repo, 'clip_2.bin')), false);

      // Same OID drop+add blocks as DROP_ADD_SAME_OID
      const sameOidPlan = await buildSavePlan(repo, {
        workspaceId: ws,
        items: [{ sourceSha: a.sha, sourcePath: 'clip.bin', oid: a.oid }],
        drops: [{ path: 'clip.bin', expectedOid: a.oid }],
      });
      assert.equal(sameOidPlan.blocking.some((bl) => bl.code === 'DROP_ADD_SAME_OID'), true);

      // Missing drop path blocks as DROP_NOT_IN_HEAD
      const missingPlan = await buildSavePlan(repo, {
        workspaceId: ws,
        items: [],
        drops: [{ path: 'nonexistent.bin', expectedOid: a.oid }],
      });
      assert.equal(missingPlan.blocking[0]?.code, 'DROP_NOT_IN_HEAD');
      assert.equal(missingPlan.blocking[0]?.sourceSha, missingPlan.headSha);

      // Worktree modified blocks as DROP_WORKTREE_MODIFIED
      fs.writeFileSync(path.join(repo, 'clip.bin'), 'user-edited-bytes');
      const dirtyPlan = await buildSavePlan(repo, {
        workspaceId: ws,
        items: [],
        drops: [{ path: 'clip.bin', expectedOid: a.oid }],
      });
      assert.equal(dirtyPlan.blocking[0]?.code, 'DROP_WORKTREE_MODIFIED');
      assert.equal(fs.readFileSync(path.join(repo, 'clip.bin'), 'utf8'), 'user-edited-bytes');
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });
});
