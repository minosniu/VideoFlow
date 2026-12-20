import fs from 'node:fs';
import path from 'node:path';
import type { ChangeTodoItem } from '../contract/types.js';
import { BlockedError } from '../errors.js';
import { listTree, showFileAt } from '../git/repo.js';
import { readChangeRecord } from './change.js';

const STAGE_ORDER = [
  'research',
  'script',
  'scene_plan',
  'assets',
  'edit',
  'compose',
  'publish',
];

function stageRank(stage: string): number {
  const idx = STAGE_ORDER.indexOf(stage);
  return idx === -1 ? STAGE_ORDER.length : idx;
}

export function readCommittedArchivedStages(repoDir: string, changeId: string): Set<string> {
  const done = new Set<string>();
  let files: string[];
  try {
    files = listTree(repoDir, 'HEAD').filter(
      (p) => p.startsWith('videoflow/stages/') && p.endsWith('.json') && !path.basename(p).startsWith('reverify-'),
    );
  } catch {
    return done;
  }
  for (const file of files) {
    try {
      const parsed = JSON.parse(showFileAt(repoDir, 'HEAD', file)) as { changeId?: unknown; stage?: unknown };
      if (parsed.changeId === changeId && typeof parsed.stage === 'string') {
        done.add(parsed.stage);
      }
    } catch {
      // skip invalid/unreadable stage records
    }
  }
  return done;
}

export function readReverifiedStages(
  repoDir: string,
  changeId: string,
  todo: ChangeTodoItem[],
): Set<string> {
  const dir = path.join(repoDir, 'videoflow', 'stages', changeId);
  const done = new Set<string>();
  if (!fs.existsSync(dir)) {
    return done;
  }
  const reverifyAllowed = new Set(
    todo.filter((item) => item.action === 'reverify').map((item) => item.stage),
  );
  for (const name of fs.readdirSync(dir)) {
    const match = /^reverify-(.+)\.json$/.exec(name);
    if (match && match[1] && reverifyAllowed.has(match[1])) {
      done.add(match[1]);
    }
  }
  return done;
}

export interface ReworkNextResult {
  changeId: string;
  next: ChangeTodoItem | null;
  remaining: ChangeTodoItem[];
  nativeNextStage?: string | null;
  mismatch: boolean;
}

export function reworkNext(options: {
  repoDir: string;
  changeId: string;
  completedStages?: Set<string>;
  nativeNextStage?: string | null;
}): ReworkNextResult {
  const change = readChangeRecord(options.repoDir, options.changeId);
  if (change === null) {
    throw new BlockedError(
      'CHANGE_NOT_FOUND',
      [options.changeId],
      `BLOCKED CHANGE_NOT_FOUND: ${options.changeId}`,
    );
  }
  const legacyRecord = change as unknown as { reworkTodo?: unknown };
  if (!Array.isArray(change.todo) && Array.isArray(legacyRecord.reworkTodo)) {
    throw new BlockedError(
      'LEGACY_CHANGE_TODO',
      [options.changeId],
      `BLOCKED LEGACY_CHANGE_TODO: change ${options.changeId} has reworkTodo without structured todo[]`,
    );
  }
  const todo = change.todo ?? [];
  const done = new Set<string>([
    ...(options.completedStages ?? []),
    ...readCommittedArchivedStages(options.repoDir, options.changeId),
    ...readReverifiedStages(options.repoDir, options.changeId, todo),
  ]);
  const remaining = todo
    .filter((item) => item.action !== 'reuse' && !item.done && !done.has(item.stage))
    .sort((a, b) => stageRank(a.stage) - stageRank(b.stage));
  const next = remaining[0] ?? null;
  const mismatch =
    options.nativeNextStage !== undefined &&
    options.nativeNextStage !== (next?.stage ?? null);
  return {
    changeId: options.changeId,
    next,
    remaining,
    ...(options.nativeNextStage !== undefined ? { nativeNextStage: options.nativeNextStage } : {}),
    mismatch,
  };
}

export function assertReworkGate(options: {
  repoDir: string;
  changeId: string;
  stage: string;
  completedStages?: Set<string>;
  checkpointMetadata?: Record<string, unknown>;
  referencedPaths?: Array<{ path: string; oid?: string }>;
  partialProgressChangeId?: string;
}): void {
  const change = readChangeRecord(options.repoDir, options.changeId);
  if (change === null) {
    return;
  }
  const legacyRecord = change as unknown as { reworkTodo?: unknown };
  if (!Array.isArray(change.todo) && Array.isArray(legacyRecord.reworkTodo)) {
    throw new BlockedError(
      'LEGACY_CHANGE_TODO',
      [options.changeId],
      `BLOCKED LEGACY_CHANGE_TODO: change ${options.changeId} has reworkTodo without structured todo[]`,
    );
  }
  const todo = change.todo ?? [];
  const done = new Set<string>([
    ...(options.completedStages ?? []),
    ...readCommittedArchivedStages(options.repoDir, options.changeId),
    ...readReverifiedStages(options.repoDir, options.changeId, todo),
  ]);
  const earlierUnresolved = todo.find(
    (item) =>
      item.action !== 'reuse' &&
      !item.done &&
      !done.has(item.stage) &&
      stageRank(item.stage) < stageRank(options.stage),
  );
  if (earlierUnresolved) {
    throw new BlockedError(
      'REWORK_ORDER',
      [earlierUnresolved.stage, options.stage],
      `BLOCKED REWORK_ORDER: stage ${earlierUnresolved.stage} must be resolved before archiving ${options.stage}`,
    );
  }

  if (options.checkpointMetadata) {
    const metaChangeId = options.checkpointMetadata.vf_change_id;
    if (metaChangeId !== undefined && metaChangeId !== options.changeId) {
      throw new BlockedError(
        'STALE_CHECKPOINT',
        [String(metaChangeId), options.changeId],
        `BLOCKED STALE_CHECKPOINT: checkpoint belongs to change ${String(metaChangeId)}, expected ${options.changeId}`,
      );
    }
  }

  if (
    options.partialProgressChangeId !== undefined &&
    options.partialProgressChangeId !== options.changeId
  ) {
    throw new BlockedError(
      'PARTIAL_PROGRESS_FOREIGN',
      [options.partialProgressChangeId, options.changeId],
      `BLOCKED PARTIAL_PROGRESS_FOREIGN: partial progress belongs to ${options.partialProgressChangeId}, expected ${options.changeId}`,
    );
  }

  if (options.referencedPaths && change.invalidates && change.invalidates.length > 0) {
    for (const inv of change.invalidates) {
      const hit = options.referencedPaths.find(
        (ref) => ref.path === inv.path && (!inv.oid || !ref.oid || ref.oid === inv.oid),
      );
      if (hit) {
        throw new BlockedError(
          'STALE_REFERENCE',
          [inv.path],
          `BLOCKED STALE_REFERENCE: stage ${options.stage} still references invalidated ${inv.path}`,
        );
      }
    }
  }
}

export function reworkReverify(options: {
  repoDir: string;
  projectId: string;
  changeId: string;
  stage: string;
  evidence: string;
}): { path: string; stage: string; changeId: string } {
  const change = readChangeRecord(options.repoDir, options.changeId);
  if (change !== null) {
    const todoItem = (change.todo ?? []).find((item) => item.stage === options.stage);
    if (todoItem && (todoItem.action === 'modify' || todoItem.action === 'rebuild')) {
      throw new BlockedError(
        'REVERIFY_NOT_ALLOWED',
        [options.stage, todoItem.action],
        `BLOCKED REVERIFY_NOT_ALLOWED: stage ${options.stage} has action=${todoItem.action} and cannot be closed by reverify`,
      );
    }
  }
  const dir = path.join(options.repoDir, 'videoflow', 'stages', options.changeId);
  fs.mkdirSync(dir, { recursive: true });
  const filePath = path.join(dir, `reverify-${options.stage}.json`);
  const record = {
    format: 1,
    projectId: options.projectId,
    changeId: options.changeId,
    stage: options.stage,
    action: 'reverify',
    evidence: options.evidence,
    createdAt: new Date().toISOString(),
  };
  fs.writeFileSync(filePath, `${JSON.stringify(record, null, 2)}\n`, 'utf8');
  return { path: filePath, stage: options.stage, changeId: options.changeId };
}
