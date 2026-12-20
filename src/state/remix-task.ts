import fs from 'node:fs';
import path from 'node:path';
import { writeJsonDurable } from '../budget.js';
import { BlockedError } from '../errors.js';
import { acquireWriteLock, releaseWriteLock } from './lock.js';
import { projectStateDir } from './paths.js';

export type ExternalOpPhase = 'intent' | 'executed' | 'receipted' | 'reconciled' | 'unknown';

export interface ExternalOpRecord {
  opKey: string;
  taskId: string;
  handoffSeq: number;
  action: string;
  objectRef: string;
  phase: ExternalOpPhase;
  receipt?: string;
  executionEpoch: number;
  updatedAt: string;
}

export interface RemixTaskRecord {
  format: 1;
  projectId: string;
  issueRef: string;
  requestCommentId: string;
  taskId: string;
  handoffSeq: number;
  step: string;
  owner: string;
  generation: number;
  executionEpoch: number;
  headSha: string;
  attemptId?: string;
  planId?: string;
  changeId?: string;
  blocker?: string;
  nextStep?: string;
  ops: ExternalOpRecord[];
  createdAt: string;
  updatedAt: string;
}

export function remixTaskPath(homeDir: string, projectId: string, taskId: string): string {
  return path.join(projectStateDir(homeDir, projectId), 'remix-tasks', `${taskId}.json`);
}

export function readRemixTask(
  homeDir: string,
  projectId: string,
  taskId: string,
): RemixTaskRecord | null {
  const file = remixTaskPath(homeDir, projectId, taskId);
  if (!fs.existsSync(file)) return null;
  return JSON.parse(fs.readFileSync(file, 'utf8')) as RemixTaskRecord;
}

export function createOrGetRemixTask(options: {
  homeDir: string;
  projectId: string;
  issueRef: string;
  requestCommentId: string;
  taskId: string;
  owner: string;
  step: string;
  generation: number;
  headSha: string;
  attemptId?: string;
  planId?: string;
  changeId?: string;
}): RemixTaskRecord {
  const lock = acquireWriteLock(options.homeDir, options.projectId, `remix-task-create:${options.taskId}`);
  try {
    const existing = readRemixTask(options.homeDir, options.projectId, options.taskId);
    if (existing !== null) {
      return existing;
    }
    const now = new Date().toISOString();
    const record: RemixTaskRecord = {
      format: 1,
      projectId: options.projectId,
      issueRef: options.issueRef,
      requestCommentId: options.requestCommentId,
      taskId: options.taskId,
      handoffSeq: 0,
      step: options.step,
      owner: options.owner,
      generation: options.generation,
      executionEpoch: lock.executionEpoch ?? 1,
      headSha: options.headSha,
      ...(options.attemptId ? { attemptId: options.attemptId } : {}),
      ...(options.planId ? { planId: options.planId } : {}),
      ...(options.changeId ? { changeId: options.changeId } : {}),
      ops: [],
      createdAt: now,
      updatedAt: now,
    };
    writeJsonDurable(remixTaskPath(options.homeDir, options.projectId, options.taskId), record);
    return record;
  } finally {
    releaseWriteLock(options.homeDir, options.projectId, lock.token);
  }
}

export function getRemixTaskStatus(options: {
  homeDir: string;
  projectId: string;
  issueRef: string;
  taskId: string;
}): RemixTaskRecord & { doneOps: string[]; waitCondition: string } {
  const task = readRemixTask(options.homeDir, options.projectId, options.taskId);
  if (task === null) {
    throw new BlockedError(
      'TASK_NOT_FOUND',
      [options.taskId],
      `BLOCKED TASK_NOT_FOUND: remix task ${options.taskId} not found for project ${options.projectId}`,
    );
  }
  if (task.issueRef !== options.issueRef) {
    throw new BlockedError(
      'TASK_ISSUE_MISMATCH',
      [options.taskId, task.issueRef, options.issueRef],
      `BLOCKED TASK_ISSUE_MISMATCH: task ${options.taskId} belongs to ${task.issueRef}, expected ${options.issueRef}`,
    );
  }
  return {
    ...task,
    doneOps: task.ops.filter((o) => o.phase === 'receipted' || o.phase === 'reconciled').map((o) => o.opKey),
    waitCondition: task.blocker ? `blocked:${task.blocker}` : `awaiting:${task.owner}`,
  };
}

export function handoffRemixTask(options: {
  homeDir: string;
  projectId: string;
  taskId: string;
  expectedSeq: number;
  expectedOwner: string;
  nextOwner: string;
  nextStep: string;
  generation: number;
  executionEpoch?: number;
  headSha: string;
}): { task: RemixTaskRecord; deduplicated: boolean } {
  const lock = acquireWriteLock(options.homeDir, options.projectId, `remix-handoff:${options.taskId}`);
  try {
    const task = readRemixTask(options.homeDir, options.projectId, options.taskId);
    if (task === null) {
      throw new BlockedError('TASK_NOT_FOUND', [options.taskId], `BLOCKED TASK_NOT_FOUND: ${options.taskId}`);
    }
    if (options.executionEpoch !== undefined && options.executionEpoch < task.executionEpoch) {
      throw new BlockedError(
        'STALE_EPOCH',
        [options.taskId, String(options.executionEpoch), String(task.executionEpoch)],
        `BLOCKED STALE_EPOCH: callback epoch ${options.executionEpoch} is older than current ${task.executionEpoch}`,
      );
    }
    if (options.expectedSeq < task.handoffSeq) {
      return { task, deduplicated: true };
    }
    if (options.expectedSeq > task.handoffSeq) {
      throw new BlockedError(
        'HANDOFF_SEQ_MISMATCH',
        [options.taskId, String(options.expectedSeq), String(task.handoffSeq)],
        `BLOCKED HANDOFF_SEQ_MISMATCH: expected seq ${options.expectedSeq}, current is ${task.handoffSeq}`,
      );
    }
    if (task.owner !== options.expectedOwner) {
      throw new BlockedError(
        'HANDOFF_OWNER_MISMATCH',
        [options.taskId, options.expectedOwner, task.owner],
        `BLOCKED HANDOFF_OWNER_MISMATCH: expected owner ${options.expectedOwner}, current is ${task.owner}`,
      );
    }
    if (task.generation !== options.generation) {
      throw new BlockedError(
        'GENERATION_MISMATCH',
        [String(options.generation), String(task.generation)],
        `BLOCKED GENERATION_MISMATCH: expected ${task.generation}, got ${options.generation}`,
      );
    }
    const updated: RemixTaskRecord = {
      ...task,
      handoffSeq: task.handoffSeq + 1,
      owner: options.nextOwner,
      step: options.nextStep,
      headSha: options.headSha,
      nextStep: options.nextStep,
      updatedAt: new Date().toISOString(),
    };
    writeJsonDurable(remixTaskPath(options.homeDir, options.projectId, options.taskId), updated);
    return { task: updated, deduplicated: false };
  } finally {
    releaseWriteLock(options.homeDir, options.projectId, lock.token);
  }
}

export function recordExternalOp(options: {
  homeDir: string;
  projectId: string;
  taskId: string;
  action: string;
  objectRef: string;
  phase: ExternalOpPhase;
  receipt?: string;
  executionEpoch?: number;
}): { op: ExternalOpRecord; deduplicated: boolean } {
  const lock = acquireWriteLock(options.homeDir, options.projectId, `remix-op:${options.taskId}`);
  try {
    const task = readRemixTask(options.homeDir, options.projectId, options.taskId);
    if (task === null) {
      throw new BlockedError('TASK_NOT_FOUND', [options.taskId], `BLOCKED TASK_NOT_FOUND: ${options.taskId}`);
    }
    const epoch = options.executionEpoch ?? task.executionEpoch;
    if (epoch < task.executionEpoch) {
      throw new BlockedError(
        'STALE_EPOCH',
        [options.taskId, String(epoch), String(task.executionEpoch)],
        `BLOCKED STALE_EPOCH: op epoch ${epoch} is older than current ${task.executionEpoch}`,
      );
    }
    const opKey = `${task.taskId}:${task.handoffSeq}:${options.action}:${options.objectRef}`;
    const existing = task.ops.find((o) => o.opKey === opKey);
    if (existing && existing.phase === 'unknown' && options.phase === 'intent') {
      throw new BlockedError(
        'EXTERNAL_OP_UNKNOWN',
        [opKey],
        `BLOCKED EXTERNAL_OP_UNKNOWN: op ${opKey} is in unknown state; refusing second send`,
      );
    }
    if (existing && (existing.phase === 'receipted' || existing.phase === 'reconciled') && options.phase === 'intent') {
      return { op: existing, deduplicated: true };
    }
    const op: ExternalOpRecord = {
      opKey,
      taskId: task.taskId,
      handoffSeq: task.handoffSeq,
      action: options.action,
      objectRef: options.objectRef,
      phase: options.phase,
      ...(options.receipt ? { receipt: options.receipt } : existing?.receipt ? { receipt: existing.receipt } : {}),
      executionEpoch: epoch,
      updatedAt: new Date().toISOString(),
    };
    const ops = existing
      ? task.ops.map((o) => (o.opKey === opKey ? op : o))
      : [...task.ops, op];
    writeJsonDurable(remixTaskPath(options.homeDir, options.projectId, options.taskId), {
      ...task,
      ops,
      updatedAt: new Date().toISOString(),
    });
    return { op, deduplicated: false };
  } finally {
    releaseWriteLock(options.homeDir, options.projectId, lock.token);
  }
}
