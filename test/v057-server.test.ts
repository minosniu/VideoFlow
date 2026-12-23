import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { describe, it } from 'node:test';
import { saveSnapshot } from '../src/archive/save.js';
import { startLocalServer } from '../src/service/server.js';

function initTempGitRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-v057-srv-'));
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: dir });
  fs.writeFileSync(path.join(dir, 'README.md'), 'init\n', 'utf8');
  execFileSync('git', ['add', 'README.md'], { cwd: dir });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir });
  return dir;
}

describe('v0.5.7 A2: server read routes, 410 /api/attempt, and pick remix endpoints', () => {
  it('serves /api/show, /api/asset-history, /api/graph, 410 /api/attempt, and pick plan/apply', async () => {
    const repoDir = initTempGitRepo();
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-v057-home-'));
    let srv: Awaited<ReturnType<typeof startLocalServer>> | undefined;
    try {
      fs.mkdirSync(path.join(repoDir, 'assets'), { recursive: true });
      fs.writeFileSync(path.join(repoDir, 'assets/a.mp4'), 'a-bytes', 'utf8');
      const s1 = saveSnapshot({ repoDir, paths: ['assets/a.mp4'], message: 'S1' });

      srv = await startLocalServer({ repoDir, homeDir, projectId: 'proj-v057', port: 0 });

      const showRes = await fetch(`${srv.url}/api/show?ref=HEAD`);
      assert.equal(showRes.status, 200);
      const showData = (await showRes.json()) as { sha: string };
      assert.equal(showData.sha, s1.sha);

      const histRes = await fetch(`${srv.url}/api/asset-history?asset=assets/a.mp4`);
      assert.equal(histRes.status, 200);
      const histData = (await histRes.json()) as { rows: unknown[] };
      assert.equal(histData.rows.length, 1);

      const graphRes = await fetch(`${srv.url}/api/graph`);
      assert.equal(graphRes.status, 200);
      const graphData = (await graphRes.json()) as { nodes: unknown[] };
      assert.equal(graphData.nodes.length, 2);

      const attemptRes = await fetch(`${srv.url}/api/attempt`, { method: 'POST', body: '{}' });
      assert.equal(attemptRes.status, 410);

      const selections = [
        { sourceRef: s1.sha, sourcePath: 'assets/a.mp4', mode: 'import', targetPath: 'assets/imports/a.mp4' },
      ];
      const planRes = await fetch(`${srv.url}/api/remix/plan`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ baseRef: s1.sha, selections }),
      });
      assert.equal(planRes.status, 200);
      const planData = (await planRes.json()) as { planDigest: string; conflicts: string[] };
      assert.ok(planData.planDigest.length === 64);
      assert.equal(planData.conflicts.length, 0);

      const applyRes = await fetch(`${srv.url}/api/remix/apply`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ baseRef: s1.sha, selections, expectedPlanDigest: planData.planDigest }),
      });
      assert.equal(applyRes.status, 200);
      const applyData = (await applyRes.json()) as { sha: string };
      assert.ok(applyData.sha.length === 40);
    } finally {
      if (srv) await srv.close();
      fs.rmSync(repoDir, { recursive: true, force: true });
      fs.rmSync(homeDir, { recursive: true, force: true });
    }
  });
});
