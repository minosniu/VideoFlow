import fs from 'node:fs';
import path from 'node:path';
import type { AuthorizationRecord } from '../contract/types.js';
import { BlockedError } from '../errors.js';
import { verifyAuthorizationScope, verifyNativeCheckpoint } from './native.js';

const GATED_STAGES = new Set(['proposal', 'script', 'scene_plan', 'assets', 'publish']);
const PREAUTH_SELECTED = new Set(['preauth', 'approve_all', 'full_run']);
const CONTINUE_SELECTED = new Set(['continue', 'continue_only', 'generic_continue']);

export interface DecisionEntry {
  decision_id?: string;
  stage?: string;
  category?: string;
  selected?: string;
  reason?: string;
}

function readJsonIfPresent(filePath: string): unknown | null {
  if (!fs.existsSync(filePath)) {
    return null;
  }
  return JSON.parse(fs.readFileSync(filePath, 'utf8')) as unknown;
}

export function readDecisionEntries(repoDir: string): DecisionEntry[] {
  const parsed = readJsonIfPresent(path.join(repoDir, 'decision_log.json'));
  if (parsed === null || typeof parsed !== 'object') {
    return [];
  }
  const decisions = (parsed as { decisions?: unknown }).decisions;
  return Array.isArray(decisions) ? (decisions as DecisionEntry[]) : [];
}

export function findApprovalPolicy(repoDir: string): DecisionEntry | undefined {
  return readDecisionEntries(repoDir).find((item) => item.category === 'approval_policy');
}

export function isPreauthorization(entry: DecisionEntry | undefined): boolean {
  if (entry === undefined || typeof entry.selected !== 'string') {
    return false;
  }
  if (CONTINUE_SELECTED.has(entry.selected)) {
    return false;
  }
  return PREAUTH_SELECTED.has(entry.selected);
}

export function verifyApprovalPolicy(repoDir: string, stage: string, status: unknown): void {
  if (!GATED_STAGES.has(stage) || status !== 'completed') {
    return;
  }
  const policy = findApprovalPolicy(repoDir);
  if (policy === undefined) {
    throw new BlockedError(
      'APPROVAL_POLICY_MISSING',
      [stage],
      `BLOCKED APPROVAL_POLICY_MISSING: ${stage} completed without an approval_policy decision`,
    );
  }
  if (typeof policy.selected === 'string' && CONTINUE_SELECTED.has(policy.selected)) {
    throw new BlockedError(
      'APPROVAL_CONTINUE_ONLY',
      [stage, policy.selected],
      `BLOCKED APPROVAL_CONTINUE_ONLY: a generic continue is not full-run authorization`,
    );
  }
  if (!isPreauthorization(policy)) {
    throw new BlockedError(
      'APPROVAL_POLICY_INVALID',
      [stage, String(policy.selected ?? '')],
      `BLOCKED APPROVAL_POLICY_INVALID: ${stage} needs a recorded full-run preauthorization`,
    );
  }
}

export function verifyBudget(repoDir: string, authorization: AuthorizationRecord): void {
  if (authorization.budgetUsd === null) {
    return;
  }
  const packet = readJsonIfPresent(path.join(repoDir, 'artifacts', 'proposal_packet.json'));
  if (packet === null || typeof packet !== 'object') {
    return;
  }
  const record = packet as {
    cost_estimate?: { total_estimated_usd?: unknown };
    approval?: { approved_budget_usd?: unknown };
  };
  const estimated = record.cost_estimate?.total_estimated_usd;
  const approved = record.approval?.approved_budget_usd;
  if (typeof estimated === 'number' && estimated > authorization.budgetUsd) {
    throw new BlockedError(
      'BUDGET_INSUFFICIENT',
      [String(estimated), String(authorization.budgetUsd)],
      `BLOCKED BUDGET_INSUFFICIENT: estimated ${estimated} exceeds authorized ${authorization.budgetUsd}`,
    );
  }
  if (typeof approved === 'number' && approved > authorization.budgetUsd) {
    throw new BlockedError(
      'BUDGET_INSUFFICIENT',
      [String(approved), String(authorization.budgetUsd)],
      `BLOCKED BUDGET_INSUFFICIENT: approved ${approved} exceeds authorized ${authorization.budgetUsd}`,
    );
  }
}

export function verifyProposalApproval(repoDir: string, stage: string, status: unknown): void {
  if (stage !== 'proposal' || status !== 'completed') {
    return;
  }
  const packet = readJsonIfPresent(path.join(repoDir, 'artifacts', 'proposal_packet.json'));
  if (packet === null || typeof packet !== 'object') {
    return;
  }
  const approval = (packet as { approval?: { status?: unknown } }).approval;
  if (approval?.status !== 'approved' && approval?.status !== 'approved_with_changes') {
    throw new BlockedError(
      'PROPOSAL_UNAPPROVED',
      [String(approval?.status ?? 'missing')],
      'BLOCKED PROPOSAL_UNAPPROVED: proposal_packet.approval.status is not approved',
    );
  }
}

export function verifyStageAuthorization(
  repoDir: string,
  stage: string,
  checkpoint: Record<string, unknown>,
  authorizationId?: string,
): AuthorizationRecord {
  const authorization = verifyAuthorizationScope(repoDir, stage, authorizationId);
  verifyApprovalPolicy(repoDir, stage, checkpoint.status);
  verifyBudget(repoDir, authorization);
  verifyProposalApproval(repoDir, stage, checkpoint.status);
  return authorization;
}

export function verifyReleaseAuthorization(
  repoDir: string,
  authorizationId?: string,
): AuthorizationRecord {
  const authorization = verifyAuthorizationScope(repoDir, 'publish', authorizationId);
  if (authorization.localRelease !== true) {
    throw new BlockedError(
      'LOCAL_RELEASE_UNAUTHORIZED',
      [authorization.authorizationId],
      'BLOCKED LOCAL_RELEASE_UNAUTHORIZED: export-only authorization cannot create a release',
    );
  }
  if (!authorization.scope.includes('publish')) {
    throw new BlockedError(
      'AUTHORIZATION_SCOPE',
      ['publish'],
      'BLOCKED AUTHORIZATION_SCOPE: publish is outside the authorized scope',
    );
  }
  const policy = findApprovalPolicy(repoDir);
  if (policy !== undefined && typeof policy.selected === 'string' && CONTINUE_SELECTED.has(policy.selected)) {
    throw new BlockedError(
      'APPROVAL_CONTINUE_ONLY',
      ['release', policy.selected],
      'BLOCKED APPROVAL_CONTINUE_ONLY: a generic continue is not full-run authorization',
    );
  }
  if (!isPreauthorization(policy)) {
    throw new BlockedError(
      'APPROVAL_POLICY_MISSING',
      ['release'],
      'BLOCKED APPROVAL_POLICY_MISSING: release requires a recorded full-run preauthorization',
    );
  }
  verifyBudget(repoDir, authorization);
  const checkpoint = verifyNativeCheckpoint(repoDir, 'publish');
  if (checkpoint.status !== 'completed' || checkpoint.human_approved !== true) {
    throw new BlockedError(
      'CHECKPOINT_UNAPPROVED',
      ['publish'],
      'BLOCKED CHECKPOINT_UNAPPROVED: release requires a completed publish gate',
    );
  }
  verifyApprovalPolicy(repoDir, 'publish', checkpoint.status);
  return authorization;
}

export type ApprovalDecisionType = 'plan_confirm' | 'native_checkpoint' | 'pre_tag';

export interface ApprovalCredential {
  format: 1;
  code: string;
  issueRef: string;
  taskId: string;
  decisionType: ApprovalDecisionType;
  digest: string;
  opKey: string;
  authorId: string;
  commentId: string;
  commentRevision?: number;
  commentUpdatedAt?: string;
  issuedAt: string;
  expiresAt: string;
  consumedAt?: string;
}

export function allocateApprovalShortCode(options: {
  stateDir: string;
  issueRef: string;
  prefix: 'P' | 'C';
}): string {
  const file = path.join(options.stateDir, 'approval-codes', `${options.issueRef}.json`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const data = fs.existsSync(file)
    ? (JSON.parse(fs.readFileSync(file, 'utf8')) as { P: number; C: number })
    : { P: 0, C: 0 };
  data[options.prefix] = (data[options.prefix] ?? 0) + 1;
  fs.writeFileSync(file, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
  return `${options.prefix}${data[options.prefix]}`;
}

function consumedLedgerFile(ledgerDir: string, opKey: string): string {
  const safe = opKey.replace(/[^a-zA-Z0-9_-]/g, '_');
  return path.join(ledgerDir, 'consumed-credentials', `${safe}.json`);
}

export function verifyApprovalCredential(options: {
  credentialPath: string;
  authorizedAuthors: string[];
  issueRef: string;
  taskId: string;
  decisionType: ApprovalDecisionType;
  digest: string;
  opKey: string;
  ledgerDir?: string;
  now?: Date;
}): ApprovalCredential {
  if (!fs.existsSync(options.credentialPath)) {
    throw new BlockedError(
      'APPROVAL_CREDENTIAL_MISSING',
      [options.credentialPath],
      `BLOCKED APPROVAL_CREDENTIAL_MISSING: credential file not found`,
    );
  }
  const cred = JSON.parse(fs.readFileSync(options.credentialPath, 'utf8')) as ApprovalCredential;
  if (!options.authorizedAuthors.includes(cred.authorId)) {
    throw new BlockedError(
      'APPROVAL_UNAUTHORIZED_AUTHOR',
      [cred.authorId],
      `BLOCKED APPROVAL_UNAUTHORIZED_AUTHOR: author ${cred.authorId} is not authorized`,
    );
  }
  if (cred.issueRef !== options.issueRef) {
    throw new BlockedError(
      'APPROVAL_ISSUE_MISMATCH',
      [cred.issueRef, options.issueRef],
      `BLOCKED APPROVAL_ISSUE_MISMATCH: credential issue ${cred.issueRef} does not match ${options.issueRef}`,
    );
  }
  if (cred.taskId !== options.taskId) {
    throw new BlockedError(
      'APPROVAL_TASK_MISMATCH',
      [cred.taskId, options.taskId],
      `BLOCKED APPROVAL_TASK_MISMATCH: credential task ${cred.taskId} does not match ${options.taskId}`,
    );
  }
  if (cred.decisionType !== options.decisionType) {
    throw new BlockedError(
      'APPROVAL_DECISION_MISMATCH',
      [cred.decisionType, options.decisionType],
      `BLOCKED APPROVAL_DECISION_MISMATCH: expected ${options.decisionType}, got ${cred.decisionType}`,
    );
  }
  if (cred.digest !== options.digest) {
    throw new BlockedError(
      'APPROVAL_DIGEST_MISMATCH',
      [cred.digest, options.digest],
      `BLOCKED APPROVAL_DIGEST_MISMATCH: credential digest does not match current object digest`,
    );
  }
  if (cred.opKey !== options.opKey) {
    throw new BlockedError(
      'APPROVAL_OP_KEY_MISMATCH',
      [cred.opKey, options.opKey],
      `BLOCKED APPROVAL_OP_KEY_MISMATCH: credential opKey does not match`,
    );
  }
  if (typeof cred.commentRevision === 'number' && cred.commentRevision > 1) {
    throw new BlockedError(
      'APPROVAL_COMMENT_EDITED',
      [cred.code, String(cred.commentRevision)],
      `BLOCKED APPROVAL_COMMENT_EDITED: comment revision ${cred.commentRevision} indicates an edited approval`,
    );
  }
  if (cred.consumedAt || (options.ledgerDir && fs.existsSync(consumedLedgerFile(options.ledgerDir, cred.opKey)))) {
    throw new BlockedError(
      'APPROVAL_ALREADY_CONSUMED',
      [cred.code, cred.opKey],
      `BLOCKED APPROVAL_ALREADY_CONSUMED: credential ${cred.code} was already consumed`,
    );
  }
  const nowMs = (options.now ?? new Date()).getTime();
  if (Date.parse(cred.expiresAt) <= nowMs) {
    throw new BlockedError(
      'APPROVAL_CREDENTIAL_EXPIRED',
      [cred.code, cred.expiresAt],
      `BLOCKED APPROVAL_CREDENTIAL_EXPIRED: credential ${cred.code} expired at ${cred.expiresAt}`,
    );
  }
  return cred;
}

export function consumeApprovalCredential(options: {
  credentialPath: string;
  ledgerDir?: string;
  now?: Date;
}): ApprovalCredential {
  const cred = JSON.parse(fs.readFileSync(options.credentialPath, 'utf8')) as ApprovalCredential;
  const nowMs = (options.now ?? new Date()).getTime();
  const consumed: ApprovalCredential = {
    ...cred,
    consumedAt: new Date(nowMs).toISOString(),
  };
  if (options.ledgerDir) {
    const ledgerPath = consumedLedgerFile(options.ledgerDir, cred.opKey);
    fs.mkdirSync(path.dirname(ledgerPath), { recursive: true });
    fs.writeFileSync(ledgerPath, `${JSON.stringify(consumed, null, 2)}\n`, 'utf8');
  } else {
    fs.writeFileSync(options.credentialPath, `${JSON.stringify(consumed, null, 2)}\n`, 'utf8');
  }
  return consumed;
}

export function verifyAndConsumeApprovalCredential(options: {
  credentialPath: string;
  authorizedAuthors: string[];
  issueRef: string;
  taskId: string;
  decisionType: ApprovalDecisionType;
  digest: string;
  opKey: string;
  ledgerDir?: string;
  now?: Date;
}): ApprovalCredential {
  verifyApprovalCredential(options);
  return consumeApprovalCredential({
    credentialPath: options.credentialPath,
    ...(options.ledgerDir ? { ledgerDir: options.ledgerDir } : {}),
    ...(options.now ? { now: options.now } : {}),
  });
}
