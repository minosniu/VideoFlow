import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { describe, it } from 'node:test';
import { saveSnapshot } from '../src/archive/save.js';
import { PICK_RECORD_FORMAT } from '../src/contract/evidence.js';
import { buildSnapshotGraph, showAssetHistory, showSnapshot } from '../src/relations/show.js';

function initTempGitRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-v057-show-'));
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: dir });
  fs.writeFileSync(path.join(dir, 'README.md'), 'init\n', 'utf8');
  execFileSync('git', ['add', 'README.md'], { cwd: dir });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir });
  return dir;
}

describe('v0.5.7 P4: showSnapshot, showAssetHistory, buildSnapshotGraph', () => {
  it('computes picked vs continued vs unknown direct sources and dashed edges only for picks', () => {
    const repoDir = initTempGitRepo();
    try {
      fs.mkdirSync(path.join(repoDir, 'assets'), { recursive: true });
      fs.writeFileSync(path.join(repoDir, 'assets/a.mp4'), 'content-a-1', 'utf8');
      const s1 = saveSnapshot({ repoDir, paths: ['assets/a.mp4'], message: 'S1' });

      fs.writeFileSync(path.join(repoDir, 'assets/b.mp4'), 'content-b-1', 'utf8');
      const s2 = saveSnapshot({ repoDir, paths: ['assets/b.mp4'], message: 'S2' });

      const pickJson = JSON.stringify({
        format: PICK_RECORD_FORMAT,
        opId: 'pick-1',
        source: { sha: s1.sha, path: 'assets/a.mp4' },
        target: { path: 'assets/a.mp4', contentId: 'a'.repeat(64), uses: [] },
        mode: 'import',
        adoptCut: false,
      });
      const s3 = saveSnapshot({
        repoDir,
        paths: ['assets/a.mp4'],
        message: 'S3 pick a from S1',
        evidence: [{ path: 'videoflow/picks/pick-1.json', content: pickJson }],
      });

      const view = showSnapshot(repoDir, s3.sha);
      const aSrc = view.directSources.find((d) => d.path === 'assets/a.mp4');
      const bSrc = view.directSources.find((d) => d.path === 'assets/b.mp4');
      assert.equal(aSrc?.kind, 'picked');
      assert.equal(aSrc?.sourceSha, s1.sha);
      assert.equal(bSrc?.kind, 'continued');
      assert.equal(bSrc?.sourceSha, s2.sha);

      const graph = buildSnapshotGraph(repoDir);
      const pickEdges = graph.edges.filter((e) => e.kind === 'pick');
      assert.equal(pickEdges.length, 1);
      assert.equal(pickEdges[0]?.from, s1.sha);
      assert.equal(pickEdges[0]?.to, s3.sha);

      const hist = showAssetHistory(repoDir, 'assets/a.mp4');
      assert.ok(hist.coverage.refsScanned.includes('refs/heads/main'));
      assert.equal(hist.coverage.shallow, false);
      assert.equal(hist.rows.length, 1);
      assert.equal(hist.rows[0]?.grouping, 'path-history');
    } finally {
      fs.rmSync(repoDir, { recursive: true, force: true });
    }
  });
});
