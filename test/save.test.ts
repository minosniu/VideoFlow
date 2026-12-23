import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { BlockedError, LockedError, VideoFlowError } from '../src/errors.js';
import { lfsObjectPath } from '../src/git/lfs.js';
import { lockFilePath } from '../src/git/lock.js';
import { saveSnapshot } from '../src/save.js';

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function makeTempRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-p2-'));
  git(dir, ['init', '-b', 'main']);
  git(dir, ['config', 'user.email', 'test@example.com']);
  git(dir, ['config', 'user.name', 'Test']);
  git(dir, ['lfs', 'install', '--local']);
  fs.writeFileSync(path.join(dir, '.gitattributes'), '*.bin filter=lfs diff=lfs merge=lfs -text\n');
  fs.writeFileSync(path.join(dir, 'base.txt'), 'base');
  git(dir, ['add', '.gitattributes', 'base.txt']);
  git(dir, ['commit', '-m', 'init']);
  return dir;
}

describe('P2: save and checks', () => {
  it('saves only requested paths, preserves unrelated staged changes, and detects NO_CHANGE', async () => {
    const repo = makeTempRepo();
    try {
      fs.writeFileSync(path.join(repo, 'keep.txt'), 'v1');
      fs.writeFileSync(path.join(repo, 'other.txt'), 'other');
      git(repo, ['add', 'other.txt']);

      const res1 = await saveSnapshot(repo, { message: 'add keep', paths: ['keep.txt'] });
      assert.equal(res1.status, 'saved');
      assert.ok(res1.sha);

      const staged = git(repo, ['diff', '--cached', '--name-only']);
      assert.equal(staged, 'other.txt');

      const res2 = await saveSnapshot(repo, { message: 'repeat', paths: ['keep.txt'] });
      assert.equal(res2.status, 'no_change');
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  it('blocks STAGED_CONFLICT when path is both staged and modified in worktree', async () => {
    const repo = makeTempRepo();
    try {
      fs.writeFileSync(path.join(repo, 'base.txt'), 'staged-A');
      git(repo, ['add', 'base.txt']);
      fs.writeFileSync(path.join(repo, 'base.txt'), 'worktree-B');

      await assert.rejects(
        () => saveSnapshot(repo, { message: 'conflict', paths: ['base.txt'] }),
        (err: unknown) => err instanceof BlockedError && err.reasonCode === 'STAGED_CONFLICT',
      );
      assert.equal(git(repo, ['show', ':base.txt']), 'staged-A');
      assert.equal(fs.readFileSync(path.join(repo, 'base.txt'), 'utf8'), 'worktree-B');
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  it('blocks secret files, lock conflict, corrupt LFS object, and unsettled receipts', async () => {
    const repo = makeTempRepo();
    try {
      await assert.rejects(
        () => saveSnapshot(repo, { message: 'secret', paths: ['.env'] }),
        (err: unknown) => err instanceof BlockedError && err.reasonCode === 'SECRET_PATH',
      );

      // Lock held by current live PID
      const lock = lockFilePath(repo);
      fs.writeFileSync(lock, `${process.pid}\n`);
      await assert.rejects(
        () => saveSnapshot(repo, { message: 'locked', paths: ['base.txt'] }),
        (err: unknown) => err instanceof LockedError,
      );
      fs.unlinkSync(lock);

      // Unsettled receipt
      const recDir = path.join(repo, 'videoflow', 'receipts');
      fs.mkdirSync(recDir, { recursive: true });
      fs.writeFileSync(
        path.join(recDir, 'r1.json'),
        JSON.stringify({ status: 'started', opId: 'op1', runId: 'run1' }),
      );
      await assert.rejects(
        () => saveSnapshot(repo, { message: 'unsettled', paths: ['base.txt'] }),
        (err: unknown) => err instanceof BlockedError && err.reasonCode === 'RECEIPT_UNSETTLED',
      );
      fs.rmSync(path.join(repo, 'videoflow'), { recursive: true, force: true });

      // Corrupt LFS object
      fs.writeFileSync(path.join(repo, 'a.bin'), Buffer.from('good-bytes'));
      git(repo, ['add', 'a.bin']);
      const oid = git(repo, ['cat-file', '-p', ':a.bin']).match(/oid sha256:([0-9a-f]{64})/)![1]!;
      git(repo, ['reset', '-q', 'HEAD', '--', 'a.bin']);
      fs.writeFileSync(lfsObjectPath(repo, oid), Buffer.from('corrupt-bytes'));
      await assert.rejects(
        () => saveSnapshot(repo, { message: 'corrupt', paths: ['a.bin'] }),
        (err: unknown) =>
          (err instanceof BlockedError && err.reasonCode === 'LFS_INTEGRITY_FAILED') ||
          (err instanceof Error && /clean filter 'lfs' failed|Files don't match/i.test(err.message)),
      );
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  it('validates budget flags and blocks over-budget with reservations', async () => {
    const repo = makeTempRepo();
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-home-'));
    try {
      await assert.rejects(
        () => saveSnapshot(repo, { message: 'm', paths: ['base.txt'], projectId: 'proj1' }),
        (err: unknown) => err instanceof VideoFlowError && err.code === 'VALIDATION',
      );

      const pDir = path.join(home, 'projects', 'proj1');
      fs.mkdirSync(pDir, { recursive: true });
      fs.writeFileSync(
        path.join(pDir, 'ledger.json'),
        JSON.stringify([{ runId: 'r1', opId: 'o1', amountMillionths: 60 }]),
      );
      fs.writeFileSync(
        path.join(pDir, 'reservations.json'),
        JSON.stringify([{ runId: 'r2', opId: 'o2', amountMillionths: 50 }]),
      );

      await assert.rejects(
        () =>
          saveSnapshot(repo, {
            message: 'over',
            paths: ['base.txt'],
            projectId: 'proj1',
            budgetCapMillionths: 100,
            homeDir: home,
          }),
        (err: unknown) => err instanceof BlockedError && err.reasonCode === 'BUDGET_EXCEEDED',
      );
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });
});
