import fs from 'node:fs';
import path from 'node:path';
import { InvalidIdError, InvalidPathError } from './errors.js';

export const PROJECT_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/;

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
 * Follows dangling symlinks via lstat/readlink and handles macOS `/var` -> `/private/var`.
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
