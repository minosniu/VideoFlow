import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createCasStore, type CasStore } from './cas.js';
import { loadConfig } from './config.js';
import {
  ConcurrentRunError,
  InvalidIdError,
  MissingOutputsError,
  ProjectCompletedError,
  ProjectExistsError,
  ProjectNotFoundError,
  StaleReclaimGuardError,
  UnknownAgentError,
} from './errors.js';
import { assertHomeOutsideRepo, assertProjectId, assertWorkflowId } from './paths.js';
import {
  applyCheckout as applySnapshotCheckout,
  createSnapshot as createWorkspaceSnapshot,
  isWorkspaceDirty,
  listSnapshots as listProjectSnapshots,
  loadProjectMetadata,
  planCheckout as planSnapshotCheckout,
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
  checkStageOutputs,
  listWorkflows as listRepoWorkflows,
  loadWorkflowAtCommit,
  resolveWorkflowCommit,
} from './workflow.js';
import type {
  AdvanceStageResult,
  AgentProfile,
  CasDigest,
  CheckoutPlan,
  CheckoutResult,
  GcResult,
  ProjectMetadata,
  ProjectStateView,
  RunStageOptions,
  RunStageResult,
  Snapshot,
  VideoFlowConfig,
  WorkflowSpec,
  WorkflowStage,
  WorkflowSummary,
} from './types.js';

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
  runGc(opts: { dryRun: boolean }): GcResult;
}

export interface VideoFlowEngineOptions {
  homeDir: string;
  repoDir: string;
  cas?: CasStore;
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

  constructor(options: VideoFlowEngineOptions) {
    assertHomeOutsideRepo(options.homeDir, options.repoDir);
    this.homeDir = path.resolve(options.homeDir);
    this.repoDir = path.resolve(options.repoDir);
    this.cas = options.cas ?? createCasStore(this.homeDir);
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
    opts?: { brief?: string },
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

    const workflowCommit = resolveWorkflowCommit(this.repoDir, workflowId);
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
    return applySnapshotCheckout(
      this.requireProjectDir(projectId),
      this.cas,
      targetSnapId,
      targetAssets,
      opts,
    );
  }

  async runStage(
    projectId: string,
    instruction: string,
    opts: RunStageOptions = {},
  ): Promise<RunStageResult> {
    const dir = this.requireProjectDir(projectId);
    const metadata = loadProjectMetadata(dir);
    if (metadata.status === 'completed') {
      throw new ProjectCompletedError(projectId);
    }

    const workflow = this.loadProjectWorkflow(metadata);
    const stage = this.requireStage(workflow, metadata.currentStage);
    const profile = this.resolveAgentProfile(opts.agent);
    const prompt = buildStagePrompt({
      workflow,
      stage,
      existingAssets: listExistingAssets(dir),
      userInstruction: instruction,
    });

    const release = this.acquireRunLock(projectId, dir);
    try {
      const agentResult = await runAgentCli({
        profile,
        projectDir: dir,
        prompt,
        signal: opts.signal,
        onChunk: opts.onChunk,
      });

      const outputs = checkStageOutputs(dir, stage);
      let snapshot: Snapshot | null = null;
      let autoAdvanced = false;
      let current = loadProjectMetadata(dir);

      if (
        !agentResult.aborted &&
        agentResult.exitCode === 0 &&
        outputs.satisfied &&
        stage.contract.gate === 'auto'
      ) {
        if (stage.contract.snapshot) {
          snapshot = await createWorkspaceSnapshot(dir, this.cas, `auto:${stage.id}`);
        }
        current = this.writeAdvancedMetadata(dir, workflow);
        autoAdvanced = true;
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
      };
    } finally {
      release();
    }
  }

  async runLocalWorkflow(
    projectId: string,
    executor: {
      runStage: (stageId: string, projectDir: string) => Promise<void>;
      validateStage?: (stageId: string, projectDir: string) => Promise<void> | void;
    },
  ): Promise<{
    currentStage: string;
    status: ProjectMetadata['status'];
    completed: boolean;
    stoppedAtHumanGate: boolean;
    snapshots: Snapshot[];
  }> {
    const dir = this.requireProjectDir(projectId);
    const initial = loadProjectMetadata(dir);
    if (initial.status === 'completed') {
      throw new ProjectCompletedError(projectId);
    }

    const workflow = this.loadProjectWorkflow(initial);
    const release = this.acquireRunLock(projectId, dir);
    const snapshots: Snapshot[] = [];
    try {
      let current = loadProjectMetadata(dir);
      while (current.status !== 'completed') {
        const stage = this.requireStage(workflow, current.currentStage);
        await executor.runStage(stage.id, dir);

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

        if (stage.contract.gate === 'human') {
          return {
            currentStage: current.currentStage,
            status: current.status,
            completed: false,
            stoppedAtHumanGate: true,
            snapshots,
          };
        }

        if (stage.contract.snapshot) {
          const snap = await createWorkspaceSnapshot(dir, this.cas, `auto:${stage.id}`);
          snapshots.push(snap);
        }
        current = this.writeAdvancedMetadata(dir, workflow);
      }

      return {
        currentStage: current.currentStage,
        status: current.status,
        completed: current.status === 'completed',
        stoppedAtHumanGate: false,
        snapshots,
      };
    } finally {
      release();
    }
  }

  async advanceStage(projectId: string): Promise<AdvanceStageResult> {
    const dir = this.requireProjectDir(projectId);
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

    let snapshot: Snapshot | null = null;
    if (stage.contract.snapshot) {
      snapshot = await createWorkspaceSnapshot(dir, this.cas, `gate:${stage.id}`);
    }

    const previousStage = stage.id;
    const current = this.writeAdvancedMetadata(dir, workflow);
    return {
      outputs,
      snapshot,
      previousStage,
      currentStage: current.currentStage,
      status: current.status,
      completed: current.status === 'completed',
    };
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

  private writeAdvancedMetadata(
    projectDir: string,
    workflow: WorkflowSpec,
  ): ProjectMetadata {
    const meta = loadProjectMetadata(projectDir);
    const index = workflow.stages.findIndex((stage) => stage.id === meta.currentStage);
    const now = new Date().toISOString();
    const lastIndex = workflow.stages.length - 1;
    if (index < 0 || index >= lastIndex) {
      const completed: ProjectMetadata = {
        id: meta.id,
        workflowId: meta.workflowId,
        workflowCommit: meta.workflowCommit,
        headSnapshotId: meta.headSnapshotId,
        currentStage: meta.currentStage,
        status: 'completed',
        createdAt: meta.createdAt,
        updatedAt: now,
        completedAt: now,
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
      headSnapshotId: meta.headSnapshotId,
      currentStage: next.id,
      status: 'active',
      createdAt: meta.createdAt,
      updatedAt: now,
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
