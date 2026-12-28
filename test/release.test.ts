import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { pathToFileURL } from 'node:url';
import { computeWorkspaceId } from '../src/features/cart/index.js';
import { LockedError, ReleaseError, VideoFlowError, EXIT_CODE } from '../src/errors.js';
import {
  createReleaseTag,
  previewRelease,
  ReleasePreviewError,
  validateReleaseRequest,
} from '../src/git/release.js';
import { buildReleaseGraph, MAX_RELEASES } from '../src/features/graph/index.js';
import { listSnapshots } from '../src/git/snapshots.js';
import { errorToStatus, startServer } from '../src/service/server.js';

const loadI18n = async () =>
  import(pathToFileURL(path.resolve('src/gui/i18n.js')).href);

const TEST_ENV: NodeJS.ProcessEnv = {
  ...process.env,
  GIT_AUTHOR_NAME: 'Test',
  GIT_AUTHOR_EMAIL: 'test@example.com',
  GIT_COMMITTER_NAME: 'Test',
  GIT_COMMITTER_EMAIL: 'test@example.com',
};

function git(cwd: string, args: string[], input?: string): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: TEST_ENV,
    input,
  }).trim();
}

function makeTempRepo(): { dir: string; sha: string; workspaceId: string; cleanup: () => void } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-release-test-'));
  git(dir, ['init', '-b', 'main']);
  fs.writeFileSync(path.join(dir, 'a.txt'), 'hello\n');
  git(dir, ['add', '.']);
  git(dir, ['commit', '-m', 'init']);
  const sha = git(dir, ['rev-parse', 'HEAD']);
  const workspaceId = computeWorkspaceId(dir, TEST_ENV);
  return {
    dir,
    sha,
    workspaceId,
    cleanup: () => fs.rmSync(dir, { recursive: true, force: true }),
  };
}

async function postRelease(url: string, body: unknown, headers: Record<string, string> = {}) {
  return fetch(`${url}/api/release`, {
    method: 'POST',
    headers: {
      Origin: url,
      'Content-Type': 'application/json',
      ...headers,
    },
    body: JSON.stringify(body),
  });
}

describe('validateReleaseRequest', () => {
  it('accepts valid payload and rejects unknown keys or bad types', () => {
    const ok = validateReleaseRequest({ workspaceId: 'ws', sha: 'a'.repeat(40), tag: 'v1.0.0', message: 'hi' });
    assert.deepEqual(ok, { workspaceId: 'ws', sha: 'a'.repeat(40), tag: 'v1.0.0', message: 'hi' });

    assert.throws(() => validateReleaseRequest(null), ReleaseError);
    assert.throws(() => validateReleaseRequest({ workspaceId: 'ws', sha: 'a'.repeat(40), tag: 'v1', extra: 1 }), (err: unknown) => {
      return err instanceof ReleaseError && err.code === 'INVALID_REQUEST' && err.httpStatus === 400;
    });
    assert.throws(() => validateReleaseRequest({ workspaceId: 'ws', sha: 'a'.repeat(40), tag: 123 }), (err: unknown) => {
      return err instanceof ReleaseError && err.code === 'INVALID_REQUEST' && err.httpStatus === 400;
    });
    assert.throws(() => validateReleaseRequest({ workspaceId: 'ws', sha: 'a'.repeat(40), tag: 'v1', message: 42 }), (err: unknown) => {
      return err instanceof ReleaseError && err.code === 'INVALID_REQUEST' && err.httpStatus === 400;
    });
  });
});

describe('createReleaseTag & POST /api/release', () => {
  it('creates an annotated tag visible in buildReleaseGraph and listSnapshots (#1)', async () => {
    const repo = makeTempRepo();
    const srv = await startServer(repo.dir, { port: 0, env: TEST_ENV });
    try {
      const res = await postRelease(srv.url, {
        workspaceId: repo.workspaceId,
        sha: repo.sha,
        tag: 'v1.0.0',
        message: 'First release',
      });
      assert.equal(res.status, 200);
      const data = await res.json() as { tag: string; sha: string; tagOid: string };
      assert.equal(data.tag, 'v1.0.0');
      assert.equal(data.sha, repo.sha);
      assert.equal(git(repo.dir, ['cat-file', '-t', data.tagOid]), 'tag');

      const graph = buildReleaseGraph(repo.dir, TEST_ENV);
      const node = graph.nodes.find((n) => n.tag === 'v1.0.0');
      assert.ok(node);
      assert.equal(node.tagOid, data.tagOid);
      assert.equal(node.sha, repo.sha);

      const snaps = listSnapshots(repo.dir, TEST_ENV);
      assert.ok(snaps.snapshots.some((s) => s.sha === repo.sha));
    } finally {
      await srv.close();
      repo.cleanup();
    }
  });

  it('defaults blank message to Release <tag> (#2)', async () => {
    const repo = makeTempRepo();
    try {
      const res = await createReleaseTag(
        repo.dir,
        { workspaceId: repo.workspaceId, sha: repo.sha, tag: 'v0.1.0', message: '   ' },
        { env: TEST_ENV },
      );
      const msg = git(repo.dir, ['tag', '-l', '--format=%(contents:subject)', res.tag]);
      assert.equal(msg, 'Release v0.1.0');
    } finally {
      repo.cleanup();
    }
  });

  it('rejects invalid tag names and invalid commits (#3, #4)', async () => {
    const repo = makeTempRepo();
    try {
      const badTags = ['', '-bad', 'v1..0', 'v1.lock', 'v1/', 'v 1', 'v^1', 'v:1', 'v?1', 'v*1', 'v[1', 'v\\1', 'v\u00011'];
      for (const bad of badTags) {
        await assert.rejects(
          () => createReleaseTag(repo.dir, { workspaceId: repo.workspaceId, sha: repo.sha, tag: bad }, { env: TEST_ENV }),
          (err: unknown) => err instanceof ReleaseError && err.code === 'INVALID_TAG_NAME' && err.httpStatus === 400,
          `expected INVALID_TAG_NAME for ${JSON.stringify(bad)}`,
        );
      }

      const blobSha = git(repo.dir, ['hash-object', '-w', '--stdin'], 'just a blob\n');
      const missingSha = repo.sha.replace(/^./, repo.sha[0] === '0' ? '1' : '0');
      const upperSha = repo.sha.toUpperCase();
      for (const badSha of ['not-a-sha', missingSha, blobSha, upperSha]) {
        await assert.rejects(
          () => createReleaseTag(repo.dir, { workspaceId: repo.workspaceId, sha: badSha, tag: 'v1.0.0' }, { env: TEST_ENV }),
          (err: unknown) => err instanceof ReleaseError && err.code === 'INVALID_COMMIT' && err.httpStatus === 400,
          `expected INVALID_COMMIT for ${JSON.stringify(badSha)}`,
        );
      }

      await assert.rejects(
        () => createReleaseTag(
          repo.dir,
          { workspaceId: repo.workspaceId, sha: repo.sha, tag: 'v1.0.0', message: 'x'.repeat(5000) },
          { env: TEST_ENV },
        ),
        (err: unknown) => err instanceof ReleaseError && err.code === 'INVALID_REQUEST' && err.httpStatus === 400,
      );
    } finally {
      repo.cleanup();
    }
  });

  it('serializes concurrent requests for the same tag: one 200 and one 409 TAG_EXISTS (#5)', async () => {
    const repo = makeTempRepo();
    const srv = await startServer(repo.dir, { port: 0, env: TEST_ENV });
    try {
      const payload = { workspaceId: repo.workspaceId, sha: repo.sha, tag: 'v2.0.0' };
      const [r1, r2] = await Promise.all([postRelease(srv.url, payload), postRelease(srv.url, payload)]);
      const statuses = [r1.status, r2.status].sort((a, b) => a - b);
      assert.deepEqual(statuses, [200, 409]);
      const failed = r1.status === 409 ? r1 : r2;
      const body = await failed.json() as { code: string };
      assert.equal(body.code, 'TAG_EXISTS');
    } finally {
      await srv.close();
      repo.cleanup();
    }
  });

  it('rejects existing annotated and lightweight tags with 409 TAG_EXISTS (#4)', async () => {
    const repo = makeTempRepo();
    const srv = await startServer(repo.dir, { port: 0, env: TEST_ENV });
    try {
      git(repo.dir, ['tag', '-a', 'v-annotated', '-m', 'existing annotated']);
      git(repo.dir, ['tag', 'v-light']);

      for (const tag of ['v-annotated', 'v-light']) {
        const res = await postRelease(srv.url, { workspaceId: repo.workspaceId, sha: repo.sha, tag });
        assert.equal(res.status, 409);
        assert.equal(((await res.json()) as { code: string }).code, 'TAG_EXISTS');
      }

      const extraRes = await postRelease(srv.url, {
        workspaceId: repo.workspaceId,
        sha: repo.sha,
        tag: 'v-extra',
        unexpected: true,
      });
      assert.equal(extraRes.status, 400);
      assert.equal(((await extraRes.json()) as { code: string }).code, 'INVALID_REQUEST');
    } finally {
      await srv.close();
      repo.cleanup();
    }
  });

  it('rejects tag name conflicting with existing branch (#6)', async () => {
    const repo = makeTempRepo();
    try {
      git(repo.dir, ['branch', 'v1.0.0']);
      await assert.rejects(
        () => createReleaseTag(repo.dir, { workspaceId: repo.workspaceId, sha: repo.sha, tag: 'v1.0.0' }, { env: TEST_ENV }),
        (err: unknown) => err instanceof ReleaseError && err.code === 'TAG_NAME_CONFLICT' && err.httpStatus === 409,
      );
    } finally {
      repo.cleanup();
    }
  });

  it('rejects when MAX_RELEASES annotated tags already exist (#7)', async () => {
    const repo = makeTempRepo();
    try {
      const tagContent = `object ${repo.sha}\ntype commit\ntag bulk\ntagger Test <test@example.com> 1700000000 +0000\n\nbulk\n`;
      const tagOid = git(repo.dir, ['mktag'], tagContent);
      const lines: string[] = [];
      for (let i = 0; i < MAX_RELEASES; i++) {
        lines.push(`create refs/tags/r-${i} ${tagOid}`);
      }
      git(repo.dir, ['update-ref', '--stdin'], `${lines.join('\n')}\n`);

      await assert.rejects(
        () => createReleaseTag(repo.dir, { workspaceId: repo.workspaceId, sha: repo.sha, tag: 'r-overflow' }, { env: TEST_ENV }),
        (err: unknown) => err instanceof ReleaseError && err.code === 'TOO_MANY_RELEASES' && err.httpStatus === 409,
      );
    } finally {
      repo.cleanup();
    }
  });

  it('rejects workspaceId mismatch (#8) and cross-origin (#10)', async () => {
    const repo = makeTempRepo();
    const srv = await startServer(repo.dir, { port: 0, env: TEST_ENV });
    try {
      const mismatchRes = await postRelease(srv.url, {
        workspaceId: 'wrong-workspace',
        sha: repo.sha,
        tag: 'v1.0.0',
      });
      assert.equal(mismatchRes.status, 409);
      assert.equal(((await mismatchRes.json()) as { code: string }).code, 'WORKSPACE_MISMATCH');

      const csrfRes = await postRelease(
        srv.url,
        { workspaceId: repo.workspaceId, sha: repo.sha, tag: 'v1.0.0' },
        { Origin: 'http://evil.example' },
      );
      assert.equal(csrfRes.status, 403);
      assert.equal(((await csrfRes.json()) as { code: string }).code, 'FORBIDDEN');
    } finally {
      await srv.close();
      repo.cleanup();
    }
  });

  it('does not modify HEAD, symbolic-ref, or worktree when detached (#9)', async () => {
    const repo = makeTempRepo();
    try {
      git(repo.dir, ['checkout', '--detach', repo.sha]);
      const headBefore = git(repo.dir, ['rev-parse', 'HEAD']);
      const statusBefore = git(repo.dir, ['status', '--porcelain']);
      const symBefore = (() => {
        try {
          return git(repo.dir, ['symbolic-ref', '-q', 'HEAD']);
        } catch {
          return null;
        }
      })();

      await createReleaseTag(repo.dir, { workspaceId: repo.workspaceId, sha: repo.sha, tag: 'v1.0.0' }, { env: TEST_ENV });

      assert.equal(git(repo.dir, ['rev-parse', 'HEAD']), headBefore);
      assert.equal(git(repo.dir, ['status', '--porcelain']), statusBefore);
      const symAfter = (() => {
        try {
          return git(repo.dir, ['symbolic-ref', '-q', 'HEAD']);
        } catch {
          return null;
        }
      })();
      assert.equal(symAfter, symBefore);
    } finally {
      repo.cleanup();
    }
  });

  it('has matching i18n keys in zh-CN and en-US with fallback (#11)', async () => {
    const { MESSAGES, t } = await loadI18n();
    const requiredKeys = [
      'release.button',
      'release.title',
      'release.target',
      'release.existingTags',
      'release.noTags',
      'release.tagLabel',
      'release.tagPlaceholder',
      'release.tagRequired',
      'release.messageLabel',
      'release.messagePlaceholder',
      'release.cancel',
      'release.confirm',
      'release.ok',
      'release.refreshFailed',
      'release.retryRefresh',
      'error.INVALID_TAG_NAME',
      'error.TAG_EXISTS',
      'error.TAG_NAME_CONFLICT',
      'error.TOO_MANY_RELEASES',
      'error.WORKSPACE_MISMATCH',
      'error.LOCKED',
      'error.RELEASE_FAILED',
    ];
    for (const key of requiredKeys) {
      assert.equal(Object.prototype.hasOwnProperty.call(MESSAGES['zh-CN'], key), true, `missing zh-CN key: ${key}`);
      assert.equal(Object.prototype.hasOwnProperty.call(MESSAGES['en-US'], key), true, `missing en-US key: ${key}`);
    }
    assert.equal(t('release.button', {}, 'fr-FR'), MESSAGES['zh-CN']['release.button']);
  });
});

function makeLfsRepo(): { dir: string; sha: string; workspaceId: string; cleanup: () => void } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-rel-preview-'));
  git(dir, ['init', '-b', 'main']);
  git(dir, ['lfs', 'install', '--local']);
  fs.writeFileSync(path.join(dir, '.gitattributes'), '*.bin filter=lfs diff=lfs merge=lfs -text\n');
  fs.writeFileSync(path.join(dir, 'a.bin'), Buffer.from('asset-a-v1-bytes'));
  git(dir, ['add', '.gitattributes', 'a.bin']);
  git(dir, ['commit', '-m', 'c1']);
  const sha = git(dir, ['rev-parse', 'HEAD']);
  const workspaceId = computeWorkspaceId(dir, TEST_ENV);
  return {
    dir,
    sha,
    workspaceId,
    cleanup: () => fs.rmSync(dir, { recursive: true, force: true }),
  };
}

describe('previewRelease, GET /api/release/preview, and errorToStatus (P1-P11)', () => {
  it('P1-P4: handles 0 bases, 1 base diff, multiple baselines union, and excludes target tag', () => {
    const repo = makeLfsRepo();
    try {
      // P1: no upstream tag -> baseTags:[], all assets added
      const p1 = previewRelease(repo.dir, repo.sha, { env: TEST_ENV });
      assert.deepEqual(p1.baseTags, []);
      assert.equal(p1.multipleBaselines, false);
      assert.equal(p1.summary.added, 1);
      assert.equal(p1.summary.modified, 0);
      assert.equal(p1.summary.deleted, 0);
      assert.equal(p1.summary.unchanged, 0);

      // P4: tag on target itself is excluded from baseTags
      git(repo.dir, ['tag', '-a', 'v1', '-m', 'v1']);
      const p4 = previewRelease(repo.dir, repo.sha, { env: TEST_ENV });
      assert.deepEqual(p4.baseTags, []);

      // P2: one upstream tag -> added/modified/deleted/unchanged
      fs.writeFileSync(path.join(repo.dir, 'b.bin'), Buffer.from('asset-b-v1-bytes'));
      fs.writeFileSync(path.join(repo.dir, 'c.bin'), Buffer.from('asset-c-v1-bytes'));
      git(repo.dir, ['add', 'b.bin', 'c.bin']);
      git(repo.dir, ['commit', '-m', 'c2']);
      const c2 = git(repo.dir, ['rev-parse', 'HEAD']);
      const p2 = previewRelease(repo.dir, c2, { env: TEST_ENV });
      assert.deepEqual(p2.baseTags.map((b) => b.tag), ['v1']);
      assert.equal(p2.multipleBaselines, false);
      assert.equal(p2.summary.unchanged, 1);
      assert.equal(p2.summary.added, 2);

      // Modify a.bin, delete c.bin
      fs.writeFileSync(path.join(repo.dir, 'a.bin'), Buffer.from('asset-a-v2-bytes'));
      fs.unlinkSync(path.join(repo.dir, 'c.bin'));
      git(repo.dir, ['add', '-A']);
      git(repo.dir, ['commit', '-m', 'c3']);
      const c3 = git(repo.dir, ['rev-parse', 'HEAD']);
      git(repo.dir, ['tag', '-a', 'v2', '-m', 'v2', c2]);
      const p2b = previewRelease(repo.dir, c3, { env: TEST_ENV });
      assert.deepEqual(p2b.baseTags.map((b) => b.tag), ['v2']);
      assert.equal(p2b.summary.modified, 1);
      assert.equal(p2b.summary.deleted, 1);
      assert.equal(p2b.summary.unchanged, 1);

      // P3: merge of two tagged branches -> multipleBaselines:true
      git(repo.dir, ['checkout', '-b', 'side', c2]);
      fs.writeFileSync(path.join(repo.dir, 'd.bin'), Buffer.from('asset-d-side'));
      git(repo.dir, ['add', 'd.bin']);
      git(repo.dir, ['commit', '-m', 'side1']);
      git(repo.dir, ['tag', '-a', 'v2-side', '-m', 'v2-side']);
      const sideSha = git(repo.dir, ['rev-parse', 'HEAD']);

      git(repo.dir, ['checkout', 'main']);
      git(repo.dir, ['tag', '-a', 'v2-main', '-m', 'v2-main', c3]);
      git(repo.dir, ['merge', '--no-ff', '-m', 'merge', sideSha]);
      const mergeSha = git(repo.dir, ['rev-parse', 'HEAD']);
      const p3 = previewRelease(repo.dir, mergeSha, { env: TEST_ENV });
      assert.equal(p3.multipleBaselines, true);
      assert.deepEqual(p3.baseTags.map((b) => b.tag), ['v2-main', 'v2-side']);
    } finally {
      repo.cleanup();
    }
  });

  it('P5: reads reused from sources.json and emits SOURCES_MALFORMED on invalid manifest', () => {
    const repo = makeLfsRepo();
    try {
      const p0 = previewRelease(repo.dir, repo.sha, { env: TEST_ENV });
      const aAsset = p0.added[0]!;
      const manifestDir = path.join(repo.dir, '.videoflow');
      fs.mkdirSync(manifestDir, { recursive: true });
      fs.writeFileSync(
        path.join(manifestDir, 'sources.json'),
        JSON.stringify({
          version: 1,
          items: [
            {
              target: aAsset.path,
              oid: aAsset.oid,
              sourceSha: repo.sha,
              sourcePath: aAsset.path,
            },
          ],
        }),
      );
      git(repo.dir, ['add', '.videoflow/sources.json']);
      git(repo.dir, ['commit', '-m', 'with manifest']);
      const mSha = git(repo.dir, ['rev-parse', 'HEAD']);
      const p5 = previewRelease(repo.dir, mSha, { env: TEST_ENV });
      assert.equal(p5.summary.reused, 1);
      assert.deepEqual(p5.baseTags, []);

      fs.writeFileSync(path.join(manifestDir, 'sources.json'), '{not-json');
      git(repo.dir, ['add', '.videoflow/sources.json']);
      git(repo.dir, ['commit', '-m', 'bad manifest']);
      const badSha = git(repo.dir, ['rev-parse', 'HEAD']);
      const p5Bad = previewRelease(repo.dir, badSha, { env: TEST_ENV });
      assert.equal(p5Bad.summary.reused, 0);
      assert.ok(p5Bad.diagnostics.some((d) => d.code === 'SOURCES_MALFORMED'));
    } finally {
      repo.cleanup();
    }
  });

  it('P6 & P7: detects missing, size_mismatch, not_file, and resolves linked worktree common dir', () => {
    const repo = makeLfsRepo();
    const wtDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-rel-wt-'));
    try {
      const p0 = previewRelease(repo.dir, repo.sha, { env: TEST_ENV });
      const asset = p0.added[0]!;
      const objPath = path.join(repo.dir, '.git', 'lfs', 'objects', asset.oid.slice(0, 2), asset.oid.slice(2, 4), asset.oid);

      // P7: linked worktree resolves through real common dir
      git(repo.dir, ['worktree', 'add', '--detach', wtDir, repo.sha]);
      const pWt = previewRelease(wtDir, repo.sha, { env: TEST_ENV });
      assert.equal(pWt.summary.missingObjects, 0);

      // size_mismatch
      fs.writeFileSync(objPath, Buffer.from('tiny'));
      const pMismatch = previewRelease(repo.dir, repo.sha, { env: TEST_ENV });
      assert.equal(pMismatch.summary.missingObjects, 1);
      assert.equal(pMismatch.summary.sizeMismatch, 1);
      assert.equal(pMismatch.missingObjects[0]?.reason, 'size_mismatch');

      // missing
      fs.unlinkSync(objPath);
      const pMissing = previewRelease(repo.dir, repo.sha, { env: TEST_ENV });
      assert.equal(pMissing.summary.missingObjects, 1);
      assert.equal(pMissing.missingObjects[0]?.reason, 'missing');

      // not_file
      fs.mkdirSync(objPath);
      const pDir = previewRelease(repo.dir, repo.sha, { env: TEST_ENV });
      assert.equal(pDir.summary.missingObjects, 1);
      assert.equal(pDir.missingObjects[0]?.reason, 'not_file');
    } finally {
      fs.rmSync(wtDir, { recursive: true, force: true });
      repo.cleanup();
    }
  });

  it('P8: enforces maxFiles and maxObjectStats with 422 PREVIEW_TOO_LARGE', async () => {
    const repo = makeLfsRepo();
    try {
      // maxFiles = 0 rejects before reading blobs
      assert.throws(
        () => previewRelease(repo.dir, repo.sha, { env: TEST_ENV, maxFiles: 0 }),
        (err: unknown) => err instanceof ReleasePreviewError && err.httpStatus === 422 && err.code === 'PREVIEW_TOO_LARGE',
      );
      // Add a second LFS asset and test maxObjectStats = 1
      fs.writeFileSync(path.join(repo.dir, 'b.bin'), Buffer.from('asset-b-unique'));
      git(repo.dir, ['add', 'b.bin']);
      git(repo.dir, ['commit', '-m', 'c2']);
      const c2 = git(repo.dir, ['rev-parse', 'HEAD']);
      assert.throws(
        () => previewRelease(repo.dir, c2, { env: TEST_ENV, maxObjectStats: 1 }),
        (err: unknown) => err instanceof ReleasePreviewError && err.httpStatus === 422 && err.code === 'PREVIEW_TOO_LARGE',
      );
    } finally {
      repo.cleanup();
    }
  });

  it('P9 & P10: previewRelease and HTTP route are strictly read-only and validate sha/origin', async () => {
    const repo = makeLfsRepo();
    const srv = await startServer(repo.dir, { port: 0, env: TEST_ENV });
    try {
      const refsBefore = git(repo.dir, ['for-each-ref']);
      const statusBefore = git(repo.dir, ['status', '--porcelain']);
      const indexHashBefore = createHash('sha256')
        .update(fs.readFileSync(path.join(repo.dir, '.git', 'index')))
        .digest('hex');

      // Uppercase SHA accepted and normalized
      const okRes = await fetch(`${srv.url}/api/release/preview?sha=${repo.sha.toUpperCase()}`, {
        headers: { Origin: srv.url },
      });
      assert.equal(okRes.status, 200);
      const body = (await okRes.json()) as { sha: string };
      assert.equal(body.sha, repo.sha);

      // Invalid/missing sha -> 400 INVALID_COMMIT
      for (const q of ['', '?sha=main', '?sha=abc']) {
        const res = await fetch(`${srv.url}/api/release/preview${q}`, { headers: { Origin: srv.url } });
        assert.equal(res.status, 400);
        assert.equal(((await res.json()) as { code: string }).code, 'INVALID_COMMIT');
      }

      // Unknown valid hex sha -> 400
      const missingSha = repo.sha.replace(/^./, repo.sha[0] === '0' ? '1' : '0');
      const missRes = await fetch(`${srv.url}/api/release/preview?sha=${missingSha}`, {
        headers: { Origin: srv.url },
      });
      assert.equal(missRes.status, 400);

      // Evil origin -> 403
      const evilRes = await fetch(`${srv.url}/api/release/preview?sha=${repo.sha}`, {
        headers: { Origin: 'http://evil.example' },
      });
      assert.equal(evilRes.status, 403);

      // Read-only verification
      assert.equal(git(repo.dir, ['for-each-ref']), refsBefore);
      assert.equal(git(repo.dir, ['status', '--porcelain']), statusBefore);
      const indexHashAfter = createHash('sha256')
        .update(fs.readFileSync(path.join(repo.dir, '.git', 'index')))
        .digest('hex');
      assert.equal(indexHashAfter, indexHashBefore);
      assert.equal(fs.existsSync(path.join(repo.dir, '.git', 'videoflow-write.lock')), false);
    } finally {
      await srv.close();
      repo.cleanup();
    }
  });

  it('P11: errorToStatus respects httpStatus and keeps graph TOO_MANY_RELEASES at 422', () => {
    assert.equal(errorToStatus(new ReleaseError('INVALID_COMMIT', 'bad')), 400);
    assert.equal(errorToStatus(new ReleaseError('TAG_EXISTS', 'dup')), 409);
    assert.equal(errorToStatus(new ReleaseError('TOO_MANY_RELEASES', 'max')), 409);
    assert.equal(errorToStatus(new ReleaseError('RELEASE_FAILED', 'fail')), 500);
    assert.equal(errorToStatus(new ReleasePreviewError('PREVIEW_TOO_LARGE', 'big')), 422);
    assert.equal(errorToStatus(new LockedError('busy')), 409);
    assert.equal(
      errorToStatus(new VideoFlowError('too many', EXIT_CODE.VALIDATION, 'TOO_MANY_RELEASES')),
      422,
    );
    assert.equal(errorToStatus(new Error('unknown')), 500);
  });
});

describe('vf release CLI (R1-R7)', () => {
  const CLI = path.resolve('dist/cli.js');

  it('R1 & R2: creates annotated tag, supports --json and uppercase SHA, defaults message', () => {
    const repo = makeTempRepo();
    try {
      const plain = spawnSync(
        process.execPath,
        [CLI, 'release', '--repo', repo.dir, '--sha', repo.sha.toUpperCase(), '--tag', 'v-plain'],
        { encoding: 'utf8', env: TEST_ENV },
      );
      assert.equal(plain.status, 0, plain.stderr);
      assert.equal(plain.stdout, 'v-plain\n');
      assert.equal(git(repo.dir, ['cat-file', '-t', 'v-plain']), 'tag');
      assert.equal(git(repo.dir, ['tag', '-l', '--format=%(contents:subject)', 'v-plain']), 'Release v-plain');

      const asJson = spawnSync(
        process.execPath,
        [CLI, 'release', '--repo', repo.dir, '--sha', repo.sha, '--tag', 'v-json', '--json'],
        { encoding: 'utf8', env: TEST_ENV },
      );
      assert.equal(asJson.status, 0, asJson.stderr);
      const parsed = JSON.parse(asJson.stdout) as { tag: string; sha: string; tagOid: string };
      assert.equal(parsed.tag, 'v-json');
      assert.equal(parsed.sha, repo.sha);
      assert.equal(git(repo.dir, ['cat-file', '-t', parsed.tagOid]), 'tag');
    } finally {
      repo.cleanup();
    }
  });

  it('R3, R4, R5, R6: exit codes 4/30/27 match expected error codes', () => {
    const repo = makeTempRepo();
    try {
      const blobSha = git(repo.dir, ['hash-object', '-w', '--stdin'], 'blob\n');
      // R3: exit 4 cases
      const exit4Cases: string[][] = [
        ['--repo', repo.dir, '--sha', 'main', '--tag', 'v1'],
        ['--repo', repo.dir, '--sha', repo.sha.slice(0, 7), '--tag', 'v1'],
        ['--repo', repo.dir, '--sha', repo.sha],
        ['--repo', repo.dir, '--sha', repo.sha, '--tag', 'v1', '-m', ''],
        ['--repo', repo.dir, '--sha', repo.sha, '--tag', 'bad..tag'],
        ['--repo', repo.dir, '--sha', blobSha, '--tag', 'v1'],
      ];
      for (const args of exit4Cases) {
        const res = spawnSync(process.execPath, [CLI, 'release', ...args], { encoding: 'utf8', env: TEST_ENV });
        assert.equal(res.status, 4, `expected exit 4 for ${args.join(' ')}`);
      }

      // R4: exit 30 cases (TAG_EXISTS, TAG_NAME_CONFLICT)
      git(repo.dir, ['tag', '-a', 'v-dup', '-m', 'dup']);
      const dupRes = spawnSync(
        process.execPath,
        [CLI, 'release', '--repo', repo.dir, '--sha', repo.sha, '--tag', 'v-dup'],
        { encoding: 'utf8', env: TEST_ENV },
      );
      assert.equal(dupRes.status, 30);
      assert.match(dupRes.stderr, /TAG_EXISTS/);

      git(repo.dir, ['branch', 'v-branch']);
      const brRes = spawnSync(
        process.execPath,
        [CLI, 'release', '--repo', repo.dir, '--sha', repo.sha, '--tag', 'v-branch'],
        { encoding: 'utf8', env: TEST_ENV },
      );
      assert.equal(brRes.status, 30);
      assert.match(brRes.stderr, /TAG_NAME_CONFLICT/);

      // R5: live lock -> exit 27 LOCKED
      fs.writeFileSync(path.join(repo.dir, '.git', 'videoflow-write.lock'), `${process.pid}\n`);
      const lockRes = spawnSync(
        process.execPath,
        [CLI, 'release', '--repo', repo.dir, '--sha', repo.sha, '--tag', 'v-locked'],
        { encoding: 'utf8', env: TEST_ENV },
      );
      assert.equal(lockRes.status, 27);
      assert.match(lockRes.stderr, /LOCKED/);
    } finally {
      repo.cleanup();
    }
  });

  it('R7: SIGINT prints verification hint', async (t) => {
    if (process.platform === 'win32') {
      t.skip('POSIX-only SIGINT test');
      return;
    }
    const repo = makeTempRepo();
    const shimDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-git-shim-'));
    const markerPath = path.join(shimDir, 'tag-started');
    const realGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
    const shimPath = path.join(shimDir, 'git');
    fs.writeFileSync(
      shimPath,
      `#!/bin/sh\nif [ "$1" = "tag" ]; then touch "${markerPath}"; sleep 10; fi\nexec "${realGit}" "$@"\n`,
      { mode: 0o755 },
    );
    try {
      const child = spawn(
        process.execPath,
        [CLI, 'release', '--repo', repo.dir, '--sha', repo.sha, '--tag', 'v-sigint'],
        {
          detached: true,
          env: { ...TEST_ENV, PATH: `${shimDir}:${process.env.PATH ?? ''}` },
          stdio: ['ignore', 'pipe', 'pipe'],
        },
      );
      let stderr = '';
      child.stderr.on('data', (d) => {
        stderr += String(d);
      });
      const deadline = Date.now() + 5000;
      while (!fs.existsSync(markerPath) && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 25));
      }
      assert.ok(fs.existsSync(markerPath), 'git tag shim never started');
      try {
        process.kill(-child.pid!, 'SIGINT');
      } catch {
        // already exited
      }
      const code = await new Promise<number | null>((resolve) => child.once('exit', (c) => resolve(c)));
      assert.match(stderr, /may already exist/);
      assert.ok(code === 130 || code === 1 || code === null, `unexpected exit code: ${code}`);
    } finally {
      fs.rmSync(shimDir, { recursive: true, force: true });
      repo.cleanup();
    }
  });
});
