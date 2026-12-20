import fs from 'node:fs';
import path from 'node:path';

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
  entries: RemixResultEntry[];
  recordedAt: string;
}

export function recordRemixResult(options: {
  repoDir: string;
  planId: string;
  resultId: string;
  entries: RemixResultEntry[];
}): { recordPath: string; record: RemixResultRecord } {
  const recordRel = `videoflow/remixes/${options.planId}/results/${options.resultId}.json`;
  const recordAbs = path.join(options.repoDir, recordRel);
  const record: RemixResultRecord = {
    format: 1,
    planId: options.planId,
    resultId: options.resultId,
    entries: options.entries,
    recordedAt: new Date().toISOString(),
  };
  fs.mkdirSync(path.dirname(recordAbs), { recursive: true });
  fs.writeFileSync(recordAbs, `${JSON.stringify(record, null, 2)}\n`, 'utf8');
  return { recordPath: recordRel, record };
}

export function traceRemixSource(options: {
  repoDir: string;
  sourceQuery: string;
}): Array<{ planId: string; resultId: string; entry: RemixResultEntry }> {
  const remixesDir = path.join(options.repoDir, 'videoflow', 'remixes');
  if (!fs.existsSync(remixesDir)) return [];
  const hits: Array<{ planId: string; resultId: string; entry: RemixResultEntry }> = [];
  for (const planId of fs.readdirSync(remixesDir)) {
    const resultsDir = path.join(remixesDir, planId, 'results');
    if (!fs.existsSync(resultsDir) || !fs.statSync(resultsDir).isDirectory()) continue;
    for (const file of fs.readdirSync(resultsDir).filter((f) => f.endsWith('.json'))) {
      const rec = JSON.parse(
        fs.readFileSync(path.join(resultsDir, file), 'utf8'),
      ) as RemixResultRecord;
      for (const entry of rec.entries) {
        if (
          entry.sourceSha === options.sourceQuery ||
          entry.sourceReleaseId === options.sourceQuery ||
          entry.sourcePath === options.sourceQuery ||
          entry.target === options.sourceQuery
        ) {
          hits.push({ planId: rec.planId, resultId: rec.resultId, entry });
        }
      }
    }
  }
  return hits;
}
