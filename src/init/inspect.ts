import fs from 'node:fs';
import path from 'node:path';
import { runGit } from '../git/exec.js';
import { compareRepoPaths } from '../git/lfs-policy.js';
import type { InitFinding } from './report.js';

const FORBIDDEN_GIT_ENVS = [
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_COMMON_DIR',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
] as const;

export interface ToolInfo {
  gitVersion?: string;
  lfsVersion?: string;
  blockers: InitFinding[];
}

export function inspectTools(env: NodeJS.ProcessEnv = process.env): ToolInfo {
  const blockers: InitFinding[] = [];
  let gitVersion: string | undefined;
  let lfsVersion: string | undefined;

  const gitRes = runGit(['--version'], { cwd: process.cwd(), env, allowFail: true });
  if (gitRes.status !== 0) {
    blockers.push({ code: 'MISSING_TOOL', message: 'git is not installed or not in PATH.' });
  } else {
    const m = gitRes.stdout.match(/(\d+)\.(\d+)(?:\.(\d+))?/);
    gitVersion = m ? m[0] : gitRes.stdout.trim();
  }

  const lfsRes = runGit(['lfs', 'version'], { cwd: process.cwd(), env, allowFail: true });
  if (lfsRes.status !== 0) {
    blockers.push({ code: 'MISSING_TOOL', message: 'git-lfs is not installed or not in PATH.' });
  } else {
    const m = lfsRes.stdout.match(/git-lfs\/([\d.]+)/);
    lfsVersion = m?.[1] ?? lfsRes.stdout.trim();
  }

  return {
    ...(gitVersion ? { gitVersion } : {}),
    ...(lfsVersion ? { lfsVersion } : {}),
    blockers,
  };
}

export function isGitAtLeast228(version: string | undefined): boolean {
  if (!version) return false;
  const m = version.match(/^(\d+)\.(\d+)/);
  if (!m) return false;
  const major = Number(m[1]);
  const minor = Number(m[2]);
  return major > 2 || (major === 2 && minor >= 28);
}

export function checkGitEnvOverrides(env: NodeJS.ProcessEnv = process.env): InitFinding[] {
  const blockers: InitFinding[] = [];
  for (const name of FORBIDDEN_GIT_ENVS) {
    if (env[name]) {
      blockers.push({
        code: 'UNSAFE_GIT_ENV',
        message: `Refusing to run with ${name} set.`,
      });
    }
  }
  return blockers;
}

/**
 * Canonicalize ancestors above target (for macOS /tmp -> /private/tmp).
 * Reject symlinks at the target itself or inside it.
 */
export function resolveTargetPath(rawTarget: string): { canonical: string; exists: boolean; blockers: InitFinding[] } {
  const abs = path.resolve(rawTarget);
  const blockers: InitFinding[] = [];

  if (fs.existsSync(abs)) {
    const lst = fs.lstatSync(abs);
    if (lst.isSymbolicLink()) {
      blockers.push({ code: 'UNSAFE_TARGET', path: rawTarget, message: 'Target directory must not be a symlink.' });
      return { canonical: abs, exists: true, blockers };
    }
    if (!lst.isDirectory()) {
      blockers.push({ code: 'UNSAFE_TARGET', path: rawTarget, message: 'Target path exists and is not a directory.' });
      return { canonical: abs, exists: true, blockers };
    }
    return { canonical: fs.realpathSync(abs), exists: true, blockers };
  }

  // Find nearest existing ancestor
  const missingParts: string[] = [];
  let cur = abs;
  while (!fs.existsSync(cur)) {
    const parent = path.dirname(cur);
    if (parent === cur) break;
    missingParts.unshift(path.basename(cur));
    cur = parent;
  }
  const canonicalAncestor = fs.existsSync(cur) ? fs.realpathSync(cur) : cur;
  return {
    canonical: path.join(canonicalAncestor, ...missingParts),
    exists: false,
    blockers,
  };
}

export interface RepoInspection {
  exists: boolean;
  isRepo: boolean;
  unborn: boolean;
  branch: string;
  dirty: boolean;
  dirtyReasons: string[];
  trackedFiles: Set<string>;
  blockers: InitFinding[];
}

export function inspectRepoState(canonicalTarget: string, targetExists: boolean, env: NodeJS.ProcessEnv = process.env): RepoInspection {
  const blockers: InitFinding[] = [];
  const trackedFiles = new Set<string>();
  const dirtyReasons: string[] = [];

  if (!targetExists) {
    return { exists: false, isRepo: false, unborn: true, branch: 'main', dirty: false, dirtyReasons, trackedFiles, blockers };
  }

  const rev = runGit(
    ['rev-parse', '--is-bare-repository', '--show-toplevel', '--absolute-git-dir', '--git-common-dir'],
    { cwd: canonicalTarget, env, allowFail: true },
  );

  if (rev.status !== 0) {
    return { exists: true, isRepo: false, unborn: true, branch: 'main', dirty: false, dirtyReasons, trackedFiles, blockers };
  }

  const lines = rev.stdout.trim().split('\n');
  const isBare = lines[0] === 'true';
  const toplevel = lines[1] ? fs.realpathSync(lines[1]) : '';
  const gitDir = lines[2] ? path.resolve(lines[2]) : '';
  const commonDir = lines[3] ? path.resolve(canonicalTarget, lines[3]) : '';

  if (isBare) {
    blockers.push({ code: 'UNSAFE_TARGET', path: canonicalTarget, message: 'Bare repositories are not supported.' });
    return { exists: true, isRepo: true, unborn: true, branch: '', dirty: false, dirtyReasons, trackedFiles, blockers };
  }
  if (toplevel && toplevel !== canonicalTarget) {
    blockers.push({
      code: 'UNSAFE_TARGET',
      path: canonicalTarget,
      message: `Target is below another repository root: ${toplevel}.`,
    });
    return { exists: true, isRepo: true, unborn: true, branch: '', dirty: false, dirtyReasons, trackedFiles, blockers };
  }
  if (gitDir && commonDir && fs.realpathSync(gitDir) !== fs.realpathSync(commonDir)) {
    blockers.push({
      code: 'UNSAFE_TARGET',
      path: canonicalTarget,
      message: 'Linked worktrees are not supported.',
    });
    return { exists: true, isRepo: true, unborn: true, branch: '', dirty: false, dirtyReasons, trackedFiles, blockers };
  }

  const headRes = runGit(['rev-parse', '--verify', '-q', 'HEAD'], { cwd: canonicalTarget, env, allowFail: true });
  const unborn = headRes.status !== 0;

  const branchRes = runGit(['symbolic-ref', '--short', '-q', 'HEAD'], { cwd: canonicalTarget, env, allowFail: true });
  const branch = branchRes.status === 0 ? branchRes.stdout.trim() : '(detached)';

  const lsFiles = runGit(['ls-files', '-z'], { cwd: canonicalTarget, env, allowFail: true });
  if (lsFiles.status === 0) {
    for (const f of lsFiles.stdout.split('\0')) {
      if (f) trackedFiles.add(f);
    }
  }

  // Dirty checks without `git status`
  const cachedDiff = runGit(['diff', '--cached', '--name-only', '-z'], { cwd: canonicalTarget, env, allowFail: true });
  if (cachedDiff.status === 0) {
    for (const f of cachedDiff.stdout.split('\0').filter(Boolean)) {
      dirtyReasons.push(`staged: ${f}`);
    }
  }
  const workDiff = runGit(['diff', '--name-only', '-z'], { cwd: canonicalTarget, env, allowFail: true });
  if (workDiff.status === 0) {
    for (const f of workDiff.stdout.split('\0').filter(Boolean)) {
      dirtyReasons.push(`modified: ${f}`);
    }
  }
  const unmerged = runGit(['ls-files', '-u', '-z'], { cwd: canonicalTarget, env, allowFail: true });
  if (unmerged.status === 0 && unmerged.stdout.length > 0) {
    dirtyReasons.push('unmerged entries present');
  }
  for (const marker of ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'rebase-merge', 'rebase-apply']) {
    const pRes = runGit(['rev-parse', '--git-path', marker], { cwd: canonicalTarget, env, allowFail: true });
    if (pRes.status === 0) {
      const markerPath = path.resolve(canonicalTarget, pRes.stdout.trim());
      if (fs.existsSync(markerPath)) {
        dirtyReasons.push(`in-progress operation: ${marker}`);
      }
    }
  }

  return {
    exists: true,
    isRepo: true,
    unborn,
    branch,
    dirty: dirtyReasons.length > 0,
    dirtyReasons,
    trackedFiles,
    blockers,
  };
}

export function scanRegularFiles(root: string): string[] {
  const results: string[] = [];
  if (!fs.existsSync(root)) return results;

  function walk(dir: string, relPrefix: string): void {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.name === '.git') continue;
      const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      const full = path.join(dir, entry.name);
      const lst = fs.lstatSync(full);
      if (lst.isSymbolicLink()) continue;
      if (lst.isDirectory()) {
        // Skip nested git repos
        if (fs.existsSync(path.join(full, '.git'))) continue;
        walk(full, rel);
      } else if (lst.isFile()) {
        results.push(rel);
      }
    }
  }

  walk(root, '');
  results.sort(compareRepoPaths);
  return results;
}
