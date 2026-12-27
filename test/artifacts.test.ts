import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  artifactExt,
  classifyTextArtifacts,
  isArtifactRootAllowed,
  isSensitiveArtifactPath,
  MAX_TEXT_ARTIFACT_BYTES,
} from '../src/git/artifacts.js';
import { startServer } from '../src/service/server.js';

function makeTempDir(prefix = 'vf-artifacts-'): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

function makeLfsPointer(content: Buffer): { pointer: string; oid: string; size: number } {
  const oid = crypto.createHash('sha256').update(content).digest('hex');
  const pointer = [
    'version https://git-lfs.github.com/spec/v1',
    `oid sha256:${oid}`,
    `size ${content.length}`,
    '',
  ].join('\n');
  return { pointer, oid, size: content.length };
}

function writeFile(repo: string, relPath: string, data: string | Buffer): void {
  const full = path.join(repo, relPath);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, data);
}

function createArtifactRepo(): { repo: string; sha: string; missingSha: string } {
  const repo = makeTempDir();
  git(repo, ['init', '-b', 'main']);
  git(repo, ['config', 'user.name', 'Test User']);
  git(repo, ['config', 'user.email', 'test@example.com']);

  writeFile(
    repo,
    '.gitattributes',
    'clips/*.mp4 filter=lfs diff=lfs merge=lfs -text\nartifacts/a.json filter=lfs diff=lfs merge=lfs -text\n',
  );

  // Valid LFS media pointer
  const mp4 = Buffer.from('fake-mp4-data');
  const mp4Ptr = makeLfsPointer(mp4);
  writeFile(repo, 'clips/a.mp4', mp4Ptr.pointer);
  const objDir = path.join(repo, '.git', 'lfs', 'objects', mp4Ptr.oid.slice(0, 2), mp4Ptr.oid.slice(2, 4));
  fs.mkdirSync(objDir, { recursive: true });
  fs.writeFileSync(path.join(objDir, mp4Ptr.oid), mp4);

  // LFS-tracked JSON inside artifacts/ (must be excluded from textArtifacts)
  const lfsJson = Buffer.from('{"big":true}');
  writeFile(repo, 'artifacts/a.json', makeLfsPointer(lfsJson).pointer);

  // Allowed text artifacts
  writeFile(repo, '.videoflow/sources.json', '{"version":1,"sources":[]}\n');
  writeFile(repo, 'artifacts/notes.md', '# Notes\nHello\n');
  writeFile(repo, 'artifacts/a-first.txt', 'first\n');
  writeFile(repo, 'artifacts/big.txt', 'x'.repeat(MAX_TEXT_ARTIFACT_BYTES + 1024));
  writeFile(repo, 'artifacts/nul.json', Buffer.from([0x7b, 0x00, 0x7d]));
  writeFile(repo, 'artifacts/badutf8.json', Buffer.from([0x7b, 0xff, 0xfe, 0x7d]));

  // Disallowed / sensitive files
  writeFile(repo, 'README.md', '# Readme\n');
  writeFile(repo, 'docs/a.md', '# Doc\n');
  writeFile(repo, '.multica/environments.toml', 'name = "dev"\n');
  writeFile(repo, 'artifacts/.env', 'SECRET=1\n');
  writeFile(repo, 'artifacts/x.pem', 'PEM\n');
  writeFile(repo, 'artifacts/x.key', 'KEY\n');
  writeFile(repo, 'artifacts/credentials.json', '{"token":"x"}\n');
  writeFile(repo, 'artifacts/run.sh', '#!/bin/sh\necho hi\n');

  git(repo, ['add', '.']);
  git(repo, ['commit', '-m', 'seed artifacts']);
  const sha = git(repo, ['rev-parse', 'HEAD']);
  const missingSha = sha.startsWith('0') ? '1' + sha.slice(1) : '0' + sha.slice(1);
  return { repo, sha, missingSha };
}

test('pure artifact helpers and classifier', () => {
  assert.equal(isArtifactRootAllowed('artifacts/a.md'), true);
  assert.equal(isArtifactRootAllowed('.videoflow/sources.json'), true);
  assert.equal(isArtifactRootAllowed('docs/a.md'), false);
  assert.equal(isArtifactRootAllowed('README.md'), false);

  assert.equal(isSensitiveArtifactPath('artifacts/.env'), true);
  assert.equal(isSensitiveArtifactPath('artifacts/.env.local'), true);
  assert.equal(isSensitiveArtifactPath('artifacts/x.pem'), true);
  assert.equal(isSensitiveArtifactPath('artifacts/x.key'), true);
  assert.equal(isSensitiveArtifactPath('artifacts/id_rsa'), true);
  assert.equal(isSensitiveArtifactPath('artifacts/id_ed25519'), true);
  assert.equal(isSensitiveArtifactPath('artifacts/credentials.json'), true);
  assert.equal(isSensitiveArtifactPath('artifacts/.ssh/config'), true);
  assert.equal(isSensitiveArtifactPath('.multica/environments.toml'), true);
  assert.equal(isSensitiveArtifactPath('artifacts/notes.md'), false);

  assert.equal(artifactExt('artifacts/Notes.MD'), '.md');
  assert.equal(artifactExt('artifacts/noext'), '');

  const attrs = new Map<string, boolean>([['artifacts/lfs.json', true]]);
  const list = classifyTextArtifacts(
    [
      { path: '.videoflow/sources.json', mode: '100644', type: 'blob', blobSha: '1', blobSize: 10 },
      { path: 'artifacts/z.txt', mode: '100644', type: 'blob', blobSha: '2', blobSize: 5 },
      { path: 'artifacts/a.md', mode: '100644', type: 'blob', blobSha: '3', blobSize: MAX_TEXT_ARTIFACT_BYTES + 1 },
      { path: 'artifacts/link.md', mode: '120000', type: 'blob', blobSha: '4', blobSize: 5 },
      { path: 'artifacts/lfs.json', mode: '100644', type: 'blob', blobSha: '5', blobSize: 10 },
      { path: 'artifacts/tree.md', mode: '040000', type: 'tree', blobSha: '6', blobSize: 0 },
      { path: 'artifacts/run.sh', mode: '100755', type: 'blob', blobSha: '7', blobSize: 10 },
    ],
    attrs,
  );

  assert.deepEqual(
    list.map((x) => ({ path: x.path, previewable: x.previewable, reason: x.reason })),
    [
      { path: 'artifacts/a.md', previewable: false, reason: 'ARTIFACT_TOO_LARGE' },
      { path: 'artifacts/z.txt', previewable: true, reason: undefined },
      { path: '.videoflow/sources.json', previewable: true, reason: undefined },
    ],
  );
});

test('/api/show includes textArtifacts with single ls-tree and excludes LFS/videoflow properly', async () => {
  const { repo, sha } = createArtifactRepo();
  const traceFile = path.join(repo, '.git-trace-show.log');
  let srv: Awaited<ReturnType<typeof startServer>> | undefined;
  try {
    srv = await startServer(repo, {
      port: 0,
      env: { ...process.env, GIT_TRACE: traceFile },
    });
    const res = await fetch(`${srv.url}/api/show?sha=${sha}`);
    assert.equal(res.status, 200);
    const body = (await res.json()) as {
      allAssets: Array<{ path: string }>;
      textArtifacts: Array<{ path: string; previewable: boolean; reason?: string }>;
    };

    const assetPaths = body.allAssets.map((a) => a.path);
    assert.ok(assetPaths.includes('clips/a.mp4'));
    assert.ok(!assetPaths.includes('.videoflow/sources.json'));

    const textPaths = body.textArtifacts.map((a) => a.path);
    assert.ok(textPaths.includes('artifacts/notes.md'));
    assert.ok(textPaths.includes('.videoflow/sources.json'));
    assert.ok(!textPaths.includes('artifacts/a.json'));
    assert.ok(!textPaths.includes('artifacts/run.sh'));
    assert.ok(!textPaths.includes('README.md'));
    assert.ok(textPaths.indexOf('artifacts/a-first.txt') < textPaths.indexOf('artifacts/notes.md'));
    assert.ok(textPaths.indexOf('artifacts/notes.md') < textPaths.indexOf('.videoflow/sources.json'));

    const big = body.textArtifacts.find((a) => a.path === 'artifacts/big.txt');
    assert.equal(big?.previewable, false);
    assert.equal(big?.reason, 'ARTIFACT_TOO_LARGE');

    const trace = fs.readFileSync(traceFile, 'utf8');
    const lsTreeCount = trace.split(/\r?\n/).filter((l) => l.includes('ls-tree')).length;
    assert.equal(lsTreeCount, 1);
  } finally {
    await srv?.close();
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('GET /api/artifact full error matrix, headers, readOnly, and auth', async () => {
  const { repo, sha, missingSha } = createArtifactRepo();
  let srv: Awaited<ReturnType<typeof startServer>> | undefined;
  let authSrv: Awaited<ReturnType<typeof startServer>> | undefined;
  try {
    srv = await startServer(repo, { port: 0, readOnly: true });

    const assertHeaders = (res: Response) => {
      assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(res.headers.get('cache-control'), 'no-store');
      assert.match(res.headers.get('content-type') ?? '', /^application\/json; charset=utf-8/i);
    };

    // 200 success (with readOnly: true)
    const okRes = await fetch(`${srv.url}/api/artifact?sha=${sha}&path=artifacts/notes.md`);
    assert.equal(okRes.status, 200);
    assertHeaders(okRes);
    const okBody = (await okRes.json()) as { sha: string; path: string; ext: string; content: string };
    assert.equal(okBody.sha, sha);
    assert.equal(okBody.path, 'artifacts/notes.md');
    assert.equal(okBody.ext, '.md');
    assert.equal(okBody.content, '# Notes\nHello\n');

    // 403 forbidden paths
    const forbiddenPaths = [
      'README.md',
      'docs/a.md',
      'footage/notes.txt',
      '.multica/environments.toml',
      'artifacts/.env',
      'artifacts/x.pem',
      'artifacts/x.key',
      'artifacts/credentials.json',
      'artifacts/a.json',
      'artifacts/run.sh',
    ];
    for (const p of forbiddenPaths) {
      const r = await fetch(`${srv.url}/api/artifact?sha=${sha}&path=${encodeURIComponent(p)}`);
      assert.equal(r.status, 403, `expected 403 for ${p}, got ${r.status}`);
      assertHeaders(r);
      const b = (await r.json()) as { code: string };
      assert.equal(b.code, 'ARTIFACT_FORBIDDEN', `expected ARTIFACT_FORBIDDEN for ${p}`);
    }

    // 400 invalid path / non-canonical / invalid sha
    for (const badPath of ['../x', 'artifacts/./notes.md']) {
      const r = await fetch(`${srv.url}/api/artifact?sha=${sha}&path=${encodeURIComponent(badPath)}`);
      assert.equal(r.status, 400, `expected 400 for ${badPath}`);
      assertHeaders(r);
      const b = (await r.json()) as { code: string };
      assert.equal(b.code, 'INVALID_PATH');
    }

    const badShaRes = await fetch(`${srv.url}/api/artifact?sha=not-a-sha&path=artifacts/notes.md`);
    assert.equal(badShaRes.status, 400);
    assertHeaders(badShaRes);
    assert.equal(((await badShaRes.json()) as { code: string }).code, 'INVALID_REQUEST');

    // 404 missing commit and missing path
    const missCommit = await fetch(`${srv.url}/api/artifact?sha=${missingSha}&path=artifacts/notes.md`);
    assert.equal(missCommit.status, 404);
    assertHeaders(missCommit);
    assert.equal(((await missCommit.json()) as { code: string }).code, 'ARTIFACT_NOT_FOUND');

    const missPath = await fetch(`${srv.url}/api/artifact?sha=${sha}&path=artifacts/missing.md`);
    assert.equal(missPath.status, 404);
    assertHeaders(missPath);
    assert.equal(((await missPath.json()) as { code: string }).code, 'ARTIFACT_NOT_FOUND');

    // 422 oversize
    const bigRes = await fetch(`${srv.url}/api/artifact?sha=${sha}&path=artifacts/big.txt`);
    assert.equal(bigRes.status, 422);
    assertHeaders(bigRes);
    assert.equal(((await bigRes.json()) as { code: string }).code, 'ARTIFACT_TOO_LARGE');

    // 415 binary / invalid utf-8
    for (const binPath of ['artifacts/nul.json', 'artifacts/badutf8.json']) {
      const r = await fetch(`${srv.url}/api/artifact?sha=${sha}&path=${encodeURIComponent(binPath)}`);
      assert.equal(r.status, 415, `expected 415 for ${binPath}`);
      assertHeaders(r);
      assert.equal(((await r.json()) as { code: string }).code, 'NOT_TEXT');
    }

    // 401 with accessToken set
    authSrv = await startServer(repo, { port: 0, accessToken: 'secret-token' });
    const unauth = await fetch(`${authSrv.url}/api/artifact?sha=${sha}&path=artifacts/notes.md`);
    assert.equal(unauth.status, 401);
  } finally {
    await authSrv?.close();
    await srv?.close();
    fs.rmSync(repo, { recursive: true, force: true });
  }
});
