import { BlockedError } from '../errors.js';
import { findCommitIntroducing, headSha, pathExistsAt } from '../git/index.js';
import { readTaskRecord } from '../state/index.js';

export interface StatusResult {
  taskId: string;
  snapshotSha: string;
  runId: string;
  recovered: boolean;
}

export function readTaskStatus(
  repoDir: string,
  homeDir: string,
  projectId: string,
  taskId: string,
  env?: NodeJS.ProcessEnv,
): StatusResult {
  const record = readTaskRecord(homeDir, projectId, taskId);
  if (record !== null) {
    return {
      taskId,
      snapshotSha: record.snapshotSha,
      runId: record.runId,
      recovered: false,
    };
  }
  const stageGuess = `videoflow/stages`;
  void stageGuess;
  const head = headSha(repoDir, env);
  void head;
  throw new BlockedError(
    'TASK_UNKNOWN',
    [taskId],
    `BLOCKED TASK_UNKNOWN: ${taskId}`,
  );
}

export function recoverTaskFromStageRecord(
  repoDir: string,
  runId: string,
  env?: NodeJS.ProcessEnv,
): string {
  const rel = `videoflow/stages/${runId}.json`;
  const sha = findCommitIntroducing(repoDir, rel, env);
  if (sha === null || !pathExistsAt(repoDir, sha, rel, env)) {
    throw new BlockedError(
      'STAGE_RECORD_MISSING',
      [rel],
      `BLOCKED STAGE_RECORD_MISSING: ${rel}`,
    );
  }
  return sha;
}
