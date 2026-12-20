import fs from 'node:fs';
import path from 'node:path';
import { validateIdentity, validateStageRecord } from '../contract/index.js';
import type { IdentityRecord, StageRecord } from '../contract/types.js';
import { BlockedError } from '../errors.js';
import { listTree, pathExistsAt, showFileAt } from '../git/index.js';
import { listIdentityRecordsWithIssuesAt } from './identity-order.js';

export function readJsonAt(
  repoDir: string,
  sha: string,
  relPath: string,
  env?: NodeJS.ProcessEnv,
): unknown | null {
  if (!pathExistsAt(repoDir, sha, relPath, env)) {
    return null;
  }
  return JSON.parse(showFileAt(repoDir, sha, relPath, env)) as unknown;
}

export function readWorktreeJson(repoDir: string, relPath: string): unknown | null {
  const abs = path.join(repoDir, relPath);
  if (!fs.existsSync(abs)) {
    return null;
  }
  return JSON.parse(fs.readFileSync(abs, 'utf8')) as unknown;
}

export function listStageRecordsAt(
  repoDir: string,
  sha: string,
  env?: NodeJS.ProcessEnv,
): StageRecord[] {
  return listTree(repoDir, sha, env)
    .filter((rel) => rel.startsWith('videoflow/stages/') && rel.endsWith('.json'))
    .map((rel) => validateStageRecord(readJsonAt(repoDir, sha, rel, env)));
}

export function listIdentityRecordsAt(
  repoDir: string,
  sha: string,
  env?: NodeJS.ProcessEnv,
): IdentityRecord[] {
  const { records, issues } = listIdentityRecordsWithIssuesAt(repoDir, sha, env);
  if (issues.length > 0) {
    throw new BlockedError(
      'IDENTITY_RECORD_INVALID',
      issues.map((i) => i.file),
      `BLOCKED IDENTITY_RECORD_INVALID: ${issues[0]!.file}: ${issues[0]!.message}`,
    );
  }
  return records;
}

export function listWorktreeStageRecords(repoDir: string): StageRecord[] {
  const dir = path.join(repoDir, 'videoflow', 'stages');
  if (!fs.existsSync(dir)) {
    return [];
  }
  return fs
    .readdirSync(dir)
    .filter((name) => name.endsWith('.json'))
    .map((name) =>
      validateStageRecord(JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'))),
    );
}

export function latestIdentity(
  repoDir: string,
  changeId: string,
): IdentityRecord | null {
  const dir = path.join(repoDir, 'videoflow', 'identity', changeId);
  if (!fs.existsSync(dir)) {
    return null;
  }
  const files = fs.readdirSync(dir).filter((name) => name.endsWith('.json')).sort();
  const last = files[files.length - 1];
  if (last === undefined) {
    return null;
  }
  return validateIdentity(JSON.parse(fs.readFileSync(path.join(dir, last), 'utf8')));
}
