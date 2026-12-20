import { listIdentityRecordsWithIssuesAt } from '../archive/identity.js';
import { BlockedError } from '../errors.js';
import { listTree, showFileAt } from '../git/repo.js';

export interface ResolvedScene {
  logicalSceneId: string;
  nativeSceneId: string;
  order: number;
  thumbnailPath?: string;
  text?: string;
  durationSeconds?: number;
  path: string;
  pointer: string;
}

export interface ResolveSceneQuery {
  ordinal?: number;
  logicalSceneId?: string;
}

interface RawScene {
  id?: unknown;
  logical_scene_id?: unknown;
  order?: unknown;
  thumbnail_path?: unknown;
  visual?: unknown;
  narration_text?: unknown;
  text?: unknown;
  duration_seconds?: unknown;
}

function readScenePlanAt(repoDir: string, sha: string, env?: NodeJS.ProcessEnv): {
  path: string;
  scenes: RawScene[];
} {
  for (const candidate of ['artifacts/scene_plan.json', 'scene_plan.json']) {
    try {
      const raw = showFileAt(repoDir, sha, candidate, env);
      const parsed = JSON.parse(raw) as { scenes?: unknown };
      if (Array.isArray(parsed.scenes)) {
        return { path: candidate, scenes: parsed.scenes as RawScene[] };
      }
    } catch {
      // try next candidate
    }
  }
  throw new BlockedError(
    'SCENE_PLAN_MISSING',
    [sha],
    `BLOCKED SCENE_PLAN_MISSING: no scene_plan.json at ${sha}`,
  );
}

/**
 * Resolve a scene at a specific snapshot commit by 1-based ordinal or logicalSceneId.
 * Throws IDENTITY_AMBIGUOUS on split/merge/ID reuse or duplicate ordinal.
 */
export function resolveScene(
  repoDir: string,
  sha: string,
  query: ResolveSceneQuery,
  env?: NodeJS.ProcessEnv,
): ResolvedScene {
  const { path: planPath, scenes } = readScenePlanAt(repoDir, sha, env);
  const { records } = listIdentityRecordsWithIssuesAt(repoDir, sha, env);
  const latest = records[records.length - 1];

  const byNative = new Map<string, { logicalSceneId: string; order: number; relation?: string }>();
  const byLogical = new Map<string, Array<{ sceneId: string; order: number; relation?: string }>>();
  const rawRelations = new Map<string, string>();
  for (const file of listTree(repoDir, sha, env).filter(
    (p) => p.startsWith('videoflow/identity/') && p.endsWith('.json'),
  )) {
    try {
      const raw = JSON.parse(showFileAt(repoDir, sha, file, env)) as {
        mappings?: Array<{ sceneId?: string; relation?: string }>;
      };
      for (const m of raw.mappings ?? []) {
        if (typeof m.sceneId === 'string' && typeof m.relation === 'string') {
          rawRelations.set(m.sceneId, m.relation);
        }
      }
    } catch {
      // invalid record already reported by listIdentityRecordsWithIssuesAt
    }
  }
  if (latest) {
    latest.mappings.forEach((m, idx) => {
      const order = m.order ?? idx + 1;
      const relation = m.relation ?? rawRelations.get(m.sceneId);
      byNative.set(m.sceneId, { logicalSceneId: m.logicalSceneId, order, relation });
      const list = byLogical.get(m.logicalSceneId) ?? [];
      list.push({ sceneId: m.sceneId, order, relation });
      byLogical.set(m.logicalSceneId, list);
    });
  }

  const normalized = scenes.map((s, idx) => {
    const nativeSceneId = typeof s.id === 'string' ? s.id : '';
    const mapped = byNative.get(nativeSceneId);
    const logicalSceneId =
      mapped?.logicalSceneId ??
      (typeof s.logical_scene_id === 'string' ? s.logical_scene_id : nativeSceneId);
    const order =
      typeof s.order === 'number'
        ? s.order
        : mapped?.order ?? idx + 1;
    const thumbnailPath =
      typeof s.thumbnail_path === 'string'
        ? s.thumbnail_path
        : typeof s.visual === 'string'
          ? s.visual
          : undefined;
    const text =
      typeof s.narration_text === 'string'
        ? s.narration_text
        : typeof s.text === 'string'
          ? s.text
          : undefined;
    const durationSeconds =
      typeof s.duration_seconds === 'number' ? s.duration_seconds : undefined;
    return {
      logicalSceneId,
      nativeSceneId,
      order,
      ...(thumbnailPath !== undefined ? { thumbnailPath } : {}),
      ...(text !== undefined ? { text } : {}),
      ...(durationSeconds !== undefined ? { durationSeconds } : {}),
      path: planPath,
      pointer: `/scenes/${idx}`,
      relation: mapped?.relation,
    };
  });

  let matches: typeof normalized;
  if (query.logicalSceneId !== undefined) {
    const mappingMatches = byLogical.get(query.logicalSceneId);
    if (mappingMatches && mappingMatches.length > 1) {
      throw new BlockedError(
        'IDENTITY_AMBIGUOUS',
        mappingMatches.map((m) => m.sceneId),
        `BLOCKED IDENTITY_AMBIGUOUS: logicalSceneId ${query.logicalSceneId} maps to multiple native scenes: ${mappingMatches.map((m) => m.sceneId).join(', ')}`,
      );
    }
    matches = normalized.filter((s) => s.logicalSceneId === query.logicalSceneId);
  } else if (query.ordinal !== undefined) {
    matches = normalized.filter((s) => s.order === query.ordinal);
  } else {
    throw new BlockedError(
      'IDENTITY_AMBIGUOUS',
      [sha],
      'BLOCKED IDENTITY_AMBIGUOUS: resolveScene requires ordinal or logicalSceneId',
    );
  }

  if (matches.length === 0) {
    throw new BlockedError(
      'SCENE_NOT_FOUND',
      [sha, String(query.logicalSceneId ?? query.ordinal)],
      `BLOCKED SCENE_NOT_FOUND: no scene matching ${query.logicalSceneId ?? `ordinal=${query.ordinal}`} at ${sha}`,
    );
  }
  if (matches.length > 1) {
    throw new BlockedError(
      'IDENTITY_AMBIGUOUS',
      matches.map((m) => m.nativeSceneId),
      `BLOCKED IDENTITY_AMBIGUOUS: multiple scenes match ${query.logicalSceneId ?? `ordinal=${query.ordinal}`} at ${sha}`,
    );
  }

  const hit = matches[0]!;
  if (hit.relation === 'split' || hit.relation === 'merge') {
    throw new BlockedError(
      'IDENTITY_AMBIGUOUS',
      [hit.logicalSceneId, hit.nativeSceneId],
      `BLOCKED IDENTITY_AMBIGUOUS: scene ${hit.nativeSceneId} has relation=${hit.relation}`,
    );
  }
  const { relation: _ignored, ...result } = hit;
  return result;
}
