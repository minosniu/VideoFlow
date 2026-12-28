import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { computeWorkspaceId } from '../src/features/cart/index.js';
import { EXIT_CODE, VideoFlowError } from '../src/errors.js';
import { readSnapshotAssets, resolveCommit } from '../src/git/snapshots.js';
import { getSaveRequestStatus, saveCartPlan } from '../src/save.js';
import { buildSavePlan, computePlanHash } from '../src/save-plan.js';

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function makeTempRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-v0524-r-'));
  git(dir, ['init', '-b', 'main']);
  git(dir, ['config', 'user.email', 'test@example.com']);
  git(dir, ['config', 'user.name', 'Test']);
  git(dir, ['lfs', 'install', '--local']);
  fs.writeFileSync(path.join(dir, '.gitattributes'), '*.bin filter=lfs diff=lfs merge=lfs -text\n');
  fs.writeFileSync(path.join(dir, 'other.bin'), Buffer.from('other-v1'));
  fs.writeFileSync(path.join(dir, 'clip.bin'), Buffer.from('clip-v1'));
  git(dir, ['add', '.']);
  git(dir, ['commit', '-m', 'init']);
  return dir;
}

describe('v0.5.24 Phase 1: safe retry (R1-R10)', () => {
  it('R1: completed drop retry on another branch does not delete file or touch index/HEAD', async () => {
    const repo = makeTempRepo();
    try {
      const preDrop = resolveCommit(repo, 'HEAD');
      const assets = readSnapshotAssets(repo, preDrop).allAssets;
      const other = assets.find((a) => a.path === 'other.bin')!;
      const plan = await buildSavePlan(repo, {
        workspaceId: computeWorkspaceId(repo),
        items: [],
        drops: [{ path: 'other.bin', expectedOid: other.oid }],
      });
      const planHash = computePlanHash(plan);

      const first = await saveCartPlan(repo, {
        requestId: 'r1-req',
        message: 'drop other',
        plan,
        planHash,
      });
      assert.equal(first.syncStatus, 'completed');
      assert.equal(fs.existsSync(path.join(repo, 'other.bin')), false);

      git(repo, ['switch', '-c', 'edit', preDrop]);
      assert.equal(fs.existsSync(path.join(repo, 'other.bin')), true);
      const headBefore = resolveCommit(repo, 'HEAD');
      const branchBefore = git(repo, ['branch', '--show-current']);

      let writes = 0;
      const replay = await saveCartPlan(repo, {
        requestId: 'r1-req',
        message: 'drop other',
        plan,
        planHash,
        onSyncWrite: () => {
          writes++;
        },
      });
      assert.equal(replay.replayed, true);
      assert.equal(replay.syncStatus, 'completed');
      assert.equal(replay.sha, first.sha);
      assert.equal(writes, 0);
      assert.equal(fs.existsSync(path.join(repo, 'other.bin')), true);
      assert.equal(resolveCommit(repo, 'HEAD'), headBefore);
      assert.equal(git(repo, ['branch', '--show-current']), branchBefore);
      assert.equal(git(repo, ['status', '--short']), '');
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  it('R2 & R5: completed retry after new commit on same branch and 3x retries never write', async () => {
    const repo = makeTempRepo();
    try {
      const base = resolveCommit(repo, 'HEAD');
      const other = readSnapshotAssets(repo, base).allAssets.find((a) => a.path === 'other.bin')!;
      const plan = await buildSavePlan(repo, {
        workspaceId: computeWorkspaceId(repo),
        items: [],
        drops: [{ path: 'other.bin', expectedOid: other.oid }],
      });
      const planHash = computePlanHash(plan);
      const first = await saveCartPlan(repo, { requestId: 'r2-req', message: 'drop', plan, planHash });
      assert.equal(first.syncStatus, 'completed');

      fs.writeFileSync(path.join(repo, 'other.bin'), Buffer.from('new-other-v2'));
      git(repo, ['add', 'other.bin']);
      git(repo, ['commit', '-m', 're-add other']);
      const v2Head = resolveCommit(repo, 'HEAD');

      let writes = 0;
      for (let i = 0; i < 3; i++) {
        const res = await saveCartPlan(repo, {
          requestId: 'r2-req',
          message: 'drop',
          plan,
          planHash,
          onSyncWrite: () => {
            writes++;
          },
        });
        assert.equal(res.replayed, true);
        assert.equal(res.syncStatus, 'completed');
        assert.equal(res.sha, first.sha);
      }
      assert.equal(writes, 0);
      assert.equal(resolveCommit(repo, 'HEAD'), v2Head);
      assert.equal(fs.readFileSync(path.join(repo, 'other.bin'), 'utf8'), 'new-other-v2');

      // Legacy journal queryable as committed/needs_review
      const gitDir = fs.realpathSync(git(repo, ['rev-parse', '--absolute-git-dir']));
      const legacyDir = path.join(gitDir, 'videoflow', 'save-requests');
      fs.mkdirSync(legacyDir, { recursive: true });
      fs.writeFileSync(
        path.join(legacyDir, 'legacy-1.json'),
        JSON.stringify({
          requestId: 'legacy-1',
          ref: 'refs/heads/main',
          oldSha: base,
          candidateSha: first.sha,
          planHash,
          targets: [],
          state: 'committed',
        }),
      );
      const legacyStatus = getSaveRequestStatus(repo, 'legacy-1');
      assert.equal(legacyStatus.status, 'committed');
      assert.equal(legacyStatus.syncStatus, 'needs_review');
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  it('R3: crash before index step + staged change -> needs_review, staged change kept', async () => {
    const repo = makeTempRepo();
    try {
      const base = resolveCommit(repo, 'HEAD');
      const other = readSnapshotAssets(repo, base).allAssets.find((a) => a.path === 'other.bin')!;
      const plan = await buildSavePlan(repo, {
        workspaceId: computeWorkspaceId(repo),
        items: [],
        drops: [{ path: 'other.bin', expectedOid: other.oid }],
      });
      const planHash = computePlanHash(plan);

      await assert.rejects(
        () =>
          saveCartPlan(repo, {
            requestId: 'r3-req',
            message: 'drop',
            plan,
            planHash,
            beforeSyncStep: (step) => {
              if (step.kind === 'index') throw new Error('crash-before-index');
            },
          }),
        /crash-before-index/,
      );

      // User stages a different blob at other.bin
      fs.writeFileSync(path.join(repo, 'other.bin'), Buffer.from('user-staged'));
      git(repo, ['add', 'other.bin']);
      const stagedBefore = git(repo, ['ls-files', '-s', '--', 'other.bin']);

      const replay = await saveCartPlan(repo, {
        requestId: 'r3-req',
        message: 'drop',
        plan,
        planHash,
      });
      assert.equal(replay.syncStatus, 'needs_review');
      assert.ok(replay.pendingSteps && replay.pendingSteps.length > 0);
      assert.equal(git(repo, ['ls-files', '-s', '--', 'other.bin']), stagedBefore);
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  it('R4: crash afterUpdateRef -> retry completes with exactly 1 commit', async () => {
    const repo = makeTempRepo();
    try {
      const base = resolveCommit(repo, 'HEAD');
      const other = readSnapshotAssets(repo, base).allAssets.find((a) => a.path === 'other.bin')!;
      const plan = await buildSavePlan(repo, {
        workspaceId: computeWorkspaceId(repo),
        items: [],
        drops: [{ path: 'other.bin', expectedOid: other.oid }],
      });
      const planHash = computePlanHash(plan);

      await assert.rejects(
        () =>
          saveCartPlan(repo, {
            requestId: 'r4-req',
            message: 'drop',
            plan,
            planHash,
            afterUpdateRef: () => {
              throw new Error('crash-after-ref');
            },
          }),
        /crash-after-ref/,
      );

      const replay = await saveCartPlan(repo, {
        requestId: 'r4-req',
        message: 'drop',
        plan,
        planHash,
      });
      assert.equal(replay.syncStatus, 'completed');
      assert.equal(git(repo, ['rev-list', '--count', `${base}..HEAD`]), '1');
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  it('R6: retry with same requestId and different message throws REQUEST_MISMATCH', async () => {
    const repo = makeTempRepo();
    try {
      const base = resolveCommit(repo, 'HEAD');
      const other = readSnapshotAssets(repo, base).allAssets.find((a) => a.path === 'other.bin')!;
      const plan = await buildSavePlan(repo, {
        workspaceId: computeWorkspaceId(repo),
        items: [],
        drops: [{ path: 'other.bin', expectedOid: other.oid }],
      });
      const planHash = computePlanHash(plan);
      await saveCartPlan(repo, { requestId: 'r6-req', message: 'msg-1', plan, planHash });
      const headBefore = resolveCommit(repo, 'HEAD');

      await assert.rejects(
        () => saveCartPlan(repo, { requestId: 'r6-req', message: 'msg-2', plan, planHash }),
        (err: unknown) =>
          err instanceof VideoFlowError &&
          err.code === 'REQUEST_MISMATCH' &&
          err.exitCode === EXIT_CODE.CONFLICT,
      );
      assert.equal(resolveCommit(repo, 'HEAD'), headBefore);
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  it('R7: moved target ref or mismatched marker gives needs_review / RESULT_UNKNOWN without writes', async () => {
    const repo = makeTempRepo();
    try {
      const base = resolveCommit(repo, 'HEAD');
      const other = readSnapshotAssets(repo, base).allAssets.find((a) => a.path === 'other.bin')!;
      const plan = await buildSavePlan(repo, {
        workspaceId: computeWorkspaceId(repo),
        items: [],
        drops: [{ path: 'other.bin', expectedOid: other.oid }],
      });
      const planHash = computePlanHash(plan);
      await assert.rejects(
        () =>
          saveCartPlan(repo, {
            requestId: 'r7-req',
            message: 'drop',
            plan,
            planHash,
            afterUpdateRef: () => {
              throw new Error('crash-after-ref');
            },
          }),
        /crash-after-ref/,
      );

      // Corrupt marker ref to point to base instead of candidate
      const markerRefs = git(repo, ['for-each-ref', '--format=%(refname)', 'refs/videoflow/save-requests/']).split(/\r?\n/).filter(Boolean);
      assert.ok(markerRefs.length > 0);
      git(repo, ['update-ref', markerRefs[0]!, base]);

      const st = getSaveRequestStatus(repo, 'r7-req');
      assert.equal(st.status, 'unknown');
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  it('R8: detached HEAD where beforeAttachHead moves HEAD -> needs_review, no sync writes', async () => {
    const repo = makeTempRepo();
    try {
      const base = resolveCommit(repo, 'HEAD');
      git(repo, ['checkout', '--detach', base]);
      const other = readSnapshotAssets(repo, base).allAssets.find((a) => a.path === 'other.bin')!;
      const plan = await buildSavePlan(repo, {
        workspaceId: computeWorkspaceId(repo),
        items: [],
        drops: [{ path: 'other.bin', expectedOid: other.oid }],
      });
      const planHash = computePlanHash(plan);

      let writes = 0;
      const res = await saveCartPlan(repo, {
        requestId: 'r8-req',
        message: 'detached drop',
        plan,
        planHash,
        beforeAttachHead: () => {
          git(repo, ['switch', 'main']);
        },
        onSyncWrite: () => {
          writes++;
        },
      });
      assert.equal(res.warning, 'HEAD_ATTACH_FAILED');
      assert.equal(res.syncStatus, 'needs_review');
      assert.equal(writes, 0);
      assert.equal(fs.existsSync(path.join(repo, 'other.bin')), true);
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  it('R9: crash after started persisted + restore pre-state -> needs_review without rewrite', async () => {
    const repo = makeTempRepo();
    try {
      const base = resolveCommit(repo, 'HEAD');
      const other = readSnapshotAssets(repo, base).allAssets.find((a) => a.path === 'other.bin')!;
      const plan = await buildSavePlan(repo, {
        workspaceId: computeWorkspaceId(repo),
        items: [],
        drops: [{ path: 'other.bin', expectedOid: other.oid }],
      });
      const planHash = computePlanHash(plan);

      await assert.rejects(
        () =>
          saveCartPlan(repo, {
            requestId: 'r9-req',
            message: 'drop',
            plan,
            planHash,
            afterSyncStepStarted: (step) => {
              if (step.kind === 'file' && step.path === 'other.bin') {
                throw new Error('crash-after-started');
              }
            },
          }),
        /crash-after-started/,
      );

      let writes = 0;
      const replay = await saveCartPlan(repo, {
        requestId: 'r9-req',
        message: 'drop',
        plan,
        planHash,
        onSyncWrite: () => {
          writes++;
        },
      });
      assert.equal(replay.syncStatus, 'needs_review');
      assert.equal(writes, 0);
      assert.equal(fs.existsSync(path.join(repo, 'other.bin')), true);
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  it('R10: separate worktree with same requestId has isolated journal and marker', async () => {
    const repo = makeTempRepo();
    const wt = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-v0524-wt-'));
    try {
      const base = resolveCommit(repo, 'HEAD');
      git(repo, ['worktree', 'add', '-b', 'wt-branch', wt, base]);
      const other = readSnapshotAssets(repo, base).allAssets.find((a) => a.path === 'other.bin')!;
      const plan = await buildSavePlan(repo, {
        workspaceId: computeWorkspaceId(repo),
        items: [],
        drops: [{ path: 'other.bin', expectedOid: other.oid }],
      });
      const planHash = computePlanHash(plan);

      const rMain = await saveCartPlan(repo, {
        requestId: 'shared-id',
        message: 'drop main',
        plan,
        planHash,
      });
      assert.equal(rMain.syncStatus, 'completed');

      const wtStatus = getSaveRequestStatus(wt, 'shared-id');
      assert.equal(wtStatus.status, 'not_committed');
    } finally {
      fs.rmSync(wt, { recursive: true, force: true });
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  it('R4 (beforeAppliedRecordCleanup) & R5 (index ls-files unchanged): crash before cleanup completes cleanly', async () => {
    const repo = makeTempRepo();
    try {
      const base = resolveCommit(repo, 'HEAD');
      const other = readSnapshotAssets(repo, base).allAssets.find((a) => a.path === 'other.bin')!;
      const plan = await buildSavePlan(repo, {
        workspaceId: computeWorkspaceId(repo),
        items: [],
        drops: [{ path: 'other.bin', expectedOid: other.oid }],
      });
      const planHash = computePlanHash(plan);

      await assert.rejects(
        () =>
          saveCartPlan(repo, {
            requestId: 'r4b-req',
            message: 'drop',
            plan,
            planHash,
            beforeAppliedRecordCleanup: () => {
              throw new Error('crash-before-cleanup');
            },
          }),
        /crash-before-cleanup/,
      );

      const replay = await saveCartPlan(repo, {
        requestId: 'r4b-req',
        message: 'drop',
        plan,
        planHash,
      });
      assert.equal(replay.syncStatus, 'completed');
      assert.equal(git(repo, ['rev-list', '--count', `${base}..HEAD`]), '1');

      const lsBefore = git(repo, ['ls-files', '-s']);
      let writes = 0;
      await saveCartPlan(repo, {
        requestId: 'r4b-req',
        message: 'drop',
        plan,
        planHash,
        onSyncWrite: () => {
          writes++;
        },
      });
      assert.equal(writes, 0);
      assert.equal(git(repo, ['ls-files', '-s']), lsBefore);
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  it('R9 (afterSyncStepWritten): keeps after-state on retry without rewriting', async () => {
    const repo = makeTempRepo();
    try {
      const base = resolveCommit(repo, 'HEAD');
      const other = readSnapshotAssets(repo, base).allAssets.find((a) => a.path === 'other.bin')!;
      const plan = await buildSavePlan(repo, {
        workspaceId: computeWorkspaceId(repo),
        items: [],
        drops: [{ path: 'other.bin', expectedOid: other.oid }],
      });
      const planHash = computePlanHash(plan);

      await assert.rejects(
        () =>
          saveCartPlan(repo, {
            requestId: 'r9b-req',
            message: 'drop',
            plan,
            planHash,
            afterSyncStepWritten: (step) => {
              if (step.kind === 'file' && step.path === 'other.bin') {
                throw new Error('crash-after-written');
              }
            },
          }),
        /crash-after-written/,
      );

      let writes = 0;
      const replay = await saveCartPlan(repo, {
        requestId: 'r9b-req',
        message: 'drop',
        plan,
        planHash,
        onSyncWrite: (step) => {
          if (step.kind === 'file') writes++;
        },
      });
      assert.equal(replay.syncStatus, 'completed');
      assert.equal(writes, 0);
      assert.equal(fs.existsSync(path.join(repo, 'other.bin')), false);
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  it('R6 (mutated plan field): same requestId + planHash with mutated newBranch throws REQUEST_MISMATCH', async () => {
    const repo = makeTempRepo();
    try {
      const base = resolveCommit(repo, 'HEAD');
      const other = readSnapshotAssets(repo, base).allAssets.find((a) => a.path === 'other.bin')!;
      const plan = await buildSavePlan(repo, {
        workspaceId: computeWorkspaceId(repo),
        items: [],
        drops: [{ path: 'other.bin', expectedOid: other.oid }],
      });
      const planHash = computePlanHash(plan);
      await saveCartPlan(repo, { requestId: 'r6b-req', message: 'msg-1', plan, planHash });

      const mutated = { ...plan, newBranch: 'draft/tampered' };
      await assert.rejects(
        () => saveCartPlan(repo, { requestId: 'r6b-req', message: 'msg-1', plan: mutated, planHash }),
        (err: unknown) =>
          err instanceof VideoFlowError &&
          err.code === 'REQUEST_MISMATCH' &&
          err.exitCode === EXIT_CODE.CONFLICT,
      );
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  it('regression: fresh save with non-English git locale (zh_CN.UTF-8) does not return RESULT_UNKNOWN', async () => {
    const repo = makeTempRepo();
    try {
      const base = resolveCommit(repo, 'HEAD');
      const other = readSnapshotAssets(repo, base).allAssets.find((a) => a.path === 'other.bin')!;
      const plan = await buildSavePlan(repo, {
        workspaceId: computeWorkspaceId(repo),
        items: [],
        drops: [{ path: 'other.bin', expectedOid: other.oid }],
      });
      const planHash = computePlanHash(plan);
      const env = { ...process.env, LC_ALL: 'zh_CN.UTF-8', LANG: 'zh_CN.UTF-8' };
      const st = getSaveRequestStatus(repo, 'zh-locale-req', env);
      assert.equal(st.status, 'not_committed');
      const res = await saveCartPlan(repo, {
        requestId: 'zh-locale-req',
        message: 'drop in zh locale',
        plan,
        planHash,
        env,
      });
      assert.equal(res.syncStatus, 'completed');
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });
});
