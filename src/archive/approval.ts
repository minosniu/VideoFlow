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

export function approvalOpKey(
  taskId: string,
  decisionType: ApprovalDecisionType,
  digest: string,
): string {
  return `${taskId}:${decisionType}:${digest}`;
}

export function matchApprovalComment(content: string, code: string): boolean {
  if (!code || typeof content !== 'string') {
    return false;
  }
  const normalized = content.replace(/&nbsp;/gi, ' ').trim();
  const escapedCode = code.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  // Accept ONLY Multica mention links (optional trailing space) or an explicit list of known
  // plain agent names (required trailing space), never arbitrary "@text" prefixes.
  const re = new RegExp(
    `^(?:(?:\\[@[^\\]]+\\]\\(mention:\\/\\/[^)]+\\)\\s*)|(?:@(?:Mika|VF Archivist|Planner|Auditor|程序猿)\\s+))*批准\\s*${escapedCode}$`,
    'i',
  );
  return re.test(normalized);
}

export interface ApprovalCodeLink {
  format: 1;
  code: string;
  issueRef: string;
  taskId: string;
  digest: string;
  createdAt: string;
}

function codeLinksFile(stateDir: string, issueRef: string): string {
  const safe = issueRef.replace(/[^a-zA-Z0-9_-]/g, '_');
  return path.join(stateDir, 'approval-codes', `${safe}-links.json`);
}

function readCodeLinks(stateDir: string, issueRef: string): Record<string, ApprovalCodeLink> {
  const file = codeLinksFile(stateDir, issueRef);
  if (!fs.existsSync(file)) return {};
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, ApprovalCodeLink>;
  } catch {
    return {};
  }
}

export function linkApprovalCode(options: {
  stateDir: string;
  issueRef: string;
  code: string;
  taskId: string;
  digest: string;
  now?: Date;
}): ApprovalCodeLink {
  const file = codeLinksFile(options.stateDir, options.issueRef);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const links = readCodeLinks(options.stateDir, options.issueRef);
  const existing = links[options.code];
  if (existing) {
    if (existing.digest !== options.digest || existing.taskId !== options.taskId) {
      throw new BlockedError(
        'APPROVAL_CODE_ALREADY_LINKED',
        [options.code, existing.digest, options.digest],
        `BLOCKED APPROVAL_CODE_ALREADY_LINKED: code ${options.code} is already linked to a different digest or task`,
      );
    }
    return existing;
  }
  const link: ApprovalCodeLink = {
    format: 1,
    code: options.code,
    issueRef: options.issueRef,
    taskId: options.taskId,
    digest: options.digest,
    createdAt: (options.now ?? new Date()).toISOString(),
  };
  links[options.code] = link;
  fs.writeFileSync(file, `${JSON.stringify(links, null, 2)}\n`, 'utf8');
  return link;
}

export function readApprovalCodeLink(options: {
  stateDir: string;
  issueRef: string;
  code: string;
}): ApprovalCodeLink | null {
  const links = readCodeLinks(options.stateDir, options.issueRef);
  return links[options.code] ?? null;
}

export function findApprovalCodeForDigest(options: {
  stateDir: string;
  issueRef: string;
  taskId: string;
  digest: string;
  prefix?: 'P' | 'C';
}): string | null {
  const links = readCodeLinks(options.stateDir, options.issueRef);
  for (const link of Object.values(links)) {
    if (
      link.taskId === options.taskId &&
      link.digest === options.digest &&
      (!options.prefix || link.code.startsWith(options.prefix))
    ) {
      return link.code;
    }
  }
  return null;
}

export function allocateApprovalShortCode(options: {
  stateDir: string;
  issueRef: string;
  prefix: 'P' | 'C';
  taskId?: string;
  digest?: string;
  now?: Date;
}): string {
  const file = path.join(options.stateDir, 'approval-codes', `${options.issueRef}.json`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const data = fs.existsSync(file)
    ? (JSON.parse(fs.readFileSync(file, 'utf8')) as { P: number; C: number })
    : { P: 0, C: 0 };
  // R4-7: Seed counter from legacy projects/*/approval-codes/<issueRef>.json without regressing
  const projectsDir = path.join(options.stateDir, 'projects');
  if (fs.existsSync(projectsDir)) {
    for (const proj of fs.readdirSync(projectsDir)) {
      const legacyFile = path.join(projectsDir, proj, 'approval-codes', `${options.issueRef}.json`);
      if (!fs.existsSync(legacyFile)) continue;
      try {
        const legacy = JSON.parse(fs.readFileSync(legacyFile, 'utf8')) as {
          P?: number;
          C?: number;
          next?: number;
          codes?: Record<string, unknown>;
        };
        if (typeof legacy.P === 'number') data.P = Math.max(data.P ?? 0, legacy.P);
        if (typeof legacy.C === 'number') data.C = Math.max(data.C ?? 0, legacy.C);
        if (typeof legacy.next === 'number' && legacy.next > 1) {
          data.C = Math.max(data.C ?? 0, legacy.next - 1);
        }
        if (legacy.codes && typeof legacy.codes === 'object') {
          for (const key of Object.keys(legacy.codes)) {
            const m = /^(P|C)(\d+)$/.exec(key);
            if (m) {
              const pfx = m[1] as 'P' | 'C';
              data[pfx] = Math.max(data[pfx] ?? 0, Number(m[2]));
            }
          }
        }
      } catch {
        // ignore unreadable legacy file
      }
    }
  }
  data[options.prefix] = (data[options.prefix] ?? 0) + 1;
  fs.writeFileSync(file, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
  const code = `${options.prefix}${data[options.prefix]}`;
  if (options.taskId && options.digest) {
    linkApprovalCode({
      stateDir: options.stateDir,
      issueRef: options.issueRef,
      code,
      taskId: options.taskId,
      digest: options.digest,
      ...(options.now ? { now: options.now } : {}),
    });
  }
  return code;
}

export interface ApprovalCommentClaim {
  commentId: string;
  issueRef: string;
  taskId: string;
  code: string;
  digest: string;
  claimedAt: string;
}

function commentClaimFile(ledgerDir: string, commentId: string): string {
  const safe = commentId.replace(/[^a-zA-Z0-9_-]/g, '_');
  return path.join(ledgerDir, 'comment-claims', `${safe}.json`);
}

function checkExistingLedgerForCommentReuse(options: {
  ledgerDir: string;
  commentId: string;
  taskId: string;
  code: string;
  digest: string;
}): void {
  const dir = path.join(options.ledgerDir, 'consumed-credentials');
  if (!fs.existsSync(dir)) return;
  for (const name of fs.readdirSync(dir)) {
    if (!name.endsWith('.json')) continue;
    try {
      const entry = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8')) as Partial<ApprovalCredential>;
      if (
        entry.commentId === options.commentId &&
        (entry.digest !== options.digest || entry.taskId !== options.taskId || entry.code !== options.code)
      ) {
        throw new BlockedError(
          'APPROVAL_COMMENT_REUSED',
          [options.commentId, options.code, options.digest],
          `BLOCKED APPROVAL_COMMENT_REUSED: comment ${options.commentId} was already used for another object (${entry.code}@${entry.digest})`,
        );
      }
    } catch (err) {
      if (err instanceof BlockedError) throw err;
    }
  }
}

export function claimApprovalComment(options: {
  ledgerDir: string;
  commentId: string;
  issueRef: string;
  taskId: string;
  code: string;
  digest: string;
  now?: Date;
}): ApprovalCommentClaim {
  checkExistingLedgerForCommentReuse(options);
  const file = commentClaimFile(options.ledgerDir, options.commentId);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const claim: ApprovalCommentClaim = {
    commentId: options.commentId,
    issueRef: options.issueRef,
    taskId: options.taskId,
    code: options.code,
    digest: options.digest,
    claimedAt: (options.now ?? new Date()).toISOString(),
  };
  try {
    const fd = fs.openSync(file, 'wx');
    try {
      fs.writeFileSync(fd, `${JSON.stringify(claim, null, 2)}\n`, 'utf8');
    } finally {
      fs.closeSync(fd);
    }
    return claim;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') {
      const existing = JSON.parse(fs.readFileSync(file, 'utf8')) as ApprovalCommentClaim;
      if (
        existing.taskId !== options.taskId ||
        existing.code !== options.code ||
        existing.digest !== options.digest
      ) {
        throw new BlockedError(
          'APPROVAL_COMMENT_REUSED',
          [options.commentId, options.code, options.digest],
          `BLOCKED APPROVAL_COMMENT_REUSED: comment ${options.commentId} is already bound to ${existing.code}@${existing.digest}`,
        );
      }
      return existing;
    }
    throw err;
  }
}

export interface ApprovalLedgerEntry extends ApprovalCredential {
  state?: 'reserved' | 'consumed';
  requestId?: string;
  reservedAt?: string;
}

export function reserveApprovalLedgerEntry(options: {
  ledgerDir: string;
  credential: ApprovalCredential;
  requestId: string;
  now?: Date;
}): ApprovalLedgerEntry {
  const file = consumedLedgerFile(options.ledgerDir, options.credential.opKey);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const entry: ApprovalLedgerEntry = {
    ...options.credential,
    state: 'reserved',
    requestId: options.requestId,
    reservedAt: (options.now ?? new Date()).toISOString(),
  };
  try {
    const fd = fs.openSync(file, 'wx');
    try {
      fs.writeFileSync(fd, `${JSON.stringify(entry, null, 2)}\n`, 'utf8');
    } finally {
      fs.closeSync(fd);
    }
    return entry;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') {
      const existing = JSON.parse(fs.readFileSync(file, 'utf8')) as ApprovalLedgerEntry;
      // Legacy entries without `state` count as consumed
      if (!existing.state || existing.state === 'consumed') {
        throw new BlockedError(
          'APPROVAL_ALREADY_CONSUMED',
          [options.credential.code, options.credential.opKey],
          `BLOCKED APPROVAL_ALREADY_CONSUMED: credential ${options.credential.code} was already consumed`,
        );
      }
      if (existing.requestId === options.requestId) {
        return existing;
      }
      throw new BlockedError(
        'APPROVAL_RESERVATION_CONFLICT',
        [options.credential.code, options.credential.opKey],
        `BLOCKED APPROVAL_RESERVATION_CONFLICT: credential ${options.credential.code} is reserved by another request`,
      );
    }
    throw err;
  }
}

export function finalizeApprovalLedgerEntry(options: {
  ledgerDir: string;
  opKey: string;
  now?: Date;
}): ApprovalLedgerEntry {
  const file = consumedLedgerFile(options.ledgerDir, options.opKey);
  if (!fs.existsSync(file)) {
    throw new BlockedError(
      'APPROVAL_RESERVATION_MISSING',
      [options.opKey],
      `BLOCKED APPROVAL_RESERVATION_MISSING: no ledger entry found for ${options.opKey}`,
    );
  }
  const existing = JSON.parse(fs.readFileSync(file, 'utf8')) as ApprovalLedgerEntry;
  if (existing.state === 'consumed' || (!existing.state && existing.consumedAt)) {
    return existing;
  }
  const consumed: ApprovalLedgerEntry = {
    ...existing,
    state: 'consumed',
    consumedAt: (options.now ?? new Date()).toISOString(),
  };
  fs.writeFileSync(file, `${JSON.stringify(consumed, null, 2)}\n`, 'utf8');
  return consumed;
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
    // G1: claim the comment in issuer mode as well so one comment cannot approve two snapshots
    claimApprovalComment({
      ledgerDir: options.ledgerDir,
      commentId: cred.commentId,
      issueRef: cred.issueRef,
      taskId: cred.taskId,
      code: cred.code,
      digest: cred.digest,
      ...(options.now ? { now: options.now } : {}),
    });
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
