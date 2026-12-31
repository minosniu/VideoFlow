import fs from 'node:fs';
import path from 'node:path';
import { EXIT_CODE, VideoFlowError } from './errors.js';
import { runGit } from './git/exec.js';

export function assertRepoValue(raw: string, cmd: string): void {
  if (raw.startsWith('-')) {
    throw new VideoFlowError(
      `Invalid --repo value for ${cmd}: "${raw}". If the directory name starts with "-", pass --repo ./-name (for example, --repo ./${raw}).`,
      EXIT_CODE.VALIDATION,
      'INVALID_REPO',
    );
  }
}

export function resolveImplicitWorktreeRoot(cmd: string, cwd = process.cwd()): string {
  const res = runGit(['rev-parse', '--show-toplevel'], { cwd, allowFail: true });
  const top = res.stdout.trim();
  if (res.status !== 0 || !top) {
    throw new VideoFlowError(
      `NOT_WORKTREE_ROOT: ${cmd} requires a Git worktree root, but "${cwd}" is not one. Run from the worktree root or pass --repo <dir>.`,
      EXIT_CODE.VALIDATION,
      'NOT_WORKTREE_ROOT',
    );
  }
  let topReal: string;
  let cwdReal: string;
  try {
    topReal = fs.realpathSync(top);
    cwdReal = fs.realpathSync(cwd);
  } catch {
    throw new VideoFlowError(
      `NOT_WORKTREE_ROOT: ${cmd} requires a Git worktree root, but "${cwd}" could not be resolved. Run from the worktree root or pass --repo <dir>.`,
      EXIT_CODE.VALIDATION,
      'NOT_WORKTREE_ROOT',
    );
  }
  if (topReal !== cwdReal) {
    throw new VideoFlowError(
      `NOT_WORKTREE_ROOT: ${cmd} requires a Git worktree root, but "${cwd}" is not the worktree root. Run from the worktree root or pass --repo <dir>.`,
      EXIT_CODE.VALIDATION,
      'NOT_WORKTREE_ROOT',
    );
  }
  return path.resolve(cwd);
}
