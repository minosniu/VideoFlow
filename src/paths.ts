import fs from 'node:fs';
import path from 'node:path';
import {
  HomeInsideRepoError,
  InvalidIdError,
  InvalidPathError,
} from './errors.js';

export type ContentDigest = `sha256:${string}`;

export const DEFAULT_HOME_DIRNAME = '.videoflow';
export const CHECKOUT_PROJECTS_DIRNAME = 'projects';

export const WORKFLOW_ID_PATTERN = /^[a-z0-9][a-z0-9-]*$/;
export const STAGE_ID_PATTERN = /^[a-z0-9][a-z0-9-]*$/;
export const PROJECT_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/;
export const CAS_DIGEST_PATTERN = /^sha256:[0-9a-f]{64}$/;
export const GIT_COMMIT_SHA_PATTERN = /^[0-9a-f]{40}$/;

export function defaultHomeDir(userHome: string): string {
  return path.join(userHome, DEFAULT_HOME_DIRNAME);
}

export function checkoutProjectsDir(checkoutRoot: string): string {
  return path.join(path.resolve(checkoutRoot), CHECKOUT_PROJECTS_DIRNAME);
}

export function checkoutProjectRepoDir(checkoutRoot: string, projectId: string): string {
  assertProjectId(projectId);
  return path.join(checkoutProjectsDir(checkoutRoot), projectId);
}

function isEnoent(err: unknown): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    'code' in err &&
    (err as NodeJS.ErrnoException).code === 'ENOENT'
  );
}

/**
 * Resolve a path through the deepest existing ancestor.
 * Follows dangling symlinks via lstat/readlink (existsSync cannot see them)
 * and macOS `/var` → `/private/var` even when the leaf does not exist.
 */
export function resolveThroughExistingAncestor(
  inputPath: string,
  seen: Set<string> = new Set(),
): string {
  const absolute = path.resolve(inputPath);
  if (seen.has(absolute)) {
    throw new InvalidPathError(`Symlink loop at ${absolute}`);
  }

  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(absolute);
  } catch (err) {
    if (!isEnoent(err)) {
      throw err;
    }
    const parent = path.dirname(absolute);
    if (parent === absolute) {
      return absolute;
    }
    return path.join(
      resolveThroughExistingAncestor(parent, seen),
      path.basename(absolute),
    );
  }

  if (stat.isSymbolicLink()) {
    seen.add(absolute);
    const target = fs.readlinkSync(absolute);
    const parentDir = path.dirname(absolute);
    let resolvedParent: string;
    try {
      // Relative symlink targets must be resolved against the canonical
      // parent path. path.resolve(dirname(symlink), target) walks `..`
      // against the un-canonicalized parent, which is wrong when that
      // parent is itself a symlink.
      resolvedParent = fs.realpathSync(parentDir);
    } catch {
      resolvedParent = resolveThroughExistingAncestor(parentDir, seen);
    }
    const next = path.resolve(resolvedParent, target);
    return resolveThroughExistingAncestor(next, seen);
  }

  return fs.realpathSync(absolute);
}

export function isPathEqualOrInside(child: string, parent: string): boolean {
  const rel = path.relative(parent, child);
  if (rel === '') {
    return true;
  }
  return (
    rel !== '..' &&
    !rel.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(rel)
  );
}

export function assertHomeOutsideRepo(homeDir: string, repoDir: string): void {
  const realRepo = resolveThroughExistingAncestor(repoDir);
  const realHome = resolveThroughExistingAncestor(homeDir);
  const absoluteHome = path.resolve(homeDir);
  if (isPathEqualOrInside(realHome, realRepo) || isPathEqualOrInside(absoluteHome, realRepo)) {
    throw new HomeInsideRepoError(realHome, realRepo);
  }
}

export function assertWorkflowId(id: string): void {
  if (!WORKFLOW_ID_PATTERN.test(id)) {
    throw new InvalidIdError(
      `Invalid workflowId "${id}". Use lowercase letters, digits, and internal hyphens only.`,
    );
  }
}

export function assertStageId(id: string): void {
  if (!STAGE_ID_PATTERN.test(id)) {
    throw new InvalidIdError(
      `Invalid stageId "${id}". Use lowercase letters, digits, and internal hyphens only.`,
    );
  }
}

export function assertProjectId(id: string): void {
  if (
    !PROJECT_ID_PATTERN.test(id) ||
    id.includes('..') ||
    id.includes('/') ||
    id.includes('\\')
  ) {
    throw new InvalidIdError(
      `Invalid projectId "${id}". Use letters, digits, ".", "_", or "-" and do not start with ".".`,
    );
  }
}

export function isCasDigest(value: string): value is ContentDigest {
  return CAS_DIGEST_PATTERN.test(value);
}

export function assertCasDigest(value: string): asserts value is ContentDigest {
  if (!isCasDigest(value)) {
    throw new InvalidIdError(
      `Invalid content digest "${value}". Use sha256: followed by 64 lowercase hex characters.`,
    );
  }
}

export function assertGitCommitSha(value: string): void {
  if (!GIT_COMMIT_SHA_PATTERN.test(value)) {
    throw new InvalidIdError(
      `Invalid Git commit SHA "${value}". Use 40 lowercase hex characters.`,
    );
  }
}

export function assertPosixRelativePath(relPath: string): string {
  if (relPath.length === 0) {
    throw new InvalidPathError('Path must be a non-empty POSIX relative path.');
  }
  if (relPath.includes('\0')) {
    throw new InvalidPathError('Path must not contain a null byte.');
  }
  if (relPath.includes('\\')) {
    throw new InvalidPathError('Path must use POSIX / separators.');
  }
  if (relPath.startsWith('/')) {
    throw new InvalidPathError(
      `Path must be relative. Do not use an absolute path: ${relPath}`,
    );
  }

  const segments = relPath.split('/');
  for (const segment of segments) {
    if (segment.length === 0) {
      throw new InvalidPathError(
        `Path must not contain empty segments: ${relPath}`,
      );
    }
    if (segment === '..') {
      throw new InvalidPathError(`Path must not contain .. segments: ${relPath}`);
    }
  }

  const normalized = segments.filter((segment) => segment !== '.').join('/');
  if (normalized.length === 0) {
    throw new InvalidPathError('Path must be a non-empty POSIX relative path.');
  }
  return normalized;
}

export function resolvePathInsideDir(rootDir: string, relPath: string): string {
  const normalized = assertPosixRelativePath(relPath);
  const realRoot = resolveThroughExistingAncestor(rootDir);
  const candidate = path.join(realRoot, normalized);
  const resolved = resolveThroughExistingAncestor(candidate);
  if (!isPathEqualOrInside(resolved, realRoot)) {
    throw new InvalidPathError(
      `Path escapes the workspace: ${relPath} -> ${resolved}`,
    );
  }
  return resolved;
}
