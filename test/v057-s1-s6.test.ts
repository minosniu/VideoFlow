import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { describe, it } from 'node:test';
import { saveSnapshot } from '../src/archive/save.js';
import { applyPickRemix, planPickRemix } from '../src/remix/pick-plan.js';
import { buildSnapshotGraph, showSnapshot } from '../src/relations/show.js';
import { ConflictError } from '../src/errors.js';

function initTempGitRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-v057-s1s6-'));
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: dir });
  fs.writeFileSync(path.join(dir, 'README.md'), 'init\n', 'utf8');
  execFileSync('git', ['add', 'README.md'], { cwd: dir });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir });
  return dir;
}

describe('v0.5.7 A4: S1-S6 fixture and binary pick safety', () => {
  it('verifies S5 has 1 parent (S4), dashed pick edges from S2 and S3 only, and S6 continues from S5', () => {
    const repoDir = initTempGitRepo();
    try {
      fs.mkdirSync(path.join(repoDir, 'assets'), { recursive: true });
      // S1: A v1
      fs.writeFileSync(path.join(repoDir, 'assets/A.mp4'), 'A-v1', 'utf8');
      const s1 = saveSnapshot({ repoDir, paths: ['assets/A.mp4'], message: 'S1' });

      // S2: A v2 (kept on main or tag)
      fs.writeFileSync(path.join(repoDir, 'assets/A.mp4'), 'A-v2', 'utf8');
      const s2 = saveSnapshot({ repoDir, paths: ['assets/A.mp4'], message: 'S2' });

      // S3: B v1
      fs.writeFileSync(path.join(repoDir, 'assets/B.mp4'), 'B-v1', 'utf8');
      const s3 = saveSnapshot({ repoDir, paths: ['assets/B.mp4'], message: 'S3' });

      // S4: C v1
      fs.writeFileSync(path.join(repoDir, 'assets/C.mp4'), 'C-v1', 'utf8');
      const s4 = saveSnapshot({ repoDir, paths: ['assets/C.mp4'], message: 'S4' });

      // S5: pick A from S2 and B from S3 onto S4 (C continues from S4)
      const s5Applied = applyPickRemix(repoDir, s4.sha, [
        { sourceRef: s2.sha, sourcePath: 'assets/A.mp4', mode: 'import', targetPath: 'assets/A.mp4' },
        { sourceRef: s3.sha, sourcePath: 'assets/B.mp4', mode: 'import', targetPath: 'assets/B.mp4' },
      ]);
      assert.equal(s5Applied.pinnedRefs.length, 2);

      const s5View = showSnapshot(repoDir, s5Applied.sha);
      assert.deepEqual(s5View.parents, [s4.sha]);
      assert.equal(s5View.directSources.find((d) => d.path === 'assets/A.mp4')?.kind, 'picked');
      assert.equal(s5View.directSources.find((d) => d.path === 'assets/A.mp4')?.sourceSha, s2.sha);
      assert.equal(s5View.directSources.find((d) => d.path === 'assets/B.mp4')?.kind, 'picked');
      assert.equal(s5View.directSources.find((d) => d.path === 'assets/B.mp4')?.sourceSha, s3.sha);
      assert.equal(s5View.directSources.find((d) => d.path === 'assets/C.mp4')?.kind, 'continued');
      assert.equal(s5View.directSources.find((d) => d.path === 'assets/C.mp4')?.sourceSha, s4.sha);

      // S6: unrelated edit on D, A continues from S5
      fs.writeFileSync(path.join(repoDir, 'assets/D.mp4'), 'D-v1', 'utf8');
      const s6 = saveSnapshot({ repoDir, paths: ['assets/D.mp4'], message: 'S6' });
      const s6View = showSnapshot(repoDir, s6.sha);
      const aInS6 = s6View.directSources.find((d) => d.path === 'assets/A.mp4');
      assert.equal(aInS6?.kind, 'continued');
      assert.equal(aInS6?.sourceSha, s5Applied.sha);

      const graph = buildSnapshotGraph(repoDir);
      const pickEdgesToS5 = graph.edges.filter((e) => e.kind === 'pick' && e.to === s5Applied.sha);
      assert.equal(pickEdgesToS5.length, 2);
      assert.deepEqual(
        pickEdgesToS5.map((e) => e.from).sort(),
        [s2.sha, s3.sha].sort(),
      );
      void s1;
    } finally {
      fs.rmSync(repoDir, { recursive: true, force: true });
    }
  });

  it('preserves binary bytes in applyPickRemix and blocks when expectedPlanDigest changed', () => {
    const repoDir = initTempGitRepo();
    try {
      fs.mkdirSync(path.join(repoDir, 'assets'), { recursive: true });
      const binBytes = Buffer.from([0x00, 0xff, 0xfe, 0x80, 0x7f, 0x01, 0x02, 0xc3]);
      fs.writeFileSync(path.join(repoDir, 'assets/bin.mp4'), binBytes);
      const s1 = saveSnapshot({ repoDir, paths: ['assets/bin.mp4'], message: 'binary S1' });

      const plan = planPickRemix(repoDir, s1.sha, [
        { sourceRef: s1.sha, sourcePath: 'assets/bin.mp4', mode: 'import', targetPath: 'assets/imports/bin.mp4' },
      ]);

      // Wrong expectedPlanDigest blocks before write
      assert.throws(
        () =>
          applyPickRemix(
            repoDir,
            s1.sha,
            [{ sourceRef: s1.sha, sourcePath: 'assets/bin.mp4', mode: 'import', targetPath: 'assets/imports/bin.mp4' }],
            { expectedPlanDigest: '0'.repeat(64) },
          ),
        ConflictError,
      );

      // Valid apply writes exact binary bytes without utf8 corruption
      applyPickRemix(
        repoDir,
        s1.sha,
        [{ sourceRef: s1.sha, sourcePath: 'assets/bin.mp4', mode: 'import', targetPath: 'assets/imports/bin.mp4' }],
        { expectedPlanDigest: plan.planDigest },
      );
      const copied = fs.readFileSync(path.join(repoDir, 'assets/imports/bin.mp4'));
      assert.deepEqual(copied, binBytes);
    } finally {
      fs.rmSync(repoDir, { recursive: true, force: true });
    }
  });
});
