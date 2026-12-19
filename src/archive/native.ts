import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { validateAuthorization } from '../contract/index.js';
import type { AuthorizationRecord } from '../contract/types.js';
import { BlockedError } from '../errors.js';
import { readNativeCheckpoint } from '../openmontage.js';

const GATED_STAGES = new Set(['proposal', 'script', 'scene_plan', 'assets', 'publish']);

export function readAuthorizations(repoDir: string): AuthorizationRecord[] {
  const dir = path.join(repoDir, 'videoflow', 'authorizations');
  if (!fs.existsSync(dir)) {
    return [];
  }
  return fs
    .readdirSync(dir)
    .filter((name) => name.endsWith('.json'))
    .map((name) => validateAuthorization(JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'))));
}

export function readApprovalPolicy(repoDir: string): boolean {
  const logPath = path.join(repoDir, 'decision_log.json');
  if (!fs.existsSync(logPath)) {
    return false;
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(logPath, 'utf8')) as {
      decisions?: Array<{ category?: string; selected?: string }>;
    };
    return (parsed.decisions ?? []).some(
      (item) => item.category === 'approval_policy' && item.selected === 'preauth',
    );
  } catch {
    return false;
  }
}

export function verifyNativeCheckpoint(
  repoDir: string,
  stage: string,
): Record<string, unknown> {
  const checkpoint = readNativeCheckpoint(repoDir, stage);
  if (checkpoint === null) {
    throw new BlockedError(
      'CHECKPOINT_MISSING',
      [`checkpoint_${stage}.json`],
      `BLOCKED CHECKPOINT_MISSING: checkpoint_${stage}.json`,
    );
  }
  const status = checkpoint.status;
  if (status !== 'completed' && status !== 'awaiting_human') {
    throw new BlockedError(
      'CHECKPOINT_STATUS',
      [String(status)],
      `BLOCKED CHECKPOINT_STATUS: ${stage} is ${String(status)}`,
    );
  }
  if (GATED_STAGES.has(stage) && status === 'completed' && checkpoint.human_approved !== true) {
    throw new BlockedError(
      'CHECKPOINT_UNAPPROVED',
      [stage],
      `BLOCKED CHECKPOINT_UNAPPROVED: ${stage} completed without human_approved`,
    );
  }
  return checkpoint;
}

export function verifyAuthorizationScope(
  repoDir: string,
  stage: string,
  authorizationId?: string,
): AuthorizationRecord {
  const records = readAuthorizations(repoDir);
  if (records.length === 0) {
    throw new BlockedError(
      'AUTHORIZATION_MISSING',
      ['videoflow/authorizations'],
      'BLOCKED AUTHORIZATION_MISSING: no authorization record',
    );
  }
  const record =
    authorizationId === undefined
      ? records[0]!
      : records.find((item) => item.authorizationId === authorizationId);
  if (record === undefined) {
    throw new BlockedError(
      'AUTHORIZATION_MISSING',
      [authorizationId ?? ''],
      `BLOCKED AUTHORIZATION_MISSING: ${authorizationId}`,
    );
  }
  if (!record.scope.includes(stage) && stage !== 'init') {
    throw new BlockedError(
      'AUTHORIZATION_SCOPE',
      [stage],
      `BLOCKED AUTHORIZATION_SCOPE: ${stage} is outside the authorized scope`,
    );
  }
  return record;
}

export function assertNoNativeWrites(before: Map<string, string>, repoDir: string): void {
  for (const [rel, digest] of before) {
    const abs = path.join(repoDir, rel);
    if (!fs.existsSync(abs)) {
      throw new BlockedError('NATIVE_MUTATION', [rel], `BLOCKED NATIVE_MUTATION: ${rel} disappeared`);
    }
    const now = fs.readFileSync(abs);
    const current = digestBuffer(now);
    if (current !== digest) {
      throw new BlockedError('NATIVE_MUTATION', [rel], `BLOCKED NATIVE_MUTATION: ${rel} changed`);
    }
  }
}

function digestBuffer(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex');
}

export function snapshotNativeFiles(repoDir: string): Map<string, string> {
  const out = new Map<string, string>();
  if (!fs.existsSync(repoDir)) {
    return out;
  }
  for (const name of fs.readdirSync(repoDir)) {
    if (
      name === 'decision_log.json' ||
      name === 'project.json' ||
      (name.startsWith('checkpoint_') && name.endsWith('.json'))
    ) {
      const abs = path.join(repoDir, name);
      if (fs.statSync(abs).isFile()) {
        out.set(name, digestBuffer(fs.readFileSync(abs)));
      }
    }
  }
  return out;
}
