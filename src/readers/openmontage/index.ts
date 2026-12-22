import { pathExistsAt, showFileAt } from '../../core/index.js';

export type ArtifactStatus =
  | 'ok'
  | 'absent'
  | 'unsupported_format'
  | 'corrupt'
  | 'ambiguous';

export interface ReadArtifactResult<T = Record<string, unknown>> {
  status: ArtifactStatus;
  path: string;
  sha: string;
  reason?: string;
  data?: T;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Read a JSON artifact exclusively from a Git commit via `git show <sha>:<path>`.
 * Never reads from the working tree and never rewrites original records.
 */
export function readJsonArtifactAt(
  repoDir: string,
  sha: string,
  relPath: string,
  env?: NodeJS.ProcessEnv,
): ReadArtifactResult {
  if (!pathExistsAt(repoDir, sha, relPath, env)) {
    return { status: 'absent', path: relPath, sha, reason: `${relPath} is not present at ${sha}` };
  }
  let raw: string;
  try {
    raw = showFileAt(repoDir, sha, relPath, env);
  } catch (err) {
    return {
      status: 'corrupt',
      path: relPath,
      sha,
      reason: `Failed to read ${relPath} at ${sha}: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    return {
      status: 'corrupt',
      path: relPath,
      sha,
      reason: `Invalid JSON in ${relPath} at ${sha}: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  if (!isRecord(parsed)) {
    return {
      status: 'unsupported_format',
      path: relPath,
      sha,
      reason: `Expected JSON object in ${relPath} at ${sha}`,
    };
  }
  return { status: 'ok', path: relPath, sha, data: parsed };
}

export function readScenePlanAt(
  repoDir: string,
  sha: string,
  env?: NodeJS.ProcessEnv,
): ReadArtifactResult {
  const res = readJsonArtifactAt(repoDir, sha, 'artifacts/scene_plan.json', env);
  if (res.status !== 'ok') return res;
  if (!Array.isArray(res.data?.scenes)) {
    return {
      status: 'unsupported_format',
      path: res.path,
      sha,
      reason: 'scene_plan.json is missing a scenes array',
    };
  }
  return res;
}

export function readAssetManifestAt(
  repoDir: string,
  sha: string,
  env?: NodeJS.ProcessEnv,
): ReadArtifactResult {
  const res = readJsonArtifactAt(repoDir, sha, 'artifacts/asset_manifest.json', env);
  if (res.status !== 'ok') return res;
  if (!Array.isArray(res.data?.assets)) {
    return {
      status: 'unsupported_format',
      path: res.path,
      sha,
      reason: 'asset_manifest.json is missing an assets array',
    };
  }
  return res;
}

export function readEditDecisionsAt(
  repoDir: string,
  sha: string,
  env?: NodeJS.ProcessEnv,
): ReadArtifactResult {
  const res = readJsonArtifactAt(repoDir, sha, 'artifacts/edit_decisions.json', env);
  if (res.status !== 'ok') return res;
  if (!Array.isArray(res.data?.cuts)) {
    return {
      status: 'unsupported_format',
      path: res.path,
      sha,
      reason: 'edit_decisions.json is missing a cuts array',
    };
  }
  return res;
}

/**
 * Determine whether cuts in edit_decisions.json carry an explicit scene link
 * (e.g., `scene_id` / `sceneId`) rather than relying on array index.
 */
export function hasExplicitSceneCutLink(editDecisions: ReadArtifactResult): {
  status: ArtifactStatus;
  reason?: string;
} {
  if (editDecisions.status !== 'ok' || !editDecisions.data) {
    return { status: editDecisions.status, reason: editDecisions.reason };
  }
  const cuts = Array.isArray(editDecisions.data.cuts) ? editDecisions.data.cuts : [];
  if (cuts.length === 0) {
    return { status: 'absent', reason: 'edit_decisions.json has no cuts' };
  }
  const linked = cuts.filter(
    (c) =>
      isRecord(c) &&
      (typeof c.scene_id === 'string' || typeof c.sceneId === 'string'),
  );
  if (linked.length === cuts.length) {
    return { status: 'ok' };
  }
  if (linked.length === 0) {
    return {
      status: 'ambiguous',
      reason: 'cuts in edit_decisions.json have no explicit scene_id/sceneId link',
    };
  }
  return {
    status: 'ambiguous',
    reason: `Only ${linked.length}/${cuts.length} cuts carry an explicit scene_id/sceneId link`,
  };
}
