import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { pathToFileURL } from 'node:url';
import { computeWorkspaceId } from '../src/cart.js';
import { ReleaseError } from '../src/errors.js';
import { createReleaseTag, validateReleaseRequest } from '../src/git/release.js';
import { buildReleaseGraph, MAX_RELEASES } from '../src/git/relations.js';
import { listSnapshots } from '../src/git/snapshots.js';
import { startServer } from '../src/service/server.js';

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
