import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export interface RepoValidationResult {
  ok: boolean;
  repoDir?: string;
  error?: string;
}

/**
 * Validates that targetPath is a directory and is the exact toplevel of a Git repository
 * (including linked worktrees). Never falls back to a parent directory.
 */
export function validateRepoPath(targetPath: string): RepoValidationResult {
  if (!targetPath || typeof targetPath !== 'string') {
    return { ok: false, error: 'Repository path is empty.' };
  }
  const resolved = path.resolve(targetPath);
  let st: fs.Stats;
  try {
    st = fs.statSync(resolved);
  } catch {
    return { ok: false, error: `Path does not exist: ${resolved}` };
  }
  if (!st.isDirectory()) {
    return { ok: false, error: `Path is not a directory: ${resolved}` };
  }
  try {
    const toplevel = execFileSync('git', ['rev-parse', '--show-toplevel'], {
      cwd: resolved,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
    const realTarget = fs.realpathSync(resolved);
    const realTop = fs.realpathSync(toplevel);
    if (realTarget !== realTop) {
      return {
        ok: false,
        error: `Select the repository root (${realTop}), not a subdirectory.`,
      };
    }
    return { ok: true, repoDir: realTop };
  } catch {
    return { ok: false, error: `Not a Git repository: ${resolved}` };
  }
}

export interface ActiveRepoSession {
  gen: number;
  repoDir: string;
  name: string;
  port: number;
}

export class RepoSessionState {
  private currentGen = 0;
  private active: ActiveRepoSession | null = null;

  nextGeneration(): number {
    this.currentGen += 1;
    return this.currentGen;
  }

  getGeneration(): number {
    return this.currentGen;
  }

  isCurrent(gen: number): boolean {
    return gen === this.currentGen;
  }

  getActive(): ActiveRepoSession | null {
    return this.active ? { ...this.active } : null;
  }

  commitActive(gen: number, repoDir: string, port: number): boolean {
    if (!this.isCurrent(gen)) return false;
    this.active = {
      gen,
      repoDir,
      name: path.basename(repoDir),
      port,
    };
    return true;
  }

  clear(gen?: number): void {
    if (gen !== undefined && !this.isCurrent(gen)) return;
    this.active = null;
  }
}
