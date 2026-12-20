import type { ComponentRole, EventAction, NativeStage } from './ids.js';

export interface ContractRecordBase {
  format: 1;
  projectId: string;
}

export interface LfsContentId {
  storage: 'lfs';
  oid: string;
  bytes: number;
}

export interface GitContentId {
  storage: 'git';
  blobId: string;
  bytes: number;
}

export type ContentId = LfsContentId | GitContentId;

export interface AuthorizationRecord extends ContractRecordBase {
  authorizationId: string;
  issueRef: string;
  authorizedBy: string;
  planVersion: string;
  scope: string[];
  providers: string[];
  budgetUsd: number | null;
  localRelease: boolean;
  createdAt: string;
}

export interface AttemptRecord extends ContractRecordBase {
  attemptId: string;
  branch: string;
  startSha: string;
  sourceReleaseId?: string;
  issueRef?: string;
  requirement?: string;
  createdAt: string;
}

export interface ChangeTodoItem {
  stage: string;
  action: 'modify' | 'reuse' | 'reverify' | 'rebuild';
  path?: string;
  logicalSceneId?: string;
  nativeId?: string;
  contentId?: string;
  reason: string;
  expectedPaidCalls?: number;
  done?: boolean;
}

export interface InvalidatedRef {
  path: string;
  oid?: string;
  reason?: string;
}

export interface ChangeRecord extends ContractRecordBase {
  changeId: string;
  attemptId: string;
  startSha: string;
  authorizationId?: string;
  objectScope: string[];
  dependsOn: string[];
  planSummary: string;
  todo?: ChangeTodoItem[];
  invalidates?: InvalidatedRef[];
  identityMap?: Record<string, unknown>;
  planDigest?: string;
  taskId?: string;
  sourceReleaseId?: string;
  createdAt: string;
}

export interface IdentityMapping {
  logicalSceneId: string;
  sceneId: string;
  sectionId: string;
  path: string;
  pointer: string;
  evidence: string[];
  order?: number;
  predecessors?: string[];
  relation?: 'renumber' | 'split' | 'merge';
}

export interface IdentityRecord extends ContractRecordBase {
  changeId: string;
  runId: string;
  mappings: IdentityMapping[];
}

export interface EventInputRef {
  eventId: string;
  contentId: string;
}

export interface StageEvent {
  eventId: string;
  action: EventAction;
  inputs: EventInputRef[];
  path?: string;
  content?: ContentId;
  assetId?: string;
  sceneId?: string;
  logicalSceneId?: string;
  sectionId?: string;
  durationSeconds?: number;
  role?: ComponentRole;
  pointer?: string;
  referrerPath?: string;
  replacedEventId?: string;
  evidence: string[];
}

export interface StageRecord extends ContractRecordBase {
  pipeline: string;
  stage: NativeStage | string;
  attemptId: string;
  changeId: string;
  taskId: string;
  archiveTaskId: string;
  runId: string;
  retryCount: number;
  baseSha: string;
  events: StageEvent[];
}

export interface ReceiptCost {
  status: 'known' | 'unknown' | 'unsettled';
  amountMillionths?: number;
  currency?: string;
  transactionId?: string;
}

export interface ReceiptRecord extends ContractRecordBase {
  runId: string;
  opId: string;
  tool: string;
  inputs: Array<{ path?: string; contentId?: string }>;
  outputs: Array<{ path: string; contentId?: string }>;
  status: 'started' | 'succeeded' | 'failed' | 'timeout';
  provider?: string;
  account?: string;
  cost?: ReceiptCost;
}

export interface ReleaseApproval {
  approvalRef: string;
  issueRef?: string;
  commentId?: string;
  approver?: string;
  projectId: string;
  attemptId: string;
  snapshotSha: string;
  finalSha256: string;
}

export interface ReleaseRemixRef {
  planId: string;
  planDigest: string;
  resultId: string;
  recordPath: string;
  resultPath: string;
}

export interface ReleaseBody extends ContractRecordBase {
  remix?: ReleaseRemixRef;
  releaseId: string;
  requestId: string;
  attemptId: string;
  snapshotSha: string;
  finalPath: string;
  finalSha256: string;
  bundleDigest: string;
  approvalRef: string;
  approval?: ReleaseApproval;
  sourceReleaseId?: string;
  createdAt: string;
}

export interface QueryItem {
  id: string;
  kind: string;
  path?: string;
  contentId?: string;
  availability: 'present' | 'missing' | 'pointer-only' | 'unknown';
  stage?: string;
  logicalSceneId?: string;
  role?: string;
}

export interface QueryRelation {
  type: string;
  fromEventId: string;
  toEventId: string;
  evidencePath?: string;
  evidencePointer?: string;
  evidenceSha: string;
  current: boolean;
}

export interface QueryIssue {
  code: string;
  message: string;
  path?: string;
}

export interface QueryResult extends ContractRecordBase {
  snapshotSha: string;
  items: QueryItem[];
  relations: QueryRelation[];
  issues: QueryIssue[];
}

export type ContractRecordKind =
  | 'authorization'
  | 'attempt'
  | 'change'
  | 'identity'
  | 'stage'
  | 'receipt'
  | 'release'
  | 'query';
