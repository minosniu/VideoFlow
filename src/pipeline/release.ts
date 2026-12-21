import fs from 'node:fs';
import path from 'node:path';
import {
  approvalOpKey,
  finalizeApprovalLedgerEntry,
  reserveApprovalLedgerEntry,
  type ApprovalCredential,
} from '../archive/approval.js';
import { verifyDirectApproval } from '../archive/approval-source.js';
import { resolveApprovalMode } from '../config.js';
import { BlockedError } from '../errors.js';
import { createRelease, verifyRelease } from '../release/release.js';

export interface CandidateRecord {
  format: 1;
  candidate: string;
  issue: string;
  taskId: string;
  attemptId: string;
  changeId: string;
  snapshotSha: string;
  finalPath: string;
  finalSha256: string;
  resultId: string;
  invalidated?: boolean;
}

export interface PipelineReleaseResult {
  ok: true;
  candidate: string;
  releaseId: string;
  tagObjectId: string;
  snapshotSha: string;
  checkpointPromoted: boolean;
  reused: boolean;
  completed: string[];
}

function writePublishCheckpointDirect(repoDir: string, commentId: string, authorId: string): boolean {
  const ckptPath = path.join(repoDir, 'checkpoint_publish.json');
  if (fs.existsSync(ckptPath)) {
    try {
      const existing = JSON.parse(fs.readFileSync(ckptPath, 'utf8')) as {
        status?: string;
        human_approved?: boolean;
      };
      if (existing.status === 'completed' && existing.human_approved === true) {
        return false; // no-op on rerun
      }
    } catch {
      // overwrite invalid file only after approval verification
    }
  }
  const existingData = fs.existsSync(ckptPath)
    ? (JSON.parse(fs.readFileSync(ckptPath, 'utf8')) as Record<string, unknown>)
    : {};
  const updated = {
    ...existingData,
    stage: 'publish',
    status: 'completed',
    human_approved: true,
    approved_by: authorId,
    approval_comment_id: commentId,
    approved_at: new Date().toISOString(),
  };
  fs.writeFileSync(ckptPath, `${JSON.stringify(updated, null, 2)}\n`, 'utf8');
  return true;
}

export function runPipelineRelease(options: {
  repoDir: string;
  homeDir: string;
  projectId: string;
  candidate: string;
  releaseId: string;
  approvalRef: string;
  commentId?: string;
  authorizedAuthors?: string[];
  env?: NodeJS.ProcessEnv;
}): PipelineReleaseResult {
  const completed: string[] = [];
  const mode = resolveApprovalMode(options.homeDir, options.env);
  if (mode !== 'direct') {
    throw new BlockedError(
      'DIRECT_MODE_REQUIRED',
      [mode],
      'BLOCKED DIRECT_MODE_REQUIRED: vf pipeline release requires approval.mode = "direct" (use issuer mode with credential files otherwise)',
    );
  }

  const candPath = path.join(options.repoDir, 'videoflow', 'candidates', `${options.candidate}.json`);
  if (!fs.existsSync(candPath)) {
    throw new BlockedError('CANDIDATE_NOT_FOUND', [options.candidate], `BLOCKED CANDIDATE_NOT_FOUND: ${options.candidate}`);
  }
  const cand = JSON.parse(fs.readFileSync(candPath, 'utf8')) as CandidateRecord;
  if (cand.invalidated) {
    throw new BlockedError('CANDIDATE_INVALIDATED', [options.candidate], `BLOCKED CANDIDATE_INVALIDATED: ${options.candidate}`);
  }
  completed.push('load_candidate');

  const authors =
    options.authorizedAuthors ??
    (options.env?.VF_AUTHORIZED_AUTHORS ?? process.env.VF_AUTHORIZED_AUTHORS ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);

  const requestId = `${cand.taskId}-${options.candidate}-release`;

  const verified = verifyDirectApproval({
    homeDir: options.homeDir,
    issueRef: cand.issue,
    taskId: cand.taskId,
    code: options.candidate,
    decisionType: 'native_checkpoint',
    digest: cand.snapshotSha,
    authorizedAuthors: authors,
    ...(options.commentId ? { commentId: options.commentId } : {}),
    ...(options.env ? { env: options.env } : {}),
  });
  completed.push('verify_approval');

  const ckptCred: ApprovalCredential = {
    ...verified,
    decisionType: 'native_checkpoint',
    opKey: approvalOpKey(cand.taskId, 'native_checkpoint', cand.snapshotSha),
  };
  const preTagCred: ApprovalCredential = {
    ...verified,
    decisionType: 'pre_tag',
    opKey: approvalOpKey(cand.taskId, 'pre_tag', cand.snapshotSha),
  };

  reserveApprovalLedgerEntry({ ledgerDir: options.homeDir, credential: ckptCred, requestId });
  reserveApprovalLedgerEntry({ ledgerDir: options.homeDir, credential: preTagCred, requestId });
  completed.push('reserve_ledger');

  // D1: only in direct mode, promote publish checkpoint after verified approval
  const checkpointPromoted = writePublishCheckpointDirect(
    options.repoDir,
    verified.commentId,
    verified.authorId,
  );
  finalizeApprovalLedgerEntry({ ledgerDir: options.homeDir, opKey: ckptCred.opKey });
  completed.push('native_checkpoint');

  const release = createRelease({
    repoDir: options.repoDir,
    homeDir: options.homeDir,
    projectId: options.projectId,
    releaseId: options.releaseId,
    requestId,
    attemptId: cand.attemptId,
    snapshotSha: cand.snapshotSha,
    finalPath: cand.finalPath,
    approvalRef: options.approvalRef,
    approval: {
      projectId: options.projectId,
      approvalRef: options.approvalRef,
      snapshotSha: cand.snapshotSha,
      finalSha256: cand.finalSha256,
      approver: verified.authorId,
      approvedAt: verified.issuedAt,
      commentId: verified.commentId,
    } as never,
    remixResultId: cand.resultId,
    ...(options.env ? { env: options.env } : {}),
  });
  finalizeApprovalLedgerEntry({ ledgerDir: options.homeDir, opKey: preTagCred.opKey });
  completed.push('release_create');

  verifyRelease({ repoDir: options.repoDir, releaseId: options.releaseId, env: options.env });
  completed.push('release_verify');

  return {
    ok: true,
    candidate: options.candidate,
    releaseId: options.releaseId,
    tagObjectId: release.tagObjectId,
    snapshotSha: cand.snapshotSha,
    checkpointPromoted,
    reused: release.reused,
    completed,
  };
}
