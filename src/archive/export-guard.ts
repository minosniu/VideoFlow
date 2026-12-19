import fs from 'node:fs';
import path from 'node:path';
import { BlockedError, InvalidPathError } from '../errors.js';
import { isIgnored } from '../git/repo.js';
import {
  isPathEqualOrInside,
  resolvePathInsideDir,
  resolveThroughExistingAncestor,
} from '../paths.js';
import { walkFiles } from './scan.js';

export function assertExportDirInsideRepo(repoDir: string, exportDir: string): string {
  const realRepo = resolveThroughExistingAncestor(repoDir);
  let resolved: string;
  try {
    resolved = path.isAbsolute(exportDir)
      ? resolveThroughExistingAncestor(exportDir)
      : resolvePathInsideDir(repoDir, exportDir);
  } catch (err) {
    if (err instanceof InvalidPathError) {
      throw new BlockedError(
        'EXPORT_ESCAPE',
        [exportDir],
        `BLOCKED EXPORT_ESCAPE: ${exportDir}`,
      );
    }
    throw err;
  }
  if (!isPathEqualOrInside(resolved, realRepo)) {
    throw new BlockedError(
      'EXPORT_ESCAPE',
      [exportDir],
      `BLOCKED EXPORT_ESCAPE: ${exportDir}`,
    );
  }
  return resolved;
}

export function verifyPublishBundle(
  repoDir: string,
  env?: NodeJS.ProcessEnv,
): { exportPath: string; files: string[] } {
  const logPath = path.join(repoDir, 'artifacts', 'publish_log.json');
  if (!fs.existsSync(logPath)) {
    throw new BlockedError(
      'PUBLISH_LOG_MISSING',
      ['artifacts/publish_log.json'],
      'BLOCKED PUBLISH_LOG_MISSING: artifacts/publish_log.json',
    );
  }
  const log = JSON.parse(fs.readFileSync(logPath, 'utf8')) as {
    entries?: Array<{ export_path?: string }>;
  };
  const exportPath = log.entries?.[0]?.export_path;
  if (typeof exportPath !== 'string' || exportPath.length === 0) {
    throw new BlockedError(
      'EXPORT_PATH_MISSING',
      ['publish_log.entries[0].export_path'],
      'BLOCKED EXPORT_PATH_MISSING',
    );
  }
  const resolved = assertExportDirInsideRepo(repoDir, exportPath);
  const rel = path.relative(fs.realpathSync(repoDir), resolved).split(path.sep).join('/');
  const files = walkFiles(resolved).map((item) => `${rel}/${item}`);
  const ignored = files.filter((item) => isIgnored(repoDir, item, env));
  if (ignored.length > 0) {
    throw new BlockedError(
      'EXPORT_IGNORED',
      ignored,
      `BLOCKED EXPORT_IGNORED: ${ignored.join(', ')}`,
    );
  }
  if (!files.some((item) => item.endsWith('.mp4') || item.endsWith('.MP4'))) {
    throw new BlockedError(
      'EXPORT_VIDEO_MISSING',
      [rel],
      `BLOCKED EXPORT_VIDEO_MISSING: ${rel}`,
    );
  }
  return { exportPath: rel, files };
}
