import { execFileSync } from 'node:child_process';
import { BlockedError } from '../errors.js';
import {
  approvalOpKey,
  claimApprovalComment,
  matchApprovalComment,
  readApprovalCodeLink,
  type ApprovalCredential,
  type ApprovalDecisionType,
} from './approval.js';

export interface MulticaComment {
  id: string;
  author_id: string;
  author_type: string;
  content: string;
  revision?: number;
  deleted_at?: string | null;
  created_at?: string;
  updated_at?: string;
}

const DEFAULT_TIMEOUT_MS = 15_000;
const CLOCK_SKEW_MS = 60_000;

export function fetchIssueComments(options: {
  issueRef: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
}): MulticaComment[] {
  const env = options.env ?? process.env;
  const cli = env.MULTICA_CLI_PATH || 'multica';
  let raw: string;
  try {
    raw = execFileSync(
      cli,
      ['issue', 'comment', 'list', options.issueRef, '--full', '--compact', '--output', 'json'],
      {
        env,
        encoding: 'utf8',
        timeout: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
  } catch (err) {
    throw new BlockedError(
      'APPROVAL_SOURCE_UNAVAILABLE',
      [options.issueRef],
      `BLOCKED APPROVAL_SOURCE_UNAVAILABLE: failed to read comments via ${cli}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    throw new BlockedError(
      'APPROVAL_SOURCE_INVALID_JSON',
      [options.issueRef],
      `BLOCKED APPROVAL_SOURCE_INVALID_JSON: comment list output is not valid JSON`,
    );
  }
  if (!Array.isArray(parsed)) {
    throw new BlockedError(
      'APPROVAL_SOURCE_INVALID_JSON',
      [options.issueRef],
      `BLOCKED APPROVAL_SOURCE_INVALID_JSON: expected an array of comments`,
    );
  }
  return parsed as MulticaComment[];
}

export function verifyDirectApproval(options: {
  homeDir: string;
  issueRef: string;
  taskId: string;
  code: string;
  decisionType: ApprovalDecisionType;
  digest: string;
  authorizedAuthors: string[];
  commentId?: string;
  env?: NodeJS.ProcessEnv;
  now?: Date;
  requireCodeLink?: boolean;
}): ApprovalCredential {
  if (options.authorizedAuthors.length === 0) {
    throw new BlockedError(
      'APPROVAL_AUTHORIZED_AUTHORS_MISSING',
      [options.issueRef],
      'BLOCKED APPROVAL_AUTHORIZED_AUTHORS_MISSING: VF_AUTHORIZED_AUTHORS must be configured',
    );
  }

  const link = readApprovalCodeLink({
    stateDir: options.homeDir,
    issueRef: options.issueRef,
    code: options.code,
  });
  if (options.requireCodeLink !== false) {
    if (!link) {
      throw new BlockedError(
        'APPROVAL_CODE_LINK_MISSING',
        [options.code, options.issueRef],
        `BLOCKED APPROVAL_CODE_LINK_MISSING: code ${options.code} is not linked to any digest on ${options.issueRef}`,
      );
    }
    if (link.digest !== options.digest || link.taskId !== options.taskId) {
      throw new BlockedError(
        'APPROVAL_DIGEST_MISMATCH',
        [link.digest, options.digest],
        `BLOCKED APPROVAL_DIGEST_MISMATCH: code ${options.code} is linked to ${link.digest}, expected ${options.digest}`,
      );
    }
  }

  const comments = fetchIssueComments({
    issueRef: options.issueRef,
    ...(options.env ? { env: options.env } : {}),
  });

  const candidates = options.commentId
    ? comments.filter((c) => c.id === options.commentId)
    : comments.filter(
        (c) =>
          !c.deleted_at &&
          c.author_type === 'member' &&
          options.authorizedAuthors.includes(c.author_id) &&
          matchApprovalComment(c.content, options.code),
      );

  if (candidates.length === 0) {
    throw new BlockedError(
      'APPROVAL_COMMENT_NOT_FOUND',
      [options.commentId ?? options.code],
      `BLOCKED APPROVAL_COMMENT_NOT_FOUND: no matching approval comment for ${options.code}`,
    );
  }

  const comment = candidates[candidates.length - 1]!;
  if (comment.deleted_at) {
    throw new BlockedError(
      'APPROVAL_COMMENT_DELETED',
      [comment.id],
      `BLOCKED APPROVAL_COMMENT_DELETED: ${comment.id}`,
    );
  }
  if (typeof comment.revision === 'number' && comment.revision > 1) {
    throw new BlockedError(
      'APPROVAL_COMMENT_EDITED',
      [comment.id, String(comment.revision)],
      `BLOCKED APPROVAL_COMMENT_EDITED: ${comment.id} revision=${comment.revision}`,
    );
  }
  if (comment.author_type !== 'member') {
    throw new BlockedError(
      'APPROVAL_NON_MEMBER_AUTHOR',
      [String(comment.author_type)],
      `BLOCKED APPROVAL_NON_MEMBER_AUTHOR: ${String(comment.author_type)}`,
    );
  }
  if (!options.authorizedAuthors.includes(comment.author_id)) {
    throw new BlockedError(
      'APPROVAL_UNAUTHORIZED_AUTHOR',
      [comment.author_id],
      `BLOCKED APPROVAL_UNAUTHORIZED_AUTHOR: ${comment.author_id}`,
    );
  }
  if (!matchApprovalComment(comment.content, options.code)) {
    throw new BlockedError(
      'APPROVAL_EXACT_MATCH_REQUIRED',
      [options.code],
      `BLOCKED APPROVAL_EXACT_MATCH_REQUIRED: comment must be exact approval for ${options.code}`,
    );
  }
  if (link && comment.created_at) {
    const commentMs = Date.parse(comment.created_at);
    const linkMs = Date.parse(link.createdAt);
    if (Number.isFinite(commentMs) && Number.isFinite(linkMs) && commentMs < linkMs - CLOCK_SKEW_MS) {
      throw new BlockedError(
        'APPROVAL_COMMENT_TOO_OLD',
        [comment.id, comment.created_at, link.createdAt],
        `BLOCKED APPROVAL_COMMENT_TOO_OLD: comment ${comment.id} predates code link for ${options.code}`,
      );
    }
  }

  claimApprovalComment({
    ledgerDir: options.homeDir,
    commentId: comment.id,
    issueRef: options.issueRef,
    taskId: options.taskId,
    code: options.code,
    digest: options.digest,
    ...(options.now ? { now: options.now } : {}),
  });

  const nowIso = (options.now ?? new Date()).toISOString();
  return {
    format: 1,
    code: options.code,
    issueRef: options.issueRef,
    taskId: options.taskId,
    decisionType: options.decisionType,
    digest: options.digest,
    opKey: approvalOpKey(options.taskId, options.decisionType, options.digest),
    authorId: comment.author_id,
    commentId: comment.id,
    commentRevision: comment.revision ?? 1,
    ...(comment.updated_at || comment.created_at
      ? { commentUpdatedAt: comment.updated_at || comment.created_at }
      : {}),
    issuedAt: nowIso,
    expiresAt: new Date((options.now ?? new Date()).getTime() + 365 * 24 * 3600_000).toISOString(),
  };
}
