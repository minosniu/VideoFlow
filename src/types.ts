export type CasDigest = `sha256:${string}`;

export type StageRecordStatus = 'running' | 'completed' | 'failed';

export interface StageOutputRecord {
  path: string;
  sha256: CasDigest;
}

export interface StageExecutionRecord {
  version: 1;
  status: StageRecordStatus;
  attempt: number;
  inputDigest: CasDigest;
  outputs: StageOutputRecord[];
  snapshotId?: string | null;
  updatedAt: string;
  completedAt?: string;
}

export interface PendingApprovalRecord {
  stageId: string;
  outputsDigest: CasDigest;
  updatedAt: string;
}

export interface ProjectMetadata {
  id: string;
  workflowId: string;
  workflowCommit: string;
  headSnapshotId: string | null;
  currentStage: string;
  status: 'active' | 'completed';
  createdAt: string;
  updatedAt: string;
  completedAt?: string;
  stageRecordsVersion?: 1;
  stageRecords?: Record<string, StageExecutionRecord>;
  pendingApproval?: PendingApprovalRecord;
}

export type SnapshotProvenance = 'engine-incremental' | 'engine-stage';

export interface Snapshot {
  id: string;
  parent: string | null;
  createdAt: string;
  label: string;
  workflowId: string;
  workflowCommit: string;
  currentStage: string;
  provenance?: SnapshotProvenance;
  stateFiles: Record<string, CasDigest>;
  assets: Record<string, CasDigest>;
}

export type AssetDiffStatus =
  | 'only_current'
  | 'only_target'
  | 'modified'
  | 'unchanged';

export interface AssetDiffEntry {
  path: string;
  status: AssetDiffStatus;
  currentDigest?: CasDigest;
  targetDigest?: CasDigest;
}

export type WorkflowRuntime = 'openmontage' | 'local' | 'manual';

export interface StageContract {
  outputs: string[];
  gate: 'auto' | 'human';
  snapshot: boolean;
  tools: string[];
  openmontage_stage?: string;
  skill?: string;
}

export interface WorkflowStage {
  id: string;
  contract: StageContract;
  instructions: string;
  constraints: string;
}

export interface WorkflowSpec {
  id: string;
  name: string;
  description: string;
  runtime?: WorkflowRuntime;
  openmontage_pipeline?: string;
  defaults: { snapshot?: boolean; budget_hint_usd?: number };
  overview: string;
  stages: WorkflowStage[];
}

export interface StageOutputCheckResult {
  satisfied: boolean;
  checks: Array<{ pattern: string; matched: string[]; missing: boolean }>;
}

export interface GcResult {
  dryRun: boolean;
  referencedCount: number;
  orphans: CasDigest[];
  deleted: CasDigest[];
}

export interface CheckoutPlan {
  dirty: boolean;
  target: Snapshot;
  diffs: AssetDiffEntry[];
}

export interface CheckoutResult {
  headSnapshotId: string;
  snapshot: Snapshot;
  derived: boolean;
}

export interface AgentProfile {
  cmd: string;
  args: string[];
  timeoutSec?: number;
}

export interface OpenMontageConfig {
  dir?: string;
}

export interface VideoFlowConfig {
  defaultAgent: string;
  openmontage?: OpenMontageConfig;
  agents: Record<string, AgentProfile>;
}

export interface WorkflowSummary {
  id: string;
  name: string;
  description: string;
  stageIds: string[];
}

export interface ProjectStateView {
  metadata: ProjectMetadata;
  workflow: WorkflowSpec;
  currentStage: WorkflowStage;
  head: Snapshot | null;
  outputs: StageOutputCheckResult;
  dirty: boolean;
}

export interface RunStageOptions {
  agent?: string;
  signal?: AbortSignal;
  onChunk?: (chunk: { stream: 'stdout' | 'stderr'; text: string }) => void;
  yes?: boolean;
  env?: NodeJS.ProcessEnv;
  pathEnv?: string;
  timeoutMs?: number;
  idleTimeoutMs?: number;
  killTimeoutMs?: number;
}

export interface RunStageResult {
  exitCode: number | null;
  aborted: boolean;
  timedOut?: boolean;
  durationMs: number;
  outputs: StageOutputCheckResult;
  autoAdvanced: boolean;
  snapshot: Snapshot | null;
  currentStage: string;
  status: ProjectMetadata['status'];
  pendingApproval?: boolean;
  validationError?: string;
}

export interface RunAllOptions extends RunStageOptions {
  yes?: boolean;
}

export interface RunAllResult {
  currentStage: string;
  status: ProjectMetadata['status'];
  completed: boolean;
  stoppedAtHumanGate: boolean;
  pendingStage?: string;
  executedStages: string[];
  snapshots: Snapshot[];
  lastExitCode: number | null;
  aborted: boolean;
  timedOut?: boolean;
  validationError?: string;
  finalVideoRel?: string;
  exportBundlePath?: string;
}

export interface AdvanceStageOptions {
  source?: 'vf_next' | 'vf_yes';
  approveBudgetUsd?: number;
  env?: NodeJS.ProcessEnv;
  pathEnv?: string;
}

export interface AdvanceStageResult {
  outputs: StageOutputCheckResult;
  snapshot: Snapshot | null;
  previousStage: string;
  currentStage: string;
  status: ProjectMetadata['status'];
  completed: boolean;
}

export type IncrementalStepKind =
  | 'image'
  | 'voice'
  | 'clip'
  | 'captions'
  | 'manifest'
  | 'compose';

export type IncrementalAction = 'reuse' | 'rebuild' | 'conditional';

export type IncrementalIndexStatus = 'valid' | 'reconstructed' | 'untrusted';

export interface IncrementalShotEdit {
  id: string;
  narration?: string;
  visual?: string;
  durationMs?: number;
  assetId?: string;
}

export interface IncrementalMusicConfig {
  path: string;
  volume?: number;
}

export interface IncrementalEditRequest {
  shots?: IncrementalShotEdit[];
  shotOrder?: string[];
  music?: IncrementalMusicConfig | null;
  visualSettings?: Record<string, unknown>;
  speechSettings?: Record<string, unknown>;
  encoderSettings?: Record<string, unknown>;
}

export interface IncrementalNodeRecord {
  id: string;
  step: IncrementalStepKind;
  shotId?: string;
  status: 'completed';
  generatorVersion: string;
  dependencies: string[];
  dependencyHashes: Record<string, CasDigest>;
  inputs: Record<string, unknown>;
  parameters: Record<string, unknown>;
  outputs: StageOutputRecord[];
}

export interface DependencyIndex {
  version: 1;
  workflowId: string;
  workflowCommit: string;
  baseSnapshotId: string | null;
  baseSourceDigest: CasDigest;
  updatedAt: string;
  nodes: IncrementalNodeRecord[];
}

export interface IncrementalPlannedStep {
  nodeId: string;
  step: IncrementalStepKind;
  shotId?: string;
  action: IncrementalAction;
  reason: string;
  dependencies: string[];
  outputs: string[];
}

export interface IncrementalBudgetItem {
  nodeId: string;
  estimate: number | null;
}

export interface IncrementalBudgetSummary {
  currency: string;
  limit: number | null;
  spent: number;
  reserved: number;
  available: number | null;
  estimate: number | null;
  allowed: boolean;
  code: string | null;
  items: IncrementalBudgetItem[];
}

export type IncrementalBudgetPreview = IncrementalBudgetSummary;

export interface IncrementalPreview {
  digest: CasDigest;
  baseSnapshotId: string | null;
  indexStatus: IncrementalIndexStatus;
  steps: IncrementalPlannedStep[];
  warnings: string[];
  budget: IncrementalBudgetSummary;
}

export interface IncrementalExecutedStep {
  nodeId: string;
  step: IncrementalStepKind;
  shotId?: string;
  action: 'reuse' | 'rebuild';
  reason: string;
  attempts: number;
  outputs: StageOutputRecord[];
}

export interface IncrementalExecuteResult {
  digest: CasDigest;
  baseSnapshotId: string | null;
  snapshot: Snapshot | null;
  indexStatus: IncrementalIndexStatus;
  steps: IncrementalExecutedStep[];
  warnings: string[];
  callCounts: Record<string, number>;
  outputHashes: Record<string, CasDigest>;
}
