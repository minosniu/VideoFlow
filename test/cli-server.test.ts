import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { lfsObjectPath } from '../src/git/lfs.js';
import { computeWorkspaceId } from '../src/cart.js';
import { readSnapshotAssets, resolveCommit } from '../src/git/snapshots.js';
import { createBoundedSet, startServer } from '../src/service/server.js';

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

function rawRequest(opts: {
  port: number;
  method?: string;
  path: string;
  headers?: http.OutgoingHttpHeaders;
  body?: string;
}): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port: opts.port,
        method: opts.method ?? 'GET',
        path: opts.path,
        headers: opts.headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      },
    );
    req.on('error', reject);
    if (opts.body !== undefined) req.write(opts.body);
    req.end();
  });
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

  it('allows localhost Host/Origin, rejects forged Host on all routes, and rejects mixed Host/Origin', async () => {
    const repo = makeTempRepo();
    const srv = await startServer(repo, { port: 0 });
    try {
      const s1 = resolveCommit(repo, 'HEAD');
      const asset = readSnapshotAssets(repo, s1).allAssets[0]!;
      const snapsRes = await fetch(`${srv.url}/api/snapshots`);
      const snaps = (await snapsRes.json()) as { workspaceId: string; baseSha: string };
      const localhostHost = `localhost:${srv.port}`;
      const localhostOrigin = `http://${localhostHost}`;

      // Host localhost:<p> + Origin http://localhost:<p> -> 200 on GET and POST
      const graphRes = await rawRequest({
        port: srv.port,
        path: '/api/graph/releases',
        headers: { Host: localhostHost, Origin: localhostOrigin },
      });
      assert.equal(graphRes.status, 200);

      const previewRelRes = await rawRequest({
        port: srv.port,
        path: `/api/release/preview?sha=${s1}`,
        headers: { Host: localhostHost, Origin: localhostOrigin },
      });
      assert.equal(previewRelRes.status, 200);

      const cartRes = await rawRequest({
        port: srv.port,
        method: 'POST',
        path: '/api/cart/preview',
        headers: {
          Host: localhostHost,
          Origin: localhostOrigin,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          workspaceId: snaps.workspaceId,
          baseSha: snaps.baseSha,
          items: [{ sourceSha: s1, sourcePath: 'clip.bin', oid: asset.oid }],
        }),
      });
      assert.equal(cartRes.status, 200);

      // Forged Host -> 403 FORBIDDEN_HOST on /, /api/snapshots, /api/media, /api/save/status
      for (const p of [
        '/',
        '/api/snapshots',
        `/api/media?sha=${s1}&path=clip.bin&oid=${asset.oid}`,
        '/api/save/status?requestId=00000000-0000-4000-8000-000000000000',
      ]) {
        const forged = await rawRequest({
          port: srv.port,
          path: p,
          headers: { Host: `evil.example:${srv.port}` },
        });
        assert.equal(forged.status, 403, `expected 403 for forged Host on ${p}`);
        const body = JSON.parse(forged.body) as { code: string };
        assert.equal(body.code, 'FORBIDDEN_HOST');
      }

      // Mixed Host localhost + Origin 127.0.0.1 on write -> 403
      const mixedRes = await rawRequest({
        port: srv.port,
        method: 'POST',
        path: '/api/cart/preview',
        headers: {
          Host: localhostHost,
          Origin: srv.url,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          workspaceId: snaps.workspaceId,
          baseSha: snaps.baseSha,
          items: [],
        }),
      });
      assert.equal(mixedRes.status, 403);
      const mixedBody = JSON.parse(mixedRes.body) as { code: string };
      assert.equal(mixedBody.code, 'FORBIDDEN');
    } finally {
      await srv.close();
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  it('validates --public-origin and VF_ACCESS_TOKEN on CLI startup', () => {
    const cli = path.resolve('dist/cli.js');
    const repo = makeTempRepo();
    try {
      const cases: Array<{ args: string[]; env: NodeJS.ProcessEnv; match: RegExp }> = [
        {
          args: ['serve', '--repo', repo, '--public-origin', 'http://evil.example'],
          env: { ...process.env, VF_ACCESS_TOKEN: 'a'.repeat(16) },
          match: /INVALID_PUBLIC_ORIGIN/,
        },
        {
          args: ['serve', '--repo', repo, '--public-origin', 'https://vf.example.com'],
          env: (() => {
            const e = { ...process.env };
            delete e.VF_ACCESS_TOKEN;
            return e;
          })(),
          match: /AUTH_REQUIRED/,
        },
        {
          args: ['serve', '--repo', repo],
          env: { ...process.env, VF_ACCESS_TOKEN: '' },
          match: /INVALID_TOKEN/,
        },
        {
          args: ['serve', '--repo', repo],
          env: { ...process.env, VF_ACCESS_TOKEN: 'a'.repeat(15) },
          match: /INVALID_TOKEN/,
        },
      ];
      for (const c of cases) {
        let exitCode = 0;
        let stderr = '';
        try {
          execFileSync(process.execPath, [cli, ...c.args], { env: c.env, stdio: 'pipe', encoding: 'utf8' });
        } catch (err) {
          const e = err as { status?: number; stderr?: string };
          exitCode = e.status ?? 0;
          stderr = e.stderr ?? '';
        }
        assert.equal(exitCode, 4, `expected exit 4 for ${c.args.join(' ')}`);
        assert.match(stderr, c.match);
      }
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  it('enforces auth, login route, Secure cookie for public-origin, read-only mode, and media headers', async () => {
    const repo = makeTempRepo();
    const token = 'test-secret-token-123456';
    const publicOrigin = 'https://vf.example.com';
    const publicHost = 'vf.example.com';

    // Add an .mp4 LFS file to test inline vs attachment
    fs.writeFileSync(path.join(repo, '.gitattributes'), '*.bin filter=lfs diff=lfs merge=lfs -text\n*.mp4 filter=lfs diff=lfs merge=lfs -text\n');
    fs.writeFileSync(path.join(repo, 'video.mp4'), Buffer.from('0123456789abcdef'));
    git(repo, ['add', '.gitattributes', 'video.mp4']);
    git(repo, ['commit', '-m', 'add mp4']);
    const s2 = resolveCommit(repo, 'HEAD');
    const assets = readSnapshotAssets(repo, s2).allAssets;
    const binAsset = assets.find((a) => a.path === 'clip.bin')!;
    const mp4Asset = assets.find((a) => a.path === 'video.mp4')!;

    // 1. No-token server: cross-site GET / -> 200, login -> 404
    const { startServer: startDistServer } = await import(path.resolve('dist/service/server.js')) as {
      startServer: typeof startServer;
    };
    const openSrv = await startDistServer(repo, { port: 0 });
    try {
      const crossSite = await rawRequest({
        port: openSrv.port,
        path: '/',
        headers: { Host: `127.0.0.1:${openSrv.port}`, 'Sec-Fetch-Site': 'cross-site' },
      });
      assert.equal(crossSite.status, 200);

      const noAuthLogin = await rawRequest({
        port: openSrv.port,
        method: 'POST',
        path: '/api/auth/login',
        headers: {
          Host: `127.0.0.1:${openSrv.port}`,
          Origin: openSrv.url,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ token }),
      });
      assert.equal(noAuthLogin.status, 404);
    } finally {
      await openSrv.close();
    }

    // 2. Auth + public-origin + read-only server
    const srv = await startServer(repo, {
      port: 0,
      publicOrigins: [publicOrigin],
      accessToken: token,
      readOnly: true,
    });
    try {
      // Unauthenticated GET / with Accept: text/html -> 401 login HTML (no /gui/* refs)
      const loginPage = await rawRequest({
        port: srv.port,
        path: '/',
        headers: {
          Host: publicHost,
          Accept: 'text/html',
          'Sec-Fetch-Site': 'cross-site',
        },
      });
      assert.equal(loginPage.status, 401);
      assert.equal(loginPage.headers['cache-control'], 'no-store');
      assert.match(String(loginPage.headers['content-type'] ?? ''), /text\/html/);
      assert.match(loginPage.body, /type="password"/);
      assert.ok(!loginPage.body.includes('/gui/'));

      // Unauthenticated API -> 401 UNAUTHORIZED
      const unauthApi = await rawRequest({
        port: srv.port,
        path: '/api/snapshots',
        headers: { Host: publicHost },
      });
      assert.equal(unauthApi.status, 401);
      assert.equal((JSON.parse(unauthApi.body) as { code: string }).code, 'UNAUTHORIZED');

      // Login 413 (body > 4096 bytes)
      const bigLogin = await rawRequest({
        port: srv.port,
        method: 'POST',
        path: '/api/auth/login',
        headers: { Host: publicHost, Origin: publicOrigin, 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: 'x'.repeat(5000) }),
      });
      assert.equal(bigLogin.status, 413);

      // Login 401 (wrong token)
      const badLogin = await rawRequest({
        port: srv.port,
        method: 'POST',
        path: '/api/auth/login',
        headers: { Host: publicHost, Origin: publicOrigin, 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: 'wrong-token-00000000' }),
      });
      assert.equal(badLogin.status, 401);

      // Login 200 over public-origin sets Secure cookie
      const okLogin = await rawRequest({
        port: srv.port,
        method: 'POST',
        path: '/api/auth/login',
        headers: { Host: publicHost, Origin: publicOrigin, 'Content-Type': 'application/json' },
        body: JSON.stringify({ token }),
      });
      assert.equal(okLogin.status, 200);
      assert.equal(okLogin.headers['cache-control'], 'no-store');
      const setCookie = String(okLogin.headers['set-cookie'] ?? '');
      assert.match(setCookie, new RegExp(`^vf_auth_${srv.port}=`));
      assert.match(setCookie, /HttpOnly/);
      assert.match(setCookie, /SameSite=Lax/);
      assert.match(setCookie, /Path=\//);
      assert.match(setCookie, /; Secure/);

      // Bearer token works on GET /api/snapshots
      const bearerRes = await rawRequest({
        port: srv.port,
        path: '/api/snapshots',
        headers: { Host: publicHost, Authorization: `Bearer ${token}` },
      });
      assert.equal(bearerRes.status, 200);
      const snaps = JSON.parse(bearerRes.body) as { workspaceId: string; baseSha: string };

      // Read-only: all 5 writes return 403 READ_ONLY_MODE
      for (const p of ['/api/cart/apply', '/api/cart/release-applied', '/api/save/commit', '/api/checkout', '/api/release']) {
        const roRes = await rawRequest({
          port: srv.port,
          method: 'POST',
          path: p,
          headers: {
            Host: publicHost,
            Origin: publicOrigin,
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({}),
        });
        assert.equal(roRes.status, 403, `expected 403 READ_ONLY_MODE for ${p}`);
        assert.equal((JSON.parse(roRes.body) as { code: string }).code, 'READ_ONLY_MODE');
      }

      // Read-only allows POST /api/cart/preview
      const roPreview = await rawRequest({
        port: srv.port,
        method: 'POST',
        path: '/api/cart/preview',
        headers: {
          Host: publicHost,
          Origin: publicOrigin,
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          workspaceId: snaps.workspaceId,
          baseSha: snaps.baseSha,
          items: [{ sourceSha: s2, sourcePath: 'clip.bin', oid: binAsset.oid }],
        }),
      });
      assert.equal(roPreview.status, 200);

      // Media headers: .mp4 inline, .bin attachment (both 200 and 206)
      for (const range of [undefined, 'bytes=0-3']) {
        const expectedStatus = range ? 206 : 200;
        const headers: http.OutgoingHttpHeaders = {
          Host: publicHost,
          Authorization: `Bearer ${token}`,
          ...(range ? { Range: range } : {}),
        };
        const mp4Res = await rawRequest({
          port: srv.port,
          path: `/api/media?sha=${s2}&path=video.mp4&oid=${mp4Asset.oid}`,
          headers,
        });
        assert.equal(mp4Res.status, expectedStatus);
        assert.equal(mp4Res.headers['x-content-type-options'], 'nosniff');
        assert.equal(mp4Res.headers['content-security-policy'], 'sandbox');
        assert.equal(mp4Res.headers['content-disposition'], undefined);

        const binRes = await rawRequest({
          port: srv.port,
          path: `/api/media?sha=${s2}&path=clip.bin&oid=${binAsset.oid}`,
          headers,
        });
        assert.equal(binRes.status, expectedStatus);
        assert.equal(binRes.headers['x-content-type-options'], 'nosniff');
        assert.equal(binRes.headers['content-security-policy'], 'sandbox');
        assert.match(String(binRes.headers['content-disposition'] ?? ''), /^attachment; filename\*=UTF-8''clip\.bin$/);
      }
    } finally {
      await srv.close();
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  it('/api/revision excludes refs/stash and multi-level refs/multica/* and changes on new tag', async () => {
    const repo = makeTempRepo();
    const srv = await startServer(repo, { port: 0, readOnly: true });
    try {
      const snapsRes = await fetch(`${srv.url}/api/snapshots`);
      const snaps = (await snapsRes.json()) as { readOnly: boolean; baseSha: string };
      assert.equal(snaps.readOnly, true);

      const r1Res = await fetch(`${srv.url}/api/revision`);
      assert.equal(r1Res.status, 200);
      const r1 = (await r1Res.json()) as { revision: string; headSha: string; readOnly: boolean };
      assert.equal(r1.readOnly, true);
      assert.equal(r1.headSha, snaps.baseSha);

      // Adding refs/stash and multi-level refs/multica/* must NOT change revision
      git(repo, ['update-ref', 'refs/stash', snaps.baseSha]);
      git(repo, ['update-ref', 'refs/multica/local-state/agent/a/b', snaps.baseSha]);
      const r2Res = await fetch(`${srv.url}/api/revision`);
      const r2 = (await r2Res.json()) as { revision: string };
      assert.equal(r2.revision, r1.revision);

      // Adding a real tag MUST change revision
      git(repo, ['tag', '-a', 'v1.0.0', '-m', 'release', snaps.baseSha]);
      const r3Res = await fetch(`${srv.url}/api/revision`);
      const r3 = (await r3Res.json()) as { revision: string };
      assert.notEqual(r3.revision, r1.revision);
    } finally {
      await srv.close();
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  it('v0.5.19: cold-start /api/snapshots returns 200 with null headSha, detached HEAD returns null headRef, and /gui/graph-state.js serves JS', async () => {
    const { startServer: startBuiltServer } = (await import(
      path.resolve('dist/service/server.js')
    )) as { startServer: typeof startServer };
    const emptyRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-cold-'));
    git(emptyRepo, ['init', '-b', 'main']);
    git(emptyRepo, ['lfs', 'install', '--local']);
    const srv = await startBuiltServer(emptyRepo, { port: 0 });
    try {
      const snapsRes = await fetch(`${srv.url}/api/snapshots`);
      assert.equal(snapsRes.status, 200);
      const snaps = (await snapsRes.json()) as {
        headSha: string | null;
        baseSha: string | null;
        headRef: string | null;
        snapshots: unknown[];
        edges: unknown[];
      };
      const revRes = await fetch(`${srv.url}/api/revision`);
      assert.equal(revRes.status, 200);
      const rev = (await revRes.json()) as { headSha: string | null };
      assert.equal(snaps.headSha, null);
      assert.equal(snaps.baseSha, null);
      assert.equal(snaps.headRef, 'refs/heads/main');
      assert.deepEqual(snaps.snapshots, []);
      assert.deepEqual(snaps.edges, []);
      assert.equal(snaps.headSha, rev.headSha);

      const jsRes = await fetch(`${srv.url}/gui/graph-state.js`);
      assert.equal(jsRes.status, 200);
      assert.match(jsRes.headers.get('content-type') ?? '', /text\/javascript/);
    } finally {
      await srv.close();
      fs.rmSync(emptyRepo, { recursive: true, force: true });
    }

    const detachedRepo = makeTempRepo();
    git(detachedRepo, ['checkout', '--detach']);
    const srv2 = await startServer(detachedRepo, { port: 0 });
    try {
      const snapsRes = await fetch(`${srv2.url}/api/snapshots`);
      assert.equal(snapsRes.status, 200);
      const snaps = (await snapsRes.json()) as { headSha: string | null; headRef: string | null };
      const revRes = await fetch(`${srv2.url}/api/revision`);
      const rev = (await revRes.json()) as { headSha: string | null };
      assert.equal(snaps.headRef, null);
      assert.equal(snaps.headSha, rev.headSha);
    } finally {
      await srv2.close();
      fs.rmSync(detachedRepo, { recursive: true, force: true });
    }
  });

  it('S1: createBoundedSet(2) evicts oldest and refreshes on has()', () => {
    const s = createBoundedSet(2);
    s.add('a');
    s.add('b');
    assert.equal(s.size, 2);
    assert.equal(s.has('a'), true); // refresh 'a', so 'b' is oldest
    s.add('c'); // evicts 'b'
    assert.equal(s.size, 2);
    assert.equal(s.has('a'), true);
    assert.equal(s.has('b'), false);
    assert.equal(s.has('c'), true);
  });

  it('S1: /api/media runs 0 ls-tree on Range, enforces error matrix, and survives aborted stream', async () => {
    const repo = makeTempRepo();
    const traceFile = path.join(os.tmpdir(), `vf-s1-media-${Date.now()}.log`);
    const env = { ...process.env, GIT_TRACE: traceFile };
    const sha = resolveCommit(repo, 'HEAD');
    const snap = readSnapshotAssets(repo, sha);
    const clip = snap.allAssets[0]!;
    fs.writeFileSync(traceFile, '');
    const srv = await startServer(repo, { port: 0, env });
    try {
      // Range request runs 0 ls-tree
      const rangeRes = await fetch(
        `${srv.url}/api/media?sha=${sha}&path=${encodeURIComponent(clip.path)}&oid=${clip.oid}`,
        { headers: { Range: 'bytes=0-3' } },
      );
      assert.equal(rangeRes.status, 206);
      assert.equal(await rangeRes.text(), '0123');
      const trace = fs.readFileSync(traceFile, 'utf8');
      assert.equal((trace.match(/git ls-tree/g) ?? []).length, 0);

      // Unsatisfiable range -> 416
      const badRange = await fetch(
        `${srv.url}/api/media?sha=${sha}&path=${encodeURIComponent(clip.path)}&oid=${clip.oid}`,
        { headers: { Range: 'bytes=9999-10000' } },
      );
      assert.equal(badRange.status, 416);

      // Path/OID mismatch -> 404 ASSET_NOT_FOUND
      const wrongOid = await fetch(
        `${srv.url}/api/media?sha=${sha}&path=${encodeURIComponent(clip.path)}&oid=${'a'.repeat(64)}`,
      );
      assert.equal(wrongOid.status, 404);
      assert.equal(((await wrongOid.json()) as { code: string }).code, 'ASSET_NOT_FOUND');

      // .videoflow/sources.json -> 404
      const vfPath = await fetch(
        `${srv.url}/api/media?sha=${sha}&path=${encodeURIComponent('.videoflow/sources.json')}&oid=${clip.oid}`,
      );
      assert.equal(vfPath.status, 404);

      // Traversal / non-canonical path -> 400
      const travPath = await fetch(
        `${srv.url}/api/media?sha=${sha}&path=${encodeURIComponent('a/../b')}&oid=${clip.oid}`,
      );
      assert.equal(travPath.status, 400);

      // Abort mid-stream -> next request still gets 200
      await new Promise<void>((resolve) => {
        const req = http.request(
          {
            hostname: '127.0.0.1',
            port: srv.port,
            path: `/api/media?sha=${sha}&path=${encodeURIComponent(clip.path)}&oid=${clip.oid}`,
          },
          (res) => {
            res.once('data', () => {
              req.destroy();
              resolve();
            });
          },
        );
        req.on('error', () => resolve());
        req.end();
      });
      const afterAbort = await fetch(
        `${srv.url}/api/media?sha=${sha}&path=${encodeURIComponent(clip.path)}&oid=${clip.oid}`,
      );
      assert.equal(afterAbort.status, 200);
      assert.equal((await afterAbort.text()).length, 16);

      // Corrupt object -> 409 OBJECT_CORRUPT
      const objPath = lfsObjectPath(repo, clip.oid);
      const origContent = fs.readFileSync(objPath);
      fs.writeFileSync(objPath, Buffer.from('corrupt'));
      const corruptRes = await fetch(
        `${srv.url}/api/media?sha=${sha}&path=${encodeURIComponent(clip.path)}&oid=${clip.oid}`,
      );
      assert.equal(corruptRes.status, 409);
      assert.equal(((await corruptRes.json()) as { code: string }).code, 'OBJECT_CORRUPT');

      // Missing object -> 404 OBJECT_MISSING
      fs.unlinkSync(objPath);
      const missingRes = await fetch(
        `${srv.url}/api/media?sha=${sha}&path=${encodeURIComponent(clip.path)}&oid=${clip.oid}`,
      );
      assert.equal(missingRes.status, 404);
      assert.equal(((await missingRes.json()) as { code: string }).code, 'OBJECT_MISSING');
      fs.writeFileSync(objPath, origContent);
    } finally {
      await srv.close();
      fs.rmSync(repo, { recursive: true, force: true });
      fs.rmSync(traceFile, { force: true });
    }
  });

  it('v0.5.23: /api/show compareTo diff, 400/404 validation, GIT_TRACE budgets, and release-applied rejects drops', async () => {
    const repo = makeTempRepo();
    const traceFile = path.join(os.tmpdir(), `vf-cmp-trace-${Date.now()}.log`);
    fs.writeFileSync(traceFile, '');
    const env = { ...process.env, GIT_TRACE: traceFile };
    const s1 = resolveCommit(repo, 'HEAD');
    fs.writeFileSync(path.join(repo, 'extra.bin'), Buffer.from('extra-bytes'));
    git(repo, ['add', 'extra.bin']);
    git(repo, ['commit', '-m', 'add extra']);
    const s2 = resolveCommit(repo, 'HEAD');
    const ws = computeWorkspaceId(repo);

    const srv = await startServer(repo, { port: 0, env });
    try {
      // Empty compareTo= -> 400
      const emptyCmp = await fetch(`${srv.url}/api/show?sha=${s2}&compareTo=`);
      assert.equal(emptyCmp.status, 400);

      // Invalid syntax compareTo -> 400
      const badCmp = await fetch(`${srv.url}/api/show?sha=${s2}&compareTo=bad..ref`);
      assert.equal(badCmp.status, 400);

      // Missing commit -> 404 COMMIT_NOT_FOUND
      const missingCmp = await fetch(`${srv.url}/api/show?sha=${s2}&compareTo=${'f'.repeat(40)}`);
      assert.equal(missingCmp.status, 404);
      assert.equal(((await missingCmp.json()) as { code: string }).code, 'COMMIT_NOT_FOUND');

      // compareTo === sha -> 1 ls-tree, all same
      fs.writeFileSync(traceFile, '');
      const sameRes = await fetch(`${srv.url}/api/show?sha=${s2}&compareTo=${s2}`);
      assert.equal(sameRes.status, 200);
      const sameBody = (await sameRes.json()) as { allAssets: Array<{ diffStatus: string }> };
      assert.ok(sameBody.allAssets.every((a) => a.diffStatus === 'same'));
      const sameTrace = fs.readFileSync(traceFile, 'utf8');
      assert.equal((sameTrace.match(/git ls-tree/g) ?? []).length, 1);

      // compareTo different commit -> <=2 ls-tree, <=1 git-common-dir
      fs.writeFileSync(traceFile, '');
      const diffRes = await fetch(`${srv.url}/api/show?sha=${s2}&compareTo=${s1}`);
      assert.equal(diffRes.status, 200);
      const diffBody = (await diffRes.json()) as { allAssets: Array<{ path: string; diffStatus: string }> };
      const byPath = new Map(diffBody.allAssets.map((a) => [a.path, a.diffStatus]));
      assert.equal(byPath.get('clip.bin'), 'same');
      assert.equal(byPath.get('extra.bin'), 'only_in_target');
      const diffTrace = fs.readFileSync(traceFile, 'utf8');
      assert.ok((diffTrace.match(/git ls-tree/g) ?? []).length <= 2);
      assert.ok((diffTrace.match(/git rev-parse --git-common-dir/g) ?? []).length <= 1);

      // release-applied rejects drops (G6)
      const relRes = await fetch(`${srv.url}/api/cart/release-applied`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: srv.url,
        },
        body: JSON.stringify({
          workspaceId: ws,
          items: [],
          drops: [{ path: 'extra.bin', expectedOid: '1'.repeat(64) }],
        }),
      });
      assert.equal(relRes.status, 400);
    } finally {
      await srv.close();
      fs.rmSync(repo, { recursive: true, force: true });
      fs.rmSync(traceFile, { force: true });
    }
  });

  it('v0.5.25 G1: /api/show compareTo returns onlyInBase, baseInvalid, baseLocalAvailable, swap symmetry, and GIT_TRACE budget', async () => {
    const repo = makeTempRepo();
    const traceFile = path.join(os.tmpdir(), `vf-v0525-cmp-trace-${Date.now()}.log`);
    fs.writeFileSync(traceFile, '');
    const env = { ...process.env, GIT_TRACE: traceFile };

    const writeInvalidPointer = (relPath: string) => {
      const tmp = path.join(repo, '.tmp-invalid-ptr');
      fs.writeFileSync(tmp, 'not-a-valid-lfs-pointer\n');
      const hash = git(repo, ['hash-object', '-w', tmp]).trim();
      fs.rmSync(tmp, { force: true });
      git(repo, ['update-index', '--add', '--cacheinfo', `100644,${hash},${relPath}`]);
    };

    // Build commit A
    fs.appendFileSync(path.join(repo, '.gitattributes'), '\n*.mp4 filter=lfs diff=lfs merge=lfs -text\n');
    fs.writeFileSync(path.join(repo, 'cmp-same.mp4'), Buffer.from('same-bytes'));
    fs.writeFileSync(path.join(repo, 'cmp-mod.mp4'), Buffer.from('mod-v1'));
    fs.writeFileSync(path.join(repo, 'cmp-del.mp4'), Buffer.from('del-bytes'));
    fs.writeFileSync(path.join(repo, 'bad-b.mp4'), Buffer.from('bad-b-valid-in-a'));
    git(repo, ['add', '.']);
    writeInvalidPointer('bad-a.mp4');
    git(repo, ['commit', '-m', 'commit A']);
    const shaA = resolveCommit(repo, 'HEAD');

    // Capture A's OIDs for mod and del so we can remove their local LFS objects
    const aModPointer = git(repo, ['show', `${shaA}:cmp-mod.mp4`]);
    const aDelPointer = git(repo, ['show', `${shaA}:cmp-del.mp4`]);
    const parseOid = (ptr: string): string => /oid sha256:([0-9a-f]{64})/.exec(ptr)![1]!;
    const aModOid = parseOid(aModPointer);
    const aDelOid = parseOid(aDelPointer);

    // Build commit B
    fs.rmSync(path.join(repo, 'cmp-del.mp4'));
    fs.writeFileSync(path.join(repo, 'cmp-mod.mp4'), Buffer.from('mod-v2'));
    fs.writeFileSync(path.join(repo, 'cmp-add.mp4'), Buffer.from('add-bytes'));
    fs.writeFileSync(path.join(repo, 'bad-a.mp4'), Buffer.from('bad-a-valid-in-b'));
    git(repo, ['add', '-A']);
    writeInvalidPointer('bad-b.mp4');
    git(repo, ['commit', '-m', 'commit B']);
    const shaB = resolveCommit(repo, 'HEAD');

    // Remove A's local LFS objects for modified and deleted items
    fs.unlinkSync(lfsObjectPath(repo, aModOid));
    fs.unlinkSync(lfsObjectPath(repo, aDelOid));

    const srv = await startServer(repo, { port: 0, env });
    try {
      // Without compareTo: old shape (no onlyInBase, no baseInvalid)
      const plainRes = await fetch(`${srv.url}/api/show?sha=${shaB}`);
      assert.equal(plainRes.status, 200);
      const plainBody = (await plainRes.json()) as Record<string, unknown>;
      assert.equal('onlyInBase' in plainBody, false);
      assert.equal('baseInvalid' in plainBody, false);

      // Same SHA: all same, onlyInBase=[], baseInvalid copies invalid, 1 each git command
      fs.writeFileSync(traceFile, '');
      const sameRes = await fetch(`${srv.url}/api/show?sha=${shaB}&compareTo=${shaB}`);
      assert.equal(sameRes.status, 200);
      const sameBody = (await sameRes.json()) as {
        allAssets: Array<{ diffStatus: string }>;
        onlyInBase: unknown[];
        invalid: Array<{ path: string; reason: string }>;
        baseInvalid: Array<{ path: string; reason: string }>;
      };
      assert.ok(sameBody.allAssets.every((a) => a.diffStatus === 'same'));
      assert.deepEqual(sameBody.onlyInBase, []);
      assert.deepEqual(sameBody.baseInvalid, sameBody.invalid);
      const sameTrace = fs.readFileSync(traceFile, 'utf8');
      assert.equal((sameTrace.match(/git ls-tree/g) ?? []).length, 1);
      assert.equal((sameTrace.match(/git check-attr/g) ?? []).length, 1);
      assert.equal((sameTrace.match(/git cat-file --batch/g) ?? []).length, 1);

      // A -> B (sha=B, compareTo=A)
      fs.writeFileSync(traceFile, '');
      const abRes = await fetch(`${srv.url}/api/show?sha=${shaB}&compareTo=${shaA}`);
      assert.equal(abRes.status, 200);
      const abBody = (await abRes.json()) as {
        allAssets: Array<{
          path: string;
          diffStatus: string;
          localAvailable: boolean;
          baseOid?: string;
          baseSize?: number;
          baseLocalAvailable?: boolean;
        }>;
        onlyInBase: Array<{ path: string; localAvailable: boolean }>;
        invalid: Array<{ path: string; reason: string }>;
        baseInvalid: Array<{ path: string; reason: string }>;
      };
      const abMap = new Map(abBody.allAssets.map((a) => [a.path, a]));
      assert.equal(abMap.get('cmp-same.mp4')?.diffStatus, 'same');
      assert.equal(abMap.get('cmp-add.mp4')?.diffStatus, 'only_in_target');
      const abMod = abMap.get('cmp-mod.mp4');
      assert.equal(abMod?.diffStatus, 'modified');
      assert.equal(abMod?.localAvailable, true);
      assert.equal(abMod?.baseOid, aModOid);
      assert.equal(abMod?.baseLocalAvailable, false);
      // onlyInBase includes cmp-del.mp4 (localAvailable: false) and excludes bad-b.mp4 (invalid in B)
      const onlyPaths = abBody.onlyInBase.map((a) => a.path);
      assert.ok(onlyPaths.includes('cmp-del.mp4'));
      assert.equal(abBody.onlyInBase.find((a) => a.path === 'cmp-del.mp4')?.localAvailable, false);
      assert.equal(onlyPaths.includes('bad-b.mp4'), false);
      assert.deepEqual(
        abBody.baseInvalid.map((i) => i.path),
        ['bad-a.mp4'],
      );
      assert.deepEqual(
        abBody.invalid.map((i) => i.path),
        ['bad-b.mp4'],
      );
      const diffTrace = fs.readFileSync(traceFile, 'utf8');
      assert.ok((diffTrace.match(/git ls-tree/g) ?? []).length <= 2);
      assert.ok((diffTrace.match(/git check-attr/g) ?? []).length <= 2);
      assert.ok((diffTrace.match(/git cat-file --batch/g) ?? []).length <= 2);

      // Swap symmetry: B -> A (sha=A, compareTo=B)
      const baRes = await fetch(`${srv.url}/api/show?sha=${shaA}&compareTo=${shaB}`);
      assert.equal(baRes.status, 200);
      const baBody = (await baRes.json()) as {
        allAssets: Array<{ path: string; diffStatus: string }>;
        onlyInBase: Array<{ path: string }>;
      };
      const baMap = new Map(baBody.allAssets.map((a) => [a.path, a.diffStatus]));
      assert.equal(baMap.get('cmp-del.mp4'), 'only_in_target');
      assert.ok(baBody.onlyInBase.map((a) => a.path).includes('cmp-add.mp4'));
    } finally {
      await srv.close();
      fs.rmSync(repo, { recursive: true, force: true });
      fs.rmSync(traceFile, { force: true });
    }
  });
});
