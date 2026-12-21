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
import { attachPipelineContext, BlockedError } from '../errors.js';
import { runGit } from '../git/exec.js';
import { listTree, showFileAt } from '../git/repo.js';
import { resolveOpenMontagePython } from '../openmontage.js';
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
  projectId: string,
  commentId: string,
  authorId: string,
  env?: NodeJS.ProcessEnv,
): boolean {
  const ckptPath = path.join(repoDir, 'checkpoint_publish.json');
  let existingData: Record<string, unknown> = {};
  if (fs.existsSync(ckptPath)) {
    try {
      existingData = JSON.parse(fs.readFileSync(ckptPath, 'utf8')) as Record<string, unknown>;
      if (existingData.status === 'completed' && existingData.human_approved === true) {
        return false; // no-op on rerun
      }
    } catch {
      existingData = {};
    }
  }
  const omDir = (env ?? process.env).OPENMONTAGE_DIR;
  if (!omDir || !fs.existsSync(path.join(omDir, 'lib', 'checkpoint.py'))) {
    throw new BlockedError(
      'OPENMONTAGE_DIR_MISSING',
      ['OPENMONTAGE_DIR'],
      'BLOCKED OPENMONTAGE_DIR_MISSING: direct-mode publish checkpoint promotion requires OPENMONTAGE_DIR with lib/checkpoint.py',
    );
  }
  const pyBin = resolveOpenMontagePython(omDir);
  if (!pyBin) {
    throw new BlockedError(
      'OPENMONTAGE_PYTHON_MISSING',
      [omDir],
      `BLOCKED OPENMONTAGE_PYTHON_MISSING: could not resolve OpenMontage Python under ${omDir}`,
    );
  }
  const existingArtifacts =
    existingData.artifacts && typeof existingData.artifacts === 'object'
      ? existingData.artifacts
      : {};
  const existingMeta =
    existingData.metadata && typeof existingData.metadata === 'object'
      ? existingData.metadata
      : {};
  const pipelineType =
    typeof existingData.pipeline_type === 'string' && existingData.pipeline_type.length > 0
      ? existingData.pipeline_type
      : undefined;
  const existingReview = existingData.review;
  const pipelineDir = path.dirname(repoDir);
  const omProjectId = path.basename(repoDir);
  const pyScript = [
    'import sys, json',
    'from pathlib import Path',
    `sys.path.insert(0, ${JSON.stringify(omDir)})`,
    'from lib.checkpoint import write_checkpoint',
    `artifacts = json.loads(${JSON.stringify(JSON.stringify(existingArtifacts))})`,
    `meta = json.loads(${JSON.stringify(JSON.stringify(existingMeta))})`,
    `meta.update({"approved_by": ${JSON.stringify(authorId)}, "approval_comment_id": ${JSON.stringify(commentId)}})`,
    pipelineType
      ? `write_checkpoint(Path(${JSON.stringify(pipelineDir)}), ${JSON.stringify(omProjectId)}, "publish", "completed", artifacts, pipeline_type=${JSON.stringify(pipelineType)}, human_approved=True, metadata=meta${existingReview !== undefined ? `, review=json.loads(${JSON.stringify(JSON.stringify(existingReview))})` : ''})`
      : `write_checkpoint(Path(${JSON.stringify(pipelineDir)}), ${JSON.stringify(omProjectId)}, "publish", "completed", artifacts, human_approved=True, metadata=meta${existingReview !== undefined ? `, review=json.loads(${JSON.stringify(JSON.stringify(existingReview))})` : ''})`,
  ].join('\n');
  execFileSync(pyBin, ['-c', pyScript], { cwd: repoDir, env: env ?? process.env, stdio: 'pipe' });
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
      // Ensure pre_tag ledger is finalized if a prior crash happened after tagging/recording
      const preTagOpKey = approvalOpKey(cand.taskId, 'pre_tag', cand.snapshotSha);
      try {
        finalizeApprovalLedgerEntry({ ledgerDir: options.homeDir, opKey: preTagOpKey });
      } catch {
        // Ignore if no reservation exists (e.g. legacy issuer-mode release)
      }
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

  // B4: Enforce managed release gates (change record + rework gate + remix result) before consuming approval
  const managed = (options.env?.VF_MANAGED_MODE ?? process.env.VF_MANAGED_MODE) === '1';
  const snapshotTree = listTree(options.repoDir, cand.snapshotSha, options.env);
  const matchedResultPath = snapshotTree.find(
    (p) => p.startsWith('videoflow/remixes/') && p.includes('/results/') && p.endsWith(`/${cand.resultId}.json`),
  );
  if (managed) {
    if (!readChangeRecord(options.repoDir, cand.changeId)) {
      throw new BlockedError(
        'CHANGE_NOT_FOUND',
        [cand.changeId],
        `BLOCKED CHANGE_NOT_FOUND: change record ${cand.changeId} not found for candidate ${options.candidate}`,
      );
    }
    assertReworkGate({ repoDir: options.repoDir, changeId: cand.changeId, stage: 'release' });
    if (!matchedResultPath) {
      throw new BlockedError(
        'REMIX_RESULT_NOT_FOUND',
        [cand.resultId],
        `BLOCKED REMIX_RESULT_NOT_FOUND: remix result ${cand.resultId} not found in snapshot ${cand.snapshotSha}`,
      );
    }
  }
  if (matchedResultPath) {
    // Item 3: Reject cross-attempt remix result OR remix plan before approval/checkpoint/tag (managed and direct/default)
    const resultRec = JSON.parse(showFileAt(options.repoDir, cand.snapshotSha, matchedResultPath, options.env)) as {
      attemptId?: string;
    };
    if (resultRec.attemptId && resultRec.attemptId !== cand.attemptId) {
      throw attachPipelineContext(
        new BlockedError(
          'REMIX_ATTEMPT_MISMATCH',
          [resultRec.attemptId, cand.attemptId],
          `BLOCKED REMIX_ATTEMPT_MISMATCH: remix result ${matchedResultPath} belongs to attempt ${resultRec.attemptId}, expected ${cand.attemptId}`,
        ),
        { step: 'verify_remix', completed: [...completed] },
      );
    }
    const planIdFromResult = matchedResultPath.split('/')[2];
    const remixRecPath = `videoflow/remixes/${planIdFromResult}.json`;
    if (snapshotTree.includes(remixRecPath)) {
      const remixRec = JSON.parse(showFileAt(options.repoDir, cand.snapshotSha, remixRecPath, options.env)) as { attemptId?: string };
      if (remixRec.attemptId && remixRec.attemptId !== cand.attemptId) {
        throw attachPipelineContext(
          new BlockedError(
            'REMIX_ATTEMPT_MISMATCH',
            [remixRec.attemptId, cand.attemptId],
            `BLOCKED REMIX_ATTEMPT_MISMATCH: remix record ${remixRecPath} belongs to attempt ${remixRec.attemptId}, expected ${cand.attemptId}`,
          ),
          { step: 'verify_remix', completed: [...completed] },
        );
      }
    }
  }

  let verified;
  try {
    verified = verifyDirectApproval({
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
  } catch (err) {
    throw attachPipelineContext(err, { step: 'verify_approval', completed: [...completed] });
  }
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

  const reserveOrResumeSameRequest = (cred: ApprovalCredential): void => {
    try {
      reserveApprovalLedgerEntry({ ledgerDir: options.homeDir, credential: cred, requestId });
    } catch (err) {
      if (err instanceof BlockedError && err.reasonCode === 'APPROVAL_ALREADY_CONSUMED') {
        const safeKey = cred.opKey.replace(/[^a-zA-Z0-9_-]/g, '_');
        const ledgerFile = path.join(options.homeDir, 'consumed-credentials', `${safeKey}.json`);
        if (fs.existsSync(ledgerFile)) {
          const entry = JSON.parse(fs.readFileSync(ledgerFile, 'utf8')) as { requestId?: string };
          if (entry.requestId === requestId) {
            return; // B3: retry of the same request resumes its own consumed checkpoint entry
          }
        }
      }
      throw err;
    }
  };
  reserveOrResumeSameRequest(ckptCred);
  reserveOrResumeSameRequest(preTagCred);
  completed.push('reserve_ledger');

  // D1: only in direct mode, promote publish checkpoint after verified approval
  let checkpointPromoted: boolean;
  try {
    checkpointPromoted = writePublishCheckpointDirect(
      options.repoDir,
      options.projectId,
      verified.commentId,
      verified.authorId,
      options.env,
    );
  } catch (err) {
    throw attachPipelineContext(err, { step: 'promote_checkpoint', completed: [...completed] });
  }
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
  const releaseEnv = options.env ?? process.env;
  const allowTestFault =
    releaseEnv.NODE_ENV !== 'production' &&
    (releaseEnv.NODE_ENV === 'test' || releaseEnv.VF_ENABLE_TEST_FAULTS === '1' || Boolean(process.env.NODE_TEST_CONTEXT));
  if (allowTestFault && releaseEnv.VF_TEST_FAULT === 'after_tag') {
    throw new Error('INJECTED_FAULT: crashed after tag creation before finalizing pre_tag ledger');
  }
  finalizeApprovalLedgerEntry({ ledgerDir: options.homeDir, opKey: preTagCred.opKey });
  completed.push('release_create');

  verifyRelease({ repoDir: options.repoDir, releaseId: release.releaseId, env: options.env });
  completed.push('release_verify');

  return {
    ok: true,
    candidate: options.candidate,
    releaseId: release.releaseId,
    tagObjectId: release.tagObjectId,
    snapshotSha: cand.snapshotSha,
    checkpointPromoted,
    reused: release.reused,
    completed,
  };
}
