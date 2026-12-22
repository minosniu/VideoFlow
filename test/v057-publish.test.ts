import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { describe, it } from 'node:test';
import { saveSnapshot } from '../src/archive/save.js';
import { BlockedError, ConflictError } from '../src/errors.js';
import { publishSnapshot } from '../src/release/publish.js';

function initTempGitRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-v057-pub-'));
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: dir });
  fs.writeFileSync(path.join(dir, 'README.md'), 'init\n', 'utf8');
  execFileSync('git', ['add', 'README.md'], { cwd: dir });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir });
  return dir;
}

describe('v0.5.7 P6: publishSnapshot', () => {
  it('publishes annotated tag binding SHA and digest, rejects duplicates and swapped finals', () => {
    const repoDir = initTempGitRepo();
    try {
      fs.mkdirSync(path.join(repoDir, 'renders'), { recursive: true });
      const content = 'final-video-bytes';
      fs.writeFileSync(path.join(repoDir, 'renders/final.mp4'), content, 'utf8');
      const snap = saveSnapshot({ repoDir, paths: ['renders/final.mp4'], message: 'final' });
      const digest = createHash('sha256').update(content).digest('hex');

      // Wrong digest rejected
      assert.throws(
        () =>
          publishSnapshot({
            repoDir,
            tag: 'V1',
            projectId: 'proj-1',
            snapshotSha: snap.sha,
            finalPath: 'renders/final.mp4',
            expectedFinalDigest: '0'.repeat(64),
            approvalRef: 'appr-1',
            authorizer: 'director',
          }),
        (err: unknown) => err instanceof BlockedError && err.reasonCode === 'FINAL_DIGEST_MISMATCH',
      );

      // Valid publish succeeds
      const pub = publishSnapshot({
        repoDir,
        tag: 'V1',
        projectId: 'proj-1',
        snapshotSha: snap.sha,
        finalPath: 'renders/final.mp4',
        expectedFinalDigest: digest,
        approvalRef: 'appr-1',
        authorizer: 'director',
      });
      assert.equal(pub.tag, 'V1');
      assert.equal(pub.finalDigest, digest);

      // Duplicate tag rejected
      assert.throws(
        () =>
          publishSnapshot({
            repoDir,
            tag: 'V1',
            projectId: 'proj-1',
            snapshotSha: snap.sha,
            finalPath: 'renders/final.mp4',
            expectedFinalDigest: digest,
            approvalRef: 'appr-2',
            authorizer: 'director',
          }),
        ConflictError,
      );

      // Replayed approval credential rejected
      assert.throws(
        () =>
          publishSnapshot({
            repoDir,
            tag: 'V2',
            projectId: 'proj-1',
            snapshotSha: snap.sha,
            finalPath: 'renders/final.mp4',
            expectedFinalDigest: digest,
            approvalRef: 'appr-1',
            authorizer: 'director',
          }),
        (err: unknown) => err instanceof BlockedError && err.reasonCode === 'APPROVAL_REPLAYED',
      );

      // Wrong project rejected when approval binding is provided
      assert.throws(
        () =>
          publishSnapshot({
            repoDir,
            tag: 'V2',
            projectId: 'wrong-proj',
            snapshotSha: snap.sha,
            finalPath: 'renders/final.mp4',
            expectedFinalDigest: digest,
            approvalRef: 'appr-3',
            authorizer: 'director',
            approval: {
              projectId: 'proj-1',
              snapshotSha: snap.sha,
              finalDigest: digest,
              approvalRef: 'appr-3',
              authorizer: 'director',
            },
          }),
        (err: unknown) => err instanceof BlockedError && err.reasonCode === 'PROJECT_MISMATCH',
      );
    } finally {
      fs.rmSync(repoDir, { recursive: true, force: true });
    }
  });
});
