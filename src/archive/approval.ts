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
