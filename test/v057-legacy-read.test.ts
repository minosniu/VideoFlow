import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { describe, it } from 'node:test';
import { parseLfsPointer, LFS_POINTER_HEADER } from '../src/git/lfs.js';
import { parseTagBody } from '../src/release/release.js';
import { listIdentityRecordsWithIssuesAt } from '../src/relations/identity-order.js';
import { headSha } from '../src/git/repo.js';
import { BlockedError } from '../src/errors.js';

function initTempGitRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-v057-legacy-'));
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: dir });
  return dir;
}

function commitFile(repoDir: string, relPath: string, content: string, message: string): string {
  const abs = path.join(repoDir, relPath);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content, 'utf8');
  execFileSync('git', ['add', relPath], { cwd: repoDir });
  execFileSync('git', ['commit', '-m', message], { cwd: repoDir });
  return headSha(repoDir);
}

describe('v0.5.7 P0: freeze legacy reads', () => {
  it('parses valid LFS pointer and rejects corrupt pointer', () => {
    const validOid = 'a'.repeat(64);
    const valid = `${LFS_POINTER_HEADER}\noid sha256:${validOid}\nsize 1234\n`;
    assert.deepEqual(parseLfsPointer(valid), { oid: validOid, bytes: 1234 });

    assert.equal(parseLfsPointer('not a pointer'), null);
    assert.equal(parseLfsPointer(`${LFS_POINTER_HEADER}\noid sha256:short\nsize 10\n`), null);
    assert.equal(parseLfsPointer(`${LFS_POINTER_HEADER}\noid sha256:${validOid}\nsize -1\n`), null);
  });

  it('parseTagBody parses valid release body and throws BlockedError on corrupt/missing JSON', () => {
    const validBody = {
      format: 1,
      projectId: 'proj-1',
      releaseId: 'V1',
      requestId: 'req-1',
      attemptId: 'att-1',
      snapshotSha: 'b'.repeat(40),
      finalPath: 'renders/final.mp4',
      finalSha256: 'c'.repeat(64),
      bundleDigest: 'd'.repeat(64),
      approvalRef: 'approval-1',
      createdAt: '2026-01-01T00:00:00.000Z',
    };
    const parsed = parseTagBody(`Release V1\n\n${JSON.stringify(validBody, null, 2)}`);
    assert.equal(parsed.releaseId, 'V1');
    assert.equal(parsed.projectId, 'proj-1');
    assert.equal(parsed.snapshotSha, 'b'.repeat(40));

    assert.throws(
      () => parseTagBody('no json here'),
      (err: unknown) => err instanceof BlockedError && err.reasonCode === 'RELEASE_BODY',
    );
    assert.throws(
      () => parseTagBody('Release V1\n{invalid json'),
      (err: unknown) => err instanceof BlockedError && err.reasonCode === 'RELEASE_BODY',
    );
    assert.throws(
      () => parseTagBody('Release V1\n{"format":"wrong"}'),
      (err: unknown) => err instanceof BlockedError && err.reasonCode === 'RELEASE_BODY',
    );
  });

  it('listIdentityRecordsWithIssuesAt distinguishes missing vs corrupt identity records', () => {
    const repoDir = initTempGitRepo();
    try {
      const sha1 = commitFile(repoDir, 'README.md', 'hello\n', 'init');
      const empty = listIdentityRecordsWithIssuesAt(repoDir, sha1);
      assert.equal(empty.records.length, 0);
      assert.equal(empty.issues.length, 0);

      const sha2 = commitFile(repoDir, 'videoflow/identity/bad.json', '{corrupt', 'add bad identity');
      const withCorrupt = listIdentityRecordsWithIssuesAt(repoDir, sha2);
      assert.equal(withCorrupt.records.length, 0);
      assert.equal(withCorrupt.issues.length, 1);
      assert.equal(withCorrupt.issues[0]?.code, 'IDENTITY_RECORD_INVALID');
      assert.equal(withCorrupt.issues[0]?.file, 'videoflow/identity/bad.json');
    } finally {
      fs.rmSync(repoDir, { recursive: true, force: true });
    }
  });
});
