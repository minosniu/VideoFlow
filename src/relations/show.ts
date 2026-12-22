import { validatePickRecord, validateProducedRecord } from '../contract/evidence.js';
import type { PickRecord, ProducedRecord } from '../contract/evidence.js';
import { runGit } from '../git/exec.js';
import { findCommitIntroducing } from '../git/repo.js';
import { checkSnapshotCapabilities } from './capabilities.js';
import type { SnapshotCapabilities } from './capabilities.js';
import { readNativeAt, readTreeAt, resolveSnapshot } from './snapshot.js';
import type { SnapshotTreeEntry } from './snapshot.js';

export type DirectSourceKind =
  | 'picked'
  | 'continued'
  | 'produced'
  | 'imported'
  | 'unknown';

export interface DirectSourceEntry {
  path: string;
  contentId: string;
  kind: DirectSourceKind;
  sourceSha?: string;
  sourcePath?: string;
  runRef?: string;
  opId?: string;
  gaps?: string[];
}

export interface ParentDiffSummary {
  parentSha: string;
  added: string[];
  replaced: string[];
  removed: string[];
  repicked: string[];
}

export interface ShowSnapshotResult {
  ref: string;
  sha: string;
  parents: string[];
  tags: string[];
  capabilities: SnapshotCapabilities;
  allAssets: SnapshotTreeEntry[];
  changesVsParents: ParentDiffSummary[];
  directSources: DirectSourceEntry[];
}

export interface AssetHistoryRow {
  path: string;
  contentId: string;
  snapshotSha: string;
  grouping: 'run' | 'path-history';
  runRef?: string;
  sourceKind: DirectSourceKind;
  refs: string[];
}

export interface AssetHistoryResult {
  asset: string;
  coverage: {
    refsScanned: string[];
    shallow: boolean;
    missingObjects: number;
  };
  rows: AssetHistoryRow[];
}

export interface SnapshotGraphNode {
  sha: string;
  shortSha: string;
  subject: string;
  tags: string[];
  parents: string[];
}

export interface SnapshotGraphEdge {
  from: string;
  to: string;
  kind: 'parent' | 'pick';
  path?: string;
  opId?: string;
}

export interface SnapshotGraphResult {
  nodes: SnapshotGraphNode[];
  edges: SnapshotGraphEdge[];
}

function getParentShas(repoDir: string, sha: string, env?: NodeJS.ProcessEnv): string[] {
  const res = runGit(['rev-list', '--parents', '-n', '1', sha], { cwd: repoDir, env, allowFail: true });
  if (res.status !== 0) return [];
  const parts = res.stdout.trim().split(/\s+/).filter(Boolean);
  return parts.slice(1);
}

function getTagsAtSha(repoDir: string, sha: string, env?: NodeJS.ProcessEnv): string[] {
  const res = runGit(['tag', '--points-at', sha], { cwd: repoDir, env, allowFail: true });
  if (res.status !== 0) return [];
  return res.stdout.split(/\r?\n/).filter(Boolean).sort();
}

function entryContentId(entry: SnapshotTreeEntry): string {
  return entry.lfs?.oid ?? entry.blobSha;
}

function loadPicksAt(repoDir: string, sha: string, tree: SnapshotTreeEntry[], env?: NodeJS.ProcessEnv): PickRecord[] {
  const picks: PickRecord[] = [];
  for (const e of tree) {
    if (!e.path.startsWith('videoflow/picks/') || !e.path.endsWith('.json')) continue;
    // Only picks first introduced in this snapshot apply to this snapshot
    const introduced = findCommitIntroducing(repoDir, e.path, env);
    if (introduced !== null && introduced !== sha) continue;
    const res = runGit(['show', `${sha}:${e.path}`], { cwd: repoDir, env, allowFail: true });
    if (res.status !== 0) continue;
    try {
      picks.push(validatePickRecord(JSON.parse(res.stdout)));
    } catch {
      // Invalid pick evidence is never treated as a verified pick
    }
  }
  return picks;
}

function loadProducedAt(repoDir: string, sha: string, tree: SnapshotTreeEntry[], env?: NodeJS.ProcessEnv): ProducedRecord[] {
  const out: ProducedRecord[] = [];
  for (const e of tree) {
    if (!e.path.startsWith('videoflow/produced/') || !e.path.endsWith('.json')) continue;
    const res = runGit(['show', `${sha}:${e.path}`], { cwd: repoDir, env, allowFail: true });
    if (res.status !== 0) continue;
    try {
      out.push(validateProducedRecord(JSON.parse(res.stdout)));
    } catch {
      // Ignore corrupt produced evidence
    }
  }
  return out;
}

function isUserAsset(entry: SnapshotTreeEntry): boolean {
  return !entry.path.startsWith('videoflow/');
}

/**
 * Compute read-only snapshot view (all assets, changes vs direct parents, direct sources).
 * Never mutates the worktree.
 */
export function showSnapshot(
  repoDir: string,
  ref: string,
  env?: NodeJS.ProcessEnv,
): ShowSnapshotResult {
  const resolved = resolveSnapshot(repoDir, ref, env);
  const sha = resolved.sha;
  const parents = getParentShas(repoDir, sha, env);
  const tags = getTagsAtSha(repoDir, sha, env);
  const tree = readTreeAt(repoDir, sha, env);
  const native = readNativeAt(repoDir, sha, tree, env);
  const capabilities = checkSnapshotCapabilities(tree, native);

  const picks = loadPicksAt(repoDir, sha, tree, env);
  const produced = loadProducedAt(repoDir, sha, tree, env);
  const pickByTarget = new Map<string, PickRecord>();
  for (const p of picks) pickByTarget.set(p.target.path, p);
  const producedByPath = new Map<string, ProducedRecord>();
  for (const pr of produced) {
    for (const o of pr.outputs) producedByPath.set(o.path, pr);
  }

  const allAssets = tree.filter(isUserAsset);
  const curMap = new Map<string, SnapshotTreeEntry>();
  for (const e of allAssets) curMap.set(e.path, e);

  const parentMaps = parents.map((psha) => {
    const pTree = readTreeAt(repoDir, psha, env).filter(isUserAsset);
    const m = new Map<string, SnapshotTreeEntry>();
    for (const e of pTree) m.set(e.path, e);
    return { parentSha: psha, map: m };
  });

  const changesVsParents: ParentDiffSummary[] = parentMaps.map(({ parentSha, map }) => {
    const added: string[] = [];
    const replaced: string[] = [];
    const removed: string[] = [];
    const repicked: string[] = [];
    for (const [p, cur] of curMap) {
      const prev = map.get(p);
      const hasPick = pickByTarget.has(p);
      if (!prev) {
        added.push(p);
      } else if (entryContentId(prev) !== entryContentId(cur)) {
        replaced.push(p);
      } else if (hasPick) {
        repicked.push(p);
      }
    }
    for (const p of map.keys()) {
      if (!curMap.has(p)) removed.push(p);
    }
    return {
      parentSha,
      added: added.sort(),
      replaced: replaced.sort(),
      removed: removed.sort(),
      repicked: repicked.sort(),
    };
  });

  const directSources: DirectSourceEntry[] = [];
  for (const entry of allAssets) {
    const cid = entryContentId(entry);
    const pick = pickByTarget.get(entry.path);
    if (pick) {
      directSources.push({
        path: entry.path,
        contentId: cid,
        kind: 'picked',
        sourceSha: pick.source.sha,
        sourcePath: pick.source.path,
        opId: pick.opId,
      });
      continue;
    }
    const prod = producedByPath.get(entry.path);
    if (prod) {
      directSources.push({
        path: entry.path,
        contentId: cid,
        kind: 'produced',
        runRef: prod.runRef,
        opId: prod.opId,
      });
      continue;
    }
    // Continued: computed at query time against direct parent only
    const directParentMatch = parentMaps.find((pm) => {
      const prev = pm.map.get(entry.path);
      return prev !== undefined && entryContentId(prev) === cid;
    });
    if (directParentMatch) {
      directSources.push({
        path: entry.path,
        contentId: cid,
        kind: 'continued',
        sourceSha: directParentMatch.parentSha,
        sourcePath: entry.path,
      });
      continue;
    }
    directSources.push({
      path: entry.path,
      contentId: cid,
      kind: 'unknown',
      gaps: ['No pick or produced evidence recorded for this snapshot'],
    });
  }

  return {
    ref,
    sha,
    parents,
    tags,
    capabilities,
    allAssets,
    changesVsParents,
    directSources,
  };
}

/**
 * List refs across local branches, tags, and refs/videoflow/sources/*.
 */
function listCoverageRefs(repoDir: string, env?: NodeJS.ProcessEnv): string[] {
  const res = runGit(
    ['for-each-ref', '--format=%(refname)', 'refs/heads', 'refs/tags', 'refs/videoflow/sources'],
    { cwd: repoDir, env, allowFail: true },
  );
  if (res.status !== 0) return [];
  return res.stdout.split(/\r?\n/).filter(Boolean).sort();
}

/**
 * Scan asset history across local branches, tags, and refs/videoflow/sources/*.
 * Groups by produced runRef when present; otherwise by distinct contentId ("path-history").
 */
export function showAssetHistory(
  repoDir: string,
  assetPath: string,
  env?: NodeJS.ProcessEnv,
): AssetHistoryResult {
  const refs = listCoverageRefs(repoDir, env);
  const shallowRes = runGit(['rev-parse', '--is-shallow-repository'], { cwd: repoDir, env, allowFail: true });
  const shallow = shallowRes.stdout.trim() === 'true';

  const revArgs = ['rev-list', '--topo-order', ...refs];
  const commitsRes = refs.length > 0 ? runGit(revArgs, { cwd: repoDir, env, allowFail: true }) : { status: 0, stdout: '' };
  const commits = commitsRes.status === 0 ? commitsRes.stdout.split(/\r?\n/).filter(Boolean) : [];

  const rowsMap = new Map<string, AssetHistoryRow>();
  let missingObjects = 0;

  for (const sha of commits) {
    const tree = readTreeAt(repoDir, sha, env);
    const entry = tree.find((e) => e.path === assetPath);
    if (!entry) continue;
    if (entry.lfs && !entry.lfs.localAvailable) missingObjects += 1;
    const cid = entryContentId(entry);
    const produced = loadProducedAt(repoDir, sha, tree, env).find((pr) =>
      pr.outputs.some((o) => o.path === assetPath),
    );
    const pick = loadPicksAt(repoDir, sha, tree, env).find((p) => p.target.path === assetPath);
    const key = produced ? `run:${produced.runRef}` : `cid:${cid}`;
    if (!rowsMap.has(key)) {
      rowsMap.set(key, {
        path: assetPath,
        contentId: cid,
        snapshotSha: sha,
        grouping: produced ? 'run' : 'path-history',
        ...(produced ? { runRef: produced.runRef } : {}),
        sourceKind: pick ? 'picked' : produced ? 'produced' : 'unknown',
        refs: getTagsAtSha(repoDir, sha, env),
      });
    }
  }

  return {
    asset: assetPath,
    coverage: {
      refsScanned: refs,
      shallow,
      missingObjects,
    },
    rows: [...rowsMap.values()],
  };
}

/**
 * Build snapshot graph: nodes are commits, solid edges are Git parents,
 * dashed edges are verified picks only (never continuations).
 */
export function buildSnapshotGraph(
  repoDir: string,
  env?: NodeJS.ProcessEnv,
): SnapshotGraphResult {
  const refs = listCoverageRefs(repoDir, env);
  const commitsRes =
    refs.length > 0
      ? runGit(['rev-list', '--topo-order', ...refs], { cwd: repoDir, env, allowFail: true })
      : { status: 0, stdout: '' };
  const commits = commitsRes.status === 0 ? commitsRes.stdout.split(/\r?\n/).filter(Boolean) : [];

  const nodes: SnapshotGraphNode[] = [];
  const edges: SnapshotGraphEdge[] = [];

  for (const sha of commits) {
    const parents = getParentShas(repoDir, sha, env);
    const tags = getTagsAtSha(repoDir, sha, env);
    const subject = runGit(['show', '-s', '--format=%s', sha], { cwd: repoDir, env, allowFail: true }).stdout.trim();
    nodes.push({
      sha,
      shortSha: sha.slice(0, 7),
      subject,
      tags,
      parents,
    });
    for (const p of parents) {
      edges.push({ from: p, to: sha, kind: 'parent' });
    }
    const tree = readTreeAt(repoDir, sha, env);
    for (const pick of loadPicksAt(repoDir, sha, tree, env)) {
      edges.push({
        from: pick.source.sha,
        to: sha,
        kind: 'pick',
        path: pick.target.path,
        opId: pick.opId,
      });
    }
  }

  return { nodes, edges };
}
