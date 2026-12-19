import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { ChangeRecord, ChangeTodoItem, InvalidatedRef } from '../contract/types.js';
import { BlockedError } from '../errors.js';
import { headSha } from '../git/index.js';

export interface ChangeBeginOptions {
  repoDir: string;
  projectId: string;
  attemptId: string;
  changeId: string;
  taskId: string;
  sourceReleaseId?: string;
  plan: {
    planSummary: string;
    objectScope?: string[];
    dependsOn?: string[];
    todo?: ChangeTodoItem[];
    invalidates?: InvalidatedRef[];
    identityMap?: Record<string, unknown>;
    authorizationId?: string;
  };
  env?: NodeJS.ProcessEnv;
}

export interface ChangeBeginResult {
  record: ChangeRecord;
  path: string;
  reused: boolean;
}

export function computePlanDigest(plan: ChangeBeginOptions['plan']): string {
  return crypto
    .createHash('sha256')
    .update(JSON.stringify(plan))
    .digest('hex');
}

export function changeFilePath(repoDir: string, changeId: string): string {
  return path.join(repoDir, 'videoflow', 'changes', `${changeId}.json`);
}

export function readChangeRecord(repoDir: string, changeId: string): ChangeRecord | null {
  const filePath = changeFilePath(repoDir, changeId);
  if (!fs.existsSync(filePath)) {
    return null;
  }
  return JSON.parse(fs.readFileSync(filePath, 'utf8')) as ChangeRecord;
}

export function beginChange(options: ChangeBeginOptions): ChangeBeginResult {
  const filePath = changeFilePath(options.repoDir, options.changeId);
  const planDigest = computePlanDigest(options.plan);
  const existing = readChangeRecord(options.repoDir, options.changeId);
  if (existing !== null) {
    if (existing.taskId === options.taskId && existing.planDigest === planDigest) {
      return { record: existing, path: filePath, reused: true };
    }
    throw new BlockedError(
      'CHANGE_CONFLICT',
      [options.changeId],
      `BLOCKED CHANGE_CONFLICT: change ${options.changeId} already exists with a different task or plan digest`,
    );
  }

  const startSha = headSha(options.repoDir, options.env);
  const record: ChangeRecord = {
    format: 1,
    projectId: options.projectId,
    changeId: options.changeId,
    attemptId: options.attemptId,
    startSha,
    ...(options.plan.authorizationId ? { authorizationId: options.plan.authorizationId } : {}),
    objectScope: options.plan.objectScope ?? [],
    dependsOn: options.plan.dependsOn ?? [],
    planSummary: options.plan.planSummary,
    ...(options.plan.todo ? { todo: options.plan.todo } : {}),
    ...(options.plan.invalidates ? { invalidates: options.plan.invalidates } : {}),
    ...(options.plan.identityMap ? { identityMap: options.plan.identityMap } : {}),
    planDigest,
    taskId: options.taskId,
    ...(options.sourceReleaseId ? { sourceReleaseId: options.sourceReleaseId } : {}),
    createdAt: new Date().toISOString(),
  };

  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${JSON.stringify(record, null, 2)}\n`, 'utf8');
  return { record, path: filePath, reused: false };
}
