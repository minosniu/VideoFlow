import { createHash } from 'node:crypto';
import { BlockedError, ConflictError } from '../errors.js';
import { runGit } from '../git/exec.js';
import { createAnnotatedTag, listTags, readTagObject, resolveTagOid } from '../git/repo.js';
import { assertGitCommitSha, assertPosixRelativePath } from '../paths.js';
import { readTreeAt } from '../relations/snapshot.js';

export interface PublishApprovalBinding {
  projectId: string;
  snapshotSha: string;
  finalDigest: string;
  approvalRef: string;
  authorizer: string;
}

export interface PublishSnapshotOptions {
  repoDir: string;
  tag: string;
  projectId: string;
  snapshotSha: string;
  finalPath: string;
  expectedFinalDigest: string;
  approvalRef: string;
  authorizer: string;
  /** Optional explicit approval binding to verify project, SHA, and digest match. */
  approval?: PublishApprovalBinding;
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
 * Enforces:
 * - duplicate-tag rejection
 * - project ID binding (rejects wrong project)
 * - full SHA binding
 * - final artifact digest binding (rejects swapped final)
 * - single-use approval credential check (rejects replayed approvalRef)
 */
export function publishSnapshot(options: PublishSnapshotOptions): PublishSnapshotResult {
  const { repoDir, tag, projectId, approvalRef, authorizer, env } = options;
  assertGitCommitSha(options.snapshotSha);
  const finalPath = assertPosixRelativePath(options.finalPath);

  if (options.approval) {
    if (options.approval.projectId !== projectId) {
      throw new BlockedError(
        'PROJECT_MISMATCH',
        [projectId],
        `BLOCKED PROJECT_MISMATCH: approval is for project ${options.approval.projectId}, got ${projectId}`,
      );
    }
    if (options.approval.snapshotSha !== options.snapshotSha) {
      throw new BlockedError(
        'SNAPSHOT_MISMATCH',
        [options.snapshotSha],
        `BLOCKED SNAPSHOT_MISMATCH: approval is for SHA ${options.approval.snapshotSha}, got ${options.snapshotSha}`,
      );
    }
    if (options.approval.finalDigest !== options.expectedFinalDigest) {
      throw new BlockedError(
        'FINAL_DIGEST_MISMATCH',
        [finalPath],
        `BLOCKED FINAL_DIGEST_MISMATCH: approval digest does not match expected final digest`,
      );
    }
    if (options.approval.approvalRef !== approvalRef) {
      throw new BlockedError(
        'APPROVAL_REF_MISMATCH',
        [approvalRef],
        `BLOCKED APPROVAL_REF_MISMATCH: approvalRef does not match bound credential`,
      );
    }
  }

  if (resolveTagOid(repoDir, tag, env) !== null) {
    throw new ConflictError(`CONFLICT TAG_EXISTS: release tag ${tag} already exists`);
  }

  // Single-use approval credential check across existing release tags
  for (const existingTag of listTags(repoDir, env)) {
    const oid = resolveTagOid(repoDir, existingTag, env);
    if (!oid) continue;
    const tagObj = readTagObject(repoDir, oid, existingTag, env);
    if (!tagObj) continue;
    const idx = tagObj.body.indexOf('{');
    if (idx < 0) continue;
    try {
      const parsed = JSON.parse(tagObj.body.slice(idx)) as { approvalRef?: string };
      if (parsed.approvalRef && parsed.approvalRef === approvalRef) {
        throw new BlockedError(
          'APPROVAL_REPLAYED',
          [approvalRef],
          `BLOCKED APPROVAL_REPLAYED: approvalRef ${approvalRef} was already consumed by tag ${existingTag}`,
        );
      }
    } catch (err) {
      if (err instanceof BlockedError) throw err;
    }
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
