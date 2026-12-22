import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { describe, it } from 'node:test';
import { saveSnapshot } from '../src/archive/save.js';
import { BlockedError } from '../src/errors.js';
import { LFS_POINTER_HEADER } from '../src/git/lfs.js';

function initTempGitRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-v057-save-'));
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: dir });
  fs.writeFileSync(path.join(dir, 'README.md'), 'init\n', 'utf8');
  execFileSync('git', ['add', 'README.md'], { cwd: dir });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir });
  return dir;
}

describe('v0.5.7 P3: saveSnapshot', () => {
  it('saves only selected paths on main and preserves unrelated staged files', () => {
    const repoDir = initTempGitRepo();
    try {
      fs.writeFileSync(path.join(repoDir, 'unrelated.txt'), 'keep staged\n', 'utf8');
      execFileSync('git', ['add', 'unrelated.txt'], { cwd: repoDir });

      fs.writeFileSync(path.join(repoDir, 'selected.txt'), 'save me\n', 'utf8');

      const res = saveSnapshot({
        repoDir,
        paths: ['selected.txt'],
        message: 'save selected',
        evidence: [{ path: 'videoflow/picks/op-1.json', content: '{"ok":true}\n' }],
      });
      assert.equal(res.status, 'saved');
      assert.equal(res.branchRef, 'refs/heads/main');

      const committed = execFileSync(
        'git',
        ['show', '--name-only', '--pretty=format:', res.sha],
        { cwd: repoDir, encoding: 'utf8' },
      )
        .trim()
        .split('\n');
      assert.ok(committed.includes('selected.txt'));
      assert.ok(committed.includes('videoflow/picks/op-1.json'));
      assert.ok(!committed.includes('unrelated.txt'));

      const stillStaged = execFileSync('git', ['diff', '--cached', '--name-only'], {
        cwd: repoDir,
        encoding: 'utf8',
      }).trim();
      assert.equal(stillStaged, 'unrelated.txt');

      // Repeating save with no changes returns NO_CHANGE and does not create a commit
      const repeat = saveSnapshot({
        repoDir,
        paths: ['selected.txt'],
        message: 'repeat',
      });
      assert.equal(repeat.status, 'NO_CHANGE');
      assert.equal(repeat.sha, res.sha);
    } finally {
      fs.rmSync(repoDir, { recursive: true, force: true });
    }
  });

  it('blocks when an LFS pointer references a missing local object', () => {
    const repoDir = initTempGitRepo();
    try {
      const assetsDir = path.join(repoDir, 'assets');
      fs.mkdirSync(assetsDir, { recursive: true });
      const oid = '1'.repeat(64);
      fs.writeFileSync(
        path.join(assetsDir, 'clip.mp4'),
        `${LFS_POINTER_HEADER}\noid sha256:${oid}\nsize 999\n`,
        'utf8',
      );
      assert.throws(
        () => saveSnapshot({ repoDir, paths: ['assets/clip.mp4'] }),
        (err: unknown) => err instanceof BlockedError && err.reasonCode === 'LFS_OBJECT_MISSING',
      );
    } finally {
      fs.rmSync(repoDir, { recursive: true, force: true });
    }
  });

  it('blocks saving secret files', () => {
    const repoDir = initTempGitRepo();
    try {
      fs.writeFileSync(path.join(repoDir, '.env'), 'SECRET=1\n', 'utf8');
      assert.throws(
        () => saveSnapshot({ repoDir, paths: ['.env'] }),
        (err: unknown) => err instanceof BlockedError && err.reasonCode === 'SECRET_PATH',
      );
    } finally {
      fs.rmSync(repoDir, { recursive: true, force: true });
    }
  });
});
