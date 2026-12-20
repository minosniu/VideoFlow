import fs from 'node:fs';
import path from 'node:path';
import { listTree, showFileAt } from '../git/repo.js';

export interface RemixResultEntry {
  target: string;
  kind: 'reuse' | 'inherit' | 'derive';
  sourceReleaseId?: string;
  sourceSha?: string;
  sourcePath?: string;
  derivedOid?: string;
}

export interface RemixResultRecord {
  format: 1;
  planId: string;
  resultId: string;
  derivedMixOid?: string;
  entries: RemixResultEntry[];
  recordedAt: string;
}

export interface RemixTraceHit {
  planId: string;
  resultId: string;
  entry: RemixResultEntry;
  note?: string;
}

export function recordRemixResult(options: {
  repoDir: string;
  planId: string;
  resultId: string;
  derivedMixOid?: string;
  entries: RemixResultEntry[];
}): { recordPath: string; record: RemixResultRecord } {
  const recordRel = `videoflow/remixes/${options.planId}/results/${options.resultId}.json`;
  const recordAbs = path.join(options.repoDir, recordRel);
  const record: RemixResultRecord = {
    format: 1,
    planId: options.planId,
    resultId: options.resultId,
    ...(options.derivedMixOid ? { derivedMixOid: options.derivedMixOid } : {}),
    entries: options.entries,
    recordedAt: new Date().toISOString(),
  };
  fs.mkdirSync(path.dirname(recordAbs), { recursive: true });
  fs.writeFileSync(recordAbs, `${JSON.stringify(record, null, 2)}\n`, 'utf8');
  return { recordPath: recordRel, record };
}

/**
 * Trace remix provenance from committed Git history (default `HEAD`).
 * Falls back to empty list with no live-worktree reads.
 */
export function traceRemixSource(options: {
  repoDir: string;
  sourceQuery: string;
  at?: string;
  includeUnknown?: boolean;
  env?: NodeJS.ProcessEnv;
}): RemixTraceHit[] {
  const sha = options.at ?? 'HEAD';
  const files = listTree(options.repoDir, sha, options.env).filter(
    (p) => p.startsWith('videoflow/remixes/') && p.includes('/results/') && p.endsWith('.json'),
  );
  const hits: RemixTraceHit[] = [];
  for (const file of files) {
    const raw = showFileAt(options.repoDir, sha, file, options.env);
    const rec = JSON.parse(raw) as RemixResultRecord;
    for (const entry of rec.entries) {
      if (
        entry.sourceSha === options.sourceQuery ||
        entry.sourceReleaseId === options.sourceQuery ||
        entry.sourcePath === options.sourceQuery ||
        entry.target === options.sourceQuery ||
        entry.derivedOid === options.sourceQuery
      ) {
        hits.push({ planId: rec.planId, resultId: rec.resultId, entry });
      }
    }
  }
  if (hits.length === 0 && options.includeUnknown) {
    return [
      {
        planId: 'unknown',
        resultId: 'unknown',
        entry: {
          target: options.sourceQuery,
          kind: 'reuse',
          sourcePath: options.sourceQuery,
        },
        note: 'content identical, selection source unknown',
      },
    ];
  }
  return hits;
}
