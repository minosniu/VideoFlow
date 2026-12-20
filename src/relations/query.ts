import fs from 'node:fs';
import path from 'node:path';
import { validateQueryResult } from '../contract/index.js';
import type { QueryItem, QueryRelation, QueryResult } from '../contract/types.js';
import { BlockedError } from '../errors.js';
import {
  gitStdout,
  isLfsPath,
  lfsObjectPath,
  parseLfsPointer,
  pathExistsAt,
  sha256File,
  showFileAt,
} from '../git/index.js';
import { verifyRelease } from '../release/release.js';
import { currentEvents, eventsForPath, loadGraph, producerForPath, type GraphEvent, type RelationGraph } from './graph.js';

export type AssetRelationFilter = 'produced' | 'imported' | 'used' | 'derived';

function resolveSnapshot(
  repoDir: string,
  at: string,
  env?: NodeJS.ProcessEnv,
): string {
  if (/^[0-9a-f]{40}$/.test(at)) {
    return at;
  }
  if (/^V[1-9][0-9]*$/.test(at)) {
    const verified = verifyRelease({ repoDir, releaseId: at, env });
    return verified.snapshotSha;
  }
  try {
    return gitStdout(['rev-parse', '--verify', `${at}^{commit}`], { cwd: repoDir, env });
  } catch {
    throw new BlockedError('REF_NOT_FOUND', [at], `BLOCKED REF_NOT_FOUND: ${at}`);
  }
}

function projectIdFromGraph(graph: RelationGraph): string {
  return graph.records[0]?.projectId ?? graph.identities[0]?.projectId ?? 'unknown';
}

function contentIdOf(item: GraphEvent): string | undefined {
  if (item.event.content?.storage === 'lfs') return item.event.content.oid;
  if (item.event.content?.storage === 'git') return item.event.content.blobId;
  return undefined;
}

export function mediaAvailability(
  repoDir: string,
  snapshotSha: string,
  relPath: string,
  env?: NodeJS.ProcessEnv,
): QueryItem['availability'] {
  if (!pathExistsAt(repoDir, snapshotSha, relPath, env)) {
    return 'missing';
  }
  if (!isLfsPath(relPath)) {
    return 'present';
  }
  const pointer = parseLfsPointer(showFileAt(repoDir, snapshotSha, relPath, env));
  if (pointer === null) {
    return 'unknown';
  }
  const objectPath = lfsObjectPath(repoDir, pointer.oid);
  if (!fs.existsSync(objectPath)) {
    return 'missing';
  }
  const digest = sha256File(objectPath);
  if (digest.oid !== pointer.oid || digest.bytes !== pointer.bytes) {
    return 'missing';
  }
  const abs = path.join(repoDir, relPath);
  if (fs.existsSync(abs)) {
    const raw = fs.readFileSync(abs);
    if (parseLfsPointer(raw.toString('utf8')) !== null && raw.length < 200) {
      return 'pointer-only';
    }
  }
  return 'present';
}

function itemFromEvent(
  repoDir: string,
  snapshotSha: string,
  item: GraphEvent,
  env?: NodeJS.ProcessEnv,
): QueryItem {
  const parsed: QueryItem = {
    id: item.event.assetId ?? item.event.eventId,
    kind: item.event.role ?? item.event.action,
    availability: item.event.path
      ? mediaAvailability(repoDir, snapshotSha, item.event.path, env)
      : 'unknown',
    stage: item.stage,
  };
  if (item.event.path !== undefined) parsed.path = item.event.path;
  const contentId = contentIdOf(item);
  if (contentId !== undefined) parsed.contentId = contentId;
  if (item.event.logicalSceneId !== undefined) parsed.logicalSceneId = item.event.logicalSceneId;
  if (item.event.role !== undefined) parsed.role = item.event.role;
  return parsed;
}

function relationFrom(
  from: GraphEvent,
  to: GraphEvent,
  current: boolean,
): QueryRelation {
  const evidence = to.event.evidence[0] ?? to.recordPath;
  const [evidencePath, evidencePointer] = evidence.split('#');
  const relation: QueryRelation = {
    type: to.event.action,
    fromEventId: from.event.eventId,
    toEventId: to.event.eventId,
    evidenceSha: to.evidenceSha,
    current,
  };
  if (evidencePath) relation.evidencePath = evidencePath;
  if (evidencePointer) relation.evidencePointer = evidencePointer;
  return relation;
}

function walkChain(graph: RelationGraph, start: GraphEvent): GraphEvent[] {
  const byId = new Map(graph.events.map((item) => [item.event.eventId, item]));
  const seen = new Set<string>();
  const out: GraphEvent[] = [];
  const visit = (item: GraphEvent): void => {
    if (seen.has(item.event.eventId)) return;
    seen.add(item.event.eventId);
    out.push(item);
    for (const input of item.event.inputs) {
      const next = byId.get(input.eventId);
      if (next) visit(next);
    }
    for (const other of graph.events) {
      if (other.event.inputs.some((input) => input.eventId === item.event.eventId)) {
        visit(other);
      }
    }
  };
  visit(start);
  return out;
}

export function tracePath(options: {
  repoDir: string;
  at: string;
  path: string;
  homeDir?: string;
  projectId?: string;
  env?: NodeJS.ProcessEnv;
}): QueryResult {
  const snapshotSha = resolveSnapshot(options.repoDir, options.at, options.env);
  const cache = options.homeDir && options.projectId ? { homeDir: options.homeDir, projectId: options.projectId } : undefined;
  const graph = loadGraph(options.repoDir, snapshotSha, options.env, cache);
  const matches = eventsForPath(graph, options.path);
  const producer = producerForPath(graph, options.path) ?? matches[0];
  if (producer === undefined) {
    throw new BlockedError(
      'TRACE_MISSING',
      [options.path],
      `BLOCKED TRACE_MISSING: ${options.path}`,
    );
  }
  const chain = walkChain(graph, producer);
  const currentIds = new Set(currentEvents(graph).map((item) => item.event.eventId));
  const items = chain.map((item) => itemFromEvent(options.repoDir, snapshotSha, item, options.env));
  const relations: QueryRelation[] = [];
  const byId = new Map(graph.events.map((item) => [item.event.eventId, item]));
  for (const item of chain) {
    for (const input of item.event.inputs) {
      const from = byId.get(input.eventId);
      if (from) {
        relations.push(relationFrom(from, item, currentIds.has(item.event.eventId)));
      }
    }
  }
  const issues = items
    .filter((item) => item.availability === 'missing' || item.availability === 'pointer-only')
    .map((item) => ({
      code: 'MEDIA_MISSING',
      message: `${item.path ?? item.id} is not available as media bytes`,
      path: item.path,
    }));
  return validateQueryResult({
    format: 1,
    projectId: projectIdFromGraph(graph),
    snapshotSha,
    items,
    relations,
    issues,
  });
}

function matchesFilter(item: GraphEvent, filter?: AssetRelationFilter): boolean {
  if (filter === undefined) return true;
  if (filter === 'produced') return item.event.action === 'generate' || item.event.action === 'replace';
  if (filter === 'imported') return item.event.action === 'import';
  if (filter === 'used') return item.event.action === 'reference';
  return item.event.action === 'derive' || item.event.action === 'copy';
}

export function listAssets(options: {
  repoDir: string;
  at: string;
  stage?: string;
  relation?: AssetRelationFilter;
  homeDir?: string;
  projectId?: string;
  env?: NodeJS.ProcessEnv;
}): QueryResult {
  const snapshotSha = resolveSnapshot(options.repoDir, options.at, options.env);
  const cache = options.homeDir && options.projectId ? { homeDir: options.homeDir, projectId: options.projectId } : undefined;
  const graph = loadGraph(options.repoDir, snapshotSha, options.env, cache);
  const selected = graph.events.filter((item) => {
    if (options.stage !== undefined && item.stage !== options.stage) return false;
    return matchesFilter(item, options.relation);
  });
  const currentIds = new Set(currentEvents(graph).map((item) => item.event.eventId));
  const items = selected.map((item) => itemFromEvent(options.repoDir, snapshotSha, item, options.env));
  const relations: QueryRelation[] = [];
  const byId = new Map(graph.events.map((item) => [item.event.eventId, item]));
  for (const item of selected) {
    for (const input of item.event.inputs) {
      const from = byId.get(input.eventId);
      if (from) relations.push(relationFrom(from, item, currentIds.has(item.event.eventId)));
    }
  }
  const issues = items
    .filter((item) => item.availability === 'missing')
    .map((item) => ({
      code: 'MEDIA_MISSING',
      message: `${item.path ?? item.id} is not available as media bytes`,
      path: item.path,
    }));
  return validateQueryResult({
    format: 1,
    projectId: projectIdFromGraph(graph),
    snapshotSha,
    items,
    relations,
    issues,
  });
}
