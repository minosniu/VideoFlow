import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { BlockedError, ConflictError } from '../errors.js';
import { gitStdout, isLfsPath, parseLfsPointer, pathExistsAt, runGit, showFileAt } from '../git/index.js';
import { listTree } from '../git/repo.js';
import { queryStats, readCachedRemixResults } from '../index/store.js';
import { acquireWriteLock, releaseWriteLock } from '../state/lock.js';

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
  mixPath?: string;
  entries: RemixResultEntry[];
  recordedAt: string;
}

export interface RemixTraceHit {
  planId: string;
  resultId: string;
  entry: RemixResultEntry;
  note?: string;
}

export interface MultiLevelTraceResult {
  format: 1;
  root: string;
  direction: 'backward' | 'forward' | 'both';
  levels: Array<{
    depth: number;
    planId: string;
    resultId: string;
    entry: RemixResultEntry;
  }>;
}

function computeCommittedOid(
  repoDir: string,
  sha: string,
  relPath: string,
  env?: NodeJS.ProcessEnv,
): string {
  const raw = execFileSync('git', ['-C', repoDir, 'show', `${sha}:${relPath}`], {
    maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, ...env },
  });
  const text = raw.length < 256 ? raw.toString('utf8') : '';
  const ptr = isLfsPath(relPath) ? parseLfsPointer(text) : null;
  if (ptr) return ptr.oid;
  return createHash('sha256').update(raw).digest('hex');
}

export function recordRemixResult(options: {
  repoDir: string;
  planId: string;
  resultId: string;
  derivedMixOid?: string;
  mixPath?: string;
  at?: string;
  entries: RemixResultEntry[];
  homeDir?: string;
  projectId?: string;
  saveSnapshot?: boolean;
  env?: NodeJS.ProcessEnv;
}): { recordPath: string; record: RemixResultRecord; snapshotSha?: string; deduplicated?: boolean } {
  const at = options.at ?? 'HEAD';
  const recordRel = `videoflow/remixes/${options.planId}/results/${options.resultId}.json`;
  const recordAbs = path.join(options.repoDir, recordRel);

  const lock =
    options.homeDir && options.projectId
      ? acquireWriteLock(options.homeDir, options.projectId, `remix-result:${options.resultId}`)
      : null;
  try {
    // Idempotency check by resultId
    if (fs.existsSync(recordAbs)) {
      const existing = JSON.parse(fs.readFileSync(recordAbs, 'utf8')) as RemixResultRecord;
      if (
        existing.planId === options.planId &&
        existing.resultId === options.resultId &&
        JSON.stringify(existing.entries) === JSON.stringify(options.entries) &&
        (options.derivedMixOid === undefined || existing.derivedMixOid === options.derivedMixOid)
      ) {
        let snapshotSha: string | undefined;
        if (options.saveSnapshot) {
          const committed = gitStdout(['log', '-n', '1', '--format=%H', '--', recordRel], {
            cwd: options.repoDir,
            env: options.env,
          });
          if (committed) {
            snapshotSha = committed;
          } else {
            runGit(['add', '--', recordRel], { cwd: options.repoDir, env: options.env });
            runGit(
              ['commit', '--only', '-m', `remix: record result ${options.resultId} for ${options.planId}`, '--', recordRel],
              { cwd: options.repoDir, env: options.env },
            );
            snapshotSha = gitStdout(['rev-parse', 'HEAD'], { cwd: options.repoDir, env: options.env });
          }
        }
        return {
          recordPath: recordRel,
          record: existing,
          ...(snapshotSha ? { snapshotSha } : {}),
          deduplicated: true,
        };
      }
      throw new ConflictError(
        `CONFLICT REMIX_RESULT_CONFLICT: resultId ${options.resultId} already exists with different content`,
      );
    }

    let mixPath = options.mixPath;
    if (!mixPath) {
      for (const rel of ['artifacts/edit_decisions.json', 'edit_decisions.json']) {
        if (!pathExistsAt(options.repoDir, at, rel, options.env)) continue;
        try {
          const ed = JSON.parse(showFileAt(options.repoDir, at, rel, options.env)) as {
            metadata?: { mix_path?: string; audio_master?: string };
          };
          if (typeof ed.metadata?.mix_path === 'string') {
            mixPath = ed.metadata.mix_path;
            break;
          }
        } catch {
          // ignore invalid json
        }
      }
    }

    let derivedMixOid = options.derivedMixOid;
    if (mixPath) {
      if (!pathExistsAt(options.repoDir, at, mixPath, options.env)) {
        throw new BlockedError(
          'MIX_MISSING',
          [mixPath],
          `BLOCKED MIX_MISSING: mix file ${mixPath} not found at ${at}`,
        );
      }
      const computedOid = computeCommittedOid(options.repoDir, at, mixPath, options.env);
      if (options.derivedMixOid && options.derivedMixOid !== computedOid) {
        throw new BlockedError(
          'MIX_OID_MISMATCH',
          [mixPath, options.derivedMixOid, computedOid],
          `BLOCKED MIX_OID_MISMATCH: expected ${options.derivedMixOid}, got ${computedOid}`,
        );
      }
      derivedMixOid = computedOid;
    }

    const record: RemixResultRecord = {
      format: 1,
      planId: options.planId,
      resultId: options.resultId,
      ...(derivedMixOid ? { derivedMixOid } : {}),
      ...(mixPath ? { mixPath } : {}),
      entries: options.entries,
      recordedAt: new Date().toISOString(),
    };
    fs.mkdirSync(path.dirname(recordAbs), { recursive: true });
    fs.writeFileSync(recordAbs, `${JSON.stringify(record, null, 2)}\n`, 'utf8');

    let snapshotSha: string | undefined;
    if (options.saveSnapshot) {
      runGit(['add', '--', recordRel], { cwd: options.repoDir, env: options.env });
      runGit(
        ['commit', '--only', '-m', `remix: record result ${options.resultId} for ${options.planId}`, '--', recordRel],
        { cwd: options.repoDir, env: options.env },
      );
      snapshotSha = gitStdout(['rev-parse', 'HEAD'], { cwd: options.repoDir, env: options.env });
    }
    return {
      recordPath: recordRel,
      record,
      ...(snapshotSha ? { snapshotSha } : {}),
      deduplicated: false,
    };
  } finally {
    if (lock && options.homeDir && options.projectId) {
      releaseWriteLock(options.homeDir, options.projectId, lock.token);
    }
  }
}

function loadResultRecords(options: {
  repoDir: string;
  sha: string;
  homeDir?: string;
  projectId?: string;
  env?: NodeJS.ProcessEnv;
}): RemixResultRecord[] {
  if (options.homeDir && options.projectId) {
    const cached = readCachedRemixResults({
      homeDir: options.homeDir,
      repoDir: options.repoDir,
      projectId: options.projectId,
      snapshotSha: options.sha,
      env: options.env,
    });
    if (cached !== null) {
      return cached as unknown as RemixResultRecord[];
    }
  }
  queryStats.liveLoads += 1;
  const files = listTree(options.repoDir, options.sha, options.env).filter(
    (p) => p.startsWith('videoflow/remixes/') && p.includes('/results/') && p.endsWith('.json'),
  );
  return files.map((file) => JSON.parse(showFileAt(options.repoDir, options.sha, file, options.env)) as RemixResultRecord);
}

/**
 * Trace remix provenance from committed Git history (default `HEAD`).
 * Reads from the derived index when homeDir/projectId are provided and fresh.
 */
export function traceRemixSource(options: {
  repoDir: string;
  sourceQuery: string;
  at?: string;
  homeDir?: string;
  projectId?: string;
  includeUnknown?: boolean;
  env?: NodeJS.ProcessEnv;
}): RemixTraceHit[] {
  const sha = options.at ?? 'HEAD';
  const records = loadResultRecords({
    repoDir: options.repoDir,
    sha,
    homeDir: options.homeDir,
    projectId: options.projectId,
    env: options.env,
  });
  const hits: RemixTraceHit[] = [];
  for (const rec of records) {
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

/**
 * C17: Multi-level forward/backward provenance trace with cycle guard (default depth 8).
 */
export function traceRemixMultiLevel(options: {
  repoDir: string;
  sourceQuery: string;
  direction?: 'backward' | 'forward' | 'both';
  depth?: number;
  at?: string;
  homeDir?: string;
  projectId?: string;
  env?: NodeJS.ProcessEnv;
}): MultiLevelTraceResult {
  const direction = options.direction ?? 'both';
  const maxDepth = options.depth ?? 8;
  const sha = options.at ?? 'HEAD';
  const records = loadResultRecords({
    repoDir: options.repoDir,
    sha,
    homeDir: options.homeDir,
    projectId: options.projectId,
    env: options.env,
  });

  const visited = new Set<string>();
  const levels: MultiLevelTraceResult['levels'] = [];

  const queue: Array<{ query: string; depth: number }> = [{ query: options.sourceQuery, depth: 1 }];
  while (queue.length > 0) {
    const { query, depth } = queue.shift()!;
    if (depth > maxDepth || visited.has(`${depth}:${query}`)) continue;
    visited.add(`${depth}:${query}`);

    for (const rec of records) {
      for (const entry of rec.entries) {
        const edgeKey = `${rec.planId}:${rec.resultId}:${entry.target}:${entry.sourcePath ?? ''}`;
        if (visited.has(edgeKey)) continue;

        const matchForward =
          (direction === 'forward' || direction === 'both') &&
          (entry.sourceSha === query ||
            entry.sourceReleaseId === query ||
            entry.sourcePath === query);
        const matchBackward =
          (direction === 'backward' || direction === 'both') &&
          (entry.target === query || entry.derivedOid === query);

        if (matchForward || matchBackward) {
          visited.add(edgeKey);
          levels.push({ depth, planId: rec.planId, resultId: rec.resultId, entry });
          if (matchForward && entry.target && depth < maxDepth) {
            queue.push({ query: entry.target, depth: depth + 1 });
          }
          if (matchBackward && entry.sourcePath && depth < maxDepth) {
            queue.push({ query: entry.sourcePath, depth: depth + 1 });
          }
          if (matchBackward && entry.sourceReleaseId && depth < maxDepth) {
            queue.push({ query: entry.sourceReleaseId, depth: depth + 1 });
          }
        }
      }
    }
  }

  return {
    format: 1,
    root: options.sourceQuery,
    direction,
    levels,
  };
}
