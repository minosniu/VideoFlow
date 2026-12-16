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

function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function readLockPid(lockPath: string): number | null {
  try {
    const raw = fs.readFileSync(lockPath, 'utf8').trim();
    const pid = Number(raw);
    return Number.isInteger(pid) ? pid : null;
  } catch {
    return null;
  }
}

export class VideoFlowEngineImpl implements VideoFlowEngine {
  readonly homeDir: string;
  readonly repoDir: string;
  readonly cas: CasStore;
  private readonly inProcessRuns = new Set<string>();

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

  async initProject(projectId: string, workflowId: string): Promise<ProjectMetadata> {
    assertProjectId(projectId);
    assertWorkflowId(workflowId);
    const dir = this.projectDir(projectId);
    if (fs.existsSync(projectMetadataPath(dir))) {
      throw new ProjectExistsError(projectId);
    }

    const workflowCommit = resolveWorkflowCommit(this.repoDir, workflowId);
    const workflow = loadWorkflowAtCommit(this.repoDir, workflowId, workflowCommit);
    const first = workflow.stages[0];
    if (!first) {
      throw new InvalidIdError(`Workflow "${workflowId}" has no stages.`);
    }

    fs.mkdirSync(dir, { recursive: true });
    for (const rel of PROJECT_LAYOUT) {
      fs.mkdirSync(path.join(dir, rel), { recursive: true });
    }
    const briefPath = path.join(dir, 'brief.txt');
    if (!fs.existsSync(briefPath)) {
      fs.writeFileSync(briefPath, '');
    }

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
    if (this.inProcessRuns.has(projectId)) {
      throw new ConcurrentRunError(projectId);
    }

    const lockPath = path.join(projectDir, '.vf', 'run.lock');
    fs.mkdirSync(path.dirname(lockPath), { recursive: true });
    try {
      const fd = fs.openSync(lockPath, 'wx');
      try {
        fs.writeFileSync(fd, `${process.pid}\n`);
      } finally {
        fs.closeSync(fd);
      }
    } catch (err) {
      if (
        typeof err === 'object' &&
        err !== null &&
        'code' in err &&
        (err as NodeJS.ErrnoException).code === 'EEXIST'
      ) {
        const owner = readLockPid(lockPath);
        if (owner !== null && owner !== process.pid && pidAlive(owner)) {
          throw new ConcurrentRunError(projectId);
        }
        try {
          fs.unlinkSync(lockPath);
        } catch {
          // raced
        }
        try {
          const fd = fs.openSync(lockPath, 'wx');
          try {
            fs.writeFileSync(fd, `${process.pid}\n`);
          } finally {
            fs.closeSync(fd);
          }
        } catch {
          throw new ConcurrentRunError(projectId);
        }
      } else {
        throw err;
      }
    }

    this.inProcessRuns.add(projectId);
    let released = false;
    return () => {
      if (released) {
        return;
      }
      released = true;
      this.inProcessRuns.delete(projectId);
      try {
        const owner = readLockPid(lockPath);
        if (owner === null || owner === process.pid) {
          fs.unlinkSync(lockPath);
        }
      } catch {
        // lock already gone
      }
    };
  }
}

export function createEngine(options: VideoFlowEngineOptions): VideoFlowEngineImpl {
  return new VideoFlowEngineImpl(options);
}
