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
  it('CLI rejects unknown commands and serve --project with exit 4', () => {
    const cli = path.resolve('dist/cli.js');
    for (const args of [['unknown'], ['serve', '--repo', '.', '--project', 'p1']]) {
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
    assert.match(help, /vf save/);
  });

  it('server exposes only the 5 API routes, enforces same-origin, and serves byte ranges', async () => {
    const repo = makeTempRepo();
    const srv = await startServer(repo, { port: 0 });
    try {
      const s1 = resolveCommit(repo, 'HEAD');
      const asset = readSnapshotAssets(repo, s1).allAssets[0]!;

      // Deleted route -> 404
      const dead = await fetch(`${srv.url}/api/releases`);
      assert.equal(dead.status, 404);

      // Snapshots
      const snapsRes = await fetch(`${srv.url}/api/snapshots`);
      assert.equal(snapsRes.status, 200);
      const snaps = (await snapsRes.json()) as { workspaceId: string; baseSha: string };

      // Cross-origin POST -> 403
      const corsRes = await fetch(`${srv.url}/api/cart/preview`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: 'http://evil.example' },
        body: JSON.stringify({}),
      });
      assert.equal(corsRes.status, 403);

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
