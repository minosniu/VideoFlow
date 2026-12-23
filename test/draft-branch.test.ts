import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { computeWorkspaceId } from '../src/cart.js';
import { SaveFailedError, VideoFlowError } from '../src/errors.js';
import {
  formatDraftBranch,
  isBranchNameFree,
  isDraftBranchName,
  proposeDraftBranch,
} from '../src/git/draft-branch.js';
import { runGit } from '../src/git/exec.js';
import { hashFile } from '../src/git/lfs.js';
import { PlanChangedError, saveCartPlan, saveSnapshot } from '../src/save.js';
import { buildSavePlan } from '../src/save-plan.js';

function git(cwd: string, args: string[]): string {
  return runGit(args, { cwd }).stdout.trim();
}

function makeTempRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-draft-branch-test-'));
  git(dir, ['init', '-b', 'main']);
  git(dir, ['config', 'user.email', 'test@example.com']);
  git(dir, ['config', 'user.name', 'Test User']);
  git(dir, ['config', 'filter.lfs.clean', 'git-lfs clean -- %f']);
  git(dir, ['config', 'filter.lfs.smudge', 'git-lfs smudge -- %f']);
  git(dir, ['config', 'filter.lfs.process', 'git-lfs filter-process']);
  git(dir, ['config', 'filter.lfs.required', 'true']);
  fs.writeFileSync(path.join(dir, '.gitattributes'), '*.bin filter=lfs diff=lfs merge=lfs -text\n');
  fs.writeFileSync(path.join(dir, 'README.md'), 'init\n');
  git(dir, ['add', '.gitattributes', 'README.md']);
  git(dir, ['commit', '-m', 'init']);
  return dir;
}

async function addLfsCommit(repo: string, relPath: string, content: string, message: string): Promise<{ sha: string; oid: string }> {
  const abs = path.join(repo, relPath);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content);
  const { oid, size } = await hashFile(abs);
  const objDir = path.join(repo, '.git', 'lfs', 'objects', oid.slice(0, 2), oid.slice(2, 4));
  fs.mkdirSync(objDir, { recursive: true });
  fs.copyFileSync(abs, path.join(objDir, oid));
  const ptrPath = `${abs}.ptr`;
  fs.writeFileSync(
    ptrPath,
    `version https://git-lfs.github.com/spec/v1\noid sha256:${oid}\nsize ${size}\n`,
    'utf8',
  );
  const blobHash = git(repo, ['hash-object', '-w', ptrPath]);
  fs.rmSync(ptrPath, { force: true });
  git(repo, ['update-index', '--add', '--cacheinfo', `100644,${blobHash},${relPath}`]);
  git(repo, ['commit', '-m', message]);
  return { sha: git(repo, ['rev-parse', 'HEAD']), oid };
}

describe('draft-branch helper (P1)', () => {
  it('formats and validates draft branch names using injected local Date', () => {
    const sha = 'abcdef1234567890abcdef1234567890abcdef12';
    const now = new Date(2026, 11, 23, 9, 5, 0); // 2026-12-23 09:05 local
    const name = formatDraftBranch(sha, now);
    assert.equal(name, 'draft/20261223-0905-abcdef1');
    assert.equal(isDraftBranchName(name, sha), true);
    assert.equal(isDraftBranchName(`${name}-2`, sha), true);
    assert.equal(isDraftBranchName(`${name}-99`, sha), true);
    assert.equal(isDraftBranchName(`${name}-1`, sha), false);
    assert.equal(isDraftBranchName(`${name}-100`, sha), false);
    assert.equal(isDraftBranchName('main', sha), false);
    assert.equal(isDraftBranchName('draft/../x', sha), false);
    assert.equal(isDraftBranchName('draft/20261223-0905-0000000', sha), false);
  });

  it('proposes suffix -2 on collision and throws BRANCH_NAME_UNAVAILABLE on D/F conflict', () => {
    const repo = makeTempRepo();
    try {
      const sha = git(repo, ['rev-parse', 'HEAD']);
      const now = new Date(2026, 11, 23, 12, 0, 0);
      const base = formatDraftBranch(sha, now);
      assert.equal(isBranchNameFree(repo, base), true);
      assert.equal(proposeDraftBranch(repo, sha, { now }), base);

      // Occupy base
      git(repo, ['branch', base, sha]);
      assert.equal(isBranchNameFree(repo, base), false);
      assert.equal(proposeDraftBranch(repo, sha, { now }), `${base}-2`);

      // D/F conflict: branch named "draft"
      const repo2 = makeTempRepo();
      try {
        const sha2 = git(repo2, ['rev-parse', 'HEAD']);
        git(repo2, ['branch', 'draft', sha2]);
        assert.throws(
          () => proposeDraftBranch(repo2, sha2, { now }),
          (err: unknown) => err instanceof VideoFlowError && err.code === 'BRANCH_NAME_UNAVAILABLE',
        );
      } finally {
        fs.rmSync(repo2, { recursive: true, force: true });
      }
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });
});

describe('detached HEAD Save (P2, P3, P6)', () => {
  it('commits on a new draft branch, attaches HEAD, leaves main untouched, and replays idempotently', async () => {
    const repo = makeTempRepo();
    try {
      const mainSha = git(repo, ['rev-parse', 'main']);
      const a = await addLfsCommit(repo, 'clip.bin', 'clip-data', 'add clip');
      git(repo, ['rm', 'clip.bin']);
      git(repo, ['commit', '-m', 'rm clip']);
      const oldHead = git(repo, ['rev-parse', 'HEAD']);
      const ws = computeWorkspaceId(repo);
      const item = { sourceSha: a.sha, sourcePath: 'clip.bin', oid: a.oid };

      git(repo, ['checkout', '--detach', oldHead]);
      const now = new Date(2026, 11, 23, 14, 30, 0);
      const plan = await buildSavePlan(repo, { workspaceId: ws, items: [item] }, { now });
      assert.equal(plan.detached, true);
      assert.equal(plan.headRef, 'HEAD');
      assert.ok(plan.newBranch?.startsWith('draft/20261223-1430-'));

      const reqId = randomUUID();
      const res = await saveCartPlan(repo, {
        requestId: reqId,
        message: 'save from detached',
        plan,
        planHash: plan.planHash,
        now,
      });
      assert.equal(res.status, 'saved');
      assert.equal(res.createdBranch, plan.newBranch);
      assert.equal(res.detachedFrom, oldHead);
      assert.equal(res.warning, undefined);
      assert.equal(git(repo, ['branch', '--show-current']), plan.newBranch);
      assert.equal(git(repo, ['rev-parse', 'HEAD']), res.sha);
      assert.equal(git(repo, ['log', '-1', '--format=%P']), oldHead);
      assert.notEqual(git(repo, ['rev-parse', 'main']), res.sha);
      assert.ok(mainSha);

      // Replay returns same createdBranch and creates no second branch
      const replay = await saveCartPlan(repo, {
        requestId: reqId,
        message: 'save from detached',
        plan,
        planHash: plan.planHash,
        now,
      });
      assert.equal(replay.replayed, true);
      assert.equal(replay.createdBranch, plan.newBranch);
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  it('returns PLAN_CHANGED with -2 when branch is created between plan and commit, and rejects tampered newBranch', async () => {
    const repo = makeTempRepo();
    try {
      const a = await addLfsCommit(repo, 'clip.bin', 'clip-data', 'add clip');
      git(repo, ['rm', 'clip.bin']);
      git(repo, ['commit', '-m', 'rm clip']);
      git(repo, ['checkout', '--detach', 'HEAD']);
      const ws = computeWorkspaceId(repo);
      const item = { sourceSha: a.sha, sourcePath: 'clip.bin', oid: a.oid };
      const now = new Date(2026, 11, 23, 15, 0, 0);

      const plan = await buildSavePlan(repo, { workspaceId: ws, items: [item] }, { now });
      // Tampered newBranch
      await assert.rejects(
        () =>
          saveCartPlan(repo, {
            requestId: randomUUID(),
            message: 'tamper',
            plan: { ...plan, newBranch: 'main' },
            planHash: plan.planHash,
            now,
          }),
        (err: unknown) => err instanceof PlanChangedError,
      );

      // Create the planned branch externally
      git(repo, ['branch', plan.newBranch!, 'HEAD']);
      let freshBranch: string | undefined;
      await assert.rejects(
        () =>
          saveCartPlan(repo, {
            requestId: randomUUID(),
            message: 'stale branch',
            plan,
            planHash: plan.planHash,
            now,
          }),
        (err: unknown) => {
          if (err instanceof PlanChangedError) {
            freshBranch = err.freshPlan.newBranch;
            return true;
          }
          return false;
        },
      );
      assert.equal(freshBranch, `${plan.newBranch}-2`);
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  it('throws BRANCH_EXISTS if branch appears in beforeUpdateRef, and warns HEAD_ATTACH_FAILED if HEAD moves in beforeAttachHead', async () => {
    const repo = makeTempRepo();
    try {
      const a = await addLfsCommit(repo, 'clip.bin', 'clip-data', 'add clip');
      git(repo, ['rm', 'clip.bin']);
      git(repo, ['commit', '-m', 'rm clip']);
      const oldHead = git(repo, ['rev-parse', 'HEAD']);
      git(repo, ['checkout', '--detach', oldHead]);
      const ws = computeWorkspaceId(repo);
      const item = { sourceSha: a.sha, sourcePath: 'clip.bin', oid: a.oid };
      const now = new Date(2026, 11, 23, 16, 0, 0);

      // (c) BRANCH_EXISTS
      const plan1 = await buildSavePlan(repo, { workspaceId: ws, items: [item] }, { now });
      await assert.rejects(
        () =>
          saveCartPlan(repo, {
            requestId: randomUUID(),
            message: 'race',
            plan: plan1,
            planHash: plan1.planHash,
            now,
            beforeUpdateRef: () => {
              git(repo, ['branch', plan1.newBranch!, oldHead]);
            },
          }),
        (err: unknown) => err instanceof SaveFailedError && err.code === 'BRANCH_EXISTS',
      );
      assert.equal(git(repo, ['branch', '--show-current']), '');
      assert.equal(git(repo, ['rev-parse', `refs/heads/${plan1.newBranch}`]), oldHead);

      // (d) HEAD_ATTACH_FAILED
      const plan2 = await buildSavePlan(repo, { workspaceId: ws, items: [item] }, { now });
      const res2 = await saveCartPlan(repo, {
        requestId: randomUUID(),
        message: 'attach fail',
        plan: plan2,
        planHash: plan2.planHash,
        now,
        beforeAttachHead: () => {
          git(repo, ['checkout', '-q', 'main']);
        },
      });
      assert.equal(res2.status, 'saved');
      assert.equal(res2.warning, 'HEAD_ATTACH_FAILED');
      assert.equal(res2.createdBranch, plan2.newBranch);
      assert.equal(git(repo, ['rev-parse', `refs/heads/${plan2.newBranch}`]), res2.sha);
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  it('P6: saveSnapshot (vf save --paths) on detached HEAD creates draft branch and attaches HEAD', async () => {
    const repo = makeTempRepo();
    try {
      git(repo, ['checkout', '--detach', 'HEAD']);
      const oldHead = git(repo, ['rev-parse', 'HEAD']);
      fs.writeFileSync(path.join(repo, 'note.txt'), 'hello detached\n');
      const res = await saveSnapshot(repo, { message: 'legacy save', paths: ['note.txt'] });
      assert.equal(res.status, 'saved');
      assert.ok(res.createdBranch?.startsWith('draft/'));
      assert.equal(res.detachedFrom, oldHead);
      assert.equal(git(repo, ['branch', '--show-current']), res.createdBranch);
      assert.equal(git(repo, ['log', '-1', '--format=%P']), oldHead);
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });
});
