import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { describe, it } from 'node:test';
import { saveSnapshot } from '../src/archive/save.js';
import { ConflictError } from '../src/errors.js';
import { cloneSnapshotRepo } from '../src/release/clone.js';
import { showAssetHistory, showSnapshot } from '../src/relations/show.js';

function initTempGitRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-v057-713-'));
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: dir });
  fs.writeFileSync(path.join(dir, 'README.md'), 'init\n', 'utf8');
  execFileSync('git', ['add', 'README.md'], { cwd: dir });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir });
  return dir;
}

describe('v0.5.7 A5 / §7.1(3) & save gates & clone', () => {
  it('blocks AMBIGUOUS_VERSION and writes per-candidate produced records', () => {
    const repoDir = initTempGitRepo();
    try {
      fs.mkdirSync(path.join(repoDir, 'assets'), { recursive: true });
      fs.writeFileSync(path.join(repoDir, 'assets/c1.mp4'), 'cand-1', 'utf8');
      fs.writeFileSync(path.join(repoDir, 'assets/c2.mp4'), 'cand-2', 'utf8');

      assert.throws(
        () =>
          saveSnapshot({
            repoDir,
            paths: ['assets/c1.mp4'],
            pendingVersions: { 'assets/c1.mp4': ['v1', 'v2'] },
          }),
        ConflictError,
      );

      const saved = saveSnapshot({
        repoDir,
        paths: ['assets/c1.mp4', 'assets/c2.mp4'],
        candidates: [
          { path: 'assets/c1.mp4', runRef: 'run-1', contentId: 'a'.repeat(64), candidateGroup: 'g1' },
          { path: 'assets/c2.mp4', runRef: 'run-2', contentId: 'b'.repeat(64), candidateGroup: 'g1' },
        ],
      });
      assert.equal(saved.evidencePaths.length, 2);
      const view = showSnapshot(repoDir, saved.sha);
      assert.equal(view.directSources.find((d) => d.path === 'assets/c1.mp4')?.kind, 'produced');
      assert.equal(view.directSources.find((d) => d.path === 'assets/c2.mp4')?.kind, 'produced');
    } finally {
      fs.rmSync(repoDir, { recursive: true, force: true });
    }
  });

  it('external copy without pick evidence reports source unknown (never guesses source)', () => {
    const repoDir = initTempGitRepo();
    try {
      fs.mkdirSync(path.join(repoDir, 'assets'), { recursive: true });
      fs.writeFileSync(path.join(repoDir, 'assets/orig.mp4'), 'same-bytes', 'utf8');
      saveSnapshot({ repoDir, paths: ['assets/orig.mp4'], message: 'S1 orig' });

      fs.writeFileSync(path.join(repoDir, 'assets/copy.mp4'), 'same-bytes', 'utf8');
      const s2 = saveSnapshot({ repoDir, paths: ['assets/copy.mp4'], message: 'S2 external copy' });

      const view = showSnapshot(repoDir, s2.sha);
      const copySrc = view.directSources.find((d) => d.path === 'assets/copy.mp4');
      assert.equal(copySrc?.kind, 'unknown');
      assert.ok(copySrc?.gaps && copySrc.gaps.length > 0);
    } finally {
      fs.rmSync(repoDir, { recursive: true, force: true });
    }
  });

  it('cloneSnapshotRepo fetches tags and preserves showSnapshot conclusions', () => {
    const srcDir = initTempGitRepo();
    const cloneDir = path.join(os.tmpdir(), `vf-v057-cloned-${Date.now()}`);
    try {
      fs.mkdirSync(path.join(srcDir, 'assets'), { recursive: true });
      fs.writeFileSync(path.join(srcDir, 'assets/a.mp4'), 'a-bytes', 'utf8');
      const s1 = saveSnapshot({ repoDir: srcDir, paths: ['assets/a.mp4'], message: 'S1' });
      execFileSync('git', ['tag', '-a', 'v1-test', s1.sha, '-m', 't'], { cwd: srcDir });

      cloneSnapshotRepo({ url: srcDir, targetDir: cloneDir });
      const origView = showSnapshot(srcDir, s1.sha);
      const cloneView = showSnapshot(cloneDir, s1.sha);
      assert.equal(cloneView.sha, origView.sha);
      assert.deepEqual(cloneView.tags, origView.tags);

      const hist = showAssetHistory(cloneDir, 'assets/a.mp4');
      assert.equal(hist.rows.length, 1);
    } finally {
      fs.rmSync(srcDir, { recursive: true, force: true });
      fs.rmSync(cloneDir, { recursive: true, force: true });
    }
  });
});
