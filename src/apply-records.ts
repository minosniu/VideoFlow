import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { gitStdout } from './git/exec.js';

export interface AppliedRecord {
  target: string;
  oid: string;
  size: number;
  appliedAt: string;
}

export type AppliedRecordsMap = Record<string, AppliedRecord>;

export function appliedRecordKey(item: { sourceSha: string; sourcePath: string; oid: string }): string {
  return `${item.sourceSha}\0${item.sourcePath}\0${item.oid}`;
}

export function appliedRecordsPath(repoDir: string, env?: NodeJS.ProcessEnv): string {
  const gitDir = gitStdout(['rev-parse', '--absolute-git-dir'], { cwd: repoDir, env });
  return path.join(fs.realpathSync(gitDir), 'videoflow', 'applied.json');
}

export function readAppliedRecords(repoDir: string, env?: NodeJS.ProcessEnv): AppliedRecordsMap {
  const filePath = appliedRecordsPath(repoDir, env);
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return {};
    }
    return parsed as AppliedRecordsMap;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return {};
    }
    throw err;
  }
}

export function writeAppliedRecords(
  repoDir: string,
  records: AppliedRecordsMap,
  env?: NodeJS.ProcessEnv,
): void {
  const filePath = appliedRecordsPath(repoDir, env);
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = path.join(dir, `.applied.${randomBytes(6).toString('hex')}.tmp`);
  const data = JSON.stringify(records, null, 2);
  const fd = fs.openSync(tmpPath, 'w', 0o600);
  try {
    fs.writeFileSync(fd, data, 'utf8');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmpPath, filePath);
}

export function upsertAppliedRecords(
  repoDir: string,
  entries: Array<{ key: string; record: AppliedRecord }>,
  env?: NodeJS.ProcessEnv,
): void {
  if (entries.length === 0) return;
  const current = readAppliedRecords(repoDir, env);
  for (const { key, record } of entries) {
    current[key] = record;
  }
  writeAppliedRecords(repoDir, current, env);
}

export function removeAppliedRecords(
  repoDir: string,
  keys: string[],
  env?: NodeJS.ProcessEnv,
): void {
  if (keys.length === 0) return;
  const current = readAppliedRecords(repoDir, env);
  let changed = false;
  for (const k of keys) {
    if (Object.prototype.hasOwnProperty.call(current, k)) {
      delete current[k];
      changed = true;
    }
  }
  if (changed) {
    writeAppliedRecords(repoDir, current, env);
  }
}

export function removeAppliedRecordsByTargets(
  repoDir: string,
  targets: Iterable<string>,
  env?: NodeJS.ProcessEnv,
): void {
  const targetSet = new Set(targets);
  if (targetSet.size === 0) return;
  const current = readAppliedRecords(repoDir, env);
  let changed = false;
  for (const [k, rec] of Object.entries(current)) {
    if (rec && targetSet.has(rec.target)) {
      delete current[k];
      changed = true;
    }
  }
  if (changed) {
    writeAppliedRecords(repoDir, current, env);
  }
}
