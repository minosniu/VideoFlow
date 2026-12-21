import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { allocateApprovalShortCode, findApprovalCodeForDigest } from '../archive/approval.js';
import { archiveStage } from '../archive/archive.js';
import { verifyAuthorizationScope } from '../archive/native.js';
import { assertReworkGate } from '../archive/rework.js';
import { unexpectedChanges } from '../archive/scan.js';
import { attachPipelineContext, BlockedError, toErrorJson, type StructuredErrorJson } from '../errors.js';
import { headSha } from '../git/index.js';
import { runGit } from '../git/exec.js';
import { assertFullCoverage } from '../relations/coverage.js';
import { restoreCheck } from '../release/restore.js';
import { recordRemixResult } from '../remix/result.js';
import { readTaskRecord } from '../state/index.js';
import { handoffRemixTask, readRemixTask } from '../state/remix-task.js';
import { loadAndValidateHandoffSpec, type HandoffSpec } from './spec.js';

export interface PipelinePrepareResult {
  ok: true;
  status: 'awaiting_approval';
  projectId: string;
  issue: string;
  taskId: string;
  attemptId: string;
  changeId: string;
  candidate: string;
  snapshotSha: string;
  finalPath: string;
  finalSha256: string;
  coverageRatio: number;
  replyWith: string;
  completed: string[];
}

export function runPipelinePrepare(options: {
  repoDir: string;
  homeDir: string;
  projectId: string;
  specPath: string;
  env?: NodeJS.ProcessEnv;
}): PipelinePrepareResult {
  const completed: string[] = [];
  let spec: HandoffSpec;
  try {
    spec = loadAndValidateHandoffSpec({ specPath: options.specPath, repoDir: options.repoDir });
  } catch (err) {
    throw attachPipelineContext(err, { step: 'validate_spec', completed: [...completed] });
  }
  completed.push('validate_spec');

  if (spec.projectId !== options.projectId) {
    throw attachPipelineContext(
      new BlockedError(
        'PROJECT_MISMATCH',
        [spec.projectId, options.projectId],
        `BLOCKED PROJECT_MISMATCH: handoff projectId ${spec.projectId} != ${options.projectId}`,
      ),
      { step: 'validate_spec', completed: [...completed] },
    );
  }

  // Item 6: OpenMontage preflight (must be set and contain lib/checkpoint.py)
  const omDir = (options.env ?? process.env).OPENMONTAGE_DIR;
  if (!omDir || !fs.existsSync(omDir) || !fs.existsSync(path.join(omDir, 'lib', 'checkpoint.py'))) {
    throw attachPipelineContext(
      new BlockedError(
        'OPENMONTAGE_DIR_MISSING',
        [omDir ?? 'OPENMONTAGE_DIR'],
        `BLOCKED OPENMONTAGE_DIR_MISSING: ${omDir ?? 'OPENMONTAGE_DIR'} is missing or does not contain lib/checkpoint.py`,
      ),
      { step: 'preflight', completed: [...completed] },
    );
  }

  // B5: Verify authorization record exists and covers publish scope before archiving
  try {
    verifyAuthorizationScope(options.repoDir, 'publish', spec.authorizationId);
  } catch (err) {
    throw attachPipelineContext(err, { step: 'verify_authorization', completed: [...completed] });
  }
  completed.push('verify_authorization');

  // B5/G6: Verify handoff identity via persisted handoff record (never allow merely by owner/seq/headSha)
  const specDigest = crypto
    .createHash('sha256')
    .update(
      JSON.stringify({
        projectId: spec.projectId,
        issue: spec.issue,
        taskId: spec.taskId,
        attemptId: spec.attemptId,
        changeId: spec.changeId,
        authorizationId: spec.authorizationId,
        seq: spec.seq,
        baseSha: spec.baseSha,
        finalPath: spec.finalPath,
        result: spec.result ?? null,
        stages: spec.stages,
      }),
    )
    .digest('hex');
  const handoffRecordPath = path.join(
    options.homeDir,
    'projects',
    spec.projectId,
    'prepare-handoffs',
    `${spec.taskId}.json`,
  );
  const priorHandoff = fs.existsSync(handoffRecordPath)
    ? (JSON.parse(fs.readFileSync(handoffRecordPath, 'utf8')) as {
        digest?: string;
        seq?: number;
        baseSha?: string;
        resultSnapshotSha?: string;
        handedOff?: boolean;
      })
    : null;
  const remixTask = readRemixTask(options.homeDir, spec.projectId, spec.taskId);
  const isSameHandoffRerun =
    priorHandoff !== null &&
    priorHandoff.handedOff === true &&
    priorHandoff.digest === specDigest &&
    priorHandoff.seq === spec.seq &&
    priorHandoff.baseSha === spec.baseSha &&
    remixTask !== null &&
    remixTask.handoffSeq === spec.seq + 1;

  // Item 5: Check baseSha BEFORE handoff so wrong baseSha never moves task ownership
  let currentBaseSha = headSha(options.repoDir, options.env);
  const priorShas = new Set(
    spec.stages
      .map((s) => readTaskRecord(options.homeDir, spec.projectId, `${spec.taskId}-${s.stage}`)?.snapshotSha)
      .filter((sha): sha is string => typeof sha === 'string' && sha.length > 0),
  );
  if (priorHandoff?.resultSnapshotSha) {
    priorShas.add(priorHandoff.resultSnapshotSha);
  }
  if (spec.baseSha !== currentBaseSha && !priorShas.has(currentBaseSha)) {
    throw attachPipelineContext(
      new BlockedError(
        'BASE_DRIFT',
        [spec.baseSha, currentBaseSha],
        `BLOCKED BASE_DRIFT: handoff baseSha ${spec.baseSha} does not match HEAD ${currentBaseSha}`,
      ),
      { step: 'preflight', completed: [...completed] },
    );
  }

  // Item 6: Reject stale OR skipped-ahead seq when remix task exists, or invalid seq when no task exists
  if (
    remixTask &&
    typeof remixTask.handoffSeq === 'number' &&
    spec.seq !== remixTask.handoffSeq &&
    !isSameHandoffRerun
  ) {
    throw attachPipelineContext(
      new BlockedError(
        'HANDOFF_STALE',
        [String(spec.seq), String(remixTask.handoffSeq)],
        `BLOCKED HANDOFF_STALE: handoff seq ${spec.seq} does not match task seq ${remixTask.handoffSeq}`,
      ),
      { step: 'handoff', completed: [...completed] },
    );
  }
  if (!remixTask && spec.seq !== 1 && !isSameHandoffRerun) {
    throw attachPipelineContext(
      new BlockedError(
        'HANDOFF_STALE',
        [String(spec.seq), '1'],
        `BLOCKED HANDOFF_STALE: handoff seq ${spec.seq} is invalid when no remix task exists (expected 1)`,
      ),
      { step: 'handoff', completed: [...completed] },
    );
  }
  if (remixTask && remixTask.owner === 'production' && !isSameHandoffRerun) {
    handoffRemixTask({
      homeDir: options.homeDir,
      projectId: spec.projectId,
      taskId: spec.taskId,
      expectedSeq: spec.seq,
      expectedOwner: 'production',
      nextOwner: 'engineering',
      nextStep: 'publish',
      generation: remixTask.generation,
      executionEpoch: remixTask.executionEpoch,
      headSha: spec.baseSha,
    });
    fs.mkdirSync(path.dirname(handoffRecordPath), { recursive: true });
    fs.writeFileSync(
      handoffRecordPath,
      `${JSON.stringify(
        {
          format: 1,
          digest: specDigest,
          seq: spec.seq,
          baseSha: spec.baseSha,
          handedOff: true,
          recordedAt: new Date().toISOString(),
        },
        null,
        2,
      )}\n`,
      'utf8',
    );
    completed.push('handoff:production->engineering');
  }
  completed.push('verify_seq');

  // Item 2: BASE_DRIFT already checked before handoff (including priorHandoff.resultSnapshotSha).
  for (let i = 0; i < spec.stages.length; i += 1) {
    const stageEntry = spec.stages[i]!;
    const pendingPaths = spec.stages
      .slice(i + 1)
      .flatMap((later) => later.files.map((f) => f.path));

    let archived;
    try {
      archived = archiveStage({
        repoDir: options.repoDir,
        homeDir: options.homeDir,
        projectId: spec.projectId,
        attemptId: spec.attemptId,
        changeId: spec.changeId,
        taskId: `${spec.taskId}-${stageEntry.stage}`,
        archiveTaskId: stageEntry.runId,
        runId: stageEntry.runId,
        stage: stageEntry.stage,
        issueRef: spec.issue,
        baseSha: currentBaseSha,
        paths: stageEntry.files.map((f) => f.path),
        pendingPaths,
        ...(options.env ? { env: options.env } : {}),
      });
    } catch (err) {
      throw attachPipelineContext(err, {
        step: 'archive',
        stage: stageEntry.stage,
        runId: stageEntry.runId,
        completed: [...completed],
      });
    }
    currentBaseSha = archived.snapshotSha;
    completed.push(`archive:${stageEntry.stage}`);
  }

  // B5: Record remix result into the snapshot when supplied in handoff spec
  if (spec.result) {
    const recorded = recordRemixResult({
      repoDir: options.repoDir,
      homeDir: options.homeDir,
      projectId: spec.projectId,
      planId: spec.result.planId,
      resultId: spec.result.resultId,
      entries: spec.result.entries as never,
      ...(options.env ? { env: options.env } : {}),
    });
    if (recorded.snapshotSha) {
      currentBaseSha = recorded.snapshotSha;
    } else if (!recorded.deduplicated) {
      const resultRel = `videoflow/remixes/${spec.result.planId}/results/${spec.result.resultId}.json`;
      if (fs.existsSync(path.join(options.repoDir, resultRel))) {
        const statusOut = runGit(['status', '--porcelain', '--', resultRel], {
          cwd: options.repoDir,
          env: options.env,
        });
        if (statusOut.stdout.trim().length > 0) {
          runGit(['add', '--', resultRel], { cwd: options.repoDir, env: options.env });
          runGit(['commit', '--only', '-m', `vf: record remix result ${spec.result.resultId}`, '--', resultRel], {
            cwd: options.repoDir,
            env: options.env,
          });
        }
        currentBaseSha = headSha(options.repoDir, options.env);
      }
    } else {
      currentBaseSha = headSha(options.repoDir, options.env);
    }
    // Item 2: persist resultSnapshotSha so rerunning prepare recognizes its own result commit
    fs.mkdirSync(path.dirname(handoffRecordPath), { recursive: true });
    const prevRec = fs.existsSync(handoffRecordPath)
      ? (JSON.parse(fs.readFileSync(handoffRecordPath, 'utf8')) as Record<string, unknown>)
      : { format: 1, digest: specDigest, seq: spec.seq, baseSha: spec.baseSha, handedOff: false };
    fs.writeFileSync(
      handoffRecordPath,
      `${JSON.stringify({ ...prevRec, resultSnapshotSha: currentBaseSha }, null, 2)}\n`,
      'utf8',
    );
    completed.push('remix_result');
  }

  // B5: Verify clean worktree apart from videoflow/candidates/, this handoff's receipts, and checkpoint/history metadata
  const allowedReceiptPrefixes = spec.stages.map((s) => `videoflow/receipts/${s.runId}/`);
  const allowedResultRel = spec.result
    ? `videoflow/remixes/${spec.result.planId}/results/${spec.result.resultId}.json`
    : null;
  const dirty = unexpectedChanges(options.repoDir, new Set<string>(), options.env).filter(
    (rel) =>
      rel !== 'decision_log.json' &&
      rel !== 'project.json' &&
      rel !== allowedResultRel &&
      !(rel.startsWith('checkpoint_') && rel.endsWith('.json')) &&
      !rel.startsWith('history/') &&
      !rel.startsWith('videoflow/candidates/') &&
      !allowedReceiptPrefixes.some((prefix) => rel.startsWith(prefix)),
  );
  if (dirty.length > 0) {
    throw attachPipelineContext(
      new BlockedError(
        'WORKTREE_DIRTY',
        dirty,
        `BLOCKED WORKTREE_DIRTY: unexpected changes remain after prepare: ${dirty.join(', ')}`,
      ),
      { step: 'verify_worktree', completed: [...completed] },
    );
  }
  completed.push('clean_worktree');

  assertReworkGate({ repoDir: options.repoDir, changeId: spec.changeId, stage: 'release' });
  completed.push('rework_gate');

  let coverage;
  try {
    coverage = assertFullCoverage(options.repoDir, currentBaseSha, options.env);
  } catch (err) {
    throw attachPipelineContext(err, { step: 'coverage_gate', completed: [...completed] });
  }
  completed.push('coverage_gate');

  const restoreDest = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-prepare-restore-'));
  try {
    restoreCheck({
      repoDir: options.repoDir,
      snapshotSha: currentBaseSha,
      destDir: restoreDest,
      ...(options.env ? { env: options.env } : {}),
    });
  } finally {
    fs.rmSync(restoreDest, { recursive: true, force: true });
  }
  completed.push('restore_check');

  const finalAbs = path.join(options.repoDir, spec.finalPath);
  if (!fs.existsSync(finalAbs)) {
    throw attachPipelineContext(
      new BlockedError('FINAL_MISSING', [spec.finalPath], `BLOCKED FINAL_MISSING: ${spec.finalPath}`),
      { step: 'candidate_create', completed: [...completed] },
    );
  }
  const finalSha256 = crypto.createHash('sha256').update(fs.readFileSync(finalAbs)).digest('hex');

  const candidate =
    findApprovalCodeForDigest({
      stateDir: options.homeDir,
      issueRef: spec.issue,
      taskId: spec.taskId,
      digest: currentBaseSha,
      prefix: 'C',
    }) ??
    allocateApprovalShortCode({
      stateDir: options.homeDir,
      issueRef: spec.issue,
      prefix: 'C',
      taskId: spec.taskId,
      digest: currentBaseSha,
    });
  const candDir = path.join(options.repoDir, 'videoflow', 'candidates');
  fs.mkdirSync(candDir, { recursive: true });
  const candFile = path.join(candDir, `${candidate}.json`);
  // Item 4: Never resurrect an invalidated candidate on rerun
  if (fs.existsSync(candFile)) {
    const existingCand = JSON.parse(fs.readFileSync(candFile, 'utf8')) as { invalidated?: boolean };
    if (existingCand.invalidated) {
      throw attachPipelineContext(
        new BlockedError(
          'CANDIDATE_INVALIDATED',
          [candidate],
          `BLOCKED CANDIDATE_INVALIDATED: candidate ${candidate} was invalidated and cannot be resurrected by rerun`,
        ),
        { step: 'candidate_create', completed: [...completed] },
      );
    }
  }
  fs.writeFileSync(
    candFile,
    `${JSON.stringify(
      {
        format: 1,
        candidate,
        issue: spec.issue,
        taskId: spec.taskId,
        attemptId: spec.attemptId,
        changeId: spec.changeId,
        snapshotSha: currentBaseSha,
        finalPath: spec.finalPath,
        finalSha256,
        resultId: spec.result?.resultId ?? `${spec.taskId}-result`,
        invalidated: false,
        createdAt: new Date().toISOString(),
      },
      null,
      2,
    )}\n`,
    'utf8',
  );
  completed.push('candidate_create');

  return {
    ok: true,
    status: 'awaiting_approval',
    projectId: spec.projectId,
    issue: spec.issue,
    taskId: spec.taskId,
    attemptId: spec.attemptId,
    changeId: spec.changeId,
    candidate,
    snapshotSha: currentBaseSha,
    finalPath: spec.finalPath,
    finalSha256,
    coverageRatio: coverage.ratio,
    replyWith: `批准 ${candidate}`,
    completed,
  };
}

export function formatPrepareError(
  err: unknown,
  completed: string[] = [],
): StructuredErrorJson {
  return toErrorJson(err, { step: 'prepare', completed });
}
