import fs from 'node:fs';
import { BlockedError } from '../errors.js';
import { resolveCommitSha } from '../git/index.js';
import { verifyRelease } from '../release/release.js';
import {
  acquireWriteLock,
  ensureProjectState,
  listAttemptStates,
  readAttemptState,
  readGeneration,
  releaseWriteLock,
  writeAttemptState,
  writeGeneration,
  type AttemptStateRecord,
} from '../state/index.js';
import { provisionAttemptWorktree } from './worktree.js';
import { assertWritableActiveWorkspace, readUnfinishedOps } from './switch.js';

export interface AttemptStartOptions {
  repoDir: string;
  homeDir: string;
  projectId: string;
  attemptId: string;
  from: string;
  taskId: string;
  issueRef?: string;
  requirementFile?: string;
  env?: NodeJS.ProcessEnv;
}

export interface AttemptStartResult {
  attempt: AttemptStateRecord;
  reused: boolean;
}

const RELEASE_ID_RE = /^V[1-9][0-9]*$/;

export function startAttempt(options: AttemptStartOptions): AttemptStartResult {
  const lock = acquireWriteLock(options.homeDir, options.projectId, `attempt-start:${options.attemptId}`);
  try {
    const unfinished = readUnfinishedOps(options.homeDir, options.projectId);
    if (unfinished.length > 0) {
      throw new BlockedError(
        'OP_INTERRUPTED',
        unfinished.map((u) => `${u.op}:${u.ref ?? u.snapshotSha ?? ''}`),
        `BLOCKED OP_INTERRUPTED: ${unfinished.length} unfinished operation(s) in op-log must be recovered before starting attempt`,
      );
    }
    assertWritableActiveWorkspace(options.homeDir, options.projectId);
    ensureProjectState(options.homeDir, options.projectId);
    let startSha: string;
    let sourceReleaseId: string | undefined;
    if (RELEASE_ID_RE.test(options.from)) {
      const verified = verifyRelease({
        repoDir: options.repoDir,
        releaseId: options.from,
        env: options.env,
      });
      startSha = verified.snapshotSha;
      sourceReleaseId = options.from;
    } else {
      startSha = resolveCommitSha(options.repoDir, options.from, options.env);
    }

    const existing = readAttemptState(options.homeDir, options.projectId, options.attemptId);
    if (existing !== null) {
      if (existing.startSha === startSha && existing.taskId === options.taskId) {
        return { attempt: existing, reused: true };
      }
      throw new BlockedError(
        'ATTEMPT_CONFLICT',
        [options.attemptId, existing.startSha, startSha],
        `BLOCKED ATTEMPT_CONFLICT: attempt ${options.attemptId} already exists with startSha=${existing.startSha}, taskId=${existing.taskId}`,
      );
    }

    const branch = `attempt/${options.attemptId}`;
    const worktreePath = provisionAttemptWorktree({
      repoDir: options.repoDir,
      homeDir: options.homeDir,
      projectId: options.projectId,
      attemptId: options.attemptId,
      branch,
      startSha,
      env: options.env,
    });

    const generation = readGeneration(options.homeDir, options.projectId);
    const requirement =
      options.requirementFile && fs.existsSync(options.requirementFile)
        ? fs.readFileSync(options.requirementFile, 'utf8')
        : undefined;
    const now = new Date().toISOString();
    const record: AttemptStateRecord = {
      projectId: options.projectId,
      attemptId: options.attemptId,
      branch,
      worktreePath,
      startSha,
      ...(sourceReleaseId ? { sourceReleaseId } : {}),
      taskId: options.taskId,
      ...(options.issueRef ? { issueRef: options.issueRef } : {}),
      ...(requirement !== undefined ? { requirement } : {}),
      generation,
      retryCount: 0,
      status: 'active',
      createdAt: now,
      updatedAt: now,
    };
    writeAttemptState(options.homeDir, options.projectId, record);
    return { attempt: record, reused: false };
  } finally {
    releaseWriteLock(options.homeDir, options.projectId, lock.token);
  }
}

export function getAttemptStatus(
  homeDir: string,
  projectId: string,
  attemptId: string,
): AttemptStateRecord {
  const record = readAttemptState(homeDir, projectId, attemptId);
  if (record === null) {
    throw new BlockedError(
      'ATTEMPT_NOT_FOUND',
      [attemptId],
      `BLOCKED ATTEMPT_NOT_FOUND: ${attemptId}`,
    );
  }
  return record;
}

export function pauseAttempt(
  homeDir: string,
  projectId: string,
  attemptId: string,
  reason?: string,
): AttemptStateRecord {
  const lock = acquireWriteLock(homeDir, projectId, `attempt-pause:${attemptId}`);
  try {
    const record = getAttemptStatus(homeDir, projectId, attemptId);
    const next: AttemptStateRecord = {
      ...record,
      status: 'paused',
      ...(reason ? { reason } : {}),
      updatedAt: new Date().toISOString(),
    };
    writeAttemptState(homeDir, projectId, next);
    return next;
  } finally {
    releaseWriteLock(homeDir, projectId, lock.token);
  }
}

export function abandonAttempt(
  homeDir: string,
  projectId: string,
  attemptId: string,
  reason?: string,
): AttemptStateRecord {
  const lock = acquireWriteLock(homeDir, projectId, `attempt-abandon:${attemptId}`);
  try {
    const record = getAttemptStatus(homeDir, projectId, attemptId);
    const next: AttemptStateRecord = {
      ...record,
      status: 'abandoned',
      ...(reason ? { reason } : {}),
      updatedAt: new Date().toISOString(),
    };
    writeAttemptState(homeDir, projectId, next);
    return next;
  } finally {
    releaseWriteLock(homeDir, projectId, lock.token);
  }
}

export function retryAttempt(
  homeDir: string,
  projectId: string,
  attemptId: string,
): AttemptStateRecord {
  const lock = acquireWriteLock(homeDir, projectId, `attempt-retry:${attemptId}`);
  try {
    const record = getAttemptStatus(homeDir, projectId, attemptId);
    const nextGen = readGeneration(homeDir, projectId) + 1;
    writeGeneration(homeDir, projectId, nextGen);
    const next: AttemptStateRecord = {
      ...record,
      status: 'active',
      generation: nextGen,
      retryCount: record.retryCount + 1,
      updatedAt: new Date().toISOString(),
    };
    writeAttemptState(homeDir, projectId, next);
    return next;
  } finally {
    releaseWriteLock(homeDir, projectId, lock.token);
  }
}

export { listAttemptStates };
