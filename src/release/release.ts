import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { validateReleaseBody } from '../contract/index.js';
import type { ReleaseBody } from '../contract/types.js';
import { BlockedError, ConflictError, VideoFlowError } from '../errors.js';
import {
  createAnnotatedTag,
  headSha,
  readTag,
  sha256File,
} from '../git/index.js';
import { assertReleaseId } from '../contract/ids.js';
import { acquireWriteLock, releaseWriteLock } from '../state/index.js';
import { digestDirectory } from '../archive/digest.js';
import { verifyReleaseAuthorization } from '../archive/approval.js';
import { assertSnapshotReceiptProviders } from '../archive/providers.js';
import { restoreCheck } from './restore.js';
import { assertFullCoverage } from '../relations/coverage.js';

export interface ReleaseCreateOptions {
  repoDir: string;
  homeDir: string;
  projectId: string;
  releaseId: string;
  requestId: string;
  attemptId: string;
  snapshotSha: string;
  finalPath: string;
  approvalRef: string;
  allowRealV1?: boolean;
  env?: NodeJS.ProcessEnv;
}

export interface ReleaseResult {
  releaseId: string;
  tagObjectId: string;
  snapshotSha: string;
  reused: boolean;
  body: ReleaseBody;
}

function parseTagBody(body: string): ReleaseBody {
  const jsonStart = body.indexOf('{');
  if (jsonStart < 0) {
    throw new BlockedError('RELEASE_BODY', ['tag'], 'BLOCKED RELEASE_BODY: tag has no JSON body');
  }
  try {
    return validateReleaseBody(JSON.parse(body.slice(jsonStart)));
  } catch (err) {
    if (err instanceof VideoFlowError || err instanceof SyntaxError) {
      throw new BlockedError(
        'RELEASE_BODY',
        ['tag'],
        'BLOCKED RELEASE_BODY: tag body is not a valid release record',
      );
    }
    throw err;
  }
}

export function createRelease(options: ReleaseCreateOptions): ReleaseResult {
  assertReleaseId(options.releaseId);
  if (options.releaseId === 'V1' && options.allowRealV1 !== true) {
    throw new BlockedError(
      'REAL_V1_RESERVED',
      ['V1'],
      'BLOCKED REAL_V1_RESERVED: tests must use a test release ID, not V1',
    );
  }
  const lock = acquireWriteLock(options.homeDir, options.projectId, options.requestId);
  try {
    verifyReleaseAuthorization(options.repoDir, options.approvalRef);
    const head = headSha(options.repoDir, options.env);
    if (head !== options.snapshotSha) {
      throw new BlockedError(
        'RELEASE_SHA_MISMATCH',
        [options.snapshotSha, head],
        `BLOCKED RELEASE_SHA_MISMATCH: release target ${options.snapshotSha} is not HEAD ${head}`,
      );
    }
    assertSnapshotReceiptProviders(
      options.repoDir,
      options.snapshotSha,
      options.env,
      options.approvalRef,
    );

    const existing = readTag(options.repoDir, options.releaseId, options.env);
    if (existing !== null) {
      const body = parseTagBody(existing.body);
      if (body.requestId === options.requestId && body.snapshotSha === options.snapshotSha) {
        return {
          releaseId: options.releaseId,
          tagObjectId: existing.objectId,
          snapshotSha: existing.targetSha,
          reused: true,
          body,
        };
      }
      throw new ConflictError(
        `CONFLICT: release ${options.releaseId} already points at ${existing.targetSha}`,
      );
    }

    const finalAbs = path.join(options.repoDir, options.finalPath);
    if (!fs.existsSync(finalAbs)) {
      throw new BlockedError(
        'FINAL_MISSING',
        [options.finalPath],
        `BLOCKED FINAL_MISSING: ${options.finalPath}`,
      );
    }
    const finalSha256 = sha256File(finalAbs).oid;
    const exportRoot = path.join(options.repoDir, 'exports');
    const bundleDigest = fs.existsSync(exportRoot)
      ? digestDirectory(exportRoot)
      : finalSha256;

    const restoreDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-restore-'));
    fs.rmSync(restoreDir, { recursive: true, force: true });
    restoreCheck({
      repoDir: options.repoDir,
      snapshotSha: options.snapshotSha,
      destDir: restoreDir,
      env: options.env,
    });
    fs.rmSync(restoreDir, { recursive: true, force: true });
    assertFullCoverage(options.repoDir, options.snapshotSha, options.env);

    const body = validateReleaseBody({
      format: 1,
      projectId: options.projectId,
      releaseId: options.releaseId,
      requestId: options.requestId,
      attemptId: options.attemptId,
      snapshotSha: options.snapshotSha,
      finalPath: options.finalPath,
      finalSha256,
      bundleDigest,
      approvalRef: options.approvalRef,
      createdAt: new Date().toISOString(),
    });
    const tagObjectId = createAnnotatedTag(
      options.repoDir,
      options.releaseId,
      options.snapshotSha,
      `${JSON.stringify(body, null, 2)}\n`,
      options.env,
    );
    return {
      releaseId: options.releaseId,
      tagObjectId,
      snapshotSha: options.snapshotSha,
      reused: false,
      body,
    };
  } finally {
    releaseWriteLock(options.homeDir, options.projectId, lock.token);
  }
}

export function verifyRelease(options: {
  repoDir: string;
  releaseId: string;
  env?: NodeJS.ProcessEnv;
}): ReleaseResult {
  const tag = readTag(options.repoDir, options.releaseId, options.env);
  if (tag === null) {
    throw new BlockedError(
      'RELEASE_MISSING',
      [options.releaseId],
      `BLOCKED RELEASE_MISSING: ${options.releaseId}`,
    );
  }
  const body = parseTagBody(tag.body);
  if (tag.targetSha !== body.snapshotSha) {
    throw new BlockedError(
      'RELEASE_MOVED',
      [options.releaseId, tag.targetSha, body.snapshotSha],
      `BLOCKED RELEASE_MOVED: ${options.releaseId} no longer points at ${body.snapshotSha}`,
    );
  }
  void headSha;
  return {
    releaseId: options.releaseId,
    tagObjectId: tag.objectId,
    snapshotSha: tag.targetSha,
    reused: true,
    body,
  };
}
