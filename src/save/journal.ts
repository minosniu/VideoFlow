import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { gitStdout, runGit } from '../git/exec.js';
import { headRef, headSha } from '../git/snapshots.js';
import type { SavePlanResult } from '../save-plan.js';
import { readRefNullable } from './git-state.js';
import type {
  PendingSyncStep,
  SaveJournal,
  SaveJournalV2,
  SaveRequestStatus,
  SyncStatus,
} from './types.js';

export function journalPath(repoDir: string, requestId: string, env?: NodeJS.ProcessEnv): string {
  const gitDir = gitStdout(['rev-parse', '--absolute-git-dir'], { cwd: repoDir, env });
  return path.join(fs.realpathSync(gitDir), 'videoflow', 'save-requests', `${requestId}.json`);
}

export function readJournal(repoDir: string, requestId: string, env?: NodeJS.ProcessEnv): SaveJournal | null {
  const filePath = journalPath(repoDir, requestId, env);
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8')) as SaveJournal;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return null;
    }
    throw err;
  }
}

export function writeJournal(repoDir: string, entry: SaveJournal, env?: NodeJS.ProcessEnv): void {
  const filePath = journalPath(repoDir, entry.requestId, env);
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = path.join(dir, `.${entry.requestId}.${randomBytes(6).toString('hex')}.tmp`);
  const fd = fs.openSync(tmpPath, 'w', 0o600);
  try {
    fs.writeFileSync(fd, JSON.stringify(entry, null, 2), 'utf8');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmpPath, filePath);
}

export function computeRequestKey(repoDir: string, requestId: string, env?: NodeJS.ProcessEnv): string {
  const topLevel = gitStdout(['rev-parse', '--show-toplevel'], { cwd: repoDir, env });
  const gitDir = gitStdout(['rev-parse', '--absolute-git-dir'], { cwd: repoDir, env });
  const realTop = fs.realpathSync(topLevel);
  const realGit = fs.realpathSync(gitDir);
  return createHash('sha256').update(`${realTop}\0${realGit}\0${requestId}`, 'utf8').digest('hex');
}

export function markerRefForKey(requestKey: string): string {
  return `refs/videoflow/save-requests/${requestKey}`;
}

export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((v) => canonicalJson(v)).join(',')}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).filter((k) => obj[k] !== undefined).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(',')}}`;
}

export function normalizePlan(plan: SavePlanResult): Record<string, unknown> {
  const items = [...(plan.items ?? [])].sort((a, b) => {
    const ka = `${a.sourceSha}\0${a.sourcePath}\0${a.oid}\0${a.target}`;
    const kb = `${b.sourceSha}\0${b.sourcePath}\0${b.oid}\0${b.target}`;
    return ka < kb ? -1 : ka > kb ? 1 : 0;
  });
  const drops = [...(plan.drops ?? [])].sort((a, b) => {
    const ka = `${a.path}\0${a.expectedOid}`;
    const kb = `${b.path}\0${b.expectedOid}`;
    return ka < kb ? -1 : ka > kb ? 1 : 0;
  });
  return {
    ...plan,
    items,
    drops,
  };
}

export function computeRequestFingerprint(plan: SavePlanResult, message: string): string {
  return createHash('sha256')
    .update(canonicalJson({ plan: normalizePlan(plan), message }), 'utf8')
    .digest('hex');
}


export function isV2Journal(j: SaveJournal): j is SaveJournalV2 {
  return j.version === 2;
}

export interface AssessedRequest {
  status: 'committed' | 'not_committed' | 'unknown';
  journal: SaveJournal | null;
  requestKey: string;
  markerRef: string;
  promoteMarker?: boolean;
  syncStatus?: SyncStatus;
  pendingSteps?: PendingSyncStep[];
  hint?: string;
}

export function assessRequest(
  repoDir: string,
  requestId: string,
  env?: NodeJS.ProcessEnv,
): AssessedRequest {
  const requestKey = computeRequestKey(repoDir, requestId, env);
  const markerRef = markerRefForKey(requestKey);
  const j = readJournal(repoDir, requestId, env);

  if (!j) {
    const marker = readRefNullable(repoDir, markerRef, env);
    if (!marker.ok) {
      return { status: 'unknown', journal: null, requestKey, markerRef, hint: `Run: git show-ref ${markerRef}` };
    }
    if (marker.sha !== null) {
      return { status: 'unknown', journal: null, requestKey, markerRef, hint: `Marker exists without journal: ${markerRef}` };
    }
    return { status: 'not_committed', journal: null, requestKey, markerRef };
  }

  if (!isV2Journal(j)) {
    // Legacy journal: never use ancestry, never auto-recover.
    if (j.state === 'committed') {
      return {
        status: 'committed',
        journal: j,
        requestKey,
        markerRef,
        syncStatus: 'needs_review',
      };
    }
    return {
      status: 'unknown',
      journal: j,
      requestKey,
      markerRef,
      hint: `Legacy pending journal; run: git log -n 5 ${j.ref}`,
    };
  }

  if (j.requestKey !== requestKey) {
    return {
      status: 'unknown',
      journal: j,
      requestKey,
      markerRef,
      hint: 'Journal requestKey mismatch (repository or worktree may have moved).',
    };
  }

  if (j.state === 'completed') {
    return {
      status: 'committed',
      journal: j,
      requestKey,
      markerRef,
      syncStatus: 'completed',
    };
  }

  if (j.state === 'committed') {
    const pendingSteps = j.steps
      .filter((s) => s.status !== 'done')
      .map((s) => ({
        ...(s.path ? { path: s.path } : {}),
        ...(s.key ? { key: s.key } : {}),
        reason: s.reason ?? j.syncReason ?? 'PENDING',
      }));
    return {
      status: 'committed',
      journal: j,
      requestKey,
      markerRef,
      syncStatus: 'needs_review',
      ...(pendingSteps.length > 0 ? { pendingSteps } : {}),
    };
  }

  // v2 pending: check marker and target ref
  const marker = readRefNullable(repoDir, j.markerRef, env);
  if (!marker.ok) {
    return { status: 'unknown', journal: j, requestKey, markerRef, hint: `Run: git log -n 5 ${j.ref}` };
  }
  if (marker.sha === j.candidateSha) {
    return {
      status: 'committed',
      journal: j,
      requestKey,
      markerRef,
      promoteMarker: true,
      syncStatus: 'needs_review',
    };
  }
  if (marker.sha !== null) {
    return {
      status: 'unknown',
      journal: j,
      requestKey,
      markerRef,
      hint: `Marker ${j.markerRef} points to unexpected commit ${marker.sha}.`,
    };
  }
  const refRes = readRefNullable(repoDir, j.ref, env);
  if (!refRes.ok || refRes.sha === j.candidateSha) {
    return {
      status: 'unknown',
      journal: j,
      requestKey,
      markerRef,
      hint: `Run: git log -n 5 ${j.ref}`,
    };
  }
  return { status: 'not_committed', journal: j, requestKey, markerRef };
}

export function getSaveRequestStatus(
  repoDir: string,
  requestId: string,
  env?: NodeJS.ProcessEnv,
): SaveRequestStatus {
  const assessed = assessRequest(repoDir, requestId, env);
  const j = assessed.journal;
  if (assessed.status === 'not_committed') {
    return { status: 'not_committed', ...(j ? { ref: j.ref } : {}) };
  }
  if (assessed.status === 'unknown') {
    return {
      status: 'unknown',
      ...(j ? { ref: j.ref } : {}),
      ...(assessed.hint ? { hint: assessed.hint } : {}),
    };
  }
  return {
    status: 'committed',
    ...(j ? { sha: j.candidateSha, ref: j.ref } : {}),
    ...(j?.createdBranch ? { createdBranch: j.createdBranch } : {}),
    ...(assessed.syncStatus ? { syncStatus: assessed.syncStatus } : {}),
    ...(assessed.pendingSteps ? { pendingSteps: assessed.pendingSteps } : {}),
  };
}

