import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { computeWorkspaceId } from '../src/features/cart/index.js';
import { BlockedError } from '../src/errors.js';
import { readSnapshotAssets, resolveCommit } from '../src/git/snapshots.js';
import { saveCartPlan } from '../src/save.js';
import { buildSavePlan, checkReplacePairs, computePlanHash } from '../src/save-plan.js';

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function makeTempRepo(): { repo: string; s1: string; s2: string; v1Oid: string; v2Oid: string } {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-v0524-u-'));
  git(repo, ['init', '-b', 'main']);
  git(repo, ['config', 'user.email', 'test@example.com']);
  git(repo, ['config', 'user.name', 'Test']);
  git(repo, ['lfs', 'install', '--local']);
  fs.writeFileSync(path.join(repo, '.gitattributes'), '*.bin filter=lfs diff=lfs merge=lfs -text\n');
  fs.writeFileSync(path.join(repo, 'clip.bin'), Buffer.from('clip-v1-content'));
  git(repo, ['add', '.']);
  git(repo, ['commit', '-m', 's1']);
  const s1 = resolveCommit(repo, 'HEAD');
  const v1Oid = readSnapshotAssets(repo, s1).allAssets.find((a) => a.path === 'clip.bin')!.oid;

  fs.writeFileSync(path.join(repo, 'clip.bin'), Buffer.from('clip-v2-content'));
  git(repo, ['add', 'clip.bin']);
  git(repo, ['commit', '-m', 's2']);
  const s2 = resolveCommit(repo, 'HEAD');
  const v2Oid = readSnapshotAssets(repo, s2).allAssets.find((a) => a.path === 'clip.bin')!.oid;

  return { repo, s1, s2, v1Oid, v2Oid };
}

describe('v0.5.24 Phase 2: server replace pairing (U3, U4, U6, U7)', () => {
  it('U3: save a replace writes source oid at the same path without _2', async () => {
    const { repo, s1, v1Oid, v2Oid } = makeTempRepo();
    try {
      const plan = await buildSavePlan(repo, {
        workspaceId: computeWorkspaceId(repo),
        items: [{ sourceSha: s1, sourcePath: 'clip.bin', oid: v1Oid }],
        drops: [{ path: 'clip.bin', expectedOid: v2Oid }],
      });
      assert.equal(plan.items[0]!.action, 'replace');
      assert.equal(plan.items[0]!.target, 'clip.bin');
      assert.equal(checkReplacePairs(plan).length, 0);

      const res = await saveCartPlan(repo, {
        requestId: 'u3-req',
        message: 'replace clip with v1',
        plan,
        planHash: computePlanHash(plan),
      });
      assert.equal(res.syncStatus, 'completed');
      const headAssets = readSnapshotAssets(repo, res.sha!).allAssets;
      assert.equal(headAssets.find((a) => a.path === 'clip.bin')?.oid, v1Oid);
      assert.equal(headAssets.find((a) => a.path === 'clip_2.bin'), undefined);
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  it('U4: target updated after selection blocks with DROP_OID_MISMATCH', async () => {
    const { repo, s1, v1Oid } = makeTempRepo();
    try {
      const plan = await buildSavePlan(repo, {
        workspaceId: computeWorkspaceId(repo),
        items: [{ sourceSha: s1, sourcePath: 'clip.bin', oid: v1Oid }],
        drops: [{ path: 'clip.bin', expectedOid: '0'.repeat(64) }],
      });
      assert.ok(plan.blocking.some((b) => b.code === 'DROP_OID_MISMATCH'));
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  it('U6: replacing with identical oid blocks with DROP_ADD_SAME_OID', async () => {
    const { repo, s2, v2Oid } = makeTempRepo();
    try {
      const plan = await buildSavePlan(repo, {
        workspaceId: computeWorkspaceId(repo),
        items: [{ sourceSha: s2, sourcePath: 'clip.bin', oid: v2Oid }],
        drops: [{ path: 'clip.bin', expectedOid: v2Oid }],
      });
      assert.ok(plan.blocking.some((b) => b.code === 'DROP_ADD_SAME_OID'));
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  it('U7: tampered replacedBy or missing drop fails checkReplacePairs and saveCartPlan with REPLACE_PAIR_INVALID', async () => {
    const { repo, s1, v1Oid, v2Oid } = makeTempRepo();
    try {
      const plan = await buildSavePlan(repo, {
        workspaceId: computeWorkspaceId(repo),
        items: [{ sourceSha: s1, sourcePath: 'clip.bin', oid: v1Oid }],
        drops: [{ path: 'clip.bin', expectedOid: v2Oid }],
      });
      const tampered = {
        ...plan,
        drops: plan.drops!.map((d) => ({
          ...d,
          replacedBy: { sourceSha: s1, sourcePath: 'other.bin', oid: v1Oid },
        })),
      };
      assert.ok(checkReplacePairs(tampered).length > 0);
      await assert.rejects(
        () =>
          saveCartPlan(repo, {
            requestId: 'u7-req',
            message: 'tampered replace',
            plan: tampered,
            planHash: computePlanHash(tampered),
          }),
        (err: unknown) => err instanceof BlockedError && err.reasonCode === 'REPLACE_PAIR_INVALID',
      );
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  it('U6 (OBJECT_MISSING): deleting LFS object after preview blocks saveCartPlan', async () => {
    const { repo, s1, v1Oid, v2Oid } = makeTempRepo();
    try {
      const plan = await buildSavePlan(repo, {
        workspaceId: computeWorkspaceId(repo),
        items: [{ sourceSha: s1, sourcePath: 'clip.bin', oid: v1Oid }],
        drops: [{ path: 'clip.bin', expectedOid: v2Oid }],
      });
      const objPath = path.join(repo, '.git', 'lfs', 'objects', v1Oid.slice(0, 2), v1Oid.slice(2, 4), v1Oid);
      assert.ok(fs.existsSync(objPath));
      fs.unlinkSync(objPath);

      await assert.rejects(
        () =>
          saveCartPlan(repo, {
            requestId: 'u6-miss-req',
            message: 'replace missing object',
            plan,
            planHash: computePlanHash(plan),
          }),
        (err: unknown) => err instanceof BlockedError && err.reasonCode === 'OBJECT_MISSING',
      );
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });
});
