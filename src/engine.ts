import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  createDefaultCostProviderAdapter,
  createReservationAttempt,
  evaluateBudgetSummary,
  getProjectCostSummary,
  loadBudgetPolicy,
  loadCostLedger,
  markAttemptDispatching,
  markAttemptReconciliationRequired,
  normalizeCurrency,
  reconcileAttemptRecord,
  recoverLedgerAttempts,
  releaseAttempt,
  saveBudgetPolicy,
  saveCostLedger,
  settleAttempt,
  throwBudgetBlockedError,
  type BudgetPolicy,
  type CostAttemptRecord,
  type CostProviderAdapter,
  type ProjectCostSummary,
  type ReconcileAttemptInput,
} from './budget.js';
import { createCasStore, hashFile, type CasStore } from './cas.js';
import { loadConfig, resolveStageTimeoutMs } from './config.js';
import {
  BudgetGuardError,
  ConcurrentRunError,
  ConfigError,
  InvalidIdError,
  InvalidPathError,
  LedgerCorruptError,
  MissingOutputsError,
  ProjectCompletedError,
  ProjectExistsError,
  ProjectNotFoundError,
  ReconciliationRequiredError,
  SmokePreflightError,
  SmokeScriptError,
  StaleReclaimGuardError,
  UnknownAgentError,
  VideoFlowError,
} from './errors.js';
import { assertHomeOutsideRepo, assertProjectId, assertWorkflowId } from './paths.js';
import {
  applyCheckout as applySnapshotCheckout,
  createSnapshot as createWorkspaceSnapshot,
  isWorkspaceDirty,
  listSnapshots as listProjectSnapshots,
  loadProjectMetadata,
  planCheckout as planSnapshotCheckout,
  prepareSnapshot as prepareWorkspaceSnapshot,
  projectMetadataPath,
  readSnapshot,
  writeProjectMetadata,
} from './snapshot.js';
import {
  buildStagePrompt,
  listExistingAssets,
  runAgentCli,
} from './runner.js';
import {
  assertWorkflowMatchesHead,
  checkStageOutputs,
  listWorkflows as listRepoWorkflows,
  loadWorkflowAtCommit,
  resolveWorkflowCommit,
} from './workflow.js';
import {
  OPENMONTAGE_FINAL_MP4_REL,
  buildOpenMontageEnv,
  computeFilesDigest,
  detectSelectedRenderer,
  ensureResearchCheckpoint,
  importOpenMontagePipeline,
  readNativeCheckpoint,
  runOpenMontagePreflight,
  synchronizeProposalApproval,
  validateOpenMontageStageOutputs,
  writeNativeCheckpoint,
  type ImportOpenMontageResult,
  type OpenMontagePreflightResult,
} from './openmontage.js';
import {
  planIncrementalBuild,
  recoverIncrementalJournal,
  runIncrementalExecution,
  type IncrementalOptions,
} from './incremental.js';
import type {
  AdvanceStageOptions,
  AdvanceStageResult,
  AgentProfile,
  CasDigest,
  CheckoutPlan,
  CheckoutResult,
  GcResult,
  IncrementalEditRequest,
  IncrementalExecuteResult,
  IncrementalPreview,
  ProjectMetadata,
  ProjectStateView,
  RunAllOptions,
  RunAllResult,
  RunStageOptions,
  RunStageResult,
  Snapshot,
  StageExecutionRecord,
  StageOutputRecord,
  VideoFlowConfig,
  WorkflowSpec,
  WorkflowStage,
  WorkflowSummary,
} from './types.js';

export const MAX_TRANSIENT_RETRIES = 2;

const TRANSIENT_ERRNO_CODES = new Set([
  'EAGAIN',
  'EBUSY',
  'EMFILE',
  'ENFILE',
  'ETIMEDOUT',
  'ECONNRESET',
  'EPIPE',
  'EAI_AGAIN',
]);

export function isTransientStageError(err: unknown): boolean {
  const seen = new Set<unknown>();
  let current: unknown = err;
  let foundTransient = false;
  while (current !== undefined && current !== null && !seen.has(current)) {
    seen.add(current);
    if (
      current instanceof BudgetGuardError ||
      current instanceof LedgerCorruptError ||
      current instanceof ConcurrentRunError ||
      current instanceof StaleReclaimGuardError ||
      current instanceof ConfigError ||
      current instanceof SmokePreflightError ||
      current instanceof SmokeScriptError ||
      current instanceof UnknownAgentError ||
      current instanceof MissingOutputsError ||
      current instanceof InvalidIdError ||
      current instanceof InvalidPathError ||
      current instanceof ProjectCompletedError ||
      current instanceof ProjectNotFoundError ||
      current instanceof ProjectExistsError
    ) {
      return false;
    }
    if (typeof current === 'object') {
      const rec = current as Record<string, unknown>;
      if (rec.name === 'AbortError' || rec.code === 'ABORT_ERR') {
        return false;
      }
      if (rec.isTransient === true) {
        foundTransient = true;
      }
      if (typeof rec.code === 'string' && TRANSIENT_ERRNO_CODES.has(rec.code)) {
        foundTransient = true;
      }
      current = rec.cause;
    } else {
      break;
    }
  }
  return foundTransient;
}

export interface LocalWorkflowExecutor {
  runStage: (stageId: string, projectDir: string) => Promise<void>;
  validateStage?: (stageId: string, projectDir: string) => Promise<void> | void;
  computeStageInputDigest?: (
    stageId: string,
    projectDir: string,
    context: { workflowId: string; workflowCommit: string; stage: WorkflowStage },
  ) => Promise<CasDigest>;
  collectStageOutputs?: (
    stageId: string,
    projectDir: string,
    stage: WorkflowStage,
  ) => Promise<StageOutputRecord[]>;
  onBeforePublishMetadata?: (stageId: string, projectDir: string) => Promise<void> | void;
  assertWorkflow?: (meta: ProjectMetadata) => void;
}

export interface RunLocalWorkflowResult {
  currentStage: string;
  status: ProjectMetadata['status'];
  completed: boolean;
  stoppedAtHumanGate: boolean;
  snapshots: Snapshot[];
  executedStages: string[];
  reusedStages: string[];
}

export interface VideoFlowEngine {
  listWorkflows(): WorkflowSummary[];
  listProjects(): ProjectMetadata[];
  getProjectState(projectId: string): Promise<ProjectStateView>;
  initProject(projectId: string, workflowId: string): Promise<ProjectMetadata>;
  createSnapshot(projectId: string, label: string): Promise<Snapshot>;
  listSnapshots(projectId: string): Snapshot[];
  planCheckout(
    projectId: string,
    targetSnapId: string,
    opts?: { force?: boolean },
  ): Promise<CheckoutPlan>;
  applyCheckout(
    projectId: string,
    targetSnapId: string,
    targetAssets: Record<string, CasDigest>,
    opts?: { force?: boolean; label?: string },
  ): Promise<CheckoutResult>;
  runStage(
    projectId: string,
    instruction: string,
    opts?: RunStageOptions,
  ): Promise<RunStageResult>;
  advanceStage(projectId: string): Promise<AdvanceStageResult>;
  previewIncremental(
    projectId: string,
    edit: IncrementalEditRequest,
    options?: { costAdapter?: CostProviderAdapter },
  ): Promise<IncrementalPreview>;
  executeIncremental(
    projectId: string,
    edit: IncrementalEditRequest,
    digest: CasDigest,
    options?: IncrementalOptions,
  ): Promise<IncrementalExecuteResult>;
  getBudgetPolicy(projectId: string): BudgetPolicy;
  setBudgetPolicy(
    projectId: string,
    opts: { limit: number | null; currency?: string },
  ): BudgetPolicy;
  getProjectCosts(projectId: string): ProjectCostSummary;
  reconcileCostAttempt(
    projectId: string,
    input: ReconcileAttemptInput,
  ): CostAttemptRecord;
  runGc(opts: { dryRun: boolean }): GcResult;
}

export interface VideoFlowEngineOptions {
  homeDir: string;
  repoDir: string;
  cas?: CasStore;
  costAdapter?: CostProviderAdapter;
}

const PROJECT_LAYOUT = [
  'pipeline',
  'metadata',
  'assets',
  'renders',
  path.join('.vf', 'snapshots'),
] as const;

/** Empty/invalid lock files newer than this are treated as a live writer, not stale. */
export const STALE_PENDING_MS = 2_000;

export interface RunLockPayload {
  pid: number;
  token: string;
}

const inProcessLocks = new Map<string, string>();

function isErrnoCode(err: unknown, code: string): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    'code' in err &&
    (err as NodeJS.ErrnoException).code === code
  );
}

export function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return !isErrnoCode(err, 'ESRCH');
  }
}

export function parseLockPayload(raw: string): RunLockPayload | null {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return null;
  }
  try {
    const value: unknown = JSON.parse(trimmed);
    if (typeof value === 'object' && value !== null) {
      const pid = (value as { pid?: unknown }).pid;
      const token = (value as { token?: unknown }).token;
      if (
        typeof pid === 'number' &&
        Number.isInteger(pid) &&
        pid > 0 &&
        typeof token === 'string' &&
        token.length > 0
      ) {
        return { pid, token };
      }
    }
  } catch {
    // Fall through to the legacy bare-PID form.
  }
  if (/^[1-9][0-9]*$/.test(trimmed)) {
    return { pid: Number(trimmed), token: '' };
  }
  return null;
}

export function readLockPayload(lockPath: string): RunLockPayload | null {
  try {
    return parseLockPayload(fs.readFileSync(lockPath, 'utf8'));
  } catch (err) {
    if (isErrnoCode(err, 'ENOENT')) {
      return null;
    }
    throw err;
  }
}

export function canonicalRunLockPath(projectDir: string): string {
  const vfDir = path.join(projectDir, '.vf');
  fs.mkdirSync(vfDir, { recursive: true });
  let canonicalVf: string;
  try {
    canonicalVf = fs.realpathSync(vfDir);
  } catch {
    canonicalVf = path.resolve(vfDir);
  }
  return path.join(canonicalVf, 'run.lock');
}

export function canonicalReclaimGuardPath(lockPath: string): string {
  return `${lockPath}.reclaim`;
}

function publishLockFile(targetPath: string, payload: string): boolean {
  const dir = path.dirname(targetPath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = path.join(
    dir,
    `.${path.basename(targetPath)}.${randomUUID()}.tmp`,
  );
  const fd = fs.openSync(tmpPath, 'wx');
  try {
    fs.writeFileSync(fd, payload);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  try {
    fs.linkSync(tmpPath, targetPath);
    return true;
  } catch (err) {
    if (isErrnoCode(err, 'EEXIST')) {
      return false;
    }
    throw err;
  } finally {
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // Temp inode is gone or already unlinked.
    }
  }
}

function isReclaimableLock(lockPath: string): boolean {
  try {
    const stat = fs.lstatSync(lockPath);
    const parsed = readLockPayload(lockPath);
    if (!parsed) {
      return Date.now() - stat.mtimeMs >= STALE_PENDING_MS;
    }
    if (parsed.pid === process.pid) {
      return true;
    }
    return !pidAlive(parsed.pid);
  } catch (err) {
    if (isErrnoCode(err, 'ENOENT')) {
      return true;
    }
    throw err;
  }
}

function sameIdentity(
  left: RunLockPayload | null,
  right: RunLockPayload | null,
): boolean {
  if (left === null || right === null) {
    return left === null && right === null;
  }
  return left.pid === right.pid && left.token === right.token;
}

function unlinkIfReclaimable(lockPath: string): void {
  try {
    const st = fs.lstatSync(lockPath);
    const snapshot = readLockPayload(lockPath);
    if (snapshot && pidAlive(snapshot.pid) && snapshot.pid !== process.pid) {
      return;
    }
    if (!snapshot && Date.now() - st.mtimeMs < STALE_PENDING_MS) {
      return;
    }
    const st2 = fs.lstatSync(lockPath);
    if (st2.ino !== st.ino || st2.dev !== st.dev) {
      return;
    }
    const again = readLockPayload(lockPath);
    if (!sameIdentity(snapshot, again)) {
      return;
    }
    if (again && pidAlive(again.pid) && again.pid !== process.pid) {
      return;
    }
    fs.unlinkSync(lockPath);
  } catch {
    // File already gone or raced.
  }
}

function unlinkIfTokenMatches(lockPath: string, token: string): void {
  try {
    const current = readLockPayload(lockPath);
    if (current && current.token === token) {
      fs.unlinkSync(lockPath);
    }
  } catch {
    // Lock already gone.
  }
}

function acquireReclaimGuard(projectId: string, lockPath: string): string {
  const guardPath = canonicalReclaimGuardPath(lockPath);
  const token = randomUUID();
  const payload = `${JSON.stringify({ pid: process.pid, token })}\n`;
  if (publishLockFile(guardPath, payload)) {
    return token;
  }
  const parsed = readLockPayload(guardPath);
  if (parsed && parsed.pid !== process.pid && pidAlive(parsed.pid)) {
    throw new ConcurrentRunError(projectId);
  }
  throw new StaleReclaimGuardError(projectId, guardPath);
}

function releaseReclaimGuard(lockPath: string, token: string): void {
  unlinkIfTokenMatches(canonicalReclaimGuardPath(lockPath), token);
}

function acquireProjectRunLock(projectId: string, projectDir: string): () => void {
  const lockPath = canonicalRunLockPath(projectDir);
  if (inProcessLocks.has(lockPath)) {
    throw new ConcurrentRunError(projectId);
  }

  const token = randomUUID();
  inProcessLocks.set(lockPath, token);
  const payload = `${JSON.stringify({ pid: process.pid, token })}\n`;

  try {
    if (!publishLockFile(lockPath, payload)) {
      if (!isReclaimableLock(lockPath)) {
        throw new ConcurrentRunError(projectId);
      }
      const guardToken = acquireReclaimGuard(projectId, lockPath);
      try {
        if (!isReclaimableLock(lockPath)) {
          throw new ConcurrentRunError(projectId);
        }
        unlinkIfReclaimable(lockPath);
        if (!publishLockFile(lockPath, payload)) {
          throw new ConcurrentRunError(projectId);
        }
      } finally {
        releaseReclaimGuard(lockPath, guardToken);
      }
    }
  } catch (err) {
    if (inProcessLocks.get(lockPath) === token) {
      inProcessLocks.delete(lockPath);
    }
    throw err;
  }

  let released = false;
  return () => {
    if (released) {
      return;
    }
    released = true;
    if (inProcessLocks.get(lockPath) === token) {
      inProcessLocks.delete(lockPath);
    }
    unlinkIfTokenMatches(lockPath, token);
  };
}

export class VideoFlowEngineImpl implements VideoFlowEngine {
  readonly homeDir: string;
  readonly repoDir: string;
  readonly cas: CasStore;
  readonly costAdapter?: CostProviderAdapter;

  constructor(options: VideoFlowEngineOptions) {
    assertHomeOutsideRepo(options.homeDir, options.repoDir);
    this.homeDir = path.resolve(options.homeDir);
    this.repoDir = path.resolve(options.repoDir);
    this.cas = options.cas ?? createCasStore(this.homeDir);
    if (options.costAdapter !== undefined) {
      this.costAdapter = options.costAdapter;
    }
  }

  loadConfig(): VideoFlowConfig {
    return loadConfig(this.homeDir);
  }

  projectsDir(): string {
    return path.join(this.homeDir, 'projects');
  }

  projectDir(projectId: string): string {
    assertProjectId(projectId);
    return path.join(this.projectsDir(), projectId);
  }

  listWorkflows(): WorkflowSummary[] {
    return listRepoWorkflows(this.repoDir).map((workflow) => ({
      id: workflow.id,
      name: workflow.name,
      description: workflow.description,
      stageIds: workflow.stages.map((stage) => stage.id),
    }));
  }

  listProjects(): ProjectMetadata[] {
    const root = this.projectsDir();
    if (!fs.existsSync(root)) {
      return [];
    }
    const projects: ProjectMetadata[] = [];
    for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory() && !entry.isSymbolicLink()) {
        continue;
      }
      const metaPath = projectMetadataPath(path.join(root, entry.name));
      if (!fs.existsSync(metaPath)) {
        continue;
      }
      try {
        projects.push(loadProjectMetadata(path.join(root, entry.name)));
      } catch {
        continue;
      }
    }
    projects.sort((a, b) => a.id.localeCompare(b.id));
    return projects;
  }

  async getProjectState(projectId: string): Promise<ProjectStateView> {
    const dir = this.requireProjectDir(projectId);
    const metadata = loadProjectMetadata(dir);
    const workflow = this.loadProjectWorkflow(metadata);
    const currentStage = this.requireStage(workflow, metadata.currentStage);
    const head = metadata.headSnapshotId
      ? readSnapshot(dir, metadata.headSnapshotId)
      : null;
    return {
      metadata,
      workflow,
      currentStage,
      head,
      outputs: checkStageOutputs(dir, currentStage),
      dirty: await isWorkspaceDirty(dir, head),
    };
  }

  async initProject(
    projectId: string,
    workflowId: string,
    opts?: { brief?: string; requireCleanHead?: boolean },
  ): Promise<ProjectMetadata> {
    assertProjectId(projectId);
    assertWorkflowId(workflowId);
    const dir = this.projectDir(projectId);
    const projectsRoot = path.dirname(dir);
    fs.mkdirSync(projectsRoot, { recursive: true });
    try {
      const existing = fs.lstatSync(dir);
      if (existing) {
        throw new ProjectExistsError(projectId);
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
        throw err;
      }
    }

    const workflowCommit = opts?.requireCleanHead
      ? assertWorkflowMatchesHead(this.repoDir, workflowId)
      : resolveWorkflowCommit(this.repoDir, workflowId);
    const workflow = loadWorkflowAtCommit(this.repoDir, workflowId, workflowCommit);
    const first = workflow.stages[0];
    if (!first) {
      throw new InvalidIdError(`Workflow "${workflowId}" has no stages.`);
    }

    try {
      fs.mkdirSync(dir);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'EEXIST') {
        throw new ProjectExistsError(projectId);
      }
      throw err;
    }
    for (const rel of PROJECT_LAYOUT) {
      fs.mkdirSync(path.join(dir, rel), { recursive: true });
    }
    const briefPath = path.join(dir, 'brief.txt');
    fs.writeFileSync(briefPath, opts?.brief ?? '', 'utf8');

    const now = new Date().toISOString();
    writeProjectMetadata(dir, {
      id: projectId,
      workflowId,
      workflowCommit,
      headSnapshotId: null,
      currentStage: first.id,
      status: 'active',
      createdAt: now,
      updatedAt: now,
    });

    await createWorkspaceSnapshot(dir, this.cas, 'init');
    return loadProjectMetadata(dir);
  }

  async createSnapshot(projectId: string, label: string): Promise<Snapshot> {
    const dir = this.requireProjectDir(projectId);
    const trimmed = label.trim();
    if (trimmed.length === 0) {
      throw new InvalidIdError('Snapshot label must be a non-empty string.');
    }
    recoverIncrementalJournal(dir);
    return createWorkspaceSnapshot(dir, this.cas, trimmed);
  }

  listSnapshots(projectId: string): Snapshot[] {
    return listProjectSnapshots(this.requireProjectDir(projectId));
  }

  async planCheckout(
    projectId: string,
    targetSnapId: string,
    _opts?: { force?: boolean },
  ): Promise<CheckoutPlan> {
    return planSnapshotCheckout(this.requireProjectDir(projectId), targetSnapId);
  }

  async applyCheckout(
    projectId: string,
    targetSnapId: string,
    targetAssets: Record<string, CasDigest>,
    opts?: { force?: boolean; label?: string },
  ): Promise<CheckoutResult> {
    const dir = this.requireProjectDir(projectId);
    recoverIncrementalJournal(dir);
    return applySnapshotCheckout(dir, this.cas, targetSnapId, targetAssets, opts);
  }

  checkOpenMontage(opts?: {
    agent?: string;
    pipelineName?: string;
    renderer?: 'remotion' | 'hyperframes';
    env?: NodeJS.ProcessEnv;
    pathEnv?: string;
  }): OpenMontagePreflightResult {
    return runOpenMontagePreflight({
      config: loadConfig(this.homeDir),
      agentName: opts?.agent,
      pipelineName: opts?.pipelineName,
      renderer: opts?.renderer,
      env: opts?.env,
      pathEnv: opts?.pathEnv,
    });
  }

  importOpenMontage(
    pipelineName: string,
    opts?: { outWorkflowId?: string; env?: NodeJS.ProcessEnv },
  ): ImportOpenMontageResult {
    const preflight = runOpenMontagePreflight({
      config: loadConfig(this.homeDir),
      pipelineName,
      env: opts?.env,
    });
    return importOpenMontagePipeline({
      openmontageDir: preflight.openmontageDir,
      repoDir: this.repoDir,
      pipelineName,
      outWorkflowId: opts?.outWorkflowId,
    });
  }

  async runStage(
    projectId: string,
    instruction: string,
    opts: RunStageOptions = {},
  ): Promise<RunStageResult> {
    const dir = this.requireProjectDir(projectId);
    const release = this.acquireRunLock(projectId, dir);
    try {
      return await this.runStageLocked(projectId, dir, instruction, opts);
    } finally {
      release();
    }
  }

  async runAllStages(
    projectId: string,
    instruction: string,
    opts: RunAllOptions = {},
  ): Promise<RunAllResult> {
    const dir = this.requireProjectDir(projectId);
    const release = this.acquireRunLock(projectId, dir);
    const executedStages: string[] = [];
    const snapshots: Snapshot[] = [];
    let lastExitCode: number | null = 0;
    let aborted = false;
    let finalVideoRel: string | undefined;
    let exportBundlePath: string | undefined;

    try {
      while (true) {
        const metadata = loadProjectMetadata(dir);
        if (metadata.status === 'completed') {
          return {
            currentStage: metadata.currentStage,
            status: metadata.status,
            completed: true,
            stoppedAtHumanGate: false,
            executedStages,
            snapshots,
            lastExitCode,
            aborted,
            ...(finalVideoRel ? { finalVideoRel } : {}),
            ...(exportBundlePath ? { exportBundlePath } : {}),
          };
        }

        // If this stage is already pending human approval, do not re-run the agent
        if (
          metadata.pendingApproval &&
          metadata.pendingApproval.stageId === metadata.currentStage
        ) {
          if (opts.yes) {
            const adv = await this.advanceStageLocked(projectId, dir, {
              source: 'vf_yes',
              env: opts.env,
              pathEnv: opts.pathEnv,
            });
            if (adv.snapshot) {
              snapshots.push(adv.snapshot);
            }
            if (adv.completed) {
              return {
                currentStage: adv.currentStage,
                status: adv.status,
                completed: true,
                stoppedAtHumanGate: false,
                executedStages,
                snapshots,
                lastExitCode,
                aborted,
                ...(finalVideoRel ? { finalVideoRel } : {}),
                ...(exportBundlePath ? { exportBundlePath } : {}),
              };
            }
            continue;
          }
          return {
            currentStage: metadata.currentStage,
            status: metadata.status,
            completed: false,
            stoppedAtHumanGate: true,
            pendingStage: metadata.currentStage,
            executedStages,
            snapshots,
            lastExitCode: 0,
            aborted: false,
          };
        }

        const stageBefore = metadata.currentStage;
        const result = await this.runStageLocked(projectId, dir, instruction, opts);
        lastExitCode = result.exitCode;
        aborted = result.aborted;
        if (result.snapshot) {
          snapshots.push(result.snapshot);
        }
        if (result.timedOut) {
          return {
            currentStage: result.currentStage,
            status: result.status,
            completed: false,
            stoppedAtHumanGate: false,
            executedStages,
            snapshots,
            lastExitCode: result.exitCode,
            aborted: true,
            timedOut: true,
          };
        }
        if (result.aborted || result.exitCode !== 0 || !result.outputs.satisfied || result.validationError) {
          return {
            currentStage: result.currentStage,
            status: result.status,
            completed: false,
            stoppedAtHumanGate: false,
            executedStages,
            snapshots,
            lastExitCode: result.exitCode,
            aborted: result.aborted,
            ...(result.validationError ? { validationError: result.validationError } : {}),
          };
        }
        executedStages.push(stageBefore);

        const mp4Path = path.join(dir, OPENMONTAGE_FINAL_MP4_REL);
        if (fs.existsSync(mp4Path)) {
          finalVideoRel = OPENMONTAGE_FINAL_MP4_REL;
        }

        if (result.pendingApproval) {
          return {
            currentStage: result.currentStage,
            status: result.status,
            completed: false,
            stoppedAtHumanGate: true,
            pendingStage: result.currentStage,
            executedStages,
            snapshots,
            lastExitCode: result.exitCode,
            aborted: false,
            ...(finalVideoRel ? { finalVideoRel } : {}),
          };
        }

        if (result.status === 'completed') {
          return {
            currentStage: result.currentStage,
            status: result.status,
            completed: true,
            stoppedAtHumanGate: false,
            executedStages,
            snapshots,
            lastExitCode: result.exitCode,
            aborted: false,
            ...(finalVideoRel ? { finalVideoRel } : {}),
            ...(exportBundlePath ? { exportBundlePath } : {}),
          };
        }
      }
    } finally {
      release();
    }
  }

  private async runStageLocked(
    projectId: string,
    dir: string,
    instruction: string,
    opts: RunStageOptions = {},
  ): Promise<RunStageResult> {
    const metadata = loadProjectMetadata(dir);
    if (metadata.status === 'completed') {
      throw new ProjectCompletedError(projectId);
    }

    const workflow = this.loadProjectWorkflow(metadata);
    const stage = this.requireStage(workflow, metadata.currentStage);
    const profile = this.resolveAgentProfile(opts.agent);
    const isOpenMontage = workflow.runtime === 'openmontage';

    let preflight: OpenMontagePreflightResult | undefined;
    let childEnv: NodeJS.ProcessEnv | undefined = opts.env;
    let preRunMtimes: Map<string, number> | undefined;

    if (isOpenMontage) {
      const cfg = loadConfig(this.homeDir);
      const selectedRenderer = detectSelectedRenderer(dir);
      preflight = runOpenMontagePreflight({
        config: cfg,
        agentName: opts.agent ?? cfg.defaultAgent,
        pipelineName: workflow.openmontage_pipeline,
        ...(selectedRenderer ? { renderer: selectedRenderer } : {}),
        env: opts.env,
        pathEnv: opts.pathEnv,
      });
      childEnv = buildOpenMontageEnv(preflight.openmontageDir, dir, opts.env);
      preRunMtimes = new Map<string, number>();
      for (const rel of stage.contract.outputs) {
        const abs = path.join(dir, rel);
        if (fs.existsSync(abs) && fs.statSync(abs).isFile()) {
          preRunMtimes.set(rel, fs.statSync(abs).mtimeMs);
        }
      }
    }

    const prompt = buildStagePrompt({
      workflow,
      stage,
      existingAssets: listExistingAssets(dir),
      userInstruction: instruction,
      ...(preflight ? { openmontageDir: preflight.openmontageDir, projectDir: dir } : {}),
    });

    const resolvedTimeoutMs =
      opts.timeoutMs ?? resolveStageTimeoutMs({ env: opts.env, profile });

    const policy = loadBudgetPolicy(dir);
    const adapter = this.costAdapter ?? createDefaultCostProviderAdapter(policy.currency);
    await recoverLedgerAttempts(dir, adapter);
    const ledger = loadCostLedger(dir);
    const inputHash: CasDigest = `sha256:${createHash('sha256')
      .update(JSON.stringify({ stageId: stage.id, agentCmd: profile.cmd, promptLength: prompt.length }))
      .digest('hex')}`;
    const quote = adapter.quote({
      projectId,
      operation: `agent:${stage.id}`,
      stage: stage.id,
      inputHash,
      metadata: { agentCmd: profile.cmd },
    });
    const budgetSummary = evaluateBudgetSummary({
      policy,
      ledger,
      items: [{ nodeId: `agent:${stage.id}`, quote }],
    });
    if (!budgetSummary.allowed) {
      throwBudgetBlockedError(budgetSummary, { step: stage.id });
    }
    const attempt = createReservationAttempt({
      projectId,
      operation: `agent:${stage.id}`,
      stage: stage.id,
      inputHash,
      quote,
    });
    ledger.attempts.push(attempt);
    saveCostLedger(dir, ledger);
    markAttemptDispatching(dir, ledger, attempt.attemptId);

    let agentResult: Awaited<ReturnType<typeof runAgentCli>>;
    try {
      agentResult = await runAgentCli({
        profile,
        projectDir: dir,
        prompt,
        signal: opts.signal,
        onChunk: opts.onChunk,
        timeoutMs: resolvedTimeoutMs,
        ...(opts.idleTimeoutMs !== undefined ? { idleTimeoutMs: opts.idleTimeoutMs } : {}),
        ...(opts.killTimeoutMs !== undefined ? { killTimeoutMs: opts.killTimeoutMs } : {}),
        ...(childEnv !== undefined ? { env: childEnv } : {}),
      });
    } catch (err) {
      markAttemptReconciliationRequired(dir, ledger, attempt.attemptId, 'agent_error');
      throw err;
    }

    if (agentResult.timedOut) {
      markAttemptReconciliationRequired(dir, ledger, attempt.attemptId, 'agent_timeout');
      const current = loadProjectMetadata(dir);
      return {
        exitCode: agentResult.exitCode,
        aborted: true,
        timedOut: true,
        durationMs: agentResult.durationMs,
        outputs: checkStageOutputs(dir, stage),
        autoAdvanced: false,
        snapshot: null,
        currentStage: current.currentStage,
        status: current.status,
      };
    }

    if (agentResult.aborted) {
      markAttemptReconciliationRequired(dir, ledger, attempt.attemptId, 'agent_aborted');
    } else {
      settleAttempt(dir, ledger, attempt.attemptId, {
        actualAmount: quote.estimate,
        pricingStatus: quote.estimate === null ? 'unknown' : 'estimated',
      });
    }

    const outputs = checkStageOutputs(dir, stage);
    let snapshot: Snapshot | null = null;
    let autoAdvanced = false;
    let pendingApproval = false;
    let validationError: string | undefined;
    let current = loadProjectMetadata(dir);

    if (!agentResult.aborted && agentResult.exitCode === 0 && outputs.satisfied) {
      if (isOpenMontage && preflight && childEnv) {
        const projectsDir = path.dirname(dir);
        const validation = validateOpenMontageStageOutputs({
          openmontageDir: preflight.openmontageDir,
          pythonBin: preflight.pythonBin,
          ffprobeBin: preflight.ffprobeBin,
          projectsDir,
          projectId,
          projectDir: dir,
          stage,
          env: childEnv,
          preRunMtimes,
        });
        if (!validation.valid) {
          validationError = validation.error ?? 'OpenMontage stage validation failed.';
          return {
            exitCode: agentResult.exitCode,
            aborted: agentResult.aborted,
            durationMs: agentResult.durationMs,
            outputs,
            autoAdvanced: false,
            snapshot: null,
            currentStage: current.currentStage,
            status: current.status,
            validationError,
          };
        }

        const nativeStage = stage.contract.openmontage_stage ?? stage.id.replace(/-/g, '_');
        if (nativeStage === 'research') {
          const cpRes = ensureResearchCheckpoint({
            openmontageDir: preflight.openmontageDir,
            pythonBin: preflight.pythonBin,
            projectsDir,
            projectId,
            projectDir: dir,
            env: childEnv,
          });
          if (!cpRes.ok) {
            return {
              exitCode: agentResult.exitCode,
              aborted: agentResult.aborted,
              durationMs: agentResult.durationMs,
              outputs,
              autoAdvanced: false,
              snapshot: null,
              currentStage: current.currentStage,
              status: current.status,
              validationError: cpRes.error ?? 'Failed to write research checkpoint.',
            };
          }
        } else if (stage.contract.gate === 'auto') {
          const existingCp = readNativeCheckpoint(dir, nativeStage);
          if (!existingCp || existingCp.status !== 'completed') {
            const cpRes = writeNativeCheckpoint({
              openmontageDir: preflight.openmontageDir,
              pythonBin: preflight.pythonBin,
              projectsDir,
              projectId,
              projectDir: dir,
              nativeStage,
              status: 'completed',
              humanApproved: false,
              review: { status: 'pass', passed: true },
              env: childEnv,
            });
            if (!cpRes.ok) {
              return {
                exitCode: agentResult.exitCode,
                aborted: agentResult.aborted,
                durationMs: agentResult.durationMs,
                outputs,
                autoAdvanced: false,
                snapshot: null,
                currentStage: current.currentStage,
                status: current.status,
                validationError: cpRes.error ?? `Failed to write ${nativeStage} checkpoint.`,
              };
            }
          }
        }
      }

      if (stage.contract.gate === 'auto') {
        if (stage.contract.snapshot) {
          snapshot = await createWorkspaceSnapshot(dir, this.cas, `auto:${stage.id}`);
        }
        current = this.writeAdvancedMetadata(dir, workflow);
        autoAdvanced = true;
      } else if (isOpenMontage) {
        // Human gate: persist pendingApproval without taking a success snapshot
        const updatedMeta: ProjectMetadata = {
          ...current,
          pendingApproval: {
            stageId: stage.id,
            outputsDigest: computeFilesDigest(dir, stage.contract.outputs),
            updatedAt: new Date().toISOString(),
          },
          updatedAt: new Date().toISOString(),
        };
        writeProjectMetadata(dir, updatedMeta);
        current = updatedMeta;

        if (opts.yes) {
          const adv = await this.advanceStageLocked(projectId, dir, {
            source: 'vf_yes',
            env: opts.env,
            pathEnv: opts.pathEnv,
          });
          snapshot = adv.snapshot;
          autoAdvanced = true;
          current = loadProjectMetadata(dir);
        } else {
          pendingApproval = true;
        }
      }
    }

    return {
      exitCode: agentResult.exitCode,
      aborted: agentResult.aborted,
      durationMs: agentResult.durationMs,
      outputs,
      autoAdvanced,
      snapshot,
      currentStage: current.currentStage,
      status: current.status,
      ...(pendingApproval ? { pendingApproval } : {}),
      ...(validationError ? { validationError } : {}),
    };
  }

  async runLocalWorkflow(
    projectId: string,
    executor: LocalWorkflowExecutor,
  ): Promise<RunLocalWorkflowResult> {
    const dir = this.requireProjectDir(projectId);
    const release = this.acquireRunLock(projectId, dir);
    const snapshots: Snapshot[] = [];
    const executedStages: string[] = [];
    const reusedStages: string[] = [];
    try {
      let current = loadProjectMetadata(dir);
      executor.assertWorkflow?.(current);
      const workflow = this.loadProjectWorkflow(current);
      const stageRecords: Record<string, StageExecutionRecord> = {
        ...(current.stageRecords ?? {}),
      };
      const isLegacyProject = current.stageRecords === undefined;

      for (let i = 0; i < workflow.stages.length; i += 1) {
        const stage = workflow.stages[i]!;
        const inputDigest = await this.computeStageInputDigest(
          executor,
          stage,
          dir,
          current.workflowId,
          current.workflowCommit,
        );

        const existingRecord = stageRecords[stage.id];
        let reusable = false;
        if (existingRecord) {
          reusable = await this.isStageRecordReusable(
            dir,
            stage,
            existingRecord,
            inputDigest,
            executor,
          );
        } else if (isLegacyProject) {
          reusable = await this.isLegacyStageReusable(
            dir,
            current,
            workflow,
            i,
            stage,
            executor,
          );
        }

        if (reusable) {
          reusedStages.push(stage.id);
          if (
            stage.contract.gate === 'human' &&
            current.status !== 'completed' &&
            current.currentStage === stage.id
          ) {
            return {
              currentStage: current.currentStage,
              status: current.status,
              completed: false,
              stoppedAtHumanGate: true,
              snapshots,
              executedStages,
              reusedStages,
            };
          }
          continue;
        }

        // First invalid or incomplete stage: reopen here, clearing completedAt.
        let completedOutputs: StageOutputRecord[] = [];
        let finalAttempt = 0;
        const maxAttempts = 1 + MAX_TRANSIENT_RETRIES;
        let reusableStageAttemptId: string | undefined;

        for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
          finalAttempt = attempt;
          const runningAt = new Date().toISOString();
          stageRecords[stage.id] = {
            version: 1,
            status: 'running',
            attempt,
            inputDigest,
            outputs: [],
            snapshotId: null,
            updatedAt: runningAt,
          };
          const runningMeta: ProjectMetadata = {
            id: current.id,
            workflowId: current.workflowId,
            workflowCommit: current.workflowCommit,
            headSnapshotId: current.headSnapshotId,
            currentStage: stage.id,
            status: 'active',
            createdAt: current.createdAt,
            updatedAt: runningAt,
            stageRecordsVersion: 1,
            stageRecords: { ...stageRecords },
          };
          writeProjectMetadata(dir, runningMeta);
          current = runningMeta;

          const policy = loadBudgetPolicy(dir);
          const adapter = this.costAdapter ?? createDefaultCostProviderAdapter(policy.currency);
          if (attempt === 1) {
            await recoverLedgerAttempts(dir, adapter);
          }
          const ledger = loadCostLedger(dir);
          const stageQuote = adapter.quote({
            projectId,
            operation: `stage:${stage.id}`,
            stage: stage.id,
            inputHash: inputDigest,
          });
          const isBillableStage = stageQuote.estimate === null || stageQuote.estimate > 0;
          let stageAttemptId: string | undefined;

          if (isBillableStage) {
            if (reusableStageAttemptId !== undefined) {
              stageAttemptId = reusableStageAttemptId;
              reusableStageAttemptId = undefined;
            } else {
              const stageBudget = evaluateBudgetSummary({
                policy,
                ledger,
                items: [{ nodeId: `stage:${stage.id}`, quote: stageQuote }],
              });
              if (!stageBudget.allowed) {
                throwBudgetBlockedError(stageBudget, { step: stage.id });
              }
              const stageAttempt = createReservationAttempt({
                projectId,
                operation: `stage:${stage.id}`,
                stage: stage.id,
                inputHash: inputDigest,
                quote: stageQuote,
              });
              ledger.attempts.push(stageAttempt);
              saveCostLedger(dir, ledger);
              stageAttemptId = stageAttempt.attemptId;
              markAttemptDispatching(dir, ledger, stageAttemptId);
            }
          }

          try {
            await executor.runStage(stage.id, dir);
            if (stageAttemptId !== undefined) {
              settleAttempt(dir, ledger, stageAttemptId);
            }
            const outputs = checkStageOutputs(dir, stage);
            if (!outputs.satisfied) {
              throw new MissingOutputsError(
                stage.id,
                outputs.checks.filter((check) => check.missing).map((check) => check.pattern),
              );
            }
            if (executor.validateStage) {
              await executor.validateStage(stage.id, dir);
            }
            completedOutputs = await this.collectStageOutputs(executor, stage, dir);
            break;
          } catch (err) {
            if (stageAttemptId !== undefined) {
              const currentAttempt = ledger.attempts.find((a) => a.attemptId === stageAttemptId);
              if (currentAttempt && currentAttempt.status === 'dispatching') {
                const errRec =
                  typeof err === 'object' && err !== null
                    ? (err as Record<string, unknown>)
                    : undefined;
                const errCode = typeof errRec?.code === 'string' ? errRec.code : undefined;
                if (errRec?.providerCharged === false) {
                  releaseAttempt(dir, ledger, stageAttemptId, errCode ?? 'unsent');
                } else if (errRec?.providerCharged === true) {
                  settleAttempt(dir, ledger, stageAttemptId);
                } else if (stageQuote.deduplicatable === true && attempt < maxAttempts && isTransientStageError(err)) {
                  reusableStageAttemptId = stageAttemptId;
                } else {
                  markAttemptReconciliationRequired(
                    dir,
                    ledger,
                    stageAttemptId,
                    errCode ?? 'ambiguous_dispatch',
                  );
                  const blockedSummary = evaluateBudgetSummary({
                    policy,
                    ledger,
                    items: [{ nodeId: `stage:${stage.id}`, quote: stageQuote }],
                    blockingReconciliation: true,
                  });
                  throw new ReconciliationRequiredError(
                    `Stage "${stage.id}" failed after dispatch; hold retained pending reconciliation (attempt ${stageAttemptId}).`,
                    { budget: blockedSummary, step: stage.id, attemptId: stageAttemptId },
                    { cause: err },
                  );
                }
              }
            }
            const canRetry = attempt < maxAttempts && isTransientStageError(err);
            if (!canRetry) {
              const failedAt = new Date().toISOString();
              stageRecords[stage.id] = {
                version: 1,
                status: 'failed',
                attempt,
                inputDigest,
                outputs: [],
                snapshotId: null,
                updatedAt: failedAt,
              };
              const failedMeta: ProjectMetadata = {
                id: current.id,
                workflowId: current.workflowId,
                workflowCommit: current.workflowCommit,
                headSnapshotId: current.headSnapshotId,
                currentStage: stage.id,
                status: 'active',
                createdAt: current.createdAt,
                updatedAt: failedAt,
                stageRecordsVersion: 1,
                stageRecords: { ...stageRecords },
              };
              writeProjectMetadata(dir, failedMeta);
              throw err;
            }
          }
        }

        executedStages.push(stage.id);

        if (stage.contract.gate === 'human') {
          const gateAt = new Date().toISOString();
          stageRecords[stage.id] = {
            version: 1,
            status: 'completed',
            attempt: finalAttempt,
            inputDigest,
            outputs: completedOutputs,
            snapshotId: null,
            updatedAt: gateAt,
            completedAt: gateAt,
          };
          const gateMeta: ProjectMetadata = {
            id: current.id,
            workflowId: current.workflowId,
            workflowCommit: current.workflowCommit,
            headSnapshotId: current.headSnapshotId,
            currentStage: stage.id,
            status: 'active',
            createdAt: current.createdAt,
            updatedAt: gateAt,
            stageRecordsVersion: 1,
            stageRecords: { ...stageRecords },
          };
          if (executor.onBeforePublishMetadata) {
            await executor.onBeforePublishMetadata(stage.id, dir);
          }
          writeProjectMetadata(dir, gateMeta);
          current = gateMeta;
          return {
            currentStage: current.currentStage,
            status: current.status,
            completed: false,
            stoppedAtHumanGate: true,
            snapshots,
            executedStages,
            reusedStages,
          };
        }

        let snap: Snapshot | null = null;
        if (stage.contract.snapshot) {
          snap = await prepareWorkspaceSnapshot(dir, this.cas, `auto:${stage.id}`, new Date(), {
            currentStage: stage.id,
            parent: current.headSnapshotId,
            provenance: 'engine-stage',
          });
          snapshots.push(snap);
        }

        const publishedAt = snap?.createdAt ?? new Date().toISOString();
        stageRecords[stage.id] = {
          version: 1,
          status: 'completed',
          attempt: finalAttempt,
          inputDigest,
          outputs: completedOutputs,
          snapshotId: snap ? snap.id : null,
          updatedAt: publishedAt,
          completedAt: publishedAt,
        };

        const isLast = i >= workflow.stages.length - 1;
        const nextStageId = isLast ? stage.id : workflow.stages[i + 1]!.id;
        const nextMeta: ProjectMetadata = {
          id: current.id,
          workflowId: current.workflowId,
          workflowCommit: current.workflowCommit,
          headSnapshotId: snap ? snap.id : current.headSnapshotId,
          currentStage: nextStageId,
          status: isLast ? 'completed' : 'active',
          createdAt: current.createdAt,
          updatedAt: publishedAt,
          ...(isLast ? { completedAt: publishedAt } : {}),
          stageRecordsVersion: 1,
          stageRecords: { ...stageRecords },
        };
        if (executor.onBeforePublishMetadata) {
          await executor.onBeforePublishMetadata(stage.id, dir);
        }
        writeProjectMetadata(dir, nextMeta);
        current = nextMeta;
      }

      if (current.status !== 'completed' && workflow.stages.length > 0) {
        const lastStage = workflow.stages[workflow.stages.length - 1]!;
        const finishedAt = new Date().toISOString();
        const completedMeta: ProjectMetadata = {
          id: current.id,
          workflowId: current.workflowId,
          workflowCommit: current.workflowCommit,
          headSnapshotId: current.headSnapshotId,
          currentStage: lastStage.id,
          status: 'completed',
          createdAt: current.createdAt,
          updatedAt: finishedAt,
          completedAt: finishedAt,
          ...(current.stageRecordsVersion !== undefined
            ? { stageRecordsVersion: current.stageRecordsVersion }
            : {}),
          ...(current.stageRecords !== undefined
            ? { stageRecords: { ...stageRecords } }
            : {}),
        };
        writeProjectMetadata(dir, completedMeta);
        current = completedMeta;
      }

      return {
        currentStage: current.currentStage,
        status: current.status,
        completed: current.status === 'completed',
        stoppedAtHumanGate: false,
        snapshots,
        executedStages,
        reusedStages,
      };
    } finally {
      release();
    }
  }

  async advanceStage(
    projectId: string,
    opts?: AdvanceStageOptions,
  ): Promise<AdvanceStageResult> {
    const dir = this.requireProjectDir(projectId);
    const release = this.acquireRunLock(projectId, dir);
    try {
      return await this.advanceStageLocked(projectId, dir, opts);
    } finally {
      release();
    }
  }

  private async advanceStageLocked(
    projectId: string,
    dir: string,
    opts?: AdvanceStageOptions,
  ): Promise<AdvanceStageResult> {
    const metadata = loadProjectMetadata(dir);
    if (metadata.status === 'completed') {
      throw new ProjectCompletedError(projectId);
    }

    const workflow = this.loadProjectWorkflow(metadata);
    const stage = this.requireStage(workflow, metadata.currentStage);
    const outputs = checkStageOutputs(dir, stage);
    if (!outputs.satisfied) {
      throw new MissingOutputsError(
        stage.id,
        outputs.checks.filter((check) => check.missing).map((check) => check.pattern),
      );
    }

    if (workflow.runtime === 'openmontage') {
      if (
        !metadata.pendingApproval ||
        metadata.pendingApproval.stageId !== stage.id
      ) {
        throw new VideoFlowError(
          `Stage "${stage.id}" has no pending approval record. Run the stage first before advancing.`,
          4,
          'VALIDATION',
        );
      }
      const currentDigest = computeFilesDigest(dir, stage.contract.outputs);
      if (currentDigest !== metadata.pendingApproval.outputsDigest) {
        throw new VideoFlowError(
          `Stage "${stage.id}" outputs were modified after pausing (pending digest mismatch). Re-run the stage to validate fresh outputs.`,
          4,
          'VALIDATION',
        );
      }

      const selectedRenderer = detectSelectedRenderer(dir);
      const preflight = runOpenMontagePreflight({
        config: loadConfig(this.homeDir),
        pipelineName: workflow.openmontage_pipeline,
        ...(selectedRenderer ? { renderer: selectedRenderer } : {}),
        env: opts?.env,
        pathEnv: opts?.pathEnv,
      });
      const childEnv = buildOpenMontageEnv(preflight.openmontageDir, dir, opts?.env);
      const projectsDir = path.dirname(dir);
      const nativeStage = stage.contract.openmontage_stage ?? stage.id.replace(/-/g, '_');

      if (nativeStage === 'proposal') {
        const sync = synchronizeProposalApproval({
          openmontageDir: preflight.openmontageDir,
          pythonBin: preflight.pythonBin,
          projectsDir,
          projectId,
          projectDir: dir,
          source: opts?.source ?? 'vf_next',
          ...(opts?.approveBudgetUsd !== undefined
            ? { approveBudgetUsd: opts.approveBudgetUsd }
            : {}),
          env: childEnv,
        });
        if (!sync.ok) {
          throw new VideoFlowError(
            sync.error ?? 'Proposal approval synchronization failed.',
            4,
            'VALIDATION',
          );
        }
      } else {
        // Revalidate outputs before writing completed + human_approved=True checkpoint
        const preValidation = validateOpenMontageStageOutputs({
          openmontageDir: preflight.openmontageDir,
          pythonBin: preflight.pythonBin,
          ffprobeBin: preflight.ffprobeBin,
          projectsDir,
          projectId,
          projectDir: dir,
          stage,
          env: childEnv,
        });
        if (!preValidation.valid) {
          throw new VideoFlowError(
            preValidation.error ?? `Stage "${stage.id}" failed OpenMontage validation.`,
            4,
            'VALIDATION',
          );
        }
        const existingCp = readNativeCheckpoint(dir, nativeStage);
        const cpRes = writeNativeCheckpoint({
          openmontageDir: preflight.openmontageDir,
          pythonBin: preflight.pythonBin,
          projectsDir,
          projectId,
          projectDir: dir,
          nativeStage,
          status: 'completed',
          humanApproved: true,
          review:
            existingCp && typeof existingCp.review === 'object' && existingCp.review !== null
              ? (existingCp.review as Record<string, unknown>)
              : { status: 'pass', passed: true },
          metadata: { approval_source: opts?.source ?? 'vf_next' },
          env: childEnv,
        });
        if (!cpRes.ok) {
          throw new VideoFlowError(
            cpRes.error ?? `Failed to write approved checkpoint for stage "${nativeStage}".`,
            4,
            'VALIDATION',
          );
        }
      }

      const validation = validateOpenMontageStageOutputs({
        openmontageDir: preflight.openmontageDir,
        pythonBin: preflight.pythonBin,
        ffprobeBin: preflight.ffprobeBin,
        projectsDir,
        projectId,
        projectDir: dir,
        stage,
        env: childEnv,
        postApproval: true,
      });
      if (!validation.valid) {
        throw new VideoFlowError(
          validation.error ?? `Stage "${stage.id}" failed OpenMontage validation.`,
          4,
          'VALIDATION',
        );
      }
    }

    let snapshot: Snapshot | null = null;
    if (stage.contract.snapshot) {
      snapshot = await prepareWorkspaceSnapshot(dir, this.cas, `gate:${stage.id}`, new Date(), {
        currentStage: stage.id,
        parent: metadata.headSnapshotId,
      });
    }

    const previousStage = stage.id;
    const current = this.writeAdvancedMetadata(dir, workflow, snapshot);
    return {
      outputs,
      snapshot,
      previousStage,
      currentStage: current.currentStage,
      status: current.status,
      completed: current.status === 'completed',
    };
  }

  async previewIncremental(
    projectId: string,
    edit: IncrementalEditRequest,
    options?: { costAdapter?: CostProviderAdapter },
  ): Promise<IncrementalPreview> {
    const dir = this.requireProjectDir(projectId);
    const costAdapter = options?.costAdapter ?? this.costAdapter;
    const plan = await planIncrementalBuild(
      dir,
      edit,
      costAdapter !== undefined ? { costAdapter } : undefined,
    );
    return plan.preview;
  }

  async executeIncremental(
    projectId: string,
    edit: IncrementalEditRequest,
    digest: CasDigest,
    options?: IncrementalOptions,
  ): Promise<IncrementalExecuteResult> {
    const dir = this.requireProjectDir(projectId);
    const release = this.acquireRunLock(projectId, dir);
    try {
      const meta = loadProjectMetadata(dir);
      const workflow = this.loadProjectWorkflow(meta);
      const costAdapter = options?.costAdapter ?? this.costAdapter;
      const mergedOptions: IncrementalOptions | undefined =
        options !== undefined || costAdapter !== undefined
          ? {
              ...options,
              ...(costAdapter !== undefined ? { costAdapter } : {}),
            }
          : undefined;
      return await runIncrementalExecution({
        projectDir: dir,
        cas: this.cas,
        workflow,
        edit,
        expectedDigest: digest,
        maxTransientRetries: MAX_TRANSIENT_RETRIES,
        isTransientError: isTransientStageError,
        ...(mergedOptions !== undefined ? { options: mergedOptions } : {}),
      });
    } finally {
      release();
    }
  }

  getBudgetPolicy(projectId: string): BudgetPolicy {
    const dir = this.requireProjectDir(projectId);
    return loadBudgetPolicy(dir);
  }

  setBudgetPolicy(
    projectId: string,
    opts: { limit: number | null; currency?: string },
  ): BudgetPolicy {
    const dir = this.requireProjectDir(projectId);
    const release = this.acquireRunLock(projectId, dir);
    try {
      const existing = loadBudgetPolicy(dir);
      const currency =
        opts.currency !== undefined ? normalizeCurrency(opts.currency) : existing.currency;
      return saveBudgetPolicy(dir, {
        version: 1,
        currency,
        limit: opts.limit,
        updatedAt: new Date().toISOString(),
      });
    } finally {
      release();
    }
  }

  getProjectCosts(projectId: string): ProjectCostSummary {
    const dir = this.requireProjectDir(projectId);
    return getProjectCostSummary(dir);
  }

  reconcileCostAttempt(
    projectId: string,
    input: ReconcileAttemptInput,
  ): CostAttemptRecord {
    const dir = this.requireProjectDir(projectId);
    const release = this.acquireRunLock(projectId, dir);
    try {
      return reconcileAttemptRecord(dir, input);
    } finally {
      release();
    }
  }

  runGc(opts: { dryRun: boolean }): GcResult {
    return this.cas.gc(opts);
  }

  private requireProjectDir(projectId: string): string {
    const dir = this.projectDir(projectId);
    if (!fs.existsSync(projectMetadataPath(dir))) {
      throw new ProjectNotFoundError(projectId);
    }
    return dir;
  }

  private loadProjectWorkflow(metadata: ProjectMetadata): WorkflowSpec {
    return loadWorkflowAtCommit(
      this.repoDir,
      metadata.workflowId,
      metadata.workflowCommit,
    );
  }

  private requireStage(workflow: WorkflowSpec, stageId: string): WorkflowStage {
    const stage = workflow.stages.find((item) => item.id === stageId);
    if (!stage) {
      throw new InvalidIdError(
        `Stage "${stageId}" is not in workflow "${workflow.id}".`,
      );
    }
    return stage;
  }

  private resolveAgentProfile(agentName?: string): AgentProfile {
    const config = this.loadConfig();
    const name = agentName && agentName.trim().length > 0
      ? agentName.trim()
      : config.defaultAgent;
    const profile = Object.hasOwn(config.agents, name)
      ? config.agents[name]
      : undefined;
    if (!profile) {
      throw new UnknownAgentError(name, Object.keys(config.agents).sort());
    }
    return profile;
  }

  private async computeStageInputDigest(
    executor: LocalWorkflowExecutor,
    stage: WorkflowStage,
    projectDir: string,
    workflowId: string,
    workflowCommit: string,
  ): Promise<CasDigest> {
    if (executor.computeStageInputDigest) {
      return executor.computeStageInputDigest(stage.id, projectDir, {
        workflowId,
        workflowCommit,
        stage,
      });
    }
    const payload = JSON.stringify({
      version: 1,
      workflowId,
      workflowCommit,
      stageId: stage.id,
      contract: stage.contract,
    });
    const hex = createHash('sha256').update(payload).digest('hex');
    return `sha256:${hex}`;
  }

  private async collectStageOutputs(
    executor: LocalWorkflowExecutor,
    stage: WorkflowStage,
    projectDir: string,
  ): Promise<StageOutputRecord[]> {
    if (executor.collectStageOutputs) {
      return executor.collectStageOutputs(stage.id, projectDir, stage);
    }
    const check = checkStageOutputs(projectDir, stage);
    const relSet = new Set<string>();
    for (const entry of check.checks) {
      for (const matched of entry.matched) {
        relSet.add(matched.replace(/\\/g, '/'));
      }
    }
    const sorted = [...relSet].sort();
    const out: StageOutputRecord[] = [];
    for (const rel of sorted) {
      const abs = path.join(projectDir, rel);
      const stat = fs.lstatSync(abs);
      if (stat.isSymbolicLink() || !stat.isFile()) {
        throw new InvalidPathError(`Stage "${stage.id}" output "${rel}" is not a regular file.`);
      }
      out.push({ path: rel, sha256: await hashFile(abs) });
    }
    return out;
  }

  private async isStageRecordReusable(
    projectDir: string,
    stage: WorkflowStage,
    record: StageExecutionRecord,
    inputDigest: CasDigest,
    executor: LocalWorkflowExecutor,
  ): Promise<boolean> {
    if (record.version !== 1 || record.status !== 'completed') {
      return false;
    }
    if (record.inputDigest !== inputDigest || record.outputs.length === 0) {
      return false;
    }
    const check = checkStageOutputs(projectDir, stage);
    if (!check.satisfied) {
      return false;
    }
    let currentOutputs: StageOutputRecord[];
    try {
      currentOutputs = await this.collectStageOutputs(executor, stage, projectDir);
    } catch {
      return false;
    }
    if (currentOutputs.length !== record.outputs.length) {
      return false;
    }
    for (let i = 0; i < record.outputs.length; i += 1) {
      const expected = record.outputs[i];
      const actual = currentOutputs[i];
      if (!expected || !actual || expected.path !== actual.path || expected.sha256 !== actual.sha256) {
        return false;
      }
    }
    if (executor.validateStage) {
      try {
        await executor.validateStage(stage.id, projectDir);
      } catch {
        return false;
      }
    }
    return true;
  }

  private async isLegacyStageReusable(
    projectDir: string,
    meta: ProjectMetadata,
    workflow: WorkflowSpec,
    stageIndex: number,
    stage: WorkflowStage,
    executor: LocalWorkflowExecutor,
  ): Promise<boolean> {
    const currentIndex = workflow.stages.findIndex((s) => s.id === meta.currentStage);
    const alreadyPassed =
      meta.status === 'completed' || (currentIndex >= 0 && stageIndex < currentIndex);
    if (!alreadyPassed || !meta.headSnapshotId) {
      return false;
    }
    const check = checkStageOutputs(projectDir, stage);
    if (!check.satisfied) {
      return false;
    }

    // Walk snapshot chain from HEAD to find the pinned auto snapshot backing this stage.
    const chain: Snapshot[] = [];
    let cursor: string | null = meta.headSnapshotId;
    const visited = new Set<string>();
    while (cursor && !visited.has(cursor)) {
      visited.add(cursor);
      try {
        const snap = readSnapshot(projectDir, cursor);
        chain.push(snap);
        cursor = snap.parent;
      } catch {
        return false;
      }
    }

    let backingSnap: Snapshot | undefined;
    if (stage.contract.snapshot) {
      backingSnap = chain.find((s) => s.label === `auto:${stage.id}`);
    } else {
      // For non-snapshot stages (like research), verify against the earliest auto snapshot after it.
      for (let j = stageIndex + 1; j < workflow.stages.length; j += 1) {
        const nextStage = workflow.stages[j]!;
        const candidate = chain.find((s) => s.label === `auto:${nextStage.id}`);
        if (candidate) {
          backingSnap = candidate;
          break;
        }
      }
    }
    if (!backingSnap) {
      return false;
    }

    let currentOutputs: StageOutputRecord[];
    try {
      currentOutputs = await this.collectStageOutputs(executor, stage, projectDir);
    } catch {
      return false;
    }
    if (currentOutputs.length === 0) {
      return false;
    }
    for (const output of currentOutputs) {
      const snapDigest =
        backingSnap.assets[output.path] ?? backingSnap.stateFiles[output.path];
      if (!snapDigest || snapDigest !== output.sha256) {
        return false;
      }
    }
    if (executor.validateStage) {
      try {
        await executor.validateStage(stage.id, projectDir);
      } catch {
        return false;
      }
    }
    return true;
  }

  private writeAdvancedMetadata(
    projectDir: string,
    workflow: WorkflowSpec,
    snapshot?: Snapshot | null,
  ): ProjectMetadata {
    const meta = loadProjectMetadata(projectDir);
    const index = workflow.stages.findIndex((stage) => stage.id === meta.currentStage);
    const now = snapshot?.createdAt ?? new Date().toISOString();
    const headSnapshotId = snapshot ? snapshot.id : meta.headSnapshotId;
    const lastIndex = workflow.stages.length - 1;
    const recordFields = {
      ...(meta.stageRecordsVersion !== undefined
        ? { stageRecordsVersion: meta.stageRecordsVersion }
        : {}),
      ...(meta.stageRecords !== undefined ? { stageRecords: meta.stageRecords } : {}),
    };
    if (index < 0 || index >= lastIndex) {
      const completed: ProjectMetadata = {
        id: meta.id,
        workflowId: meta.workflowId,
        workflowCommit: meta.workflowCommit,
        headSnapshotId,
        currentStage: meta.currentStage,
        status: 'completed',
        createdAt: meta.createdAt,
        updatedAt: now,
        completedAt: now,
        ...recordFields,
      };
      writeProjectMetadata(projectDir, completed);
      return completed;
    }
    const next = workflow.stages[index + 1];
    if (!next) {
      throw new InvalidIdError(`Workflow "${workflow.id}" has no next stage.`);
    }
    const advanced: ProjectMetadata = {
      id: meta.id,
      workflowId: meta.workflowId,
      workflowCommit: meta.workflowCommit,
      headSnapshotId,
      currentStage: next.id,
      status: 'active',
      createdAt: meta.createdAt,
      updatedAt: now,
      ...recordFields,
    };
    writeProjectMetadata(projectDir, advanced);
    return advanced;
  }

  private acquireRunLock(projectId: string, projectDir: string): () => void {
    return acquireProjectRunLock(projectId, projectDir);
  }
}

export function createEngine(options: VideoFlowEngineOptions): VideoFlowEngineImpl {
  return new VideoFlowEngineImpl(options);
}
