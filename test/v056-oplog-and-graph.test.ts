import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { resolveCurrentView } from '../src/relations/release-graph.js';
import { startLocalServer } from '../src/service/server.js';
import { opLogKey, readUnfinishedOps, switchWorkspace } from '../src/workspaces/switch.js';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('opLogKey prefers opId and falls back to legacy tuple', () => {
  assert.equal(
    opLogKey({ opId: 'abc-123', op: 'switch', snapshotSha: 'deadbeef', worktreeDir: '/a' }),
    'opId:abc-123',
  );
  assert.equal(
    opLogKey({ op: 'switch', snapshotSha: 'deadbeef', worktreeDir: '/a' }),
    'switch:deadbeef:/a',
  );
  assert.equal(
    opLogKey({ op: 'switch', snapshotSha: 'deadbeef' }),
    'switch:deadbeef:',
  );
});

test('resolveCurrentView covers production, release, same-SHA mismatch, snapshot, and stale-release', () => {
  const nodes = [
    { releaseId: 'V2', snapshotSha: 'a'.repeat(40) },
    { releaseId: 'V5', snapshotSha: 'b'.repeat(40) },
  ];
  assert.deepEqual(resolveCurrentView(nodes, null, 'proj'), { kind: 'production' });
  assert.deepEqual(
    resolveCurrentView(
      nodes,
      { projectId: 'proj', mode: 'writable', ref: 'V2', snapshotSha: 'a'.repeat(40) },
      'proj',
    ),
    { kind: 'production' },
  );
  assert.deepEqual(
    resolveCurrentView(
      nodes,
      { projectId: 'proj', mode: 'readonly', ref: 'V2', snapshotSha: 'a'.repeat(40) },
      'proj',
    ),
    { kind: 'release', releaseId: 'V2', snapshotSha: 'a'.repeat(40) },
  );
  assert.deepEqual(
    resolveCurrentView(
      nodes,
      { projectId: 'proj', mode: 'readonly', ref: 'V6', snapshotSha: 'a'.repeat(40) },
      'proj',
    ),
    { kind: 'stale-release', releaseId: 'V6', snapshotSha: 'a'.repeat(40) },
  );
  assert.deepEqual(
    resolveCurrentView(
      nodes,
      { projectId: 'proj', mode: 'readonly', ref: 'a'.repeat(40), snapshotSha: 'a'.repeat(40) },
      'proj',
    ),
    { kind: 'snapshot', snapshotSha: 'a'.repeat(40), ref: 'a'.repeat(40) },
  );
  assert.deepEqual(
    resolveCurrentView(
      nodes,
      { projectId: 'proj', mode: 'readonly', ref: 'V2', snapshotSha: 'c'.repeat(40) },
      'proj',
    ),
    { kind: 'stale-release', releaseId: 'V2', snapshotSha: 'c'.repeat(40) },
  );
});

test('F1 regression: failed switch leaves no unfinished op and next switch succeeds', () => {
  const root = makeTempDir('vf-v056-f1-');
  const repoDir = path.join(root, 'repo');
  const homeDir = path.join(root, 'home');
  fs.mkdirSync(repoDir, { recursive: true });
  execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir });
  fs.writeFileSync(path.join(repoDir, 'a.txt'), 'one\n');
  execFileSync('git', ['add', '.'], { cwd: repoDir });
  execFileSync('git', ['commit', '-m', 'c1'], { cwd: repoDir });
  const sha1 = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoDir, encoding: 'utf8' }).trim();
  fs.writeFileSync(path.join(repoDir, 'a.txt'), 'two\n');
  execFileSync('git', ['add', '.'], { cwd: repoDir });
  execFileSync('git', ['commit', '-m', 'c2'], { cwd: repoDir });
  const sha2 = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoDir, encoding: 'utf8' }).trim();

  const rec1 = switchWorkspace({ homeDir, repoDir, projectId: 'p1', at: sha1 });
  fs.writeFileSync(path.join(rec1.worktreeDir, 'dirty.txt'), 'dirty\n');

  assert.throws(() => switchWorkspace({ homeDir, repoDir, projectId: 'p1', at: sha1 }), /WORKTREE_DIRTY/);
  assert.equal(readUnfinishedOps(homeDir, 'p1').length, 0);

  fs.unlinkSync(path.join(rec1.worktreeDir, 'dirty.txt'));
  const rec2 = switchWorkspace({ homeDir, repoDir, projectId: 'p1', at: sha2 });
  assert.equal(rec2.snapshotSha, sha2);

  fs.rmSync(root, { recursive: true, force: true });
});

test('server static allowlist, offline HTML, and POST /api/releases/switch validation', async () => {
  const root = makeTempDir('vf-v056-srv-');
  const repoDir = path.join(root, 'repo');
  const homeDir = path.join(root, 'home');
  fs.mkdirSync(repoDir, { recursive: true });
  execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir });
  fs.writeFileSync(path.join(repoDir, 'a.txt'), 'one\n');
  execFileSync('git', ['add', '.'], { cwd: repoDir });
  execFileSync('git', ['commit', '-m', 'c1'], { cwd: repoDir });

  const srv = await startLocalServer({ homeDir, repoDir, projectId: 'p1' });
  try {
    const htmlRes = await fetch(`${srv.url}/`);
    assert.equal(htmlRes.status, 200);
    const html = await htmlRes.text();
    assert.ok(html.includes('/gui/vendor/mermaid.min.js'));
    assert.ok(html.includes('/gui/release-popover.js'));
    assert.equal(/<script[^>]+src=["']https?:/i.test(html), false);

    assert.equal((await fetch(`${srv.url}/gui/release-popover.js`)).status, 200);
    assert.equal((await fetch(`${srv.url}/gui/vendor/mermaid.min.js`)).status, 200);
    assert.equal((await fetch(`${srv.url}/gui/../package.json`)).status, 404);
    assert.equal((await fetch(`${srv.url}/gui/release-popover.js.map`)).status, 404);

    // Missing Origin -> 403
    const noOrigin = await fetch(`${srv.url}/api/releases/switch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        releaseId: 'V2',
        expectedSnapshotSha: 'a'.repeat(40),
        expectedGeneration: 0,
      }),
    });
    assert.equal(noOrigin.status, 403);

    // Extra field -> 400
    const extraField = await fetch(`${srv.url}/api/releases/switch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: srv.url },
      body: JSON.stringify({
        releaseId: 'V2',
        expectedSnapshotSha: 'a'.repeat(40),
        expectedGeneration: 0,
        at: 'HEAD',
      }),
    });
    assert.equal(extraField.status, 400);

    // Missing tag -> 409 RELEASE_STALE
    const stale = await fetch(`${srv.url}/api/releases/switch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: srv.url },
      body: JSON.stringify({
        releaseId: 'V2',
        expectedSnapshotSha: 'a'.repeat(40),
        expectedGeneration: 1,
      }),
    });
    assert.equal(stale.status, 409);
    const staleBody = (await stale.json()) as { code: string };
    assert.equal(staleBody.code, 'RELEASE_STALE');
  } finally {
    await srv.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
