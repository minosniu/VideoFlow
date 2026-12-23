import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { describe, it } from 'node:test';
import { resolveSnapshot, readTreeAt, readNativeAt } from '../src/relations/snapshot.js';
import { checkSnapshotCapabilities } from '../src/relations/capabilities.js';
import { headSha } from '../src/git/repo.js';
import { BlockedError } from '../src/errors.js';

function initTempGitRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-v057-snap-'));
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: dir });
  return dir;
}

function commitFiles(repoDir: string, files: Record<string, string>, message: string): string {
  for (const [relPath, content] of Object.entries(files)) {
    const abs = path.join(repoDir, relPath);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf8');
    execFileSync('git', ['add', relPath], { cwd: dirPath(repoDir) });
  }
  execFileSync('git', ['commit', '-m', message], { cwd: repoDir });
  return headSha(repoDir);
}

function dirPath(p: string): string {
  return p;
}

describe('v0.5.7 P1: snapshot read model and capabilities', () => {
  it('reads media-only snapshot without touching worktree and disables remix replace', () => {
    const repoDir = initTempGitRepo();
    try {
      const sha = commitFiles(repoDir, { 'assets/shot1.mp4': 'fake-bytes' }, 'media only');
      execFileSync('git', ['tag', '-a', 'v1-snap', sha, '-m', 'annotated'], { cwd: repoDir });

      // Modify worktree with uncommitted file
      fs.writeFileSync(path.join(repoDir, 'dirty.txt'), 'uncommitted\n', 'utf8');
      const statusBefore = execFileSync('git', ['status', '--porcelain'], { cwd: repoDir, encoding: 'utf8' });

      const resolved = resolveSnapshot(repoDir, 'v1-snap');
      assert.equal(resolved.kind, 'tag');
      assert.equal(resolved.sha, sha);

      const tree = readTreeAt(repoDir, resolved.sha);
      assert.equal(tree.length, 1);
      assert.equal(tree[0]?.path, 'assets/shot1.mp4');

      const native = readNativeAt(repoDir, resolved.sha, tree);
      assert.equal(native.editDecisions.status, 'missing');

      const caps = checkSnapshotCapabilities(tree, native);
      assert.equal(caps.canReadSource, true);
      assert.equal(caps.canHistory, true);
      assert.equal(caps.canPreview, true);
      assert.equal(caps.canImport, true);
      assert.equal(caps.canRemixReplace, false);
      assert.ok(caps.reasons.some((r) => r.code === 'missing' && r.artifact.includes('edit_decisions')));

      const statusAfter = execFileSync('git', ['status', '--porcelain'], { cwd: repoDir, encoding: 'utf8' });
      assert.equal(statusAfter, statusBefore);
    } finally {
      fs.rmSync(repoDir, { recursive: true, force: true });
    }
  });

  it('enables remix replace when edit_decisions is valid JSON and rejects unknown ref', () => {
    const repoDir = initTempGitRepo();
    try {
      const sha = commitFiles(
        repoDir,
        {
          'asset_manifest.json': JSON.stringify({ assets: [] }),
          'scene_plan.json': JSON.stringify({ scenes: [] }),
          'edit_decisions.json': JSON.stringify({ cuts: [] }),
        },
        'native project',
      );
      const tree = readTreeAt(repoDir, sha);
      const native = readNativeAt(repoDir, sha, tree);
      const caps = checkSnapshotCapabilities(tree, native);
      assert.equal(caps.canRemixReplace, true);
      assert.equal(caps.canWriteTarget, true);
      assert.equal(caps.reasons.length, 0);

      assert.throws(() => resolveSnapshot(repoDir, 'does-not-exist'), BlockedError);
    } finally {
      fs.rmSync(repoDir, { recursive: true, force: true });
    }
  });
});
