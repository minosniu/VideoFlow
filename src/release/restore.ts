import fs from 'node:fs';
import path from 'node:path';
import { BlockedError } from '../errors.js';
import {
  cloneRepo,
  installLocalLfs,
  isLfsPath,
  lfsObjectPath,
  listTree,
  lfsPull,
  parseLfsPointer,
  sha256File,
  showFileAt,
} from '../git/index.js';
import { runGit } from '../git/exec.js';

export interface RestoreItem {
  path: string;
  availability: 'present' | 'missing' | 'pointer-only';
  sha256?: string;
}

export interface RestoreCheckResult {
  snapshotSha: string;
  destDir: string;
  items: RestoreItem[];
  missing: string[];
}

export function restoreCheck(options: {
  repoDir: string;
  snapshotSha: string;
  destDir: string;
  env?: NodeJS.ProcessEnv;
}): RestoreCheckResult {
  cloneRepo(options.repoDir, options.destDir, options.env);
  installLocalLfs(options.destDir, options.env);
  runGit(['checkout', '--detach', options.snapshotSha], {
    cwd: options.destDir,
    env: options.env,
  });
  lfsPull(options.destDir, options.env);
  runGit(['lfs', 'checkout'], { cwd: options.destDir, env: options.env });
  const files = listTree(options.destDir, options.snapshotSha, options.env);
  const items: RestoreItem[] = [];
  const missing: string[] = [];
  for (const rel of files) {
    if (!isLfsPath(rel)) {
      continue;
    }
    const abs = path.join(options.destDir, rel);
    const pointerText = showFileAt(options.destDir, options.snapshotSha, rel, options.env);
    const pointer = parseLfsPointer(pointerText);
    if (!fs.existsSync(abs)) {
      items.push({ path: rel, availability: 'missing' });
      missing.push(rel);
      continue;
    }
    const raw = fs.readFileSync(abs);
    const asText = raw.toString('utf8');
    if (parseLfsPointer(asText) !== null && raw.length < 200) {
      items.push({ path: rel, availability: 'pointer-only' });
      missing.push(rel);
      continue;
    }
    const digest = sha256File(abs);
    const objectPath = pointer ? lfsObjectPath(options.destDir, pointer.oid) : '';
    if (
      !pointer ||
      pointer.oid !== digest.oid ||
      pointer.bytes !== digest.bytes ||
      !fs.existsSync(objectPath)
    ) {
      items.push({ path: rel, availability: 'missing' });
      missing.push(rel);
      continue;
    }
    items.push({ path: rel, availability: 'present', sha256: digest.oid });
  }
  if (missing.length > 0) {
    throw new BlockedError(
      'RESTORE_MISSING',
      missing,
      `BLOCKED RESTORE_MISSING: ${missing.join(', ')}`,
    );
  }
  return {
    snapshotSha: options.snapshotSha,
    destDir: options.destDir,
    items,
    missing,
  };
}

export function inspectRestoredMedia(
  destDir: string,
  snapshotSha: string,
  env?: NodeJS.ProcessEnv,
): RestoreItem[] {
  const files = listTree(destDir, snapshotSha, env);
  const items: RestoreItem[] = [];
  for (const rel of files) {
    if (!isLfsPath(rel)) continue;
    const abs = path.join(destDir, rel);
    if (!fs.existsSync(abs)) {
      items.push({ path: rel, availability: 'missing' });
      continue;
    }
    const raw = fs.readFileSync(abs);
    const pointer = parseLfsPointer(showFileAt(destDir, snapshotSha, rel, env));
    if (parseLfsPointer(raw.toString('utf8')) !== null && raw.length < 200) {
      items.push({ path: rel, availability: 'pointer-only' });
      continue;
    }
    if (!pointer || !fs.existsSync(lfsObjectPath(destDir, pointer.oid))) {
      items.push({ path: rel, availability: 'missing' });
      continue;
    }
    items.push({ path: rel, availability: 'present', sha256: sha256File(abs).oid });
  }
  return items;
}
