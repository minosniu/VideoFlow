import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { CheckoutError } from '../src/errors.js';
import { checkoutCommit, validateCheckoutRequest } from '../src/git/checkout.js';
import { lockFilePath } from '../src/git/lock.js';
import { startServer } from '../src/service/server.js';

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
  }).trim();
}

function makeTempRepo(): { dir: string; sha1: string; sha2: string; tagOid: string; cleanup: () => void } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-checkout-test-'));
  git(dir, ['init', '-b', 'main']);
  fs.writeFileSync(path.join(dir, '.gitignore'), 'ignored.bin\n');
  fs.writeFileSync(path.join(dir, 'a.txt'), 'v1\n');
  fs.writeFileSync(path.join(dir, 'only-in-v1.txt'), 'old\n');
  git(dir, ['add', '.']);
  git(dir, ['commit', '-m', 'c1']);
  git(dir, ['tag', '-a', 'v1', '-m', 'release v1']);
  const sha1 = git(dir, ['rev-parse', 'HEAD']);
  const tagOid = git(dir, ['rev-parse', 'refs/tags/v1']);

  fs.unlinkSync(path.join(dir, 'only-in-v1.txt'));
  fs.writeFileSync(path.join(dir, 'a.txt'), 'v2\n');
  fs.writeFileSync(path.join(dir, 'only-in-v2.txt'), 'new\n');
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-m', 'c2']);
  const sha2 = git(dir, ['rev-parse', 'HEAD']);

  return {
    dir,
    sha1,
    sha2,
    tagOid,
    cleanup: () => fs.rmSync(dir, { recursive: true, force: true }),
  };
}

describe('checkoutCommit', () => {
  it('detaches to an older commit, is idempotent, and re-attaches to main', async () => {
    const repo = makeTempRepo();
    try {
      const r1 = await checkoutCommit(repo.dir, { sha: repo.sha1 });
      assert.equal(r1.ok, true);
      assert.equal(r1.changed, true);
      assert.equal(r1.detached, true);
      assert.equal(r1.headSha, repo.sha1);
      assert.equal(r1.headRef, 'detached');
      assert.equal(r1.previousRef, 'main');

      // Idempotent second call
      const r2 = await checkoutCommit(repo.dir, { sha: repo.sha1 });
      assert.equal(r2.changed, false);
      assert.equal(r2.detached, true);

      // Re-attach to main via ref
      const r3 = await checkoutCommit(repo.dir, { sha: repo.sha2, ref: 'main' });
      assert.equal(r3.changed, true);
      assert.equal(r3.detached, false);
      assert.equal(r3.headRef, 'main');
      assert.equal(git(repo.dir, ['symbolic-ref', '--short', 'HEAD']), 'main');
    } finally {
      repo.cleanup();
    }
  });

  it('rejects staged and unstaged tracked changes with DIRTY_WORKTREE', async () => {
    const repo = makeTempRepo();
    try {
      // Unstaged
      fs.writeFileSync(path.join(repo.dir, 'a.txt'), 'modified\n');
      await assert.rejects(
        () => checkoutCommit(repo.dir, { sha: repo.sha1 }),
        (err: unknown) => err instanceof CheckoutError && err.code === 'DIRTY_WORKTREE' && err.httpStatus === 409,
      );
      assert.equal(git(repo.dir, ['rev-parse', 'HEAD']), repo.sha2);

      // Staged
      git(repo.dir, ['add', 'a.txt']);
      await assert.rejects(
        () => checkoutCommit(repo.dir, { sha: repo.sha1 }),
        (err: unknown) => err instanceof CheckoutError && err.code === 'DIRTY_WORKTREE' && err.httpStatus === 409,
      );
      assert.equal(git(repo.dir, ['rev-parse', 'HEAD']), repo.sha2);
    } finally {
      repo.cleanup();
    }
  });

  it('rejects untracked colliding file, allows non-colliding untracked file', async () => {
    const repo = makeTempRepo();
    try {
      // Colliding untracked file (exists in sha1)
      fs.writeFileSync(path.join(repo.dir, 'only-in-v1.txt'), 'keep me\n');
      await assert.rejects(
        () => checkoutCommit(repo.dir, { sha: repo.sha1 }),
        (err: unknown) =>
          err instanceof CheckoutError &&
          err.code === 'DIRTY_WORKTREE' &&
          err.items.includes('only-in-v1.txt'),
      );
      assert.equal(git(repo.dir, ['rev-parse', 'HEAD']), repo.sha2);
      assert.equal(fs.readFileSync(path.join(repo.dir, 'only-in-v1.txt'), 'utf8'), 'keep me\n');

      // Remove colliding, add non-colliding
      fs.unlinkSync(path.join(repo.dir, 'only-in-v1.txt'));
      fs.writeFileSync(path.join(repo.dir, 'scratch.tmp'), 'ok\n');
      const res = await checkoutCommit(repo.dir, { sha: repo.sha1 });
      assert.equal(res.changed, true);
      assert.equal(fs.readFileSync(path.join(repo.dir, 'scratch.tmp'), 'utf8'), 'ok\n');
    } finally {
      repo.cleanup();
    }
  });

  it('rejects ignored file collision without overwriting it', async () => {
    const repo = makeTempRepo();
    try {
      // Create a commit where ignored.bin is tracked
      fs.writeFileSync(path.join(repo.dir, 'ignored.bin'), 'tracked-version');
      git(repo.dir, ['add', '-f', 'ignored.bin']);
      git(repo.dir, ['commit', '-m', 'c3-with-ignored']);
      const sha3 = git(repo.dir, ['rev-parse', 'HEAD']);

      // Go back to sha2 where ignored.bin is untracked/ignored
      git(repo.dir, ['checkout', '-q', '--detach', repo.sha2]);
      fs.writeFileSync(path.join(repo.dir, 'ignored.bin'), 'local-secret');

      await assert.rejects(
        () => checkoutCommit(repo.dir, { sha: sha3 }),
        (err: unknown) =>
          err instanceof CheckoutError &&
          err.code === 'DIRTY_WORKTREE' &&
          err.items.includes('ignored.bin'),
      );
      assert.equal(fs.readFileSync(path.join(repo.dir, 'ignored.bin'), 'utf8'), 'local-secret');
      assert.equal(git(repo.dir, ['rev-parse', 'HEAD']), repo.sha2);
    } finally {
      repo.cleanup();
    }
  });

  it('maps live lock to LOCK_BUSY', async () => {
    const repo = makeTempRepo();
    try {
      const lock = lockFilePath(repo.dir);
      fs.mkdirSync(path.dirname(lock), { recursive: true });
      fs.writeFileSync(lock, `${process.pid}\n`);
      await assert.rejects(
        () => checkoutCommit(repo.dir, { sha: repo.sha1 }),
        (err: unknown) => err instanceof CheckoutError && err.code === 'LOCK_BUSY' && err.httpStatus === 409,
      );
      fs.unlinkSync(lock);
    } finally {
      repo.cleanup();
    }
  });

  it('verifies expectedTagOid and rejects TAG_TARGET_MISMATCH', async () => {
    const repo = makeTempRepo();
    try {
      // Wrong oid
      await assert.rejects(
        () => checkoutCommit(repo.dir, { sha: repo.sha1, ref: 'v1', expectedTagOid: '0'.repeat(40) }),
        (err: unknown) =>
          err instanceof CheckoutError && err.code === 'TAG_TARGET_MISMATCH' && err.httpStatus === 409,
      );

      // Move tag via git tag -f
      git(repo.dir, ['tag', '-f', '-a', 'v1', '-m', 'moved']);
      await assert.rejects(
        () => checkoutCommit(repo.dir, { sha: repo.sha1, ref: 'v1', expectedTagOid: repo.tagOid }),
        (err: unknown) =>
          err instanceof CheckoutError && err.code === 'TAG_TARGET_MISMATCH' && err.httpStatus === 409,
      );
    } finally {
      repo.cleanup();
    }
  });

  it('validates commit sha format and existence', async () => {
    assert.throws(
      () => validateCheckoutRequest({ sha: 'not-a-sha' }),
      (err: unknown) => err instanceof CheckoutError && err.code === 'INVALID_COMMIT' && err.httpStatus === 400,
    );
    const repo = makeTempRepo();
    try {
      await assert.rejects(
        () => checkoutCommit(repo.dir, { sha: 'f'.repeat(40) }),
        (err: unknown) => err instanceof CheckoutError && err.code === 'INVALID_COMMIT' && err.httpStatus === 404,
      );
    } finally {
      repo.cleanup();
    }
  });

  it('preserves applied.json byte-for-byte across checkout', async () => {
    const repo = makeTempRepo();
    try {
      const appliedDir = path.join(repo.dir, '.videoflow');
      fs.mkdirSync(appliedDir, { recursive: true });
      const appliedPath = path.join(appliedDir, 'applied.json');
      const content = '{"items":[{"path":"x"}]}\n';
      fs.writeFileSync(appliedPath, content);
      const before = fs.readFileSync(appliedPath);

      await checkoutCommit(repo.dir, { sha: repo.sha1 });
      const after = fs.readFileSync(appliedPath);
      assert.deepEqual(after, before);
    } finally {
      repo.cleanup();
    }
  });
});

describe('POST /api/checkout and releases tagOid', () => {
  it('enforces same-origin, body size limit, and returns tagOid in releases', async () => {
    const repo = makeTempRepo();
    const srv = await startServer(repo.dir, { port: 0 });
    try {
      // Wrong origin -> 403
      const badOrigin = await fetch(`${srv.url}/api/checkout`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: 'http://evil.example',
        },
        body: JSON.stringify({ sha: repo.sha1 }),
      });
      assert.equal(badOrigin.status, 403);

      // Body over 4 KB -> 413
      const bigBody = await fetch(`${srv.url}/api/checkout`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: srv.url,
        },
        body: JSON.stringify({ sha: repo.sha1, ref: 'a'.repeat(5000) }),
      });
      assert.equal(bigBody.status, 413);

      // Releases API includes tagOid
      const relRes = await fetch(`${srv.url}/api/graph/releases`);
      assert.equal(relRes.status, 200);
      const relJson = (await relRes.json()) as { nodes: Array<{ tag: string; tagOid?: string }> };
      const v1 = relJson.nodes.find((n) => n.tag === 'v1');
      assert.ok(v1);
      assert.equal(v1.tagOid, repo.tagOid);

      // Valid checkout via HTTP
      const okRes = await fetch(`${srv.url}/api/checkout`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: srv.url,
        },
        body: JSON.stringify({ sha: repo.sha1, ref: 'v1', expectedTagOid: repo.tagOid }),
      });
      assert.equal(okRes.status, 200);
      const okJson = (await okRes.json()) as { ok: boolean; headSha: string; detached: boolean };
      assert.equal(okJson.ok, true);
      assert.equal(okJson.headSha, repo.sha1);
      assert.equal(okJson.detached, true);
    } finally {
      await srv.close();
      repo.cleanup();
    }
  });

  it('S1: validates tag ref with refs/tags/<ref> and branch ref with --branch', async () => {
    const repo = makeTempRepo();
    try {
      // Tag path uses refs/tags/<ref> (HEAD is rejected by --branch but checked as refs/tags/HEAD)
      await assert.rejects(
        () => checkoutCommit(repo.dir, { sha: repo.sha1, ref: 'HEAD' }),
        (err: unknown) => err instanceof CheckoutError && err.code === 'INVALID_REQUEST' && err.httpStatus === 400,
      );
      // With expectedTagOid, invalid tag ref still throws INVALID_REQUEST
      await assert.rejects(
        () => checkoutCommit(repo.dir, { sha: repo.sha1, ref: 'bad..tag', expectedTagOid: repo.tagOid }),
        (err: unknown) => err instanceof CheckoutError && err.code === 'INVALID_REQUEST' && err.httpStatus === 400,
      );
      // Valid tag ref passes check-ref-format refs/tags/<ref>
      const res = await checkoutCommit(repo.dir, {
        sha: repo.sha1,
        ref: 'v1',
        expectedTagOid: repo.tagOid,
      });
      assert.equal(res.ok, true);
      assert.equal(res.detached, true);
    } finally {
      repo.cleanup();
    }
  });
});
