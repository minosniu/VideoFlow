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
}

export interface Snapshot {
  id: string;
  parent: string | null;
  createdAt: string;
  label: string;
  workflowId: string;
  workflowCommit: string;
  currentStage: string;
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

export interface StageContract {
  outputs: string[];
  gate: 'auto' | 'human';
  snapshot: boolean;
  tools: string[];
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
}

export interface VideoFlowConfig {
  defaultAgent: string;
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
}

export interface RunStageResult {
  exitCode: number | null;
  aborted: boolean;
  durationMs: number;
  outputs: StageOutputCheckResult;
  autoAdvanced: boolean;
  snapshot: Snapshot | null;
  currentStage: string;
  status: ProjectMetadata['status'];
}

export interface AdvanceStageResult {
  outputs: StageOutputCheckResult;
  snapshot: Snapshot | null;
  previousStage: string;
  currentStage: string;
  status: ProjectMetadata['status'];
  completed: boolean;
}
