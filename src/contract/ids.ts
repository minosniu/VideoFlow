import { InvalidIdError } from '../errors.js';
import {
  GIT_COMMIT_SHA_PATTERN,
  PROJECT_ID_PATTERN,
  assertGitCommitSha,
  assertProjectId,
} from '../paths.js';

export const CONTRACT_FORMAT = 1 as const;

export const ATTEMPT_ID_PATTERN = /^[a-z0-9][a-z0-9-]*$/;
export const CHANGE_ID_PATTERN = /^[a-z0-9][a-z0-9-]*$/;
export const RUN_ID_PATTERN = /^[a-z0-9][a-z0-9._-]*$/;
export const TASK_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/;
export const EVENT_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._:-]*$/;
export const AUTHORIZATION_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/;
export const RELEASE_ID_PATTERN = /^V[1-9][0-9]*$/;
export const GIT_BLOB_ID_PATTERN = /^[0-9a-f]{40}$/;
export const LFS_OID_PATTERN = /^sha256:[0-9a-f]{64}$/;
export const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/;

export const EVENT_ACTIONS = [
  'generate',
  'import',
  'reference',
  'copy',
  'rename',
  'derive',
  'replace',
  'delete',
] as const;

export type EventAction = (typeof EVENT_ACTIONS)[number];

export const NATIVE_STAGES = [
  'research',
  'proposal',
  'script',
  'scene_plan',
  'assets',
  'edit',
  'compose',
  'publish',
] as const;

export type NativeStage = (typeof NATIVE_STAGES)[number];

export const COMPONENT_ROLES = [
  'visual',
  'narration',
  'music',
  'subtitle',
  'sfx',
  'mix',
  'final',
  'export',
  'other',
] as const;

export type ComponentRole = (typeof COMPONENT_ROLES)[number];

function assertPattern(id: string, pattern: RegExp, label: string): void {
  if (!pattern.test(id) || id.includes('..') || id.includes('/') || id.includes('\\')) {
    throw new InvalidIdError(`Invalid ${label} "${id}".`);
  }
}

export function assertAttemptId(id: string): void {
  assertPattern(id, ATTEMPT_ID_PATTERN, 'attemptId');
}

export function assertChangeId(id: string): void {
  assertPattern(id, CHANGE_ID_PATTERN, 'changeId');
}

export function assertRunId(id: string): void {
  assertPattern(id, RUN_ID_PATTERN, 'runId');
}

export function assertTaskId(id: string): void {
  assertPattern(id, TASK_ID_PATTERN, 'taskId');
}

export function assertEventId(id: string): void {
  if (!EVENT_ID_PATTERN.test(id)) {
    throw new InvalidIdError(`Invalid eventId "${id}".`);
  }
}

export function assertAuthorizationId(id: string): void {
  assertPattern(id, AUTHORIZATION_ID_PATTERN, 'authorizationId');
}

export function assertReleaseId(id: string): void {
  if (!RELEASE_ID_PATTERN.test(id)) {
    throw new InvalidIdError(
      `Invalid releaseId "${id}". Use V followed by a positive integer, for example V1.`,
    );
  }
}

export function assertLfsOid(value: string): void {
  if (!LFS_OID_PATTERN.test(value)) {
    throw new InvalidIdError(
      `Invalid LFS OID "${value}". Use sha256: followed by 64 lowercase hex characters.`,
    );
  }
}

export function assertSha256Hex(value: string): void {
  if (!SHA256_HEX_PATTERN.test(value)) {
    throw new InvalidIdError(`Invalid SHA-256 "${value}". Use 64 lowercase hex characters.`);
  }
}

export function assertGitBlobId(value: string): void {
  if (!GIT_BLOB_ID_PATTERN.test(value)) {
    throw new InvalidIdError(`Invalid Git blob ID "${value}". Use 40 lowercase hex characters.`);
  }
}

export {
  GIT_COMMIT_SHA_PATTERN,
  PROJECT_ID_PATTERN,
  assertGitCommitSha,
  assertProjectId,
};
