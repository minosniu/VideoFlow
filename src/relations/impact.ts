import type { ChangeTodoItem } from '../contract/types.js';
import { listAssets } from './query.js';

export interface ImpactEdit {
  scene: string | number;
  role: 'visual' | 'narration' | 'music' | 'subtitle';
  kind: 'reselect' | 'new-intent' | 'revoice' | 'replace-music' | 'insert' | 'move' | 'split';
}

export interface ImpactRequest {
  edits: ImpactEdit[];
}

export interface ImpactResult {
  format: 1;
  projectId: string;
  snapshotSha: string;
  modify: ChangeTodoItem[];
  reuse: ChangeTodoItem[];
  reverify: ChangeTodoItem[];
  rebuild: ChangeTodoItem[];
  todo: ChangeTodoItem[];
  widenedReason?: string;
}

const EARLIEST_STAGE: Record<ImpactEdit['kind'], string> = {
  reselect: 'assets',
  'new-intent': 'assets',
  revoice: 'assets',
  'replace-music': 'assets',
  insert: 'scene_plan',
  move: 'edit',
  split: 'scene_plan',
};

export function analyzeImpact(options: {
  repoDir: string;
  snapshotSha: string;
  projectId: string;
  request: ImpactRequest;
  env?: NodeJS.ProcessEnv;
}): ImpactResult {
  const { items } = listAssets({ repoDir: options.repoDir, at: options.snapshotSha, env: options.env });
  const modify: ChangeTodoItem[] = [];
  const reuse: ChangeTodoItem[] = [];
  const reverify: ChangeTodoItem[] = [];
  const rebuild: ChangeTodoItem[] = [];
  const touchedPaths = new Set<string>();
  const touchedScenes = new Set<string>();
  let needsEditRebuild = false;
  let needsSubtitleRebuild = false;
  let needsMixRebuild = false;
  let needsFinalRebuild = false;
  let widenedReason: string | undefined;

  for (const edit of options.request.edits) {
    const sceneKey = String(edit.scene);
    touchedScenes.add(sceneKey);
    const stage = EARLIEST_STAGE[edit.kind];

    if (edit.role === 'visual') {
      needsEditRebuild = true;
      needsFinalRebuild = true;
    } else if (edit.role === 'narration' || edit.kind === 'revoice') {
      needsSubtitleRebuild = true;
      needsMixRebuild = true;
      needsEditRebuild = true;
      needsFinalRebuild = true;
    } else if (edit.role === 'music' || edit.kind === 'replace-music') {
      needsMixRebuild = true;
      needsEditRebuild = true;
      needsFinalRebuild = true;
    } else if (edit.role === 'subtitle') {
      needsSubtitleRebuild = true;
      needsEditRebuild = true;
      needsFinalRebuild = true;
    }

    const matching = items.filter(
      (item) =>
        item.logicalSceneId === sceneKey ||
        (edit.role === 'music' && (item.role === 'music' || item.path?.includes('music'))),
    );
    if (matching.length === 0 && edit.role !== 'music') {
      widenedReason = `scene "${sceneKey}" had no exact asset match; widened to stage ${stage}`;
      modify.push({
        stage,
        action: 'modify',
        logicalSceneId: sceneKey,
        reason: `${edit.kind} on ${edit.role} (widened: missing direct match)`,
        expectedPaidCalls: edit.kind === 'reselect' || edit.kind === 'move' ? 0 : 1,
      });
    } else {
      for (const item of matching) {
        if (item.path) touchedPaths.add(item.path);
        const roleMatch =
          !item.role ||
          item.role === edit.role ||
          (edit.role === 'visual' && (item.role === 'visual' || item.role === 'video' || item.role === 'image'));
        if (roleMatch) {
          modify.push({
            stage,
            action: 'modify',
            ...(item.path ? { path: item.path } : {}),
            ...(item.logicalSceneId ? { logicalSceneId: item.logicalSceneId } : {}),
            ...(item.contentId ? { contentId: item.contentId } : {}),
            reason: `${edit.kind} on ${edit.role}`,
            expectedPaidCalls: edit.kind === 'reselect' || edit.kind === 'move' ? 0 : 1,
          });
        }
      }
    }
  }

  for (const item of items) {
    if (item.path && touchedPaths.has(item.path)) continue;
    if (item.role === 'final' && needsFinalRebuild) {
      rebuild.push({
        stage: 'compose',
        action: 'rebuild',
        ...(item.path ? { path: item.path } : {}),
        ...(item.contentId ? { contentId: item.contentId } : {}),
        reason: 'downstream final output invalidated',
        expectedPaidCalls: 0,
      });
    } else if (item.path?.includes('mix') && needsMixRebuild) {
      rebuild.push({
        stage: 'edit',
        action: 'rebuild',
        path: item.path,
        ...(item.contentId ? { contentId: item.contentId } : {}),
        reason: 'downstream audio mix invalidated',
        expectedPaidCalls: 0,
      });
    } else if ((item.role === 'subtitle' || item.path?.endsWith('.srt')) && needsSubtitleRebuild) {
      rebuild.push({
        stage: 'edit',
        action: 'rebuild',
        ...(item.path ? { path: item.path } : {}),
        ...(item.contentId ? { contentId: item.contentId } : {}),
        reason: 'downstream subtitle invalidated',
        expectedPaidCalls: 0,
      });
    } else if (needsEditRebuild && item.stage === 'edit' && item.path?.includes('edit_decisions')) {
      rebuild.push({
        stage: 'edit',
        action: 'rebuild',
        path: item.path,
        ...(item.contentId ? { contentId: item.contentId } : {}),
        reason: 'edit decisions reference changed inputs',
        expectedPaidCalls: 0,
      });
    } else if (item.path) {
      reuse.push({
        stage: item.stage ?? 'assets',
        action: 'reuse',
        path: item.path,
        ...(item.logicalSceneId ? { logicalSceneId: item.logicalSceneId } : {}),
        ...(item.contentId ? { contentId: item.contentId } : {}),
        reason: 'unaffected by requested edits',
        expectedPaidCalls: 0,
      });
    }
  }

  if (needsEditRebuild && !rebuild.some((r) => r.stage === 'edit')) {
    rebuild.push({
      stage: 'edit',
      action: 'rebuild',
      reason: 're-assemble timeline with updated assets',
      expectedPaidCalls: 0,
    });
  }
  if (needsFinalRebuild && !rebuild.some((r) => r.stage === 'compose')) {
    rebuild.push({
      stage: 'compose',
      action: 'rebuild',
      reason: 're-render final deliverable',
      expectedPaidCalls: 0,
    });
  }

  const todo = [...modify, ...reverify, ...rebuild];
  return {
    format: 1,
    projectId: options.projectId,
    snapshotSha: options.snapshotSha,
    modify,
    reuse,
    reverify,
    rebuild,
    todo,
    ...(widenedReason ? { widenedReason } : {}),
  };
}
