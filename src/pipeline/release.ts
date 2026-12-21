import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {
  approvalOpKey,
  finalizeApprovalLedgerEntry,
  reserveApprovalLedgerEntry,
  type ApprovalCredential,
} from '../archive/approval.js';
import { verifyDirectApproval } from '../archive/approval-source.js';
import { readChangeRecord } from '../archive/change.js';
import { assertReworkGate } from '../archive/rework.js';
import { resolveApprovalMode } from '../config.js';
import { BlockedError } from '../errors.js';
import { runGit } from '../git/exec.js';
import { createRelease, verifyRelease } from '../release/release.js';
import { readReleaseRequest } from '../state/index.js';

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

function writePublishCheckpointDirect(
  repoDir: string,
  commentId: string,
  authorId: string,
  env?: NodeJS.ProcessEnv,
): boolean {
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
  const omDir = (env ?? process.env).OPENMONTAGE_DIR;
  if (omDir && fs.existsSync(path.join(omDir, 'lib', 'checkpoint.py'))) {
    const pyScript = [
      'import sys, json',
      `sys.path.insert(0, ${JSON.stringify(omDir)})`,
      'from lib.checkpoint import write_checkpoint',
      `write_checkpoint(${JSON.stringify(repoDir)}, "publish", status="completed", human_approved=True, metadata={"approved_by": ${JSON.stringify(authorId)}, "approval_comment_id": ${JSON.stringify(commentId)}})`,
    ].join('\n');
    execFileSync('python3', ['-c', pyScript], { cwd: repoDir, env: env ?? process.env, stdio: 'pipe' });
    return true;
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

  // B3: Idempotent rerun after a successful release returns existing tag without re-consuming approval
  const priorReq = readReleaseRequest(options.homeDir, options.projectId, requestId);
  if (priorReq?.status === 'created') {
    const tagCheck = runGit(['rev-parse', '-q', '--verify', `refs/tags/${priorReq.releaseId}`], {
      cwd: options.repoDir,
      env: options.env,
      allowFail: true,
    });
    if (tagCheck.status === 0) {
      verifyRelease({ repoDir: options.repoDir, releaseId: priorReq.releaseId, env: options.env });
      completed.push('release_verify');
      return {
        ok: true,
        candidate: options.candidate,
        releaseId: priorReq.releaseId,
        tagObjectId: tagCheck.stdout.trim(),
        snapshotSha: priorReq.snapshotSha,
        checkpointPromoted: false,
        reused: true,
        completed,
      };
    }
  }

  // B4: Enforce managed release gates (change record + rework gate) before consuming approval
  const managed = (options.env?.VF_MANAGED_MODE ?? process.env.VF_MANAGED_MODE) === '1';
  if (managed) {
    if (!readChangeRecord(options.repoDir, cand.changeId)) {
      throw new BlockedError(
        'CHANGE_NOT_FOUND',
        [cand.changeId],
        `BLOCKED CHANGE_NOT_FOUND: change record ${cand.changeId} not found for candidate ${options.candidate}`,
      );
    }
    assertReworkGate({ repoDir: options.repoDir, changeId: cand.changeId, stage: 'release' });
  }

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
    options.env,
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
