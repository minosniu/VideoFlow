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

function appendOpLog(
  homeDir: string,
  projectId: string,
  entry: Record<string, unknown>,
): void {
  const file = opLogPath(homeDir, projectId);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(
    file,
    `${JSON.stringify({ ...entry, timestamp: new Date().toISOString() })}\n`,
    'utf8',
  );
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

export interface SwitchWorkspaceOptions {
  homeDir: string;
  repoDir: string;
  projectId: string;
  at: string;
  env?: NodeJS.ProcessEnv;
}

export function switchWorkspace(options: SwitchWorkspaceOptions): ActiveWorkspaceRecord {
  const { homeDir, repoDir, projectId, at, env } = options;
  fs.mkdirSync(projectStateDir(homeDir, projectId), { recursive: true });

  const lock = acquireWriteLock(homeDir, projectId, 'switchWorkspace');
  try {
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

    appendOpLog(homeDir, projectId, {
      op: 'switch',
      phase: 'started',
      ref: at,
      snapshotSha,
      worktreeDir,
    });

    try {
      if (!fs.existsSync(worktreeDir)) {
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
        op: 'switch',
        phase: 'completed',
        ref: at,
        snapshotSha,
        worktreeDir,
      });
      return record;
    } catch (err) {
      appendOpLog(homeDir, projectId, {
        op: 'switch',
        phase: 'failed',
        ref: at,
        snapshotSha,
        error: err instanceof Error ? err.message : String(err),
      });
      throw err;
    }
  } finally {
    releaseWriteLock(homeDir, projectId, lock.token);
  }
}
