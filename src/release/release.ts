import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { validateReleaseBody } from '../contract/index.js';
import type { ReleaseApproval, ReleaseBody, ReleaseRemixRef } from '../contract/types.js';
import { BlockedError, ConflictError, VideoFlowError } from '../errors.js';
import { listTree, readTagObject, resolveTagOid, showFileAt } from '../git/repo.js';
import {
  createAnnotatedTag,
  headSha,
  listTags,
  sha256File,
} from '../git/index.js';

function readVerifiedTag(
  repoDir: string,
  tag: string,
  env?: NodeJS.ProcessEnv,
): { objectId: string; targetSha: string; body: string } | null {
  const oid = resolveTagOid(repoDir, tag, env);
  if (oid === null) return null;
  const obj = readTagObject(repoDir, oid, tag, env);
  if (obj === null) {
    throw new BlockedError(
      'TAG_CORRUPT',
      [tag],
      `BLOCKED TAG_CORRUPT: annotated tag ${tag} (${oid}) is corrupt or unreadable`,
    );
  }
  return { objectId: obj.objectId, targetSha: obj.targetSha, body: obj.body };
}
import { assertReleaseId } from '../contract/ids.js';
import {
  acquireWriteLock,
  readReleaseRequest,
  releaseWriteLock,
  writeReleaseRequest,
} from '../state/index.js';
import { digestDirectory } from '../archive/digest.js';
import { verifyReleaseAuthorization } from '../archive/approval.js';
import { assertSnapshotReceiptProviders } from '../archive/providers.js';
import { restoreCheck } from './restore.js';
import { assertFullCoverage } from '../relations/coverage.js';

export function assertRemixOwnershipMatchesAttempt(options: {
  repoDir: string;
  snapshotSha: string;
  attemptId: string;
  resultPath: string;
  snapshotTree: string[];
  env?: NodeJS.ProcessEnv;
}): void {
  const resultRec = JSON.parse(
    showFileAt(options.repoDir, options.snapshotSha, options.resultPath, options.env),
  ) as { attemptId?: string };
  if (resultRec.attemptId && resultRec.attemptId !== options.attemptId) {
    throw new BlockedError(
      'REMIX_ATTEMPT_MISMATCH',
      [resultRec.attemptId, options.attemptId],
      `BLOCKED REMIX_ATTEMPT_MISMATCH: remix result ${options.resultPath} belongs to attempt ${resultRec.attemptId}, expected ${options.attemptId}`,
    );
  }
  const planIdFromResult = options.resultPath.split('/')[2];
  const remixRecPath = `videoflow/remixes/${planIdFromResult}.json`;
  if (!options.snapshotTree.includes(remixRecPath)) {
    throw new BlockedError(
      'REMIX_ATTEMPT_MISMATCH',
      ['missing_plan', options.attemptId],
      `BLOCKED REMIX_ATTEMPT_MISMATCH: remix plan ${remixRecPath} is missing for result ${options.resultPath}`,
    );
  }
  const remixRec = JSON.parse(
    showFileAt(options.repoDir, options.snapshotSha, remixRecPath, options.env),
  ) as { attemptId?: string };
  if (!remixRec.attemptId || remixRec.attemptId !== options.attemptId) {
    throw new BlockedError(
      'REMIX_ATTEMPT_MISMATCH',
      [remixRec.attemptId ?? 'missing_attempt_id', options.attemptId],
      `BLOCKED REMIX_ATTEMPT_MISMATCH: remix record ${remixRecPath} belongs to attempt ${remixRec.attemptId ?? 'missing'}, expected ${options.attemptId}`,
    );
  }
}

function resolveReleaseRemixRef(
  repoDir: string,
  snapshotSha: string,
  attemptId: string,
  remixResultId?: string,
  env?: NodeJS.ProcessEnv,
): ReleaseRemixRef | undefined {
  const tree = listTree(repoDir, snapshotSha, env);
  if (remixResultId) {
    const matched = tree.find(
      (p) => p.startsWith('videoflow/remixes/') && p.includes('/results/') && p.endsWith(`/${remixResultId}.json`),
    );
    if (matched) {
      assertRemixOwnershipMatchesAttempt({
        repoDir,
        snapshotSha,
        attemptId,
        resultPath: matched,
        snapshotTree: tree,
        ...(env ? { env } : {}),
      });
    }
  }
  const remixFiles = tree.filter(
    (p) => p.startsWith('videoflow/remixes/') && !p.includes('/results/') && p.endsWith('.json'),
  );
  for (const rf of remixFiles) {
    let rec: { attemptId?: string; planId?: string; planDigest?: string };
    try {
      rec = JSON.parse(showFileAt(repoDir, snapshotSha, rf, env)) as {
        attemptId?: string;
        planId?: string;
        planDigest?: string;
      };
    } catch {
      continue;
    }
    if (rec.attemptId !== attemptId || !rec.planId || !rec.planDigest) continue;
    const resultFiles = tree.filter(
      (p) => p.startsWith(`videoflow/remixes/${rec.planId}/results/`) && p.endsWith('.json'),
    );
    if (resultFiles.length === 0) continue;
    let chosenPath = resultFiles[0]!;
    if (remixResultId) {
      const match = resultFiles.find((p) => p.endsWith(`/${remixResultId}.json`));
      if (match) chosenPath = match;
      else continue;
    } else if (resultFiles.length > 1) {
      throw new ConflictError(
        `CONFLICT REMIX_RESULT_AMBIGUOUS: multiple remix results found for plan ${rec.planId}; pass --remix-result`,
      );
    }
    const resultObj = JSON.parse(showFileAt(repoDir, snapshotSha, chosenPath, env)) as { resultId?: string };
    assertRemixOwnershipMatchesAttempt({
      repoDir,
      snapshotSha,
      attemptId,
      resultPath: chosenPath,
      snapshotTree: tree,
      env,
    });
    return {
      planId: rec.planId,
      planDigest: rec.planDigest,
      resultId: resultObj.resultId ?? path.basename(chosenPath, '.json'),
      recordPath: rf,
      resultPath: chosenPath,
    };
  }
  return undefined;
}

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
  approval?: ReleaseApproval;
  sourceReleaseId?: string;
  remixResultId?: string;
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

const RELEASE_TAG_RE = /^V([1-9][0-9]*)$/;

function allocateNextReleaseId(repoDir: string, env?: NodeJS.ProcessEnv): string {
  const tags = listTags(repoDir, env);
  let max = 0;
  for (const tag of tags) {
    const match = RELEASE_TAG_RE.exec(tag);
    if (match) {
      const n = Number(match[1]);
      if (n > max) max = n;
    }
  }
  return `V${max + 1}`;
}

export function parseTagBody(body: string): ReleaseBody {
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
  const lock = acquireWriteLock(options.homeDir, options.projectId, options.requestId);
  try {
    // 1. Idempotency check FIRST (before HEAD==sha), using persisted request record
    const existingReq = readReleaseRequest(options.homeDir, options.projectId, options.requestId);
    if (existingReq !== null) {
      const tag = readVerifiedTag(options.repoDir, existingReq.releaseId, options.env);
      if (tag !== null) {
        const body = parseTagBody(tag.body);
        if (existingReq.status !== 'created') {
          writeReleaseRequest(options.homeDir, options.projectId, {
            ...existingReq,
            status: 'created',
            tagObjectId: tag.objectId,
            updatedAt: new Date().toISOString(),
          });
        }
        return {
          releaseId: existingReq.releaseId,
          tagObjectId: tag.objectId,
          snapshotSha: tag.targetSha,
          reused: true,
          body,
        };
      }
    }

    // 2. Resolve releaseId (auto or explicit); auto skips reserved V1 unless allowRealV1 is set
    let releaseId =
      options.releaseId === 'auto'
        ? allocateNextReleaseId(options.repoDir, options.env)
        : options.releaseId;
    if (options.releaseId === 'auto' && releaseId === 'V1' && options.allowRealV1 !== true) {
      releaseId = 'V2';
    }
    assertReleaseId(releaseId);
    if (releaseId === 'V1' && options.allowRealV1 !== true) {
      throw new BlockedError(
        'REAL_V1_RESERVED',
        ['V1'],
        'BLOCKED REAL_V1_RESERVED: tests must use a test release ID, not V1',
      );
    }

    // 3. Check if explicit tag is already taken by a different request
    const existingTag = readVerifiedTag(options.repoDir, releaseId, options.env);
    if (existingTag !== null) {
      const body = parseTagBody(existingTag.body);
      if (body.requestId === options.requestId && body.snapshotSha === options.snapshotSha) {
        writeReleaseRequest(options.homeDir, options.projectId, {
          projectId: options.projectId,
          requestId: options.requestId,
          releaseId,
          attemptId: options.attemptId,
          snapshotSha: options.snapshotSha,
          finalPath: options.finalPath,
          finalSha256: body.finalSha256,
          approvalRef: body.approvalRef,
          status: 'created',
          tagObjectId: existingTag.objectId,
          createdAt: body.createdAt,
          updatedAt: new Date().toISOString(),
        });
        return {
          releaseId,
          tagObjectId: existingTag.objectId,
          snapshotSha: existingTag.targetSha,
          reused: true,
          body,
        };
      }
      throw new ConflictError(
        `CONFLICT RELEASE_ID_TAKEN: release ${releaseId} already points at ${existingTag.targetSha}`,
      );
    }

    // 4. Only for a new release: verify auth, HEAD, receipts, final, approval binding
    const approvalRef = options.approval?.approvalRef ?? options.approvalRef;
    verifyReleaseAuthorization(options.repoDir, approvalRef);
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
      approvalRef,
    );

    const finalAbs = path.join(options.repoDir, options.finalPath);
    if (!fs.existsSync(finalAbs)) {
      throw new BlockedError(
        'FINAL_MISSING',
        [options.finalPath],
        `BLOCKED FINAL_MISSING: ${options.finalPath}`,
      );
    }
    const finalSha256 = sha256File(finalAbs).oid;

    if (options.approval !== undefined) {
      if (
        options.approval.snapshotSha !== options.snapshotSha ||
        options.approval.finalSha256 !== finalSha256 ||
        options.approval.projectId !== options.projectId
      ) {
        throw new BlockedError(
          'APPROVAL_STALE',
          [options.approval.snapshotSha, options.snapshotSha],
          `BLOCKED APPROVAL_STALE: approval does not match snapshotSha=${options.snapshotSha} finalSha256=${finalSha256}`,
        );
      }
    }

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

    const now = new Date().toISOString();
    // 5. Persist request BEFORE creating the tag
    const remix = resolveReleaseRemixRef(
      options.repoDir,
      options.snapshotSha,
      options.attemptId,
      options.remixResultId,
      options.env,
    );

    writeReleaseRequest(options.homeDir, options.projectId, {
      projectId: options.projectId,
      requestId: options.requestId,
      releaseId,
      attemptId: options.attemptId,
      snapshotSha: options.snapshotSha,
      finalPath: options.finalPath,
      finalSha256,
      approvalRef,
      status: 'pending',
      createdAt: now,
      updatedAt: now,
    });

    const body = validateReleaseBody({
      format: 1,
      projectId: options.projectId,
      releaseId,
      requestId: options.requestId,
      attemptId: options.attemptId,
      snapshotSha: options.snapshotSha,
      finalPath: options.finalPath,
      finalSha256,
      bundleDigest,
      approvalRef,
      ...(options.approval ? { approval: options.approval } : {}),
      ...(options.sourceReleaseId ? { sourceReleaseId: options.sourceReleaseId } : {}),
      ...(remix ? { remix } : {}),
      createdAt: now,
    });
    const tagObjectId = createAnnotatedTag(
      options.repoDir,
      releaseId,
      options.snapshotSha,
      `${JSON.stringify(body, null, 2)}\n`,
      options.env,
    );

    const relEnv = options.env ?? process.env;
    const allowTestFault =
      relEnv.NODE_ENV !== 'production' &&
      (relEnv.NODE_ENV === 'test' || relEnv.VF_ENABLE_TEST_FAULTS === '1' || Boolean(process.env.NODE_TEST_CONTEXT));
    if (allowTestFault && relEnv.VF_TEST_FAULT === 'after_tag_before_created') {
      throw new Error('INJECTED_FAULT: crashed after tag creation before writing status=created');
    }

    // 6. Mark request as created AFTER tag succeeds
    writeReleaseRequest(options.homeDir, options.projectId, {
      projectId: options.projectId,
      requestId: options.requestId,
      releaseId,
      attemptId: options.attemptId,
      snapshotSha: options.snapshotSha,
      finalPath: options.finalPath,
      finalSha256,
      approvalRef,
      status: 'created',
      tagObjectId,
      createdAt: now,
      updatedAt: new Date().toISOString(),
    });
    return {
      releaseId,
      tagObjectId,
      snapshotSha: options.snapshotSha,
      reused: false,
      body,
    };
  } finally {
    releaseWriteLock(options.homeDir, options.projectId, lock.token);
  }
}

export function verifyReleaseAtOid(options: {
  repoDir: string;
  releaseId: string;
  tagOid: string;
  env?: NodeJS.ProcessEnv;
}): ReleaseResult {
  const tag = readTagObject(options.repoDir, options.tagOid, options.releaseId, options.env);
  if (tag === null) {
    throw new BlockedError(
      'RELEASE_STALE',
      [options.releaseId, 'tag object invalid or not an annotated commit tag'],
      `BLOCKED RELEASE_STALE: ${options.releaseId} tag object ${options.tagOid} is invalid`,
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
  return {
    releaseId: options.releaseId,
    tagObjectId: tag.objectId,
    snapshotSha: tag.targetSha,
    reused: true,
    body,
  };
}

export function verifyRelease(options: {
  repoDir: string;
  releaseId: string;
  env?: NodeJS.ProcessEnv;
}): ReleaseResult {
  const tag = readVerifiedTag(options.repoDir, options.releaseId, options.env);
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
  return {
    releaseId: options.releaseId,
    tagObjectId: tag.objectId,
    snapshotSha: tag.targetSha,
    reused: true,
    body,
  };
}
