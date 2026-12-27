import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { readSnapshotAssets, readSnapshotPointers, resolveCommit } from '../src/git/snapshots.js';

function git(cwd: string, args: string[], env?: NodeJS.ProcessEnv): string {
  return execFileSync('git', args, {
    cwd,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', ...env },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function makeTempRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-r3-'));
  git(dir, ['init', '-b', 'main']);
  git(dir, ['config', 'user.email', 'test@example.com']);
  git(dir, ['config', 'user.name', 'Test']);
  git(dir, ['lfs', 'install', '--local']);
  return dir;
}

function addRawBlobToIndex(repo: string, relPath: string, content: Buffer | string): string {
  const abs = path.join(repo, relPath);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content);
  const sha = git(repo, ['hash-object', '-w', '--no-filters', abs]);
  git(repo, ['update-index', '--add', '--cacheinfo', `100644,${sha},${relPath}`]);
  return sha;
}

describe('v0.5.26 R3: unified snapshot scan', () => {
  it('handles 0/1/1024/1025 bytes, bad pointer, missing blob, space in path, and .videoflow/ consistently across both entry points', () => {
    const repo = makeTempRepo();
    const traceFile = path.join(os.tmpdir(), `vf-r3-trace-${Date.now()}.log`);
    try {
      fs.writeFileSync(
        path.join(repo, '.gitattributes'),
        '*.bin filter=lfs diff=lfs merge=lfs -text\n.videoflow/** filter=lfs diff=lfs merge=lfs -text\n',
      );
      git(repo, ['add', '.gitattributes']);

      // Valid LFS asset with space in path
      const validRel = 'media/my clip.bin';
      fs.mkdirSync(path.join(repo, 'media'), { recursive: true });
      fs.writeFileSync(path.join(repo, validRel), Buffer.from('space-clip-data'));
      git(repo, ['add', validRel]);

      // Ignored .videoflow/ asset
      fs.mkdirSync(path.join(repo, '.videoflow'), { recursive: true });
      fs.writeFileSync(path.join(repo, '.videoflow', 'internal.bin'), Buffer.from('internal-data'));
      git(repo, ['add', '.videoflow/internal.bin']);

      // Boundary sizes: 0, 1, 1024 (invalid), 1025 (invalid even if pointer-like)
      addRawBlobToIndex(repo, 'b0.bin', Buffer.alloc(0));
      addRawBlobToIndex(repo, 'b1.bin', Buffer.from('x'));
      addRawBlobToIndex(repo, 'b1024.bin', Buffer.alloc(1024, 0x61));
      addRawBlobToIndex(repo, 'b1025.bin', Buffer.alloc(1025, 0x62));

      // Bad pointer (<= 1024 bytes)
      addRawBlobToIndex(repo, 'bad-pointer.bin', 'version https://git-lfs.github.com/spec/v1\nnot-a-pointer\n');

      // Missing blob object in git object store
      const missingBlobSha = addRawBlobToIndex(repo, 'missing-blob.bin', 'temporary-content');

      git(repo, ['commit', '-m', 'r3-boundaries']);
      const sha = resolveCommit(repo, 'HEAD');

      // Delete the blob object for missing-blob.bin from .git/objects
      const objPath = path.join(repo, '.git', 'objects', missingBlobSha.slice(0, 2), missingBlobSha.slice(2));
      fs.chmodSync(objPath, 0o644);
      fs.rmSync(objPath);

      const env = { ...process.env, GIT_TRACE: traceFile };

      fs.writeFileSync(traceFile, '');
      const pointers = readSnapshotPointers(repo, sha, env);
      const ptrTrace = fs.readFileSync(traceFile, 'utf8');

      fs.writeFileSync(traceFile, '');
      const assets = readSnapshotAssets(repo, sha, env);
      const assetTrace = fs.readFileSync(traceFile, 'utf8');

      // Both entry points agree on valid pointers
      const assetPointerEntries = assets.allAssets.map((a) => [a.path, { oid: a.oid, size: a.size }] as const);
      assert.deepEqual([...pointers.entries()], assetPointerEntries);

      // Valid asset with space in path is included; .videoflow/ is excluded
      assert.equal(pointers.has(validRel), true);
      assert.equal(pointers.has('.videoflow/internal.bin'), false);

      // Invalid entries in readSnapshotAssets match expected reasons
      const invalidMap = new Map(assets.invalid.map((i) => [i.path, i.reason]));
      assert.equal(invalidMap.get('b0.bin'), 'INVALID_POINTER');
      assert.equal(invalidMap.get('b1.bin'), 'INVALID_POINTER');
      assert.equal(invalidMap.get('b1024.bin'), 'INVALID_POINTER');
      assert.equal(invalidMap.get('b1025.bin'), 'INVALID_POINTER');
      assert.equal(invalidMap.get('bad-pointer.bin'), 'INVALID_POINTER');
      assert.equal(invalidMap.get('missing-blob.bin'), 'BLOB_MISSING');
      assert.equal(invalidMap.has('.videoflow/internal.bin'), false);

      // Git call counts are bounded and do not increase
      assert.equal((ptrTrace.match(/git ls-tree/g) ?? []).length, 1);
      assert.equal((ptrTrace.match(/git rev-parse --git-common-dir/g) ?? []).length, 0);
      assert.equal((assetTrace.match(/git ls-tree/g) ?? []).length, 1);
      assert.equal((assetTrace.match(/git rev-parse --git-common-dir/g) ?? []).length, 1);
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
      fs.rmSync(traceFile, { force: true });
    }
  });
});
