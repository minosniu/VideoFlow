import type { CandidateReason } from '../git/lfs-policy.js';
import type { SaveCheckOptions } from '../save-checks.js';
import type { SavePlanResult } from '../save-plan.js';

export interface SaveOptions extends SaveCheckOptions {
  message: string;
  paths: string[];
  env?: NodeJS.ProcessEnv;
  expectHead?: string;
  expectRef?: string;
  strictLfs?: boolean;
  lfsThreshold?: number;
  lfsExtensions?: string[];
  beforeClassify?: () => void | Promise<void>;
}

export interface LfsWarning {
  code: 'UNTRACKED_LFS_BINARY';
  path: string;
  reason: CandidateReason;
  hint: string;
}

export type SyncStatus = 'completed' | 'needs_review';

export interface PendingSyncStep {
  path?: string;
  key?: string;
  reason: string;
}

export interface SaveResult {
  status: 'saved' | 'no_change';
  sha?: string;
  parent?: string;
  ref?: string;
  createdBranch?: string;
  detachedFrom?: string;
  targets?: string[];
  replayed?: boolean;
  syncStatus?: SyncStatus;
  pendingSteps?: PendingSyncStep[];
  warning?: 'INDEX_SYNC_FAILED' | 'WORKTREE_SYNC_FAILED' | 'HEAD_ATTACH_FAILED' | 'SOURCE_PIN_FAILED';
  warnings?: LfsWarning[];
  hint?: string;
}

export interface SaveCartPlanOptions extends SaveCheckOptions {
  requestId: string;
  message: string;
  plan: SavePlanResult;
  planHash: string;
  env?: NodeJS.ProcessEnv;
  now?: Date;
  beforePublish?: (target: string, tmpPath: string) => void | Promise<void>;
  beforeUpdateRef?: () => void | Promise<void>;
  beforeAttachHead?: () => void | Promise<void>;
  afterUpdateRef?: () => void | Promise<void>;
  beforeAppliedRecordCleanup?: () => void | Promise<void>;
  beforeSyncStep?: (step: SyncStep) => void | Promise<void>;
  afterSyncStepStarted?: (step: SyncStep) => void | Promise<void>;
  afterSyncStepWritten?: (step: SyncStep) => void | Promise<void>;
  onSyncWrite?: (step: SyncStep) => void;
}

export type Snap =
  | { t: 'absent' }
  | { t: 'file'; oid: string; size: number }
  | { t: 'index'; mode: string; blob: string }
  | { t: 'record'; instanceId: string };

export interface SyncStep {
  id: string;
  kind: 'file' | 'manifest' | 'index' | 'applied_record';
  path?: string;
  key?: string;
  pre: Snap;
  post: Snap;
  status?: 'started' | 'done';
  reason?: string;
}

export interface SaveJournalDrop {
  path: string;
  expectedOid: string;
}

export interface SaveJournalLegacy {
  version?: undefined;
  requestId: string;
  ref: string;
  oldSha: string;
  candidateSha: string;
  planHash: string;
  targets: string[];
  state: 'pending' | 'committed';
  createdBranch?: string;
  drops?: SaveJournalDrop[];
  changedPaths?: string[];
  manifestUpdated?: boolean;
}

export interface SaveJournalV2 {
  version: 2;
  requestId: string;
  requestKey: string;
  fingerprint: string;
  planHash: string;
  ref: string;
  oldSha: string;
  candidateSha: string;
  createdBranch?: string;
  markerRef: string;
  state: 'pending' | 'committed' | 'completed';
  committedAt?: string;
  steps: SyncStep[];
  syncReason?: string;
  receipt?: SaveResult;
}

export type SaveJournal = SaveJournalV2 | SaveJournalLegacy;

export interface SaveRequestStatus {
  status: 'committed' | 'not_committed' | 'unknown';
  sha?: string;
  ref?: string;
  createdBranch?: string;
  syncStatus?: SyncStatus;
  pendingSteps?: PendingSyncStep[];
  hint?: string;
}

