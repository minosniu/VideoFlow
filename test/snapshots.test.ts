import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { GitError } from '../src/errors.js';
import { lfsObjectPath } from '../src/git/lfs.js';
import { lockFilePath, withWriteLock } from '../src/git/lock.js';
import { listSnapshots, readBlobsBatch, readSnapshotAssets, readSnapshotPointers, resolveCommit } from '../src/git/snapshots.js';

function git(cwd: string, args: string[], env?: NodeJS.ProcessEnv): string {
  return execFileSync('git', args, {
    cwd,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', ...env },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function makeTempRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-p1-'));
  git(dir, ['init', '-b', 'main']);
  git(dir, ['config', 'user.email', 'test@example.com']);
  git(dir, ['config', 'user.name', 'Test']);
  git(dir, ['lfs', 'install', '--local']);
  return dir;
}

describe('P1: git/lfs core and snapshots', () => {
  it('lists LFS files by filter=lfs attribute (no extension) and ignores non-LFS .mp4', () => {
    const repo = makeTempRepo();
    try {
      fs.writeFileSync(path.join(repo, '.gitattributes'), 'media/blob filter=lfs diff=lfs merge=lfs -text\n');
      fs.mkdirSync(path.join(repo, 'media'), { recursive: true });
      fs.writeFileSync(path.join(repo, 'media', 'blob'), Buffer.from('lfs-binary-content'));
      fs.writeFileSync(path.join(repo, 'media', 'plain.mp4'), Buffer.from('not-tracked-by-lfs'));
      git(repo, ['add', '.']);
      git(repo, ['commit', '-m', 's1']);

      // S2 inherits media/blob and adds a broken pointer
      fs.writeFileSync(path.join(repo, '.gitattributes'), 'media/blob filter=lfs diff=lfs merge=lfs -text\nmedia/broken filter=lfs diff=lfs merge=lfs -text\n');
      fs.writeFileSync(path.join(repo, 'media', 'broken'), 'not a valid pointer');
      git(repo, ['add', '.gitattributes']);
      const blobSha = git(repo, ['hash-object', '-w', '--no-filters', path.join(repo, 'media', 'broken')]);
      git(repo, ['update-index', '--add', '--cacheinfo', `100644,${blobSha},media/broken`]);
      git(repo, ['commit', '-m', 's2']);

      const s2 = resolveCommit(repo, 'HEAD');
      const res = readSnapshotAssets(repo, s2);

      assert.equal(res.allAssets.length, 1);
      assert.equal(res.allAssets[0]?.path, 'media/blob');
      assert.equal(res.allAssets[0]?.localAvailable, true);
      assert.equal(res.invalid.length, 1);
      assert.equal(res.invalid[0]?.path, 'media/broken');
      assert.equal(res.invalid[0]?.reason, 'INVALID_POINTER');
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  it('listSnapshots does 0 ls-tree calls and readSnapshotAssets does exactly 1', () => {
    const repo = makeTempRepo();
    const traceFile = path.join(os.tmpdir(), `vf-trace-${Date.now()}.log`);
    try {
      fs.writeFileSync(path.join(repo, '.gitattributes'), '*.bin filter=lfs diff=lfs merge=lfs -text\n');
      fs.writeFileSync(path.join(repo, 'a.bin'), Buffer.from('hello'));
      git(repo, ['add', '.']);
      git(repo, ['commit', '-m', 's1']);
      const s1 = resolveCommit(repo, 'HEAD');

      fs.writeFileSync(traceFile, '');
      const env = { ...process.env, GIT_TRACE: traceFile };
      const graph = listSnapshots(repo, env);
      assert.equal(graph.snapshots.length, 1);
      const afterList = fs.readFileSync(traceFile, 'utf8');
      assert.equal((afterList.match(/git ls-tree/g) ?? []).length, 0);

      fs.writeFileSync(traceFile, '');
      readSnapshotAssets(repo, s1, env);
      const afterRead = fs.readFileSync(traceFile, 'utf8');
      assert.equal((afterRead.match(/git ls-tree/g) ?? []).length, 1);
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
      fs.rmSync(traceFile, { force: true });
    }
  });

  it('linked worktree locates LFS objects via common dir and lock via git-dir', async () => {
    const repo = makeTempRepo();
    const wt = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-p1-wt-'));
    fs.rmSync(wt, { recursive: true, force: true });
    try {
      fs.writeFileSync(path.join(repo, '.gitattributes'), '*.bin filter=lfs diff=lfs merge=lfs -text\n');
      fs.writeFileSync(path.join(repo, 'clip.bin'), Buffer.from('linked-worktree-data'));
      git(repo, ['add', '.']);
      git(repo, ['commit', '-m', 'init']);
      git(repo, ['worktree', 'add', '-b', 'wt-branch', wt]);

      const s1 = resolveCommit(wt, 'HEAD');
      const res = readSnapshotAssets(wt, s1);
      assert.equal(res.allAssets.length, 1);
      assert.equal(res.allAssets[0]?.localAvailable, true);

      const oid = res.allAssets[0]!.oid;
      assert.equal(fs.realpathSync(lfsObjectPath(wt, oid)), fs.realpathSync(lfsObjectPath(repo, oid)));

      const wtLock = lockFilePath(wt);
      const mainLock = lockFilePath(repo);
      assert.notEqual(wtLock, mainLock);
      await withWriteLock(wt, () => {
        assert.equal(fs.existsSync(wtLock), true);
      });
      assert.equal(fs.existsSync(wtLock), false);
    } finally {
      fs.rmSync(wt, { recursive: true, force: true });
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  it('v0.5.19: listSnapshots handles zero-commit repo, orphan branch, non-git dir, and corrupt HEAD', () => {
    // 1. Zero-commit repo -> empty snapshots and edges
    const emptyRepo = makeTempRepo();
    try {
      const res = listSnapshots(emptyRepo);
      assert.deepEqual(res, { snapshots: [], edges: [] });
    } finally {
      fs.rmSync(emptyRepo, { recursive: true, force: true });
    }

    // 2. Repo with commit on main, then checkout --orphan tmp -> still returns main snapshot
    const orphanRepo = makeTempRepo();
    try {
      fs.writeFileSync(path.join(orphanRepo, 'a.txt'), 'hello');
      git(orphanRepo, ['add', 'a.txt']);
      git(orphanRepo, ['commit', '-m', 'main-commit']);
      git(orphanRepo, ['checkout', '--orphan', 'tmp']);
      const res = listSnapshots(orphanRepo);
      assert.equal(res.snapshots.length, 1);
      assert.equal(res.snapshots[0]?.subject, 'main-commit');
    } finally {
      fs.rmSync(orphanRepo, { recursive: true, force: true });
    }

    // 3. Non-git temp dir -> throws GitError (with GIT_CEILING_DIRECTORIES set)
    const nonGitDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-nongit-'));
    try {
      const env = { ...process.env, GIT_CEILING_DIRECTORIES: path.dirname(nonGitDir) };
      assert.throws(() => listSnapshots(nonGitDir, env), (err: unknown) => err instanceof GitError);
    } finally {
      fs.rmSync(nonGitDir, { recursive: true, force: true });
    }

    // 4. Corrupt .git/HEAD -> throws GitError
    const corruptRepo = makeTempRepo();
    try {
      fs.writeFileSync(path.join(corruptRepo, '.git', 'HEAD'), 'garbage\n');
      assert.throws(() => listSnapshots(corruptRepo), (err: unknown) => err instanceof GitError);
    } finally {
      fs.rmSync(corruptRepo, { recursive: true, force: true });
    }
  });

  it('S1: readBlobsBatch handles mixed missing/binary/text batch without misaligning', () => {
    const repo = makeTempRepo();
    try {
      const binFile = path.join(repo, 'bin.dat');
      const txtFile = path.join(repo, 'hello.txt');
      fs.writeFileSync(binFile, Buffer.from([0xff, 0xfe, 0x00, 0x80, 0xc3, 0x28, 0x0a]));
      fs.writeFileSync(txtFile, 'alpha\nbeta\n');
      const binSha = git(repo, ['hash-object', '-w', '--no-filters', binFile]);
      const txtSha = git(repo, ['hash-object', '-w', '--no-filters', txtFile]);
      const missingSha = '0'.repeat(40);

      const batch = readBlobsBatch(repo, [binSha, missingSha, txtSha]);
      assert.equal(batch.has(missingSha), false);
      assert.equal(batch.has(binSha), true);
      assert.equal(batch.get(txtSha), 'alpha\nbeta\n');
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  it('S1: readSnapshotAssets handles non-UTF-8 LFS blob, >1MB LFS blob, and spawns 1 ls-tree + 1 rev-parse --git-common-dir', () => {
    const repo = makeTempRepo();
    const traceFile = path.join(os.tmpdir(), `vf-s1-trace-${Date.now()}.log`);
    try {
      fs.writeFileSync(
        path.join(repo, '.gitattributes'),
        '*.bin filter=lfs diff=lfs merge=lfs -text\n',
      );
      fs.writeFileSync(path.join(repo, 'a.bin'), Buffer.from('asset-a'));
      fs.writeFileSync(path.join(repo, 'b.bin'), Buffer.from('asset-b'));
      fs.writeFileSync(path.join(repo, 'c.bin'), Buffer.from('asset-c'));
      git(repo, ['add', '.']);

      // Add a non-UTF-8 blob (<= 1024 B) directly to the index under filter=lfs
      const rawBinPath = path.join(repo, 'badutf8.bin');
      fs.writeFileSync(rawBinPath, Buffer.from([0xff, 0xfe, 0x00, 0x81, 0x90, 0x0a]));
      const rawBinSha = git(repo, ['hash-object', '-w', '--no-filters', rawBinPath]);
      git(repo, ['update-index', '--add', '--cacheinfo', `100644,${rawBinSha},badutf8.bin`]);

      // Add a >1 MB blob directly to the index under filter=lfs
      const bigPath = path.join(repo, 'big.bin');
      fs.writeFileSync(bigPath, Buffer.alloc(1024 * 1024 + 16, 0x41));
      const bigSha = git(repo, ['hash-object', '-w', '--no-filters', bigPath]);
      git(repo, ['update-index', '--add', '--cacheinfo', `100644,${bigSha},big.bin`]);

      git(repo, ['commit', '-m', 's1-batch']);
      const sha = resolveCommit(repo, 'HEAD');

      fs.writeFileSync(traceFile, '');
      const env = { ...process.env, GIT_TRACE: traceFile };
      const res = readSnapshotAssets(repo, sha, env);
      const trace = fs.readFileSync(traceFile, 'utf8');

      assert.deepEqual(
        res.allAssets.map((a) => a.path).sort(),
        ['a.bin', 'b.bin', 'c.bin'],
      );
      const invalidMap = new Map(res.invalid.map((i) => [i.path, i.reason]));
      assert.equal(invalidMap.get('badutf8.bin'), 'INVALID_POINTER');
      assert.equal(invalidMap.get('big.bin'), 'INVALID_POINTER');
      assert.equal((trace.match(/git ls-tree/g) ?? []).length, 1);
      assert.equal((trace.match(/git rev-parse --git-common-dir/g) ?? []).length, 1);
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
      fs.rmSync(traceFile, { force: true });
    }
  });

  it('v0.5.23: readSnapshotPointers filters invalid pointers and runs exactly 1 ls-tree', () => {
    const repo = makeTempRepo();
    const traceFile = path.join(os.tmpdir(), `vf-ptrs-trace-${Date.now()}.log`);
    try {
      fs.writeFileSync(path.join(repo, '.gitattributes'), '*.bin filter=lfs diff=lfs merge=lfs -text\n');
      fs.writeFileSync(path.join(repo, 'ok.bin'), Buffer.from('pointer-ok'));
      git(repo, ['add', '.']);
      const badPath = path.join(repo, 'bad.bin');
      fs.writeFileSync(badPath, 'not a valid lfs pointer\n');
      const badSha = git(repo, ['hash-object', '-w', '--no-filters', badPath]);
      git(repo, ['update-index', '--add', '--cacheinfo', `100644,${badSha},bad.bin`]);
      git(repo, ['commit', '-m', 'ptrs']);
      const sha = resolveCommit(repo, 'HEAD');

      fs.writeFileSync(traceFile, '');
      const env = { ...process.env, GIT_TRACE: traceFile };
      const ptrs = readSnapshotPointers(repo, sha, env);
      const trace = fs.readFileSync(traceFile, 'utf8');

      assert.equal(ptrs.has('ok.bin'), true);
      assert.equal(ptrs.has('bad.bin'), false);
      assert.equal((trace.match(/git ls-tree/g) ?? []).length, 1);
      assert.equal((trace.match(/git rev-parse --git-common-dir/g) ?? []).length, 0);
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
      fs.rmSync(traceFile, { force: true });
    }
  });
});
