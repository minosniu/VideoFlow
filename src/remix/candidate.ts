import fs from 'node:fs';
import path from 'node:path';
import { writeJsonDurable } from '../budget.js';
import { BlockedError, ConflictError } from '../errors.js';

export interface RemixCandidateRecord {
  format: 1;
  candidateId: string;
  attemptId: string;
  planDigest: string;
  resultId: string;
  snapshotSha: string;
  finalPath: string;
  finalSha256: string;
  changeId: string;
  parentCandidateId?: string;
  invalidated?: {
    reason: string;
    at: string;
  };
  createdAt: string;
}

export function candidateFilePath(repoDir: string, candidateId: string): string {
  return path.join(repoDir, 'videoflow', 'candidates', `${candidateId}.json`);
}

export function readCandidateRecord(
  repoDir: string,
  candidateId: string,
): RemixCandidateRecord | null {
  const file = candidateFilePath(repoDir, candidateId);
  if (!fs.existsSync(file)) return null;
  return JSON.parse(fs.readFileSync(file, 'utf8')) as RemixCandidateRecord;
}

export function createCandidateRecord(options: {
  repoDir: string;
  candidateId: string;
  attemptId: string;
  planDigest: string;
  resultId: string;
  snapshotSha: string;
  finalPath: string;
  finalSha256: string;
  changeId: string;
  parentCandidateId?: string;
}): { record: RemixCandidateRecord; path: string; deduplicated: boolean } {
  if (!/^[0-9a-f]{40}$/i.test(options.snapshotSha)) {
    throw new BlockedError(
      'INVALID_SNAPSHOT_SHA',
      [options.snapshotSha],
      `BLOCKED INVALID_SNAPSHOT_SHA: candidate snapshotSha must be a full 40-char SHA`,
    );
  }
  const file = candidateFilePath(options.repoDir, options.candidateId);
  const existing = readCandidateRecord(options.repoDir, options.candidateId);
  if (existing !== null) {
    if (
      existing.attemptId === options.attemptId &&
      existing.planDigest === options.planDigest &&
      existing.resultId === options.resultId &&
      existing.snapshotSha === options.snapshotSha &&
      existing.finalSha256 === options.finalSha256
    ) {
      return { record: existing, path: file, deduplicated: true };
    }
    throw new ConflictError(
      `CONFLICT CANDIDATE_CONFLICT: candidate ${options.candidateId} already exists with different metadata`,
    );
  }
  const record: RemixCandidateRecord = {
    format: 1,
    candidateId: options.candidateId,
    attemptId: options.attemptId,
    planDigest: options.planDigest,
    resultId: options.resultId,
    snapshotSha: options.snapshotSha,
    finalPath: options.finalPath,
    finalSha256: options.finalSha256,
    changeId: options.changeId,
    ...(options.parentCandidateId ? { parentCandidateId: options.parentCandidateId } : {}),
    createdAt: new Date().toISOString(),
  };
  writeJsonDurable(file, record);
  return { record, path: file, deduplicated: false };
}

export function invalidateCandidate(options: {
  repoDir: string;
  candidateId: string;
  reason: string;
}): RemixCandidateRecord {
  const existing = readCandidateRecord(options.repoDir, options.candidateId);
  if (existing === null) {
    throw new BlockedError(
      'CANDIDATE_NOT_FOUND',
      [options.candidateId],
      `BLOCKED CANDIDATE_NOT_FOUND: ${options.candidateId}`,
    );
  }
  const updated: RemixCandidateRecord = {
    ...existing,
    invalidated: {
      reason: options.reason,
      at: new Date().toISOString(),
    },
  };
  writeJsonDurable(candidateFilePath(options.repoDir, options.candidateId), updated);
  return updated;
}
