import fs from 'node:fs';
import path from 'node:path';
import { validateAuthorization, validateReceipt } from '../contract/index.js';
import type { AuthorizationRecord, ReceiptRecord } from '../contract/types.js';
import { BlockedError, EXIT_CODE, VideoFlowError } from '../errors.js';
import { listTree, showFileAt } from '../git/index.js';
import { readAuthorizations } from './native.js';

function missingAuthorization(id?: string): never {
  throw new BlockedError(
    'AUTHORIZATION_MISSING',
    [id ?? 'videoflow/authorizations'],
    `BLOCKED AUTHORIZATION_MISSING: ${id ?? 'no authorization record'}`,
  );
}

export function selectAuthorization(
  records: AuthorizationRecord[],
  authorizationId?: string,
): AuthorizationRecord {
  if (records.length === 0) {
    missingAuthorization(authorizationId);
  }
  const record =
    authorizationId === undefined
      ? records[0]!
      : records.find((item) => item.authorizationId === authorizationId);
  if (record === undefined) {
    missingAuthorization(authorizationId);
  }
  return record;
}

export function verifyReceiptProvider(
  receipt: ReceiptRecord,
  authorization: AuthorizationRecord,
): void {
  const provider = receipt.provider?.trim() ?? '';
  if (provider === '') {
    throw new BlockedError(
      'PROVIDER_UNAUTHORIZED',
      [receipt.opId],
      `BLOCKED PROVIDER_UNAUTHORIZED: receipt ${receipt.opId} has no provider`,
    );
  }
  if (!authorization.providers.includes(provider)) {
    throw new BlockedError(
      'PROVIDER_UNAUTHORIZED',
      [provider, receipt.opId],
      `BLOCKED PROVIDER_UNAUTHORIZED: ${provider} is not listed in authorization ${authorization.authorizationId}`,
    );
  }
}

export function verifyReceiptAuthorization(
  repoDir: string,
  receipt: ReceiptRecord,
  authorizationId?: string,
): AuthorizationRecord {
  const authorization = selectAuthorization(readAuthorizations(repoDir), authorizationId);
  verifyReceiptProvider(receipt, authorization);
  return authorization;
}

export function assertRepoProjectId(repoDir: string, projectId: string): void {
  const records = readAuthorizations(repoDir);
  if (records.length === 0) {
    missingAuthorization();
  }
  for (const record of records) {
    if (record.projectId !== projectId) {
      throw new VideoFlowError(
        `--project ${projectId} does not match authorization projectId ${record.projectId}`,
        EXIT_CODE.VALIDATION,
        'VALIDATION',
      );
    }
  }
}

export function listAllWorktreeReceipts(repoDir: string): ReceiptRecord[] {
  const root = path.join(repoDir, 'videoflow', 'receipts');
  if (!fs.existsSync(root)) {
    return [];
  }
  const receipts: ReceiptRecord[] = [];
  for (const runId of fs.readdirSync(root)) {
    const dir = path.join(root, runId);
    if (!fs.statSync(dir).isDirectory()) {
      continue;
    }
    for (const name of fs.readdirSync(dir)) {
      if (!name.endsWith('.json')) {
        continue;
      }
      receipts.push(validateReceipt(JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'))));
    }
  }
  return receipts;
}

export function assertReceiptProviders(
  receipts: ReceiptRecord[],
  authorization: AuthorizationRecord,
): void {
  for (const receipt of receipts) {
    verifyReceiptProvider(receipt, authorization);
  }
}

export function assertWorktreeReceiptProviders(
  repoDir: string,
  receipts: ReceiptRecord[],
  authorizationId?: string,
): AuthorizationRecord {
  const authorization = selectAuthorization(readAuthorizations(repoDir), authorizationId);
  assertReceiptProviders(receipts, authorization);
  return authorization;
}

export function readAuthorizationsAt(
  repoDir: string,
  sha: string,
  env?: NodeJS.ProcessEnv,
): AuthorizationRecord[] {
  return listTree(repoDir, sha, env)
    .filter((rel) => rel.startsWith('videoflow/authorizations/') && rel.endsWith('.json'))
    .map((rel) => validateAuthorization(JSON.parse(showFileAt(repoDir, sha, rel, env))));
}

export function listReceiptsAt(
  repoDir: string,
  sha: string,
  env?: NodeJS.ProcessEnv,
): ReceiptRecord[] {
  return listTree(repoDir, sha, env)
    .filter((rel) => rel.startsWith('videoflow/receipts/') && rel.endsWith('.json'))
    .map((rel) => validateReceipt(JSON.parse(showFileAt(repoDir, sha, rel, env))));
}

export function assertSnapshotReceiptProviders(
  repoDir: string,
  sha: string,
  env?: NodeJS.ProcessEnv,
  authorizationId?: string,
): void {
  const authorization = selectAuthorization(readAuthorizationsAt(repoDir, sha, env), authorizationId);
  assertReceiptProviders(listReceiptsAt(repoDir, sha, env), authorization);
  assertWorktreeReceiptProviders(repoDir, listAllWorktreeReceipts(repoDir), authorizationId);
}
