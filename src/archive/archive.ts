import fs from 'node:fs';
import path from 'node:path';
import { writeJsonDurable } from '../budget.js';
import { validateStageRecord } from '../contract/index.js';
import type { StageEvent, StageRecord } from '../contract/types.js';
import { BlockedError } from '../errors.js';
import {
  commitSnapshot,
  currentBranch,
  headSha,
  isLfsPath,
  stagePaths,
  verifyLfsPath,
} from '../git/index.js';
import {
  acquireWriteLock,
  assertGeneration,
  readTaskRecord,
  releaseWriteLock,
  writeTaskRecord,
} from '../state/index.js';
import { digestPaths } from './digest.js';
import { assertWritableActiveWorkspace } from '../workspaces/switch.js';
import { verifyPublishBundle } from './export-guard.js';
import { buildScenePlanIdentity, identityRel } from './identity.js';
import { buildStageEvents } from '../relations/events.js';
import { verifyStageAuthorization } from './approval.js';
import { assertReworkGate } from './rework.js';
import { assertWorktreeReceiptProviders, listAllWorktreeReceipts } from './providers.js';
import {
  assertNoNativeWrites,
  snapshotNativeFiles,
  verifyNativeCheckpoint,
} from './native.js';
import {
  assertNoUnfinishedReceipts,
  assertNoUnsettledPaidCalls,
  assertReceiptsCoverMedia,
} from './receipts.js';
import {
  assertNoSecretStaging,
  scanMediaProblems,
  scanTamperedLfs,
  unexpectedChanges,
} from './scan.js';

export interface ArchiveOptions {
  repoDir: string;
  homeDir: string;
  projectId: string;
  attemptId: string;
  changeId: string;
  taskId: string;
  archiveTaskId: string;
  runId: string;
  stage: string;
  issueRef: string;
  baseSha: string;
  generation?: number;
  paths: string[];
  pendingPaths?: string[];
  retryCount?: number;
  omRevision?: string;
  manifestDigest?: string;
  events?: StageEvent[];
  env?: NodeJS.ProcessEnv;
}

export interface ArchiveResult {
  snapshotSha: string;
  reused: boolean;
  retryCount: number;
  stageRecordPath: string;
}

function stageRecordRel(runId: string): string {
  return `videoflow/stages/${runId}.json`;
}

export function archiveStage(options: ArchiveOptions): ArchiveResult {
  const lock = acquireWriteLock(options.homeDir, options.projectId, options.archiveTaskId);
  const nativeBefore = snapshotNativeFiles(options.repoDir);
  try {
    assertWritableActiveWorkspace(options.homeDir, options.projectId);
    assertNoUnsettledPaidCalls(options.homeDir, options.projectId);

    const manifest = [...new Set(options.paths.map((item) => item.replace(/\\/g, '/')))].sort();
    assertNoSecretStaging(manifest);
    const digest = digestPaths(options.repoDir, manifest);
    const existing = readTaskRecord(options.homeDir, options.projectId, options.taskId);
    if (existing !== null) {
      if (existing.digest !== digest) {
        throw new BlockedError(
          'TASK_DIGEST_MISMATCH',
          [options.taskId],
          `BLOCKED TASK_DIGEST_MISMATCH: ${options.taskId}`,
        );
      }
      const retryCount = (options.retryCount ?? existing.retryCount + 1);
      writeTaskRecord(options.homeDir, options.projectId, { ...existing, retryCount });
      return {
        snapshotSha: existing.snapshotSha,
        reused: true,
        retryCount,
        stageRecordPath: stageRecordRel(existing.runId),
      };
    }

    assertGeneration(options.homeDir, options.projectId, options.generation);

    const branch = currentBranch(options.repoDir, options.env);
    if (branch !== `attempt/${options.attemptId}`) {
      throw new BlockedError(
        'BRANCH_MISMATCH',
        [branch, `attempt/${options.attemptId}`],
        `BLOCKED BRANCH_MISMATCH: ${branch}`,
      );
    }
    const head = headSha(options.repoDir, options.env);
    if (head !== options.baseSha) {
      throw new BlockedError(
        'BASE_DRIFT',
        [options.baseSha, head],
        `BLOCKED BASE_DRIFT: expected ${options.baseSha}, HEAD ${head}`,
      );
    }

    const checkpoint = verifyNativeCheckpoint(options.repoDir, options.stage);
    assertReworkGate({
      repoDir: options.repoDir,
      changeId: options.changeId,
      stage: options.stage,
      checkpointMetadata:
        checkpoint.metadata && typeof checkpoint.metadata === 'object'
          ? (checkpoint.metadata as Record<string, unknown>)
          : undefined,
      referencedPaths: manifest.map((p) => ({ path: p })),
    });
    verifyStageAuthorization(options.repoDir, options.stage, checkpoint);
    if (checkpoint.project_id !== undefined && checkpoint.project_id !== options.projectId) {
      throw new BlockedError(
        'PROJECT_MISMATCH',
        [String(checkpoint.project_id), options.projectId],
        'BLOCKED PROJECT_MISMATCH',
      );
    }

    const ignoredMedia = scanMediaProblems(options.repoDir, options.env);
    if (ignoredMedia.length > 0) {
      throw new BlockedError(
        'IGNORED_MEDIA',
        ignoredMedia,
        `BLOCKED IGNORED_MEDIA: ${ignoredMedia.join(', ')}`,
      );
    }

    const tampered = scanTamperedLfs(options.repoDir);
    if (tampered.length > 0) {
      throw new BlockedError(
        'LFS_OBJECT_TAMPERED',
        tampered,
        `BLOCKED LFS_OBJECT_TAMPERED: ${tampered.join(', ')}`,
      );
    }

    const stageRel = stageRecordRel(options.runId);
    const extraRecords: string[] = [];
    if (options.stage === 'scene_plan') {
      const identity = buildScenePlanIdentity({
        repoDir: options.repoDir,
        projectId: options.projectId,
        changeId: options.changeId,
        runId: options.runId,
      });
      const identityPath = identityRel(options.changeId, options.runId);
      writeJsonDurable(path.join(options.repoDir, identityPath), identity);
      extraRecords.push(identityPath);
    }
    const allowed = new Set([...manifest, stageRel, ...extraRecords]);
    const pendingSet = new Set((options.pendingPaths ?? []).map((item) => item.replace(/\\/g, '/')));
    const unexpected = unexpectedChanges(options.repoDir, allowed, options.env).filter(
      (rel) =>
        rel !== 'decision_log.json' &&
        rel !== 'project.json' &&
        !(rel.startsWith('checkpoint_') && rel.endsWith('.json')) &&
        !rel.startsWith('history/') &&
        !rel.startsWith('videoflow/candidates/') &&
        !rel.startsWith(`videoflow/receipts/${options.runId}/`) &&
        !pendingSet.has(rel),
    );
    if (unexpected.length > 0) {
      throw new BlockedError(
        'UNKNOWN_FILE',
        unexpected,
        `BLOCKED UNKNOWN_FILE: ${unexpected.join(', ')}`,
      );
    }

    const mediaPaths = manifest.filter(
      (rel) => isLfsPath(rel) && fs.existsSync(path.join(options.repoDir, rel)),
    );
    assertNoUnfinishedReceipts(options.repoDir, options.runId);
    assertWorktreeReceiptProviders(options.repoDir, listAllWorktreeReceipts(options.repoDir));
    if (mediaPaths.length > 0) {
      assertReceiptsCoverMedia(options.repoDir, options.runId, mediaPaths);
    }

    if (options.stage === 'publish') {
      const bundle = verifyPublishBundle(options.repoDir, options.env);
      for (const file of bundle.files) {
        if (!allowed.has(file) && !manifest.includes(file)) {
          allowed.add(file);
        }
      }
    }

    const record: StageRecord = validateStageRecord({
      format: 1,
      projectId: options.projectId,
      pipeline: 'animated-explainer',
      stage: options.stage,
      attemptId: options.attemptId,
      changeId: options.changeId,
      taskId: options.taskId,
      archiveTaskId: options.archiveTaskId,
      runId: options.runId,
      retryCount: options.retryCount ?? 0,
      baseSha: options.baseSha,
      events: buildStageEvents({
        repoDir: options.repoDir,
        runId: options.runId,
        stage: options.stage,
        changeId: options.changeId,
        paths: manifest,
        provided: options.events,
        env: options.env,
      }),
    });
    writeJsonDurable(path.join(options.repoDir, stageRel), record);

    const toStage = [...allowed].filter((rel) => {
      const abs = path.join(options.repoDir, rel);
      return fs.existsSync(abs) || manifest.includes(rel);
    });
    stagePaths(options.repoDir, toStage, options.env);
    for (const rel of mediaPaths) {
      verifyLfsPath(options.repoDir, rel, options.env);
    }

    const snapshotSha = commitSnapshot(
      options.repoDir,
      `Archive ${options.stage} ${options.runId}`,
      {
        'VF-Attempt': options.attemptId,
        'VF-Change': options.changeId,
        'Multica-Issue': options.issueRef,
        'Multica-Task': options.archiveTaskId,
        'OM-Pipeline': 'animated-explainer',
        'OM-Stage': options.stage,
        'OM-Revision': options.omRevision ?? '0'.repeat(40),
        'OM-Manifest-Digest': options.manifestDigest ?? '0'.repeat(64),
      },
      options.env,
    );

    writeTaskRecord(options.homeDir, options.projectId, {
      taskId: options.taskId,
      archiveTaskId: options.archiveTaskId,
      runId: options.runId,
      digest,
      snapshotSha,
      retryCount: options.retryCount ?? 0,
      stage: options.stage,
    });

    assertNoNativeWrites(nativeBefore, options.repoDir);
    return {
      snapshotSha,
      reused: false,
      retryCount: options.retryCount ?? 0,
      stageRecordPath: stageRel,
    };
  } finally {
    releaseWriteLock(options.homeDir, options.projectId, lock.token);
  }
}
