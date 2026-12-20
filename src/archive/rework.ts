import fs from 'node:fs';
import path from 'node:path';
import type { ChangeTodoItem } from '../contract/types.js';
import { BlockedError } from '../errors.js';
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

export function readReverifiedStages(repoDir: string, changeId: string): Set<string> {
  const dir = path.join(repoDir, 'videoflow', 'stages', changeId);
  const done = new Set<string>();
  if (!fs.existsSync(dir)) {
    return done;
  }
  for (const name of fs.readdirSync(dir)) {
    const match = /^reverify-(.+)\.json$/.exec(name);
    if (match && match[1]) {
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
  const done = new Set<string>([
    ...(options.completedStages ?? []),
    ...readReverifiedStages(options.repoDir, options.changeId),
  ]);
  const remaining = (change.todo ?? [])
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
  const done = new Set<string>([
    ...(options.completedStages ?? []),
    ...readReverifiedStages(options.repoDir, options.changeId),
  ]);
  const earlierUnresolved = (change.todo ?? []).find(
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
