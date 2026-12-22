import { createHash } from 'node:crypto';
import { BlockedError, ConflictError } from '../errors.js';
import { runGit } from '../git/exec.js';
import { createAnnotatedTag, resolveTagOid } from '../git/repo.js';
import { assertGitCommitSha, assertPosixRelativePath } from '../paths.js';
import { readTreeAt } from '../relations/snapshot.js';

export interface PublishSnapshotOptions {
  repoDir: string;
  tag: string;
  projectId: string;
  snapshotSha: string;
  finalPath: string;
  expectedFinalDigest: string;
  approvalRef: string;
  authorizer: string;
  env?: NodeJS.ProcessEnv;
}

export interface PublishSnapshotResult {
  tag: string;
  tagObjectId: string;
  snapshotSha: string;
  finalPath: string;
  finalDigest: string;
  projectId: string;
}

/**
 * Publish an annotated release tag on an existing snapshot.
 * Enforces duplicate-tag rejection, full SHA binding, and final artifact digest binding.
 */
export function publishSnapshot(options: PublishSnapshotOptions): PublishSnapshotResult {
  const { repoDir, tag, projectId, approvalRef, authorizer, env } = options;
  assertGitCommitSha(options.snapshotSha);
  const finalPath = assertPosixRelativePath(options.finalPath);

  if (resolveTagOid(repoDir, tag, env) !== null) {
    throw new ConflictError(`CONFLICT TAG_EXISTS: release tag ${tag} already exists`);
  }

  const tree = readTreeAt(repoDir, options.snapshotSha, env);
  const entry = tree.find((e) => e.path === finalPath);
  if (!entry) {
    throw new BlockedError(
      'FINAL_MISSING',
      [finalPath],
      `BLOCKED FINAL_MISSING: ${finalPath} not found in snapshot ${options.snapshotSha}`,
    );
  }

  let finalDigest: string;
  if (entry.lfs) {
    finalDigest = entry.lfs.oid;
  } else {
    const blobRes = runGit(['cat-file', 'blob', entry.blobSha], { cwd: repoDir, env, allowFail: true });
    if (blobRes.status !== 0) {
      throw new BlockedError('FINAL_UNREADABLE', [finalPath], `Cannot read ${finalPath} at ${options.snapshotSha}`);
    }
    finalDigest = createHash('sha256').update(blobRes.stdout).digest('hex');
  }

  if (finalDigest !== options.expectedFinalDigest) {
    throw new BlockedError(
      'FINAL_DIGEST_MISMATCH',
      [finalPath],
      `BLOCKED FINAL_DIGEST_MISMATCH: expected ${options.expectedFinalDigest}, got ${finalDigest}; re-approval required`,
    );
  }

  const body = JSON.stringify(
    {
      format: 'videoflow.publish/v1',
      projectId,
      tag,
      snapshotSha: options.snapshotSha,
      finalPath,
      finalDigest,
      approvalRef,
      authorizer,
      publishedAt: new Date().toISOString(),
    },
    null,
    2,
  );

  const tagObjectId = createAnnotatedTag(repoDir, tag, options.snapshotSha, body, env);
  return {
    tag,
    tagObjectId,
    snapshotSha: options.snapshotSha,
    finalPath,
    finalDigest,
    projectId,
  };
}
