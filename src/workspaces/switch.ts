import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { BlockedError } from '../errors.js';
import { runGit } from '../git/exec.js';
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

function writeJsonAtomic(filePath: string, data: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
  fs.renameSync(tmp, filePath);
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

export function switchWorkspace(options: SwitchWorkspaceOptions): ActiveWorkspaceRecord {
  const { homeDir, repoDir, projectId, at, expectedGeneration, env } = options;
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
      ref: at,
      snapshotSha,
      worktreeDir,
    });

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

      const generation = readGeneration(homeDir, projectId);
      const record: ActiveWorkspaceRecord = {
        format: 1,
        projectId,
        mode: 'readonly',
        snapshotSha,
        ref: at,
        worktreeDir,
        generation,
        updatedAt: new Date().toISOString(),
      };
      writeJsonAtomic(activeWorkspacePath(homeDir, projectId), record);
      appendOpLog(homeDir, projectId, {
        opId,
        op: 'switch',
        phase: 'completed',
        ref: at,
        snapshotSha,
        worktreeDir,
      });
      return record;
    } catch (err) {
      appendOpLog(homeDir, projectId, {
        opId,
        op: 'switch',
        phase: 'failed',
        ref: at,
        snapshotSha,
        worktreeDir,
        error: err instanceof Error ? err.message : String(err),
      });
      throw err;
    }
  } finally {
    releaseWriteLock(homeDir, projectId, lock.token);
  }
}
