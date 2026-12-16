import fs from 'node:fs';
import path from 'node:path';
import type { CasDigest } from './types.js';
import {
  HomeInsideRepoError,
  InvalidIdError,
  InvalidPathError,
} from './errors.js';

export const DEFAULT_HOME_DIRNAME = '.videoflow';

export const WORKFLOW_ID_PATTERN = /^[a-z0-9][a-z0-9-]*$/;
export const STAGE_ID_PATTERN = /^[a-z0-9][a-z0-9-]*$/;
export const PROJECT_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/;
export const CAS_DIGEST_PATTERN = /^sha256:[0-9a-f]{64}$/;

export function defaultHomeDir(userHome: string): string {
  return path.join(userHome, DEFAULT_HOME_DIRNAME);
}

/**
 * Resolve a path through the deepest existing ancestor.
 * This follows macOS `/var` → `/private/var` symlinks even when the leaf does not exist.
 */
export function resolveThroughExistingAncestor(inputPath: string): string {
  const absolute = path.resolve(inputPath);
  const missing: string[] = [];
  let current = absolute;

  while (!fs.existsSync(current)) {
    const parent = path.dirname(current);
    missing.unshift(path.basename(current));
    if (parent === current) {
      break;
    }
    current = parent;
  }

  const realBase = fs.existsSync(current) ? fs.realpathSync(current) : current;
  return missing.length === 0 ? realBase : path.join(realBase, ...missing);
}

export function isPathEqualOrInside(child: string, parent: string): boolean {
  const rel = path.relative(parent, child);
  if (rel === '') {
    return true;
  }
  return !rel.startsWith('..') && !path.isAbsolute(rel);
}

export function assertHomeOutsideRepo(homeDir: string, repoDir: string): void {
  const realHome = resolveThroughExistingAncestor(homeDir);
  const realRepo = resolveThroughExistingAncestor(repoDir);
  if (isPathEqualOrInside(realHome, realRepo)) {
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

export function isCasDigest(value: string): value is CasDigest {
  return CAS_DIGEST_PATTERN.test(value);
}

export function assertCasDigest(value: string): asserts value is CasDigest {
  if (!isCasDigest(value)) {
    throw new InvalidIdError(
      `Invalid CasDigest "${value}". Use sha256: followed by 64 lowercase hex characters.`,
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
