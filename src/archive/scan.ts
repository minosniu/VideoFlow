import fs from 'node:fs';
import path from 'node:path';
import { BlockedError } from '../errors.js';
import {
  isExcludedPath,
  isLfsPath,
  isSecretPath,
  lfsObjectPath,
  parseLfsPointer,
  sha256File,
} from '../git/lfs.js';
import { isIgnored, listChangedPaths } from '../git/repo.js';

export function walkFiles(rootDir: string, current = rootDir, out: string[] = []): string[] {
  if (!fs.existsSync(current)) {
    return out;
  }
  for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
    if (entry.name === '.git') continue;
    const abs = path.join(current, entry.name);
    const rel = path.relative(rootDir, abs).split(path.sep).join('/');
    if (entry.isDirectory()) {
      walkFiles(rootDir, abs, out);
    } else if (entry.isFile() || entry.isSymbolicLink()) {
      out.push(rel);
    }
  }
  return out;
}

export function scanMediaProblems(repoDir: string, env?: NodeJS.ProcessEnv): string[] {
  const problems: string[] = [];
  for (const rel of walkFiles(repoDir)) {
    if (!isLfsPath(rel)) continue;
    if (isSecretPath(rel) || isExcludedPath(rel)) continue;
    if (isIgnored(repoDir, rel, env)) {
      problems.push(rel);
    }
  }
  return problems;
}

export function scanTamperedLfs(repoDir: string): string[] {
  const problems: string[] = [];
  for (const rel of walkFiles(repoDir)) {
    if (!isLfsPath(rel)) continue;
    if (isSecretPath(rel) || isExcludedPath(rel)) continue;
    const abs = path.join(repoDir, rel);
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) continue;
    const raw = fs.readFileSync(abs);
    if (parseLfsPointer(raw.toString('utf8')) !== null && raw.length < 200) {
      continue;
    }
    const digest = sha256File(abs);
    const objectPath = lfsObjectPath(repoDir, digest.oid);
    if (!fs.existsSync(objectPath)) continue;
    const objectDigest = sha256File(objectPath);
    if (objectDigest.oid !== digest.oid || objectDigest.bytes !== digest.bytes) {
      problems.push(rel);
    }
  }
  return problems;
}

export function unexpectedChanges(
  repoDir: string,
  allowed: Set<string>,
  env?: NodeJS.ProcessEnv,
): string[] {
  return listChangedPaths(repoDir, env).filter((rel) => {
    if (allowed.has(rel)) return false;
    if (rel.startsWith('.git/')) return false;
    if (isExcludedPath(rel) || isSecretPath(rel)) return false;
    return true;
  });
}

export function assertNoSecretStaging(paths: string[]): void {
  const secrets = paths.filter((rel) => isSecretPath(rel) || isExcludedPath(rel));
  if (secrets.length > 0) {
    throw new BlockedError(
      'SECRET_OR_EXCLUDED',
      secrets,
      `BLOCKED SECRET_OR_EXCLUDED: ${secrets.join(', ')}`,
    );
  }
}
