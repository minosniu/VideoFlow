import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { BlockedError } from '../src/errors.js';
import { saveSnapshot } from '../src/save.js';

function initRepo(dir: string): void {
  fs.mkdirSync(dir, { recursive: true });
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'VF Tester'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'tester@example.invalid'], { cwd: dir });
  execFileSync('git', ['lfs', 'install', '--local'], { cwd: dir });
}

function makeTempRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-save-lfs-'));
  initRepo(dir);
  return dir;
}

test('2 MB raw blob under filter=lfs blocks with LFS_INTEGRITY_FAILED', async () => {
  const repo = makeTempRepo();
  try {
    fs.writeFileSync(path.join(repo, '.gitattributes'), '*.blend filter=lfs diff=lfs merge=lfs -text\n');
    execFileSync('git', ['add', '.gitattributes'], { cwd: repo });
    execFileSync('git', ['commit', '-qm', 'init'], { cwd: repo });

    fs.mkdirSync(path.join(repo, 'scenes'), { recursive: true });
    // Bypass clean filter by disabling it locally so git add -A commits raw 2 MB bytes
    fs.writeFileSync(path.join(repo, 'scenes', 'big.blend'), Buffer.alloc(2 * 1024 * 1024, 0x42));
    execFileSync('git', ['config', '--local', '--unset-all', 'filter.lfs.process'], { cwd: repo });
    execFileSync('git', ['config', '--local', 'filter.lfs.clean', 'cat'], { cwd: repo });
    execFileSync('git', ['config', '--local', 'filter.lfs.required', 'false'], { cwd: repo });

    await assert.rejects(
      () =>
        saveSnapshot(repo, {
          message: 'raw big',
          paths: ['scenes'],
          env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
        }),
      (err: unknown) =>
        err instanceof BlockedError &&
        err.reasonCode === 'LFS_INTEGRITY_FAILED' &&
        err.items.includes('scenes/big.blend:invalid-pointer'),
    );
    const count = execFileSync('git', ['rev-list', '--count', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim();
    assert.equal(count, '1');
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('save warns on uncovered candidates and --strict-lfs blocks without changing HEAD or index', async () => {
  const repo = makeTempRepo();
  try {
    fs.writeFileSync(path.join(repo, '.gitattributes'), '*.mp4 filter=lfs diff=lfs merge=lfs -text\n');
    execFileSync('git', ['add', '.gitattributes'], { cwd: repo });
    execFileSync('git', ['commit', '-qm', 'init'], { cwd: repo });

    fs.mkdirSync(path.join(repo, 'scenes'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'scenes', 'rig.blend'), Buffer.alloc(300000, 0x01));
    fs.writeFileSync(path.join(repo, 'scenes', 'cache.dat2'), Buffer.alloc(5000, 0x02));

    await assert.rejects(
      () =>
        saveSnapshot(repo, {
          message: 'strict try',
          paths: ['scenes'],
          strictLfs: true,
          lfsExtensions: ['dat2'],
        }),
      (err: unknown) =>
        err instanceof BlockedError &&
        err.reasonCode === 'UNTRACKED_LFS_BINARY' &&
        err.items.length === 2 &&
        err.items[0] === 'scenes/cache.dat2' &&
        err.items[1] === 'scenes/rig.blend',
    );
    assert.equal(execFileSync('git', ['rev-list', '--count', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim(), '1');
    assert.equal(execFileSync('git', ['diff', '--cached', '--name-only'], { cwd: repo, encoding: 'utf8' }).trim(), '');

    const saved = await saveSnapshot(repo, {
      message: 'warn try',
      paths: ['scenes'],
      lfsExtensions: ['dat2'],
    });
    assert.equal(saved.status, 'saved');
    assert.equal(saved.warnings?.length, 2);
    assert.equal(saved.warnings?.[0]?.path, 'scenes/cache.dat2');
    assert.equal(saved.warnings?.[0]?.reason, 'extension');
    assert.equal(saved.warnings?.[1]?.path, 'scenes/rig.blend');
    assert.equal(saved.warnings?.[1]?.reason, 'extension');
    assert.match(saved.warnings?.[0]?.hint ?? '', /vf init --repo .* --dry-run/);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('save classifies the proposed tree blob even if worktree changes during beforeClassify', async () => {
  const repo = makeTempRepo();
  try {
    fs.writeFileSync(path.join(repo, '.gitattributes'), '*.mp4 filter=lfs diff=lfs merge=lfs -text\n');
    execFileSync('git', ['add', '.gitattributes'], { cwd: repo });
    execFileSync('git', ['commit', '-qm', 'init'], { cwd: repo });

    fs.writeFileSync(path.join(repo, 'blobdata'), Buffer.from([0x00, 0x01, 0x02]));
    const res = await saveSnapshot(repo, {
      message: 'blob test',
      paths: ['blobdata'],
      beforeClassify: () => {
        fs.writeFileSync(path.join(repo, 'blobdata'), 'plain text now\n');
      },
    });
    assert.equal(res.status, 'saved');
    assert.equal(res.warnings?.length, 1);
    assert.equal(res.warnings?.[0]?.path, 'blobdata');
    assert.equal(res.warnings?.[0]?.reason, 'binary');
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});
