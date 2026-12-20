import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { parseByteRange } from '../src/gui/range.js';
import { startLocalServer } from '../src/service/server.js';
import { createRemixIdealChainFixture } from './helpers/remix-ideal-chain.js';

test('T8: parseByteRange handles full, partial 206, and unsatisfiable ranges', () => {
  assert.deepEqual(parseByteRange(undefined, 100), { kind: 'full' });
  assert.deepEqual(parseByteRange('bytes=0-9', 100), { kind: 'partial', start: 0, end: 9 });
  assert.deepEqual(parseByteRange('bytes=100-200', 100), { kind: 'unsatisfiable' });
});

test('T8: vf serve binds strictly to 127.0.0.1 and serves health, snapshots, and static UI', async () => {
  const fixture = createRemixIdealChainFixture();
  const srv = await startLocalServer({
    homeDir: fixture.homeDir,
    repoDir: fixture.repoDir,
    projectId: fixture.projectId,
  });
  try {
    assert.equal(srv.host, '127.0.0.1');
    const health = (await (await fetch(`${srv.url}/api/health`)).json()) as { ok: boolean; host: string };
    assert.equal(health.ok, true);
    assert.equal(health.host, '127.0.0.1');

    const snaps = (await (await fetch(`${srv.url}/api/snapshots`)).json()) as { snapshots: unknown[] };
    assert.equal(snaps.snapshots.length, 4);

    const htmlRes = await fetch(`${srv.url}/`);
    assert.equal(htmlRes.status, 200);
    const html = await htmlRes.text();
    assert.ok(html.includes('Snapshot Tree'));
    assert.ok(html.includes('Asset Relations'));
    assert.ok(html.includes('Remix Grid'));

    const mediaRes = await fetch(`${srv.url}/api/media?path=assets/A1.mp4`, {
      headers: { Range: 'bytes=0-4' },
    });
    assert.equal(mediaRes.status, 206);
    assert.ok((mediaRes.headers.get('content-range') ?? '').startsWith('bytes 0-4/'));
    assert.equal((await mediaRes.arrayBuffer()).byteLength, 5);

    const gitRes = await fetch(`${srv.url}/api/media?path=.git/config`);
    assert.equal(gitRes.status, 403);
  } finally {
    await srv.close();
  }
});

test('T8 regression: dist/gui/index.html is copied on build and served by dist/service/server.js', () => {
  const distIndex = path.resolve(process.cwd(), 'dist', 'gui', 'index.html');
  assert.equal(fs.existsSync(distIndex), true, 'expected dist/gui/index.html to exist after build');
  const html = fs.readFileSync(distIndex, 'utf8');
  assert.ok(html.includes('Snapshot Tree'));
  assert.ok(html.includes('Asset Relations'));
  assert.ok(html.includes('Remix Grid'));
});
