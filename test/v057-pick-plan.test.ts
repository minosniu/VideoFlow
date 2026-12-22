import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { describe, it } from 'node:test';
import { saveSnapshot } from '../src/archive/save.js';
import { ConflictError } from '../src/errors.js';
import { applyPickRemix, planPickRemix } from '../src/remix/pick-plan.js';
import { showSnapshot } from '../src/relations/show.js';

function initTempGitRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-v057-remix-'));
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: dir });
  fs.writeFileSync(path.join(dir, 'README.md'), 'init\n', 'utf8');
  execFileSync('git', ['add', 'README.md'], { cwd: dir });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir });
  return dir;
}

describe('v0.5.7 P5: planPickRemix and applyPickRemix', () => {
  it('plans read-only, blocks conflicting targets, and applies picks with evidence', () => {
    const repoDir = initTempGitRepo();
    try {
      fs.mkdirSync(path.join(repoDir, 'assets'), { recursive: true });
      fs.writeFileSync(path.join(repoDir, 'assets/take1.mp4'), 'take-1', 'utf8');
      const s1 = saveSnapshot({ repoDir, paths: ['assets/take1.mp4'], message: 'S1' });

      fs.writeFileSync(path.join(repoDir, 'assets/take2.mp4'), 'take-2', 'utf8');
      const s2 = saveSnapshot({ repoDir, paths: ['assets/take2.mp4'], message: 'S2' });

      const statusBefore = execFileSync('git', ['status', '--porcelain'], { cwd: repoDir, encoding: 'utf8' });
      const plan = planPickRemix(repoDir, s2.sha, [
        { sourceRef: s1.sha, sourcePath: 'assets/take1.mp4', mode: 'import', targetPath: 'assets/imports/take1.mp4' },
      ]);
      const statusAfter = execFileSync('git', ['status', '--porcelain'], { cwd: repoDir, encoding: 'utf8' });
      assert.equal(statusAfter, statusBefore);
      assert.equal(plan.conflicts.length, 0);
      assert.ok(plan.keptPaths.includes('assets/take2.mp4'));

      // Conflicting targets block before any write
      assert.throws(
        () =>
          applyPickRemix(repoDir, s2.sha, [
            { sourceRef: s1.sha, sourcePath: 'assets/take1.mp4', mode: 'import', targetPath: 'assets/dup.mp4' },
            { sourceRef: s2.sha, sourcePath: 'assets/take2.mp4', mode: 'import', targetPath: 'assets/dup.mp4' },
          ]),
        ConflictError,
      );

      // Apply valid pick
      const applied = applyPickRemix(repoDir, s2.sha, [
        { sourceRef: s1.sha, sourcePath: 'assets/take1.mp4', mode: 'import', targetPath: 'assets/imports/take1.mp4' },
      ]);
      assert.equal(applied.pickRecords.length, 1);

      const view = showSnapshot(repoDir, applied.sha);
      const src = view.directSources.find((d) => d.path === 'assets/imports/take1.mp4');
      assert.equal(src?.kind, 'picked');
      assert.equal(src?.sourceSha, s1.sha);
    } finally {
      fs.rmSync(repoDir, { recursive: true, force: true });
    }
  });
});
