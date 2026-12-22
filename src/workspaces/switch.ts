import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { BlockedError } from '../errors.js';
import { runGit } from '../git/exec.js';
import { resolveTagOid } from '../git/repo.js';
import { verifyReleaseAtOid } from '../release/release.js';
import { admitRelease } from '../relations/release-graph.js';
import { acquireWriteLock, releaseWriteLock } from '../state/lock.js';
import { activeWorkspacePath, opLogPath, projectStateDir } from '../state/paths.js';
import { readGeneration } from '../state/store.js';

export type WorkspaceMode = 'readonly' | 'writable';

export interface ActiveWorkspaceRecord {
  format: 1;
  projectId: string;
  mode: WorkspaceMode;
  snapshotSha: string;
  ref: string;
  worktreeDir: string;
  generation: number;
  updatedAt: string;
}

export interface OpLogEntry {
  opId?: string;
  op: string;
  phase: 'started' | 'completed' | 'failed';
  ref?: string;
  snapshotSha?: string;
  worktreeDir?: string;
  error?: string;
  timestamp: string;
}

export function opLogKey(e: {
  opId?: unknown;
  op?: unknown;
  snapshotSha?: unknown;
  worktreeDir?: unknown;
}): string {
  if (typeof e.opId === 'string' && e.opId.length > 0) {
    return `opId:${e.opId}`;
  }
  return `${String(e.op ?? '')}:${String(e.snapshotSha ?? '')}:${String(e.worktreeDir ?? '')}`;
}

function appendOpLog(
  homeDir: string,
  projectId: string,
  entry: Omit<OpLogEntry, 'timestamp'>,
): void {
  const file = opLogPath(homeDir, projectId);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(
    file,
    `${JSON.stringify({ ...entry, timestamp: new Date().toISOString() })}\n`,
    'utf8',
  );
}

export function readUnfinishedOps(homeDir: string, projectId: string): OpLogEntry[] {
  const file = opLogPath(homeDir, projectId);
  if (!fs.existsSync(file)) return [];
  const started = new Map<string, OpLogEntry>();
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    if (!line.trim()) continue;
    let e: OpLogEntry;
    try {
      e = JSON.parse(line) as OpLogEntry;
    } catch {
      continue;
    }
    const key = opLogKey(e);
    if (e.phase === 'started') {
      started.set(key, e);
    } else {
      started.delete(key);
    }
  }
  return [...started.values()];
}

export class SwitchCommittedLogError extends Error {
  readonly code = 'SWITCH_COMMITTED_LOG_FAILED';
  readonly record: ActiveWorkspaceRecord;
  readonly opId: string;
  constructor(record: ActiveWorkspaceRecord, opId: string, cause: unknown) {
    const msg = cause instanceof Error ? cause.message : String(cause);
    super(`SWITCH_COMMITTED_LOG_FAILED: switched to ${record.ref} (${record.snapshotSha}) but failed to write completed op-log: ${msg}`);
    this.name = 'SwitchCommittedLogError';
    this.record = record;
    this.opId = opId;
  }
}

export interface SwitchHooks {
  afterTagResolved?: () => void;
  duringLfs?: () => void;
  beforeCommit?: () => void;
}

function maybeInjectFault(tag: string, env?: NodeJS.ProcessEnv): void {
  const configured = env?.VF_TEST_FAULT ?? process.env.VF_TEST_FAULT;
  if (configured === tag) {
    throw new Error(`Injected test fault: ${tag}`);
  }
}

function writeJsonAtomic(filePath: string, data: unknown, env?: NodeJS.ProcessEnv): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}`;
  try {
    fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
    maybeInjectFault('switch:active-write', env);
    fs.renameSync(tmp, filePath);
  } catch (err) {
    if (fs.existsSync(tmp)) {
      try {
        fs.unlinkSync(tmp);
      } catch {
        // ignore cleanup error
      }
    }
    throw err;
  }
}

export function readActiveWorkspace(
  homeDir: string,
  projectId: string,
): ActiveWorkspaceRecord | null {
  const file = activeWorkspacePath(homeDir, projectId);
  if (!fs.existsSync(file)) return null;
  return JSON.parse(fs.readFileSync(file, 'utf8')) as ActiveWorkspaceRecord;
}

export function assertWritableActiveWorkspace(
  homeDir: string,
  projectId: string,
): void {
  const active = readActiveWorkspace(homeDir, projectId);
  if (active && active.mode === 'readonly') {
    throw new BlockedError(
      'WORKSPACE_READONLY',
      [active.worktreeDir, active.snapshotSha],
      `BLOCKED WORKSPACE_READONLY: active workspace ${active.worktreeDir} is read-only (${active.ref})`,
    );
  }
}

function parseLfsPointer(text: string): { oid: string; size: number } | null {
  if (!text.startsWith('version https://git-lfs.github.com/spec/v1')) return null;
  const oidMatch = text.match(/^oid sha256:([0-9a-f]{64})$/m);
  const sizeMatch = text.match(/^size (\d+)$/m);
  if (!oidMatch || !sizeMatch) return null;
  return { oid: oidMatch[1]!, size: Number(sizeMatch[1]!) };
}

function verifyAndMaterializeLfs(
  worktreeDir: string,
  snapshotSha: string,
  env?: NodeJS.ProcessEnv,
): void {
  const lsRes = runGit(['lfs', 'ls-files', '--long', snapshotSha], {
    cwd: worktreeDir,
    env,
    allowFail: true,
  });
  if (lsRes.status !== 0) {
    throw new BlockedError(
      'LFS_CHECK_FAILED',
      [worktreeDir, snapshotSha],
      `BLOCKED LFS_CHECK_FAILED: git lfs ls-files failed (${lsRes.stderr.trim() || `exit ${lsRes.status}`})`,
    );
  }
  if (!lsRes.stdout.trim()) {
    return;
  }

  const missingOids: string[] = [];
  const commonDirRes = runGit(['rev-parse', '--git-common-dir'], { cwd: worktreeDir, env });
  const rawCommonDir = commonDirRes.stdout.trim();
  const commonDir = path.isAbsolute(rawCommonDir)
    ? rawCommonDir
    : path.resolve(worktreeDir, rawCommonDir);

  const entries: Array<{ oid: string; status: string; relPath: string }> = [];
  for (const line of lsRes.stdout.split(/\r?\n/)) {
    const m = line.match(/^([0-9a-f]{64})\s+([*-])\s+(.+)$/);
    if (!m) continue;
    const [, oid, status, relPath] = m;
    entries.push({ oid: oid!, status: status!, relPath: relPath! });
    const objPath = path.join(commonDir, 'lfs', 'objects', oid!.slice(0, 2), oid!.slice(2, 4), oid!);
    if (!fs.existsSync(objPath)) {
      missingOids.push(oid!);
    }
  }

  if (missingOids.length > 0) {
    const includeArg = entries
      .filter((e) => missingOids.includes(e.oid))
      .map((e) => e.relPath)
      .join(',');
    const fetchRes = runGit(['lfs', 'fetch', `--include=${includeArg}`], {
      cwd: worktreeDir,
      env,
      allowFail: true,
    });
    if (fetchRes.status !== 0) {
      throw new BlockedError(
        'LFS_MISSING',
        missingOids,
        `BLOCKED LFS_MISSING: failed to fetch missing LFS objects (${missingOids.join(', ')}): ${fetchRes.stderr.trim()}`,
      );
    }
  }

  const checkoutRes = runGit(['lfs', 'checkout'], { cwd: worktreeDir, env, allowFail: true });
  if (checkoutRes.status !== 0) {
    throw new BlockedError(
      'LFS_CHECKOUT_FAILED',
      [worktreeDir],
      `BLOCKED LFS_CHECKOUT_FAILED: ${checkoutRes.stderr.trim()}`,
    );
  }

  for (const entry of entries) {
    const abs = path.join(worktreeDir, entry.relPath);
    if (!fs.existsSync(abs)) {
      throw new BlockedError(
        'LFS_MISSING',
        [entry.relPath],
        `BLOCKED LFS_MISSING: expected materialized file missing: ${entry.relPath}`,
      );
    }
    const stat = fs.statSync(abs);
    if (stat.size < 256) {
      const maybePtr = parseLfsPointer(fs.readFileSync(abs, 'utf8'));
      if (maybePtr) {
        throw new BlockedError(
          'LFS_MISSING',
          [entry.relPath, maybePtr.oid],
          `BLOCKED LFS_MISSING: file ${entry.relPath} is still an unmaterialized LFS pointer`,
        );
      }
    }
    const actualOid = createHash('sha256').update(fs.readFileSync(abs)).digest('hex');
    if (actualOid !== entry.oid) {
      throw new BlockedError(
        'LFS_OID_MISMATCH',
        [entry.relPath, entry.oid, actualOid],
        `BLOCKED LFS_OID_MISMATCH: ${entry.relPath} expected ${entry.oid} got ${actualOid}`,
      );
    }
  }
}

export interface SwitchWorkspaceOptions {
  homeDir: string;
  repoDir: string;
  projectId: string;
  at: string;
  expectedGeneration?: number;
  env?: NodeJS.ProcessEnv;
}

export interface SwitchToReleaseOptions {
  homeDir: string;
  repoDir: string;
  projectId: string;
  releaseId: string;
  expectedSnapshotSha: string;
  expectedGeneration: number;
  env?: NodeJS.ProcessEnv;
  hooks?: SwitchHooks;
}

function runSwitch(options: {
  homeDir: string;
  repoDir: string;
  projectId: string;
  refLabel: string;
  expectedGeneration?: number;
  env?: NodeJS.ProcessEnv;
  hooks?: SwitchHooks;
  resolveTarget: () => { snapshotSha: string; ref: string };
  recheckBeforeCommit?: (resolved: { snapshotSha: string; ref: string }) => void;
}): ActiveWorkspaceRecord {
  const { homeDir, repoDir, projectId, expectedGeneration, env, hooks } = options;
  fs.mkdirSync(projectStateDir(homeDir, projectId), { recursive: true });

  const lock = acquireWriteLock(homeDir, projectId, 'switchWorkspace');
  try {
    const unfinished = readUnfinishedOps(homeDir, projectId);
    if (unfinished.length > 0) {
      throw new BlockedError(
        'OP_INTERRUPTED',
        unfinished.map((u) => `${u.op}:${u.ref ?? u.snapshotSha ?? ''}`),
        `BLOCKED OP_INTERRUPTED: ${unfinished.length} unfinished operation(s) in op-log must be recovered before switching`,
      );
    }
    const currentGeneration = readGeneration(homeDir, projectId);
    if (expectedGeneration !== undefined && currentGeneration !== expectedGeneration) {
      throw new BlockedError(
        'GENERATION_MISMATCH',
        [String(expectedGeneration), String(currentGeneration)],
        `BLOCKED GENERATION_MISMATCH: expected generation ${expectedGeneration}, current is ${currentGeneration}`,
      );
    }

    const previous = readActiveWorkspace(homeDir, projectId);
    if (previous && previous.mode === 'writable' && fs.existsSync(previous.worktreeDir)) {
      const status = runGit(['status', '--porcelain'], { cwd: previous.worktreeDir, env });
      if (status.stdout.trim() !== '') {
        throw new BlockedError(
          'WORKTREE_DIRTY',
          [previous.worktreeDir],
          `BLOCKED WORKTREE_DIRTY: active workspace ${previous.worktreeDir} has uncommitted changes`,
        );
      }
    } else if (!previous) {
      const mainStatus = runGit(['status', '--porcelain'], { cwd: repoDir, env });
      if (mainStatus.stdout.trim() !== '') {
        throw new BlockedError(
          'WORKTREE_DIRTY',
          [repoDir],
          `BLOCKED WORKTREE_DIRTY: main repo ${repoDir} has uncommitted changes`,
        );
      }
    }

    const resolved = options.resolveTarget();
    const { snapshotSha, ref } = resolved;

    const worktreeDir = path.join(
      homeDir,
      'workspaces',
      projectId,
      `readonly-${snapshotSha.slice(0, 12)}`,
    );

    const opId = randomUUID();
    appendOpLog(homeDir, projectId, {
      opId,
      op: 'switch',
      phase: 'started',
      ref,
      snapshotSha,
      worktreeDir,
    });

    let committedRecord: ActiveWorkspaceRecord | null = null;
    try {
      if (fs.existsSync(worktreeDir)) {
        const wtHead = runGit(['rev-parse', 'HEAD'], { cwd: worktreeDir, env }).stdout.trim();
        if (wtHead !== snapshotSha) {
          throw new BlockedError(
            'WORKTREE_HEAD_MISMATCH',
            [worktreeDir, snapshotSha, wtHead],
            `BLOCKED WORKTREE_HEAD_MISMATCH: existing worktree ${worktreeDir} is at ${wtHead}, expected ${snapshotSha}`,
          );
        }
        const wtStatus = runGit(['status', '--porcelain'], { cwd: worktreeDir, env });
        if (wtStatus.stdout.trim() !== '') {
          throw new BlockedError(
            'WORKTREE_DIRTY',
            [worktreeDir],
            `BLOCKED WORKTREE_DIRTY: existing readonly worktree ${worktreeDir} is dirty`,
          );
        }
      } else {
        fs.mkdirSync(path.dirname(worktreeDir), { recursive: true });
        runGit(['worktree', 'add', '--detach', worktreeDir, snapshotSha], {
          cwd: repoDir,
          env: {
            ...process.env,
            ...env,
            GIT_LFS_SKIP_SMUDGE: '1',
          },
        });
      }

      verifyAndMaterializeLfs(worktreeDir, snapshotSha, env);
      hooks?.duringLfs?.();
      hooks?.beforeCommit?.();
      options.recheckBeforeCommit?.(resolved);

      const generation = readGeneration(homeDir, projectId);
      const record: ActiveWorkspaceRecord = {
        format: 1,
        projectId,
        mode: 'readonly',
        snapshotSha,
        ref,
        worktreeDir,
        generation,
        updatedAt: new Date().toISOString(),
      };
      writeJsonAtomic(activeWorkspacePath(homeDir, projectId), record, env);
      committedRecord = record;
    } catch (err) {
      appendOpLog(homeDir, projectId, {
        opId,
        op: 'switch',
        phase: 'failed',
        ref,
        snapshotSha,
        worktreeDir,
        error: err instanceof Error ? err.message : String(err),
      });
      throw err;
    }

    try {
      maybeInjectFault('switch:completed-log', env);
      appendOpLog(homeDir, projectId, {
        opId,
        op: 'switch',
        phase: 'completed',
        ref,
        snapshotSha,
        worktreeDir,
      });
    } catch (err) {
      throw new SwitchCommittedLogError(committedRecord, opId, err);
    }
    return committedRecord;
  } finally {
    releaseWriteLock(homeDir, projectId, lock.token);
  }
}

export function switchWorkspace(options: SwitchWorkspaceOptions): ActiveWorkspaceRecord {
  const { homeDir, repoDir, projectId, at, expectedGeneration, env } = options;
  return runSwitch({
    homeDir,
    repoDir,
    projectId,
    refLabel: at,
    ...(expectedGeneration !== undefined ? { expectedGeneration } : {}),
    env,
    resolveTarget: () => {
      let snapshotSha: string;
      try {
        snapshotSha = runGit(['rev-parse', '--verify', `${at}^{commit}`], { cwd: repoDir, env }).stdout.trim();
      } catch {
        throw new BlockedError(
          'REF_NOT_FOUND',
          [at],
          `BLOCKED REF_NOT_FOUND: cannot resolve ref ${at} to a commit`,
        );
      }
      return { snapshotSha, ref: at };
    },
  });
}

const RELEASE_ID_STRICT_RE = /^V[1-9][0-9]*$/;

export function switchToRelease(options: SwitchToReleaseOptions): ActiveWorkspaceRecord {
  const {
    homeDir,
    repoDir,
    projectId,
    releaseId,
    expectedSnapshotSha,
    expectedGeneration,
    env,
    hooks,
  } = options;

  let resolvedTagOid: string | null = null;
  return runSwitch({
    homeDir,
    repoDir,
    projectId,
    refLabel: releaseId,
    expectedGeneration,
    env,
    hooks,
    resolveTarget: () => {
      if (!RELEASE_ID_STRICT_RE.test(releaseId)) {
        throw new BlockedError(
          'RELEASE_STALE',
          [releaseId, 'invalid release id'],
          `BLOCKED RELEASE_STALE: invalid release id ${releaseId}`,
        );
      }
      const oid = resolveTagOid(repoDir, releaseId, env);
      if (!oid) {
        throw new BlockedError(
          'RELEASE_STALE',
          [releaseId, 'tag missing'],
          `BLOCKED RELEASE_STALE: release tag ${releaseId} does not exist`,
        );
      }
      resolvedTagOid = oid;
      hooks?.afterTagResolved?.();
      let verified;
      try {
        verified = verifyReleaseAtOid({ repoDir, releaseId, tagOid: oid, env });
      } catch (err) {
        throw new BlockedError(
          'RELEASE_STALE',
          [releaseId, err instanceof Error ? err.message : String(err)],
          `BLOCKED RELEASE_STALE: ${releaseId} failed verification`,
        );
      }
      const admission = admitRelease({
        projectId,
        releaseId,
        verified: { body: verified.body, snapshotSha: verified.snapshotSha },
      });
      if (!admission.ok) {
        throw new BlockedError(
          'RELEASE_STALE',
          [releaseId, admission.message],
          `BLOCKED RELEASE_STALE: ${admission.message}`,
        );
      }
      if (verified.snapshotSha !== expectedSnapshotSha) {
        throw new BlockedError(
          'RELEASE_STALE',
          [releaseId, expectedSnapshotSha, verified.snapshotSha],
          `BLOCKED RELEASE_STALE: ${releaseId} snapshot ${verified.snapshotSha} does not match expected ${expectedSnapshotSha}`,
        );
      }
      return { snapshotSha: verified.snapshotSha, ref: releaseId };
    },
    recheckBeforeCommit: () => {
      const currentOid = resolveTagOid(repoDir, releaseId, env);
      if (!currentOid || currentOid !== resolvedTagOid) {
        throw new BlockedError(
          'RELEASE_STALE',
          [releaseId, String(resolvedTagOid), String(currentOid)],
          `BLOCKED RELEASE_STALE: ${releaseId} changed before commit`,
        );
      }
    },
  });
}
