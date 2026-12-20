import type { IdentityRecord, StageEvent, StageRecord } from '../contract/types.js';
import { findCommitIntroducing } from '../git/index.js';
import { queryStats, readCachedGraph } from '../index/store.js';
import { listIdentityRecordsAt, listStageRecordsAt } from './read.js';

export interface GraphEvent {
  event: StageEvent;
  stage: string;
  runId: string;
  recordPath: string;
  evidenceSha: string;
}

export interface RelationGraph {
  snapshotSha: string;
  records: StageRecord[];
  identities: IdentityRecord[];
  events: GraphEvent[];
}

export function loadGraph(
  repoDir: string,
  snapshotSha: string,
  env?: NodeJS.ProcessEnv,
  cache?: { homeDir: string; projectId: string },
): RelationGraph {
  if (cache?.homeDir && cache?.projectId) {
    const cached = readCachedGraph({
      homeDir: cache.homeDir,
      repoDir,
      projectId: cache.projectId,
      snapshotSha,
      env,
    });
    if (cached) {
      return cached as RelationGraph;
    }
  }
  queryStats.liveLoads += 1;
  const records = listStageRecordsAt(repoDir, snapshotSha, env);
  const identities = listIdentityRecordsAt(repoDir, snapshotSha, env);
  const events: GraphEvent[] = [];
  for (const record of records) {
    const recordPath = `videoflow/stages/${record.runId}.json`;
    const evidenceSha = findCommitIntroducing(repoDir, recordPath, env) ?? snapshotSha;
    for (const event of record.events) {
      events.push({
        event,
        stage: record.stage,
        runId: record.runId,
        recordPath,
        evidenceSha,
      });
    }
  }
  return { snapshotSha, records, identities, events };
}

export function currentEvents(graph: RelationGraph): GraphEvent[] {
  const replaced = new Set(
    graph.events
      .filter((item) => item.event.replacedEventId !== undefined)
      .map((item) => item.event.replacedEventId!),
  );
  return graph.events.filter((item) => !replaced.has(item.event.eventId) && item.event.action !== 'delete');
}

export function eventsForPath(graph: RelationGraph, relPath: string): GraphEvent[] {
  return graph.events.filter((item) => item.event.path === relPath);
}

export function producerForPath(graph: RelationGraph, relPath: string): GraphEvent | undefined {
  return [...currentEvents(graph)].reverse().find(
    (item) =>
      item.event.path === relPath &&
      ['generate', 'import', 'copy', 'derive', 'rename', 'replace'].includes(item.event.action),
  );
}
