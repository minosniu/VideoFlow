import type { AttemptStateRecord } from '../state/store.js';
import { listAttemptStates } from '../state/store.js';
import { listTags } from '../git/repo.js';
import { verifyRelease } from '../release/release.js';
import { listAssets } from './query.js';

export interface ReleasesQueryResult {
  format: 1;
  projectId: string;
  items: Array<{
    releaseId: string;
    snapshotSha: string;
    attemptId: string;
    finalPath: string;
    finalSha256: string;
    sourceReleaseId?: string;
    createdAt: string;
  }>;
  relations: Array<{ type: string; from: string; to: string }>;
  issues: Array<{ code: string; message: string }>;
}

const RELEASE_TAG_RE = /^V([1-9][0-9]*)$/;

export function listReleases(options: {
  repoDir: string;
  projectId: string;
  env?: NodeJS.ProcessEnv;
}): ReleasesQueryResult {
  const tags = listTags(options.repoDir, options.env)
    .filter((t) => RELEASE_TAG_RE.test(t))
    .sort((a, b) => Number(a.slice(1)) - Number(b.slice(1)));

  const items: ReleasesQueryResult['items'] = [];
  const relations: ReleasesQueryResult['relations'] = [];
  const issues: ReleasesQueryResult['issues'] = [];

  for (const tag of tags) {
    try {
      const verified = verifyRelease({
        repoDir: options.repoDir,
        releaseId: tag,
        env: options.env,
      });
      items.push({
        releaseId: tag,
        snapshotSha: verified.snapshotSha,
        attemptId: verified.body.attemptId,
        finalPath: verified.body.finalPath,
        finalSha256: verified.body.finalSha256,
        ...(verified.body.sourceReleaseId ? { sourceReleaseId: verified.body.sourceReleaseId } : {}),
        createdAt: verified.body.createdAt,
      });
      if (verified.body.sourceReleaseId) {
        relations.push({
          type: 'derived-from',
          from: verified.body.sourceReleaseId,
          to: tag,
        });
      }
    } catch (err) {
      issues.push({
        code: 'RELEASE_INVALID',
        message: err instanceof Error ? err.message : String(err),
      });
    }
  }

  return {
    format: 1,
    projectId: options.projectId,
    items,
    relations,
    issues,
  };
}

export interface AttemptsQueryResult {
  format: 1;
  projectId: string;
  items: AttemptStateRecord[];
  relations: Array<{ type: string; from: string; to: string }>;
  issues: Array<{ code: string; message: string }>;
}

export function listAttempts(options: {
  homeDir: string;
  projectId: string;
}): AttemptsQueryResult {
  const items = listAttemptStates(options.homeDir, options.projectId);
  const relations = items
    .filter((a) => a.sourceReleaseId)
    .map((a) => ({
      type: 'started-from',
      from: a.sourceReleaseId!,
      to: a.attemptId,
    }));
  return {
    format: 1,
    projectId: options.projectId,
    items,
    relations,
    issues: [],
  };
}

export interface SceneHistoryResult {
  format: 1;
  projectId: string;
  logicalSceneId: string;
  items: Array<{
    releaseId: string;
    snapshotSha: string;
    assets: Array<{ path?: string; role?: string; contentId?: string; stage?: string }>;
  }>;
  relations: Array<{ type: string; from: string; to: string }>;
  issues: Array<{ code: string; message: string }>;
}

export function traceSceneHistory(options: {
  repoDir: string;
  projectId: string;
  logicalSceneId: string;
  env?: NodeJS.ProcessEnv;
}): SceneHistoryResult {
  const releases = listReleases(options);
  const items: SceneHistoryResult['items'] = [];
  const relations: SceneHistoryResult['relations'] = [];

  for (const rel of releases.items) {
    const graph = listAssets({ repoDir: options.repoDir, at: rel.snapshotSha, env: options.env });
    const assets = graph.items
      .filter((i) => i.logicalSceneId === options.logicalSceneId)
      .map((i) => ({
        ...(i.path ? { path: i.path } : {}),
        ...(i.role ? { role: i.role } : {}),
        ...(i.contentId ? { contentId: i.contentId } : {}),
        ...(i.stage ? { stage: i.stage } : {}),
      }));
    items.push({
      releaseId: rel.releaseId,
      snapshotSha: rel.snapshotSha,
      assets,
    });
    if (rel.sourceReleaseId) {
      relations.push({
        type: 'evolved-from',
        from: rel.sourceReleaseId,
        to: rel.releaseId,
      });
    }
  }

  return {
    format: 1,
    projectId: options.projectId,
    logicalSceneId: options.logicalSceneId,
    items,
    relations,
    issues: releases.issues,
  };
}
