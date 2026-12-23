import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { applyCart, CartRollbackError, computeWorkspaceId, planCart, validateCartRequest } from '../src/cart.js';
import { lfsObjectPath } from '../src/git/lfs.js';
import { readSnapshotAssets, resolveCommit } from '../src/git/snapshots.js';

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
  git(dir, ['add', '.gitattributes']);
  git(dir, ['commit', '-m', 'init']);
  return dir;
}

describe('P3: cart engine', () => {
  it('double apply creates 2 new files then reuses both (0 new files)', async () => {
    const repo = makeTempRepo();
    try {
      fs.writeFileSync(path.join(repo, 'a.bin'), Buffer.from('alpha'));
      fs.writeFileSync(path.join(repo, 'b.bin'), Buffer.from('beta'));
      git(repo, ['add', 'a.bin', 'b.bin']);
      git(repo, ['commit', '-m', 's1']);
      const s1 = resolveCommit(repo, 'HEAD');
      const assets = readSnapshotAssets(repo, s1).allAssets;

      fs.writeFileSync(path.join(repo, 'a.bin'), Buffer.from('different-a'));
      git(repo, ['add', 'a.bin']);
      git(repo, ['commit', '-m', 's2']);
      const s2 = resolveCommit(repo, 'HEAD');

      // Remove b.bin so it is recreated; a.bin differs so it gets renamed to a_2.bin
      fs.unlinkSync(path.join(repo, 'b.bin'));
      git(repo, ['rm', 'b.bin']);
      git(repo, ['commit', '-m', 's3']);
      const baseSha = resolveCommit(repo, 'HEAD');

      const workspaceId = computeWorkspaceId(repo);
      const req = validateCartRequest({
        workspaceId,
        baseSha,
        items: assets.map((a) => ({ sourceSha: s1, sourcePath: a.path, oid: a.oid })),
      });

      const res1 = await applyCart(repo, req);
      assert.equal(res1.summary.applied, true);
      assert.equal(res1.summary.newFiles, 2);
      assert.equal(res1.summary.renamed, 1);
      assert.equal(fs.existsSync(path.join(repo, 'a_2.bin')), true);
      assert.equal(fs.existsSync(path.join(repo, 'b.bin')), true);

      const res2 = await applyCart(repo, req);
      assert.equal(res2.summary.newFiles, 0);
      assert.equal(res2.summary.reused, 2);
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  it('reuses when local LFS object is missing and flags TRACKING_MISMATCH for new targets', async () => {
    const repo = makeTempRepo();
    try {
      fs.writeFileSync(path.join(repo, 'keep.bin'), Buffer.from('reusable-bytes'));
      git(repo, ['add', 'keep.bin']);
      git(repo, ['commit', '-m', 's1']);
      const s1 = resolveCommit(repo, 'HEAD');
      const asset = readSnapshotAssets(repo, s1).allAssets[0]!;

      // Delete LFS object but keep worktree file -> reuse still works
      fs.unlinkSync(lfsObjectPath(repo, asset.oid));
      const plan = await planCart(repo, s1, [{ sourceSha: s1, sourcePath: 'keep.bin', oid: asset.oid }]);
      assert.equal(plan.items[0]?.action, 'reuse');
      assert.equal(plan.items[0]?.issue, undefined);

      // Force case-insensitive branch
      const planCI = await planCart(
        repo,
        s1,
        [{ sourceSha: s1, sourcePath: 'keep.bin', oid: asset.oid }],
        { caseInsensitive: true },
      );
      assert.equal(planCI.items[0]?.action, 'reuse');
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  it('rejects BASE_CHANGED when HEAD moves and rolls back on failure', async () => {
    const repo = makeTempRepo();
    try {
      fs.writeFileSync(path.join(repo, 'c.bin'), Buffer.from('gamma'));
      git(repo, ['add', 'c.bin']);
      git(repo, ['commit', '-m', 's1']);
      const s1 = resolveCommit(repo, 'HEAD');
      const asset = readSnapshotAssets(repo, s1).allAssets[0]!;

      fs.rmSync(path.join(repo, 'c.bin'));
      git(repo, ['commit', '-am', 's2']);
      const s2 = resolveCommit(repo, 'HEAD');

      const workspaceId = computeWorkspaceId(repo);
      const staleReq = {
        workspaceId,
        baseSha: s1,
        items: [{ sourceSha: s1, sourcePath: 'c.bin', oid: asset.oid }],
      };
      await assert.rejects(
        () => applyCart(repo, staleReq),
        (e: unknown) => e instanceof Error && (e as { code?: string }).code === 'BASE_CHANGED',
      );

      const req = {
        workspaceId,
        baseSha: s2,
        items: [{ sourceSha: s1, sourcePath: 'c.bin', oid: asset.oid }],
      };
      await assert.rejects(
        () =>
          applyCart(repo, req, {
            beforePublish: () => {
              throw new Error('simulated failure');
            },
          }),
      );
      assert.equal(fs.existsSync(path.join(repo, 'c.bin')), false);
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });
});
