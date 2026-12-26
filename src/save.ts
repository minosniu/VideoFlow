import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  appliedRecordKey,
  ensureAppliedRecordInstances,
  removeAppliedRecordInstances,
} from './apply-records.js';
import { applyCartLocked, CartRollbackError } from './cart.js';
import { BlockedError, EXIT_CODE, SaveFailedError, VideoFlowError } from './errors.js';
import { proposeDraftBranch, ZERO_OID } from './git/draft-branch.js';
import { gitStdout, runGit } from './git/exec.js';
import { checkObject, hashFile, isSecretPath, lfsAttr, lfsObjectPath, parseLfsPointer } from './git/lfs.js';
import { withWriteLock } from './git/lock.js';
import { assetKindFromPath, headRef, headSha } from './git/snapshots.js';
import { assertPosixRelativePath } from './paths.js';
import { checkReceiptsAndBudget, type SaveCheckOptions } from './save-checks.js';
import { buildSavePlan, type SavePlanResult } from './save-plan.js';

export interface SaveOptions extends SaveCheckOptions {
  message: string;
  paths: string[];
  env?: NodeJS.ProcessEnv;
  expectHead?: string;
  expectRef?: string;
}

export type SyncStatus = 'completed' | 'needs_review';

export interface PendingSyncStep {
  path?: string;
  key?: string;
  reason: string;
}

export interface SaveResult {
  status: 'saved' | 'no_change';
  sha?: string;
  parent?: string;
  ref?: string;
  createdBranch?: string;
  detachedFrom?: string;
  targets?: string[];
  replayed?: boolean;
  syncStatus?: SyncStatus;
  pendingSteps?: PendingSyncStep[];
  warning?: 'INDEX_SYNC_FAILED' | 'WORKTREE_SYNC_FAILED' | 'HEAD_ATTACH_FAILED' | 'SOURCE_PIN_FAILED';
  hint?: string;
}

export interface SaveCartPlanOptions extends SaveCheckOptions {
  requestId: string;
  message: string;
  plan: SavePlanResult;
  planHash: string;
  env?: NodeJS.ProcessEnv;
  now?: Date;
  beforePublish?: (target: string, tmpPath: string) => void | Promise<void>;
  beforeUpdateRef?: () => void | Promise<void>;
  beforeAttachHead?: () => void | Promise<void>;
  afterUpdateRef?: () => void | Promise<void>;
  beforeAppliedRecordCleanup?: () => void | Promise<void>;
  beforeSyncStep?: (step: SyncStep) => void | Promise<void>;
  afterSyncStepStarted?: (step: SyncStep) => void | Promise<void>;
  afterSyncStepWritten?: (step: SyncStep) => void | Promise<void>;
  onSyncWrite?: (step: SyncStep) => void;
}

export type Snap =
  | { t: 'absent' }
  | { t: 'file'; oid: string; size: number }
  | { t: 'index'; mode: string; blob: string }
  | { t: 'record'; instanceId: string };

export interface SyncStep {
  id: string;
  kind: 'file' | 'manifest' | 'index' | 'applied_record';
  path?: string;
  key?: string;
  pre: Snap;
  post: Snap;
  status?: 'started' | 'done';
  reason?: string;
}

interface SaveJournalDrop {
  path: string;
  expectedOid: string;
}

interface SaveJournalLegacy {
  version?: undefined;
  requestId: string;
  ref: string;
  oldSha: string;
  candidateSha: string;
  planHash: string;
  targets: string[];
  state: 'pending' | 'committed';
  createdBranch?: string;
  drops?: SaveJournalDrop[];
  changedPaths?: string[];
  manifestUpdated?: boolean;
}

interface SaveJournalV2 {
  version: 2;
  requestId: string;
  requestKey: string;
  fingerprint: string;
  planHash: string;
  ref: string;
  oldSha: string;
  candidateSha: string;
  createdBranch?: string;
  markerRef: string;
  state: 'pending' | 'committed' | 'completed';
  committedAt?: string;
  steps: SyncStep[];
  syncReason?: string;
  receipt?: SaveResult;
}

type SaveJournal = SaveJournalV2 | SaveJournalLegacy;

export interface SaveRequestStatus {
  status: 'committed' | 'not_committed' | 'unknown';
  sha?: string;
  ref?: string;
  createdBranch?: string;
  syncStatus?: SyncStatus;
  pendingSteps?: PendingSyncStep[];
  hint?: string;
}

export class PlanChangedError extends VideoFlowError {
  readonly freshPlan: SavePlanResult;

  constructor(message: string, freshPlan: SavePlanResult) {
    super(message, EXIT_CODE.CONFLICT, 'PLAN_CHANGED');
    this.freshPlan = freshPlan;
  }
}

export function getHeadShaNullable(repoDir: string, env?: NodeJS.ProcessEnv): string | null {
  const res = runGit(['rev-parse', '--verify', 'HEAD'], { cwd: repoDir, env, allowFail: true });
  return res.status === 0 ? res.stdout.trim() : null;
}

function getHeadRefOrHead(repoDir: string, env?: NodeJS.ProcessEnv): string {
  return headRef(repoDir, env) ?? 'HEAD';
}

function splitLines(raw: string): string[] {
  return raw
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function journalPath(repoDir: string, requestId: string, env?: NodeJS.ProcessEnv): string {
  const gitDir = gitStdout(['rev-parse', '--absolute-git-dir'], { cwd: repoDir, env });
  return path.join(fs.realpathSync(gitDir), 'videoflow', 'save-requests', `${requestId}.json`);
}

function readJournal(repoDir: string, requestId: string, env?: NodeJS.ProcessEnv): SaveJournal | null {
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

function writeJournal(repoDir: string, entry: SaveJournal, env?: NodeJS.ProcessEnv): void {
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

function computeRequestKey(repoDir: string, requestId: string, env?: NodeJS.ProcessEnv): string {
  const topLevel = gitStdout(['rev-parse', '--show-toplevel'], { cwd: repoDir, env });
  const gitDir = gitStdout(['rev-parse', '--absolute-git-dir'], { cwd: repoDir, env });
  const realTop = fs.realpathSync(topLevel);
  const realGit = fs.realpathSync(gitDir);
  return createHash('sha256').update(`${realTop}\0${realGit}\0${requestId}`, 'utf8').digest('hex');
}

function markerRefForKey(requestKey: string): string {
  return `refs/videoflow/save-requests/${requestKey}`;
}

function canonicalJson(value: unknown): string {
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

function normalizePlan(plan: SavePlanResult): Record<string, unknown> {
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

function computeRequestFingerprint(plan: SavePlanResult, message: string): string {
  return createHash('sha256')
    .update(canonicalJson({ plan: normalizePlan(plan), message }), 'utf8')
    .digest('hex');
}

function readRefNullable(repoDir: string, ref: string, env?: NodeJS.ProcessEnv): { ok: true; sha: string | null } | { ok: false } {
  const res = runGit(['rev-parse', '--verify', ref], { cwd: repoDir, env, allowFail: true });
  if (res.status === 0) {
    return { ok: true, sha: res.stdout.trim() };
  }
  const stderr = res.stderr.toLowerCase();
  if (stderr.includes('needed a single revision') || stderr.includes('unknown revision')) {
    return { ok: true, sha: null };
  }
  return { ok: false };
}

function isV2Journal(j: SaveJournal): j is SaveJournalV2 {
  return j.version === 2;
}

interface AssessedRequest {
  status: 'committed' | 'not_committed' | 'unknown';
  journal: SaveJournal | null;
  requestKey: string;
  markerRef: string;
  promoteMarker?: boolean;
  syncStatus?: SyncStatus;
  pendingSteps?: PendingSyncStep[];
  hint?: string;
}

function assessRequest(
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

async function verifyLfsFilesInTree(
  repoDir: string,
  newTree: string,
  relPaths: string[],
  env?: NodeJS.ProcessEnv,
  opts: { skipWorktreeHash?: ReadonlySet<string> } = {},
): Promise<string[]> {
  const attrs = lfsAttr(repoDir, relPaths, newTree, env);
  const badLfs: string[] = [];
  for (const relPath of relPaths) {
    if (!attrs.get(relPath)) continue;
    const blobRes = runGit(['cat-file', '-p', `${newTree}:${relPath}`], {
      cwd: repoDir,
      env,
      allowFail: true,
    });
    if (blobRes.status !== 0) continue;
    const pointer = parseLfsPointer(blobRes.stdout);
    if (!pointer) {
      badLfs.push(`${relPath}:invalid-pointer`);
      continue;
    }
    const skipHash = opts.skipWorktreeHash?.has(relPath) ?? false;
    if (!skipHash) {
      const absPath = path.join(repoDir, relPath);
      if (!fs.existsSync(absPath) || !fs.statSync(absPath).isFile()) {
        continue;
      }
      const wtHash = await hashFile(absPath);
      if (pointer.oid !== wtHash.oid || pointer.size !== wtHash.size) {
        badLfs.push(`${relPath}:pointer-mismatch`);
        continue;
      }
    }
    const objStatus = await checkObject(repoDir, pointer.oid, pointer.size, env);
    if (objStatus !== 'ok') {
      badLfs.push(`${relPath}:object-${objStatus}`);
    }
  }
  return badLfs;
}

export async function saveSnapshot(repoDir: string, opts: SaveOptions): Promise<SaveResult> {
  if (!opts.message.trim()) {
    throw new VideoFlowError('Commit message is required.', EXIT_CODE.VALIDATION, 'VALIDATION');
  }
  if (opts.paths.length === 0) {
    throw new VideoFlowError('At least one path is required.', EXIT_CODE.VALIDATION, 'VALIDATION');
  }

  const normalizedPaths = [...new Set(opts.paths.map((p) => assertPosixRelativePath(p)))];
  const secrets = normalizedPaths.filter((p) => isSecretPath(p));
  if (secrets.length > 0) {
    throw new BlockedError('SECRET_PATH', secrets);
  }

  return withWriteLock(repoDir, async () => {
    if (opts.expectHead !== undefined) {
      const actualHead = getHeadShaNullable(repoDir, opts.env);
      if (actualHead !== opts.expectHead) {
        throw new VideoFlowError(
          `BASE_CHANGED: expected HEAD ${opts.expectHead}, got ${actualHead ?? 'unborn'}`,
          EXIT_CODE.CONFLICT,
          'BASE_CHANGED',
        );
      }
    }
    if (opts.expectRef !== undefined) {
      const actualRef = headRef(repoDir, opts.env);
      const expectedRef = opts.expectRef === 'HEAD' ? null : opts.expectRef;
      if (actualRef !== expectedRef) {
        throw new VideoFlowError(
          `BASE_CHANGED: expected ref ${opts.expectRef}, got ${actualRef ?? 'HEAD'}`,
          EXIT_CODE.CONFLICT,
          'BASE_CHANGED',
        );
      }
    }

    checkReceiptsAndBudget(repoDir, opts);

    const stagedRes = runGit(['diff', '--cached', '--name-only', '--', ...normalizedPaths], {
      cwd: repoDir,
      env: opts.env,
    });
    const unstagedRes = runGit(['diff', '--name-only', '--', ...normalizedPaths], {
      cwd: repoDir,
      env: opts.env,
    });
    const stagedSet = new Set(splitLines(stagedRes.stdout));
    const conflicts = splitLines(unstagedRes.stdout).filter((p) => stagedSet.has(p));
    if (conflicts.length > 0) {
      throw new BlockedError('STAGED_CONFLICT', conflicts);
    }

    const currentHead = getHeadShaNullable(repoDir, opts.env);
    const headTree = currentHead
      ? gitStdout(['rev-parse', `${currentHead}^{tree}`], { cwd: repoDir, env: opts.env })
      : null;

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-save-idx-'));
    const tmpIndex = path.join(tmpDir, 'index');
    const idxEnv: NodeJS.ProcessEnv = {
      ...process.env,
      ...opts.env,
      GIT_INDEX_FILE: tmpIndex,
    };

    try {
      if (currentHead) {
        runGit(['read-tree', currentHead], { cwd: repoDir, env: idxEnv });
      }
      runGit(['add', '-A', '--', ...normalizedPaths], { cwd: repoDir, env: idxEnv });
      const newTree = gitStdout(['write-tree'], { cwd: repoDir, env: idxEnv });

      if (headTree !== null && newTree === headTree) {
        return { status: 'no_change' };
      }

      const changedRaw = headTree
        ? runGit(['diff-tree', '--no-commit-id', '--name-only', '-r', '-z', headTree, newTree], {
            cwd: repoDir,
            env: opts.env,
          }).stdout
        : runGit(['ls-tree', '-r', '--name-only', '-z', newTree], {
            cwd: repoDir,
            env: opts.env,
          }).stdout;
      const changedFiles = changedRaw.split('\0').filter(Boolean);
      const badLfs = await verifyLfsFilesInTree(repoDir, newTree, changedFiles, opts.env);
      if (badLfs.length > 0) {
        throw new BlockedError('LFS_INTEGRITY_FAILED', badLfs);
      }

      const commitArgs = ['commit-tree', newTree];
      if (currentHead) {
        commitArgs.push('-p', currentHead);
      }
      commitArgs.push('-m', opts.message);
      const newSha = gitStdout(commitArgs, { cwd: repoDir, env: opts.env });

      const curRef = headRef(repoDir, opts.env);
      let createdBranch: string | undefined;
      let warning: SaveResult['warning'];
      let hint: string | undefined;
      if (currentHead && curRef === null) {
        createdBranch = proposeDraftBranch(repoDir, currentHead, { env: opts.env });
        const targetRef = `refs/heads/${createdBranch}`;
        const createRes = runGit(
          ['update-ref', '-m', 'videoflow: save on new branch', targetRef, newSha, ZERO_OID],
          { cwd: repoDir, env: opts.env, allowFail: true },
        );
        if (createRes.status !== 0) {
          throw new SaveFailedError(
            `BRANCH_EXISTS: ${createdBranch} already exists`,
            { phase: 'commit', rolledBack: [], leftBehind: [], targets: normalizedPaths, code: 'BRANCH_EXISTS', orphanObjects: true },
          );
        }
        const stillDetached = headRef(repoDir, opts.env) === null;
        const headNow = getHeadShaNullable(repoDir, opts.env);
        if (!stillDetached || headNow !== currentHead) {
          warning = 'HEAD_ATTACH_FAILED';
          hint = `Run: git switch ${createdBranch}`;
        } else {
          const symRes = runGit(
            ['symbolic-ref', '-m', `videoflow: attach HEAD to ${createdBranch}`, 'HEAD', targetRef],
            { cwd: repoDir, env: opts.env, allowFail: true },
          );
          if (symRes.status !== 0) {
            warning = 'HEAD_ATTACH_FAILED';
            hint = `Run: git switch ${createdBranch}`;
          }
        }
      } else {
        const ref = curRef ?? 'HEAD';
        const updateArgs = currentHead
          ? ['update-ref', ref, newSha, currentHead]
          : ['update-ref', ref, newSha];
        runGit(updateArgs, { cwd: repoDir, env: opts.env });
      }

      const resetRes = runGit(['reset', '-q', 'HEAD', '--', ...normalizedPaths], {
        cwd: repoDir,
        env: opts.env,
        allowFail: true,
      });
      if (resetRes.status !== 0 && !warning) {
        warning = 'INDEX_SYNC_FAILED';
        hint = `Run: git reset -q HEAD -- ${normalizedPaths.join(' ')}`;
      }
      return {
        status: 'saved',
        sha: newSha,
        ...(createdBranch ? { createdBranch, detachedFrom: currentHead! } : {}),
        ...(warning ? { warning, hint } : {}),
      };
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }, opts.env);
}

const SOURCES_MANIFEST_PATH = '.videoflow/sources.json';
const MAX_SOURCES_MANIFEST_BYTES = 256 * 1024;

export interface SourcesManifestItem {
  sourceSha: string;
  sourcePath: string;
  oid: string;
  target: string;
  kind: 'image' | 'video' | 'audio' | 'other';
  size: number;
}

export interface SourcesManifest {
  version: 1;
  items: SourcesManifestItem[];
}

export function buildSourcesManifest(
  planItems: ReadonlyArray<{
    sourceSha: string;
    sourcePath: string;
    oid: string;
    target: string;
    size: number;
  }>,
  changedTargets: ReadonlyArray<string>,
): { manifest: SourcesManifest; json: string } {
  const changedSet = new Set(changedTargets);
  const byTarget = new Map<string, SourcesManifestItem>();
  for (const item of planItems) {
    if (!changedSet.has(item.target)) continue;
    if (byTarget.has(item.target)) continue;
    byTarget.set(item.target, {
      sourceSha: item.sourceSha,
      sourcePath: item.sourcePath,
      oid: item.oid,
      target: item.target,
      kind: assetKindFromPath(item.target),
      size: item.size,
    });
  }
  const items = [...byTarget.values()].sort((a, b) =>
    a.target < b.target ? -1 : a.target > b.target ? 1 : 0,
  );
  const manifest: SourcesManifest = { version: 1, items };
  const json = JSON.stringify(manifest, null, 2) + '\n';
  if (Buffer.byteLength(json, 'utf8') > MAX_SOURCES_MANIFEST_BYTES) {
    throw new VideoFlowError(
      `SOURCES_MALFORMED: manifest exceeds ${MAX_SOURCES_MANIFEST_BYTES} bytes`,
      EXIT_CODE.VALIDATION,
      'SOURCES_MALFORMED',
    );
  }
  return { manifest, json };
}

function checkSourcesPathConflict(
  repoDir: string,
  headCommit: string,
  env?: NodeJS.ProcessEnv,
): void {
  const headBlobRes = runGit(['rev-parse', '--verify', `${headCommit}:${SOURCES_MANIFEST_PATH}`], {
    cwd: repoDir,
    env,
    allowFail: true,
  });
  const headBlob = headBlobRes.status === 0 ? headBlobRes.stdout.trim() : '';

  const indexBlobRes = runGit(['rev-parse', '--verify', `:${SOURCES_MANIFEST_PATH}`], {
    cwd: repoDir,
    env,
    allowFail: true,
  });
  if (indexBlobRes.status === 0 && indexBlobRes.stdout.trim() !== headBlob) {
    throw new VideoFlowError(
      `SOURCES_PATH_CONFLICT: staged ${SOURCES_MANIFEST_PATH} differs from HEAD`,
      EXIT_CODE.CONFLICT,
      'SOURCES_PATH_CONFLICT',
    );
  }

  const wtPath = path.join(repoDir, SOURCES_MANIFEST_PATH);
  if (fs.existsSync(wtPath)) {
    const wtBlob = gitStdout(['hash-object', '--no-filters', '--', SOURCES_MANIFEST_PATH], {
      cwd: repoDir,
      env,
    });
    if (wtBlob !== headBlob) {
      throw new VideoFlowError(
        `SOURCES_PATH_CONFLICT: worktree ${SOURCES_MANIFEST_PATH} differs from HEAD`,
        EXIT_CODE.CONFLICT,
        'SOURCES_PATH_CONFLICT',
      );
    }
  }
}

function pinUntaggedSourceShas(
  repoDir: string,
  sourceShas: Iterable<string>,
  env?: NodeJS.ProcessEnv,
): string[] {
  const distinct = [...new Set(sourceShas)];
  const failed: string[] = [];
  if (distinct.length === 0) return failed;

  for (const sha of distinct) {
    try {
      const refName = `refs/videoflow/sources/${sha}`;
      const existing = runGit(['rev-parse', '--verify', refName], {
        cwd: repoDir,
        env,
        allowFail: true,
      });
      if (existing.status === 0) continue;

      const containingRes = runGit(
        ['for-each-ref', '--contains', sha, '--format=%(refname)', 'refs/tags', 'refs/heads'],
        { cwd: repoDir, env, allowFail: true },
      );
      if (containingRes.status !== 0) {
        failed.push(sha);
        continue;
      }
      if (containingRes.stdout.trim().length > 0) continue;

      const upd = runGit(['update-ref', refName, sha], { cwd: repoDir, env, allowFail: true });
      if (upd.status !== 0) {
        failed.push(sha);
      }
    } catch {
      failed.push(sha);
    }
  }
  return failed;
}

function formatLfsPointer(oid: string, size: number): string {
  return `version https://git-lfs.github.com/spec/v1\noid sha256:${oid}\nsize ${size}\n`;
}

function isParentInsideRepo(repoReal: string, absPath: string): boolean {
  const parent = path.dirname(absPath);
  let parentReal: string;
  try {
    parentReal = fs.realpathSync(parent);
  } catch {
    return false;
  }
  if (parentReal === repoReal) return true;
  const rel = path.relative(repoReal, parentReal);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

async function copyStreamVerifiedToTmp(srcPath: string, dstPath: string): Promise<{ oid: string; size: number }> {
  const { createHash } = await import('node:crypto');
  const hash = createHash('sha256');
  let size = 0;
  const fd = fs.openSync(dstPath, 'wx', 0o644);
  try {
    const stream = fs.createReadStream(srcPath);
    for await (const chunk of stream) {
      const buf = chunk as Buffer;
      hash.update(buf);
      size += buf.length;
      let offset = 0;
      while (offset < buf.length) {
        offset += fs.writeSync(fd, buf, offset, buf.length - offset);
      }
    }
    fs.fsyncSync(fd);
    return { oid: hash.digest('hex'), size };
  } finally {
    fs.closeSync(fd);
  }
}

async function syncWorktree(
  repoDir: string,
  params: {
    replaceItems: Array<{ target: string; oldOid: string; newOid: string; newSize: number }>;
    pureDrops: SaveJournalDrop[];
    manifestJson?: string;
    env?: NodeJS.ProcessEnv;
  },
): Promise<{ warning?: SaveResult['warning']; hint?: string }> {
  const repoReal = fs.realpathSync(repoDir);
  let warning: SaveResult['warning'];
  const failedPaths: string[] = [];

  const setSyncWarning = (rel: string): void => {
    warning = 'WORKTREE_SYNC_FAILED';
    if (!failedPaths.includes(rel)) failedPaths.push(rel);
  };

  for (const r of params.replaceItems) {
    const absPath = path.join(repoDir, r.target);
    let tmpAbs: string | null = null;
    try {
      if (!isParentInsideRepo(repoReal, absPath)) {
        setSyncWarning(r.target);
        continue;
      }
      let st: fs.Stats | null = null;
      try {
        st = fs.lstatSync(absPath);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      }
      if (st !== null) {
        if (st.isSymbolicLink() || !st.isFile()) {
          setSyncWarning(r.target);
          continue;
        }
        const h = await hashFile(absPath);
        if (h.oid === r.newOid && h.size === r.newSize) {
          // Already synced (idempotent no-op)
          continue;
        }
        if (h.oid !== r.oldOid) {
          // Might be an old LFS pointer
          let isOldPtr = false;
          if (st.size < 1024) {
            const ptr = parseLfsPointer(fs.readFileSync(absPath, 'utf8'));
            if (ptr && ptr.oid === r.oldOid) isOldPtr = true;
          }
          if (!isOldPtr) {
            setSyncWarning(r.target);
            continue;
          }
        }
      }
      const objPath = lfsObjectPath(repoDir, r.newOid, params.env);
      tmpAbs = path.join(path.dirname(absPath), `.${path.basename(absPath)}.vf-${randomBytes(6).toString('hex')}.tmp`);
      const copied = await copyStreamVerifiedToTmp(objPath, tmpAbs);
      if (copied.oid !== r.newOid || copied.size !== r.newSize) {
        fs.rmSync(tmpAbs, { force: true });
        setSyncWarning(r.target);
        continue;
      }
      if (!isParentInsideRepo(repoReal, absPath)) {
        fs.rmSync(tmpAbs, { force: true });
        setSyncWarning(r.target);
        continue;
      }
      fs.renameSync(tmpAbs, absPath);
      tmpAbs = null;
    } catch {
      if (tmpAbs) fs.rmSync(tmpAbs, { force: true });
      setSyncWarning(r.target);
    }
  }

  for (const d of params.pureDrops) {
    const absPath = path.join(repoDir, d.path);
    try {
      if (!isParentInsideRepo(repoReal, absPath)) {
        setSyncWarning(d.path);
        continue;
      }
      let st: fs.Stats | null = null;
      try {
        st = fs.lstatSync(absPath);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      }
      if (st === null) {
        // Already removed (idempotent no-op)
        continue;
      }
      if (st.isSymbolicLink() || !st.isFile()) {
        setSyncWarning(d.path);
        continue;
      }
      let matchesOld = false;
      if (st.size < 1024) {
        const ptr = parseLfsPointer(fs.readFileSync(absPath, 'utf8'));
        if (ptr && ptr.oid === d.expectedOid) {
          matchesOld = true;
        }
      }
      if (!matchesOld) {
        const h = await hashFile(absPath);
        if (h.oid === d.expectedOid) {
          matchesOld = true;
        }
      }
      if (!matchesOld) {
        setSyncWarning(d.path);
        continue;
      }
      fs.unlinkSync(absPath);
    } catch {
      setSyncWarning(d.path);
    }
  }

  if (params.manifestJson !== undefined) {
    const manifestAbs = path.join(repoDir, SOURCES_MANIFEST_PATH);
    const manifestTmp = `${manifestAbs}.vf-${randomBytes(6).toString('hex')}.tmp`;
    try {
      let alreadyEqual = false;
      try {
        const existingContent = fs.readFileSync(manifestAbs, 'utf8');
        if (existingContent === params.manifestJson) alreadyEqual = true;
      } catch {
        // missing or unreadable
      }
      if (!alreadyEqual) {
        fs.mkdirSync(path.dirname(manifestAbs), { recursive: true });
        const fd = fs.openSync(manifestTmp, 'wx', 0o644);
        try {
          fs.writeFileSync(fd, params.manifestJson, 'utf8');
          fs.fsyncSync(fd);
        } finally {
          fs.closeSync(fd);
        }
        fs.renameSync(manifestTmp, manifestAbs);
      }
    } catch {
      fs.rmSync(manifestTmp, { force: true });
      setSyncWarning(SOURCES_MANIFEST_PATH);
    }
  }

  const hint =
    failedPaths.length > 0
      ? `Run: git checkout HEAD -- ${failedPaths.join(' ')}`
      : undefined;
  return { ...(warning ? { warning, hint } : {}) };
}

function deleteMarkerRef(
  repoDir: string,
  markerRef: string,
  expectedSha: string,
  env?: NodeJS.ProcessEnv,
): void {
  runGit(['update-ref', '-d', markerRef, expectedSha], {
    cwd: repoDir,
    env,
    allowFail: true,
  });
}

function commitRefAndMarkerTx(
  repoDir: string,
  targetRef: string,
  candidateSha: string,
  oldSha: string,
  markerRef: string,
  isCreate: boolean,
  env?: NodeJS.ProcessEnv,
): { status: number; stderr: string } {
  const op = isCreate
    ? `create ${targetRef} ${candidateSha}\0`
    : `update ${targetRef} ${candidateSha} ${oldSha}\0`;
  const markerOp = `create ${markerRef} ${candidateSha}\0`;
  const res = runGit(['update-ref', '--stdin', '-z'], {
    cwd: repoDir,
    env,
    input: op + markerOp,
    allowFail: true,
  });
  return { status: res.status ?? 1, stderr: res.stderr };
}

export async function saveCartPlan(
  repoDir: string,
  opts: SaveCartPlanOptions,
): Promise<SaveResult> {
  if (!opts.message.trim()) {
    throw new VideoFlowError('Commit message is required.', EXIT_CODE.VALIDATION, 'VALIDATION');
  }

  return withWriteLock(repoDir, async () => {
    // 0. Replay / idempotency check via shared assessRequest (under write lock)
    const requestKey = computeRequestKey(repoDir, opts.requestId, opts.env);
    const markerRef = markerRefForKey(requestKey);
    const fingerprint = computeRequestFingerprint(opts.plan, opts.message);
    const assessed = assessRequest(repoDir, opts.requestId, opts.env);
    const existing = assessed.journal;
    if (assessed.status === 'unknown') {
      throw new VideoFlowError(
        `RESULT_UNKNOWN for requestId ${opts.requestId}.${assessed.hint ? ` ${assessed.hint}` : ''}`,
        EXIT_CODE.CONFLICT,
        'RESULT_UNKNOWN',
      );
    }
    if (existing && assessed.status === 'committed') {
      if (isV2Journal(existing)) {
        if (
          existing.requestKey !== requestKey ||
          existing.fingerprint !== fingerprint ||
          existing.planHash !== opts.planHash
        ) {
          throw new VideoFlowError(
            `REQUEST_MISMATCH: requestId ${opts.requestId} was already used with a different plan or message.`,
            EXIT_CODE.CONFLICT,
            'REQUEST_MISMATCH',
          );
        }
        if (existing.state === 'completed' && existing.receipt) {
          return {
            ...existing.receipt,
            replayed: true,
            syncStatus: 'completed',
          };
        }
        if (assessed.promoteMarker) {
          const promoted: SaveJournalV2 = {
            ...existing,
            state: 'committed',
            committedAt: existing.committedAt ?? new Date().toISOString(),
          };
          writeJournal(repoDir, promoted, opts.env);
          deleteMarkerRef(repoDir, promoted.markerRef, promoted.candidateSha, opts.env);
        }
        const pendingSteps = assessed.pendingSteps ?? [];
        return {
          status: 'saved',
          sha: existing.candidateSha,
          parent: existing.oldSha,
          ref: existing.ref,
          ...(existing.createdBranch ? { createdBranch: existing.createdBranch, detachedFrom: existing.oldSha } : {}),
          targets: existing.receipt?.targets ?? [],
          replayed: true,
          syncStatus: 'needs_review',
          ...(pendingSteps.length > 0 ? { pendingSteps } : {}),
          warning: existing.receipt?.warning ?? 'WORKTREE_SYNC_FAILED',
          hint: existing.receipt?.hint ?? `Run: git status`,
        };
      }
      // Legacy journal: read-only, never re-sync worktree or delete apply records
      if (existing.planHash !== opts.planHash) {
        throw new VideoFlowError(
          `REQUEST_MISMATCH: requestId ${opts.requestId} was already used with a different plan.`,
          EXIT_CODE.CONFLICT,
          'REQUEST_MISMATCH',
        );
      }
      return {
        status: 'saved',
        sha: existing.candidateSha,
        parent: existing.oldSha,
        ref: existing.ref,
        ...(existing.createdBranch ? { createdBranch: existing.createdBranch, detachedFrom: existing.oldSha } : {}),
        targets: existing.targets,
        replayed: true,
        syncStatus: 'needs_review',
      };
    }

    // 1. Verify repo state and plan
    const isBare = gitStdout(['rev-parse', '--is-bare-repository'], { cwd: repoDir, env: opts.env });
    if (isBare === 'true') {
      throw new VideoFlowError('Repository is bare.', EXIT_CODE.VALIDATION, 'BARE_REPO');
    }
    const rawCurrentRef = headRef(repoDir, opts.env);
    const detached = rawCurrentRef === null;
    const effectiveCurrentRef = rawCurrentRef ?? 'HEAD';
    const currentHead = headSha(repoDir, opts.env);

    // Check target/oid conflict in incoming plan items
    const targetOidCheck = new Map<string, string>();
    for (const item of opts.plan.items) {
      const prev = targetOidCheck.get(item.target);
      if (prev && prev !== item.oid) {
        throw new VideoFlowError(`CONFLICT: different OIDs for target ${item.target}`, EXIT_CODE.CONFLICT, 'CONFLICT');
      }
      targetOidCheck.set(item.target, item.oid);
    }

    // Precheck that every distinct sourceSha exists as a commit in the object store
    const distinctSourceShas = [...new Set(opts.plan.items.map((i) => i.sourceSha))];
    for (const srcSha of distinctSourceShas) {
      const exists = runGit(['cat-file', '-e', `${srcSha}^{commit}`], {
        cwd: repoDir,
        env: opts.env,
        allowFail: true,
      });
      if (exists.status !== 0) {
        throw new VideoFlowError(
          `SOURCE_SHA_MISSING: ${srcSha} is not a commit in this repository`,
          EXIT_CODE.VALIDATION,
          'SOURCE_SHA_MISSING',
        );
      }
    }

    const planDrops = (opts.plan.drops ?? []).map((d) => ({
      path: d.path,
      expectedOid: d.expectedOid,
    }));

    const freshPlan = await buildSavePlan(
      repoDir,
      {
        workspaceId: opts.plan.workspaceId,
        items: opts.plan.items.map((i) => ({
          sourceSha: i.sourceSha,
          sourcePath: i.sourcePath,
          oid: i.oid,
        })),
        ...(planDrops.length > 0 ? { drops: planDrops } : {}),
      },
      {
        env: opts.env,
        preferredNewBranch: opts.plan.newBranch,
        now: opts.now,
      },
    );

    if (
      effectiveCurrentRef !== opts.plan.headRef ||
      currentHead !== opts.plan.headSha ||
      (detached && opts.plan.newBranch !== freshPlan.newBranch) ||
      freshPlan.planHash !== opts.planHash
    ) {
      throw new PlanChangedError('PLAN_CHANGED: repository state changed since confirmation.', freshPlan);
    }

    if (freshPlan.blocking.length > 0) {
      const first = freshPlan.blocking[0]!;
      throw new BlockedError(
        first.code,
        freshPlan.blocking.map((b) => b.target),
      );
    }

    checkReceiptsAndBudget(repoDir, opts);

    const targets = [...new Set(freshPlan.items.map((i) => i.target))];
    const targetSet = new Set(targets);
    const freshDrops = freshPlan.drops ?? [];
    const pureDrops: SaveJournalDrop[] = freshDrops
      .filter((d) => !targetSet.has(d.path))
      .map((d) => ({ path: d.path, expectedOid: d.expectedOid }));
    const pureDropPaths = pureDrops.map((d) => d.path);
    const pureDropSet = new Set(pureDropPaths);
    const replaceTargets = new Set(
      freshPlan.items.filter((i) => i.action === 'replace').map((i) => i.target),
    );
    const nonReplaceItems = freshPlan.items.filter((i) => i.action !== 'replace');
    const nonReplaceTargets = [...new Set(nonReplaceItems.map((i) => i.target))];
    const journalDrops: SaveJournalDrop[] = freshDrops.map((d) => ({
      path: d.path,
      expectedOid: d.expectedOid,
    }));

    if (targets.length > 0) {
      checkSourcesPathConflict(repoDir, currentHead, opts.env);
    }

    // 2 & 3. Write phase (G1: only pass non-replace items to applyCartLocked)
    const hasNew = nonReplaceItems.some((i) => i.action === 'new');
    if (hasNew) {
      const dropPathsMap = new Map<string, { expectedOid: string; size: number }>();
      for (const d of freshDrops) {
        dropPathsMap.set(d.path, { expectedOid: d.expectedOid, size: d.size });
      }
      try {
        const applied = await applyCartLocked(
          repoDir,
          {
            workspaceId: freshPlan.workspaceId,
            baseSha: currentHead,
            items: nonReplaceItems.map((i) => ({
              sourceSha: i.sourceSha,
              sourcePath: i.sourcePath,
              oid: i.oid,
            })),
          },
          {
            env: opts.env,
            beforePublish: opts.beforePublish,
            ...(dropPathsMap.size > 0 ? { dropPaths: dropPathsMap } : {}),
          },
        );
        const appliedTargets = [...new Set(applied.items.map((i) => i.target))].sort();
        const expectedTargets = [...nonReplaceTargets].sort();
        if (
          appliedTargets.length !== expectedTargets.length ||
          appliedTargets.some((t, idx) => t !== expectedTargets[idx])
        ) {
          throw new PlanChangedError('PLAN_CHANGED: apply targets diverged from plan.', freshPlan);
        }
      } catch (err) {
        if (err instanceof CartRollbackError) {
          throw new SaveFailedError(err.message, {
            phase: 'write',
            rolledBack: err.rolledBack,
            leftBehind: err.leftBehind,
            targets,
            code: err.code,
          });
        }
        throw err;
      }
    }

    // 4. Candidate tree in temp index (G2)
    const headTree = gitStdout(['rev-parse', `${currentHead}^{tree}`], { cwd: repoDir, env: opts.env });
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-save-plan-idx-'));
    const tmpIndex = path.join(tmpDir, 'index');
    const idxEnv: NodeJS.ProcessEnv = {
      ...process.env,
      ...opts.env,
      GIT_INDEX_FILE: tmpIndex,
    };

    try {
      runGit(['read-tree', currentHead], { cwd: repoDir, env: idxEnv });
      if (pureDropPaths.length > 0) {
        runGit(['rm', '--cached', '--', ...pureDropPaths], { cwd: repoDir, env: idxEnv });
      }
      if (nonReplaceTargets.length > 0) {
        runGit(['add', '--', ...nonReplaceTargets], { cwd: repoDir, env: idxEnv });
      }
      const planByTarget = new Map<string, { oid: string; size: number }>();
      for (const item of freshPlan.items) {
        planByTarget.set(item.target, { oid: item.oid, size: item.size });
      }
      for (const rel of replaceTargets) {
        const expected = planByTarget.get(rel)!;
        const ptrText = formatLfsPointer(expected.oid, expected.size);
        const blobSha = runGit(['hash-object', '-w', '--no-filters', '--stdin'], {
          cwd: repoDir,
          env: opts.env,
          input: ptrText,
        }).stdout.trim();
        runGit(['update-index', '--add', '--cacheinfo', `100644,${blobSha},${rel}`], {
          cwd: repoDir,
          env: idxEnv,
        });
      }
      const newTree = gitStdout(['write-tree'], { cwd: repoDir, env: idxEnv });

      if (newTree === headTree) {
        const capturedInstances = ensureAppliedRecordInstances(
          repoDir,
          freshPlan.items.map((i) => appliedRecordKey(i)),
          pureDropPaths,
          opts.env,
        );
        removeAppliedRecordInstances(repoDir, capturedInstances, opts.env);
        return { status: 'no_change' };
      }

      // 5. Verify tree
      const diffRaw = runGit(['diff-tree', '-r', '--no-renames', '--name-status', '-z', headTree, newTree], {
        cwd: repoDir,
        env: opts.env,
      }).stdout;
      const tokens = diffRaw.split('\0').filter(Boolean);
      const changedTargets: string[] = [];
      const changedPaths: string[] = [];
      for (let i = 0; i < tokens.length; i += 2) {
        const status = tokens[i] ?? '';
        const p = tokens[i + 1] ?? '';
        if (status === 'D') {
          if (!pureDropSet.has(p)) {
            throw new VideoFlowError(
              `TREE_VERIFY_FAILED: unexpected deletion ${p}`,
              EXIT_CODE.CONFLICT,
              'TREE_VERIFY_FAILED',
            );
          }
          changedPaths.push(p);
          continue;
        }
        if ((status !== 'A' && status !== 'M') || !targetSet.has(p)) {
          throw new VideoFlowError(
            `TREE_VERIFY_FAILED: unexpected change ${status} ${p}`,
            EXIT_CODE.CONFLICT,
            'TREE_VERIFY_FAILED',
          );
        }
        changedTargets.push(p);
        changedPaths.push(p);
      }

      const treeAttrs = lfsAttr(repoDir, changedTargets, newTree, opts.env);
      for (const rel of changedTargets) {
        const lsLine = gitStdout(['ls-tree', '-z', newTree, '--', rel], { cwd: repoDir, env: opts.env });
        const mode = lsLine.split(/\s+/)[0] ?? '';
        if (mode !== '100644') {
          throw new VideoFlowError(
            `TREE_VERIFY_FAILED: invalid mode ${mode} for ${rel}`,
            EXIT_CODE.CONFLICT,
            'TREE_VERIFY_FAILED',
          );
        }
        if (!treeAttrs.get(rel)) {
          throw new VideoFlowError(
            `TREE_VERIFY_FAILED: ${rel} is not filter=lfs in tree`,
            EXIT_CODE.CONFLICT,
            'TREE_VERIFY_FAILED',
          );
        }
        // G2: skip worktree lstat check for replace targets
        if (!replaceTargets.has(rel)) {
          const absPath = path.join(repoDir, rel);
          const st = fs.lstatSync(absPath);
          if (st.isSymbolicLink() || !st.isFile()) {
            throw new VideoFlowError(
              `TREE_VERIFY_FAILED: ${rel} is not a regular file`,
              EXIT_CODE.CONFLICT,
              'TREE_VERIFY_FAILED',
            );
          }
        }
        const blob = gitStdout(['cat-file', '-p', `${newTree}:${rel}`], { cwd: repoDir, env: opts.env });
        const pointer = parseLfsPointer(blob);
        const expected = planByTarget.get(rel);
        if (!pointer || !expected || pointer.oid !== expected.oid || pointer.size !== expected.size) {
          throw new VideoFlowError(
            `TREE_VERIFY_FAILED: pointer mismatch for ${rel}`,
            EXIT_CODE.CONFLICT,
            'TREE_VERIFY_FAILED',
          );
        }
      }
      const badLfs = await verifyLfsFilesInTree(repoDir, newTree, changedTargets, opts.env, {
        skipWorktreeHash: replaceTargets,
      });
      if (badLfs.length > 0) {
        throw new BlockedError('LFS_INTEGRITY_FAILED', badLfs);
      }

      // 5b. Build and write .videoflow/sources.json only when changedTargets.length > 0
      const manifestUpdated = changedTargets.length > 0;
      let manifestItems: SourcesManifestItem[] = [];
      let manifestJson: string | undefined;
      if (manifestUpdated) {
        const built = buildSourcesManifest(freshPlan.items, changedTargets);
        manifestItems = built.manifest.items;
        manifestJson = built.json;
        const manifestBlob = runGit(['hash-object', '-w', '--no-filters', '--stdin'], {
          cwd: repoDir,
          env: opts.env,
          input: manifestJson,
        }).stdout.trim();
        runGit(['update-index', '--add', '--cacheinfo', `100644,${manifestBlob},${SOURCES_MANIFEST_PATH}`], {
          cwd: repoDir,
          env: idxEnv,
        });
      }
      const finalTree = gitStdout(['write-tree'], { cwd: repoDir, env: idxEnv });

      // 6. Commit
      const candidateSha = gitStdout(['commit-tree', finalTree, '-p', currentHead, '-m', opts.message], {
        cwd: repoDir,
        env: opts.env,
      });

      // 7. Journal v2 pending
      const createdBranch = detached ? freshPlan.newBranch! : undefined;
      const targetRef = createdBranch ? `refs/heads/${createdBranch}` : effectiveCurrentRef;
      const journal: SaveJournalV2 = {
        version: 2,
        requestId: opts.requestId,
        requestKey,
        fingerprint,
        planHash: opts.planHash,
        ref: targetRef,
        oldSha: currentHead,
        candidateSha,
        ...(createdBranch ? { createdBranch } : {}),
        markerRef,
        state: 'pending',
        steps: [],
      };
      writeJournal(repoDir, journal, opts.env);

      if (opts.beforeUpdateRef) {
        await opts.beforeUpdateRef();
      }

      // 8. Atomic CAS update-ref + marker create
      let warning: SaveResult['warning'];
      let hint: string | undefined;
      if (createdBranch) {
        const updRes = commitRefAndMarkerTx(
          repoDir,
          targetRef,
          candidateSha,
          ZERO_OID,
          markerRef,
          true,
          opts.env,
        );
        if (updRes.status !== 0) {
          throw new SaveFailedError(
            `Branch ${createdBranch} already exists: ${updRes.stderr.trim() || 'ref exists'}`,
            { phase: 'commit', rolledBack: [], leftBehind: [], targets, code: 'BRANCH_EXISTS', orphanObjects: true },
          );
        }

        if (opts.beforeAttachHead) {
          await opts.beforeAttachHead();
        }

        // 8b. Re-check HEAD still detached at currentHead
        const stillDetached = headRef(repoDir, opts.env) === null;
        const headNow = getHeadShaNullable(repoDir, opts.env);
        if (!stillDetached || headNow !== currentHead) {
          warning = 'HEAD_ATTACH_FAILED';
          hint = `Run: git switch ${createdBranch}`;
        } else {
          // 8c. Attach HEAD to the newly created branch
          const symRes = runGit(
            ['symbolic-ref', '-m', `videoflow: attach HEAD to ${createdBranch}`, 'HEAD', targetRef],
            { cwd: repoDir, env: opts.env, allowFail: true },
          );
          if (symRes.status !== 0) {
            warning = 'HEAD_ATTACH_FAILED';
            hint = `Run: git switch ${createdBranch}`;
          }
        }
      } else {
        const updRes = commitRefAndMarkerTx(
          repoDir,
          targetRef,
          candidateSha,
          currentHead,
          markerRef,
          false,
          opts.env,
        );
        if (updRes.status !== 0) {
          throw new SaveFailedError(
            `CAS update-ref failed for ${targetRef}: ${updRes.stderr.trim() || 'ref moved'}`,
            { phase: 'commit', rolledBack: [], leftBehind: [], targets, code: 'CONFLICT', orphanObjects: true },
          );
        }
      }

      if (opts.afterUpdateRef) {
        await opts.afterUpdateRef();
      }

      const committedJournal: SaveJournalV2 = {
        ...journal,
        state: 'committed',
        committedAt: new Date().toISOString(),
      };
      writeJournal(repoDir, committedJournal, opts.env);
      deleteMarkerRef(repoDir, markerRef, candidateSha, opts.env);

      // 8d. Pin untagged source SHAs (only when manifest exists)
      if (manifestUpdated) {
        const failedPins = pinUntaggedSourceShas(
          repoDir,
          manifestItems.map((i) => i.sourceSha),
          opts.env,
        );
        if (failedPins.length > 0) {
          const pinCmd = `Run: ${failedPins.map((s) => `git update-ref refs/videoflow/sources/${s} ${s}`).join(' && ')}`;
          if (!warning) {
            warning = 'SOURCE_PIN_FAILED';
            hint = pinCmd;
          } else {
            hint = hint ? `${hint}; ${pinCmd}` : pinCmd;
          }
        }
      }

      // 8e. Sync worktree (replace files, pure drops, and manifest if updated)
      const dropByPath = new Map(freshDrops.map((d) => [d.path, d.expectedOid]));
      const replaceSyncItems = [...replaceTargets].map((t) => {
        const expected = planByTarget.get(t)!;
        return {
          target: t,
          oldOid: dropByPath.get(t)!,
          newOid: expected.oid,
          newSize: expected.size,
        };
      });
      const syncRes = await syncWorktree(repoDir, {
        replaceItems: replaceSyncItems,
        pureDrops,
        manifestJson,
        env: opts.env,
      });
      if (syncRes.warning && !warning) {
        warning = syncRes.warning;
        hint = syncRes.hint;
      }

      // 9. Index sync
      const syncPaths = [
        ...changedPaths,
        ...(manifestUpdated ? [SOURCES_MANIFEST_PATH] : []),
      ];
      if (syncPaths.length > 0) {
        const resetRes = runGit(['reset', '-q', 'HEAD', '--', ...syncPaths], {
          cwd: repoDir,
          env: opts.env,
          allowFail: true,
        });
        if (resetRes.status !== 0 && !warning) {
          warning = 'INDEX_SYNC_FAILED';
          hint = `Run: git reset -q HEAD -- ${syncPaths.join(' ')}`;
        }
      }

      // G5: hook before applied record cleanup
      if (opts.beforeAppliedRecordCleanup) {
        await opts.beforeAppliedRecordCleanup();
      }

      // 10. Clean up consumed apply records by instanceId
      const cleanupTargets = [...targets, ...pureDropPaths];
      const capturedInstances = ensureAppliedRecordInstances(
        repoDir,
        freshPlan.items.map((i) => appliedRecordKey(i)),
        cleanupTargets,
        opts.env,
      );
      removeAppliedRecordInstances(repoDir, capturedInstances, opts.env);

      const receipt: SaveResult = {
        status: 'saved',
        sha: candidateSha,
        parent: currentHead,
        ref: targetRef,
        ...(createdBranch ? { createdBranch, detachedFrom: currentHead } : {}),
        targets,
        syncStatus: warning ? 'needs_review' : 'completed',
        ...(warning ? { warning, hint } : {}),
      };
      if (!warning) {
        writeJournal(
          repoDir,
          { ...committedJournal, state: 'completed', receipt },
          opts.env,
        );
      } else {
        writeJournal(
          repoDir,
          { ...committedJournal, syncReason: warning, receipt },
          opts.env,
        );
      }
      return receipt;
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }, opts.env);
}
