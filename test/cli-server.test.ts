import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { lfsObjectPath } from '../src/git/lfs.js';
import { readSnapshotAssets, resolveCommit } from '../src/git/snapshots.js';
import { startServer } from '../src/service/server.js';

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function makeTempRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-p4-'));
  git(dir, ['init', '-b', 'main']);
  git(dir, ['config', 'user.email', 'test@example.com']);
  git(dir, ['config', 'user.name', 'Test']);
  git(dir, ['lfs', 'install', '--local']);
  fs.writeFileSync(path.join(dir, '.gitattributes'), '*.bin filter=lfs diff=lfs merge=lfs -text\n');
  fs.writeFileSync(path.join(dir, 'clip.bin'), Buffer.from('0123456789abcdef'));
  git(dir, ['add', '.gitattributes', 'clip.bin']);
  git(dir, ['commit', '-m', 's1']);
  return dir;
}

describe('P4: CLI and server', () => {
  it('CLI rejects unknown commands and serve --project with exit 4, and supports vf save --paths --message --json', () => {
    const cli = path.resolve('dist/cli.js');
    for (const args of [['unknown'], ['remix'], ['release'], ['serve', '--repo', '.', '--project', 'p1']]) {
      let exitCode = 0;
      try {
        execFileSync(process.execPath, [cli, ...args], { stdio: 'pipe' });
      } catch (err) {
        exitCode = (err as { status?: number }).status ?? 0;
      }
      assert.equal(exitCode, 4);
    }
    const help = execFileSync(process.execPath, [cli, '--help'], { encoding: 'utf8' });
    assert.match(help, /vf serve/);
    assert.match(help, /vf save --repo <dir> --paths/);
    assert.match(help, /vf release --repo/);

    let releaseStderr = '';
    let releaseExit = 0;
    try {
      execFileSync(process.execPath, [cli, 'release'], { encoding: 'utf8', stdio: 'pipe' });
    } catch (err) {
      const e = err as { status?: number; stderr?: string };
      releaseExit = e.status ?? 0;
      releaseStderr = e.stderr ?? '';
    }
    assert.equal(releaseExit, 4);
    assert.match(releaseStderr, /--repo/);

    const repo = makeTempRepo();
    try {
      fs.writeFileSync(path.join(repo, 'note.txt'), 'hello');
      const out = execFileSync(
        process.execPath,
        [cli, 'save', '--repo', repo, '--paths', 'note.txt', '--message', 'add note', '--json'],
        { encoding: 'utf8' },
      );
      const parsed = JSON.parse(out) as { status: string; sha: string };
      assert.equal(parsed.status, 'saved');
      assert.match(parsed.sha, /^[0-9a-f]{40}$/);
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  it('cart-state.js produces R2 counts 1, 0, 2, 0, 1', async () => {
    const { createCartState } = await import(path.resolve('dist/gui/cart-state.js'));
    const cart = createCartState();
    const a = { sourceSha: 'a'.repeat(40), sourcePath: 'a.bin', oid: '1'.repeat(64) };
    const b = { sourceSha: 'a'.repeat(40), sourcePath: 'b.bin', oid: '2'.repeat(64) };
    cart.add(a);
    assert.equal(cart.count(), 1);
    cart.remove(a);
    assert.equal(cart.count(), 0);
    cart.add(a);
    cart.add(a); // duplicate ignored
    cart.add(b);
    assert.equal(cart.count(), 2);
    cart.clear();
    assert.equal(cart.count(), 0);
    cart.add(b);
    assert.equal(cart.count(), 1);
  });

  it('server exposes the API routes, enforces same-origin, and serves byte ranges', async () => {
    const repo = makeTempRepo();
    const srv = await startServer(repo, { port: 0 });
    try {
      const s1 = resolveCommit(repo, 'HEAD');
      const asset = readSnapshotAssets(repo, s1).allAssets[0]!;

      // /api/show works and /api/snapshot/assets is gone
      const showRes = await fetch(`${srv.url}/api/show?sha=${s1}`);
      assert.equal(showRes.status, 200);
      const oldShowRes = await fetch(`${srv.url}/api/snapshot/assets?sha=${s1}`);
      assert.equal(oldShowRes.status, 404);

      // Deleted route -> 404
      const dead = await fetch(`${srv.url}/api/releases`);
      assert.equal(dead.status, 404);

      // Snapshots
      const snapsRes = await fetch(`${srv.url}/api/snapshots`);
      assert.equal(snapsRes.status, 200);
      const snaps = (await snapsRes.json()) as { workspaceId: string; baseSha: string };

      // BASE_CHANGED returns 409 with code BASE_CHANGED
      const staleRes = await fetch(`${srv.url}/api/cart/apply`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: srv.url },
        body: JSON.stringify({
          workspaceId: snaps.workspaceId,
          baseSha: '0'.repeat(40),
          items: [{ sourceSha: s1, sourcePath: 'clip.bin', oid: asset.oid }],
        }),
      });
      assert.equal(staleRes.status, 409);
      const staleBody = (await staleRes.json()) as { code: string };
      assert.equal(staleBody.code, 'BASE_CHANGED');

      // Cross-origin POST on save and release routes -> 403
      for (const p of ['/api/cart/preview', '/api/cart/release-applied', '/api/save/plan', '/api/save/commit']) {
        const corsRes = await fetch(`${srv.url}${p}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Origin: 'http://evil.example' },
          body: JSON.stringify({}),
        });
        assert.equal(corsRes.status, 403);
      }

      // T5: /api/cart/release-applied rejects extra key (400) and releases stale lock (200)
      const badKeyRes = await fetch(`${srv.url}/api/cart/release-applied`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: srv.url },
        body: JSON.stringify({
          workspaceId: snaps.workspaceId,
          items: [{ sourceSha: s1, sourcePath: 'clip.bin', oid: asset.oid }],
          extra: true,
        }),
      });
      assert.equal(badKeyRes.status, 400);

      const applyRes = await fetch(`${srv.url}/api/cart/apply`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: srv.url },
        body: JSON.stringify({
          workspaceId: snaps.workspaceId,
          baseSha: s1,
          items: [{ sourceSha: s1, sourcePath: 'clip.bin', oid: asset.oid }],
        }),
      });
      assert.equal(applyRes.status, 200);

      fs.writeFileSync(path.join(repo, 'clip.bin'), Buffer.from('v2-content-changed'));
      git(repo, ['add', 'clip.bin']);
      git(repo, ['commit', '-m', 's2']);

      const relRes = await fetch(`${srv.url}/api/cart/release-applied`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: srv.url },
        body: JSON.stringify({
          workspaceId: snaps.workspaceId,
          items: [{ sourceSha: s1, sourcePath: 'clip.bin', oid: asset.oid }],
        }),
      });
      assert.equal(relRes.status, 200);
      const relBody = (await relRes.json()) as { released: unknown[] };
      assert.equal(relBody.released.length, 1);

      // Save status for unknown requestId -> not_committed
      const stRes = await fetch(`${srv.url}/api/save/status?requestId=00000000-0000-4000-8000-000000000000`);
      assert.equal(stRes.status, 200);
      assert.equal(((await stRes.json()) as { status: string }).status, 'not_committed');

      // Extra key -> 400
      const extraRes = await fetch(`${srv.url}/api/cart/preview`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: srv.url },
        body: JSON.stringify({
          workspaceId: snaps.workspaceId,
          baseSha: snaps.baseSha,
          items: [],
          extra: true,
        }),
      });
      assert.equal(extraRes.status, 400);

      // Byte range
      const mediaRes = await fetch(
        `${srv.url}/api/media?sha=${s1}&path=clip.bin&oid=${asset.oid}`,
        { headers: { Range: 'bytes=0-3' } },
      );
      assert.equal(mediaRes.status, 206);
      assert.equal(await mediaRes.text(), '0123');

      // Missing object returns error, never pointer text
      fs.unlinkSync(lfsObjectPath(repo, asset.oid));
      const missingRes = await fetch(
        `${srv.url}/api/media?sha=${s1}&path=clip.bin&oid=${asset.oid}`,
      );
      assert.equal(missingRes.status, 404);
      const missingBody = (await missingRes.json()) as { code: string };
      assert.equal(missingBody.code, 'OBJECT_MISSING');
    } finally {
      await srv.close();
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });
});
