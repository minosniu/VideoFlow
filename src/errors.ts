export const EXIT_CODE = {
  GENERIC: 1,
  HOME_INSIDE_REPO: 2,
  CONFIG: 3,
  VALIDATION: 4,
  DIRTY_WORKSPACE: 5,
  MISSING_CAS_OBJECT: 6,
  CORRUPT_SNAPSHOT: 7,
  SNAPSHOT_NOT_FOUND: 8,
  WORKFLOW_PARSE: 9,
  GIT: 10,
  AGENT_CLI: 11,
  PROJECT_NOT_FOUND: 12,
  PROJECT_EXISTS: 13,
  UNKNOWN_AGENT: 14,
  MISSING_OUTPUTS: 15,
  CONCURRENT_RUN: 16,
  STALE_PLAN: 17,
  BUDGET_EXCEEDED: 18,
  PRICE_UNKNOWN: 19,
  SMOKE_PREFLIGHT: 20,
  SMOKE_AGENT: 21,
  SMOKE_SCRIPT: 22,
  SMOKE_MEDIA: 23,
  RECONCILIATION_REQUIRED: 24,
  LEDGER_CORRUPT: 25,
  OPENMONTAGE_PREFLIGHT: 26,
  AGENT_TIMEOUT: 27,
} as const;

export class VideoFlowError extends Error {
  readonly exitCode: number;
  readonly code: string;

  constructor(
    message: string,
    exitCode: number,
    code: string,
    options?: { cause?: unknown },
  ) {
    super(
      message,
      options?.cause !== undefined ? { cause: options.cause } : undefined,
    );
    this.name = new.target.name;
    this.exitCode = exitCode;
    this.code = code;
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

export class HomeInsideRepoError extends VideoFlowError {
  readonly homeDir: string;
  readonly repoDir: string;

  constructor(homeDir: string, repoDir: string) {
    super(
      `VIDEOFLOW_HOME must stay outside the VideoFlow repository. home=${homeDir} repo=${repoDir}`,
      EXIT_CODE.HOME_INSIDE_REPO,
      'HOME_INSIDE_REPO',
    );
    this.homeDir = homeDir;
    this.repoDir = repoDir;
  }
}

export class ConfigError extends VideoFlowError {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, EXIT_CODE.CONFIG, 'CONFIG', options);
  }
}

export class InvalidIdError extends VideoFlowError {
  constructor(message: string) {
    super(message, EXIT_CODE.VALIDATION, 'INVALID_ID');
  }
}

export class InvalidPathError extends VideoFlowError {
  constructor(message: string) {
    super(message, EXIT_CODE.VALIDATION, 'INVALID_PATH');
  }
}

export class DirtyWorkspaceError extends VideoFlowError {
  constructor(message = 'Workspace has unsaved changes. Run vf snap first, or pass --force.') {
    super(message, EXIT_CODE.DIRTY_WORKSPACE, 'DIRTY_WORKSPACE');
  }
}

export class MissingCasObjectError extends VideoFlowError {
  readonly digests: string[];

  constructor(digests: string[], message?: string) {
    super(
      message ??
        `Missing CAS object(s): ${digests.join(', ')}. Aborting before any workspace change.`,
      EXIT_CODE.MISSING_CAS_OBJECT,
      'MISSING_CAS_OBJECT',
    );
    this.digests = digests;
  }
}

export class CorruptSnapshotError extends VideoFlowError {
  readonly source: string;

  constructor(source: string, options?: { cause?: unknown }) {
    super(
      `Snapshot is unreadable or invalid: ${source}. GC aborted without deleting objects.`,
      EXIT_CODE.CORRUPT_SNAPSHOT,
      'CORRUPT_SNAPSHOT',
      options,
    );
    this.source = source;
  }
}

export class SnapshotNotFoundError extends VideoFlowError {
  readonly snapshotId: string;

  constructor(snapshotId: string) {
    super(
      `Snapshot "${snapshotId}" was not found.`,
      EXIT_CODE.SNAPSHOT_NOT_FOUND,
      'SNAPSHOT_NOT_FOUND',
    );
    this.snapshotId = snapshotId;
  }
}

export class WorkflowParseError extends VideoFlowError {
  readonly line: number;

  constructor(message: string, line: number) {
    super(`line ${line}: ${message}`, EXIT_CODE.WORKFLOW_PARSE, 'WORKFLOW_PARSE');
    this.line = line;
  }
}

export class GitError extends VideoFlowError {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, EXIT_CODE.GIT, 'GIT', options);
  }
}

export class AgentCliError extends VideoFlowError {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, EXIT_CODE.AGENT_CLI, 'AGENT_CLI', options);
  }
}

export class ProjectNotFoundError extends VideoFlowError {
  readonly projectId: string;

  constructor(projectId: string) {
    super(`Project "${projectId}" was not found.`, EXIT_CODE.PROJECT_NOT_FOUND, 'PROJECT_NOT_FOUND');
    this.projectId = projectId;
  }
}

export class ProjectExistsError extends VideoFlowError {
  readonly projectId: string;

  constructor(projectId: string) {
    super(`Project "${projectId}" already exists.`, EXIT_CODE.PROJECT_EXISTS, 'PROJECT_EXISTS');
    this.projectId = projectId;
  }
}

export class UnknownAgentError extends VideoFlowError {
  readonly agent: string;

  constructor(agent: string, known: string[]) {
    const list = known.length > 0 ? known.join(', ') : '(none)';
    super(
      `Unknown agent "${agent}". Known agents: ${list}.`,
      EXIT_CODE.UNKNOWN_AGENT,
      'UNKNOWN_AGENT',
    );
    this.agent = agent;
  }
}

export class MissingOutputsError extends VideoFlowError {
  readonly stageId: string;
  readonly missing: string[];

  constructor(stageId: string, missing: string[]) {
    const lines = missing.map((pattern) => `- ${pattern}`).join('\n');
    super(
      `Stage "${stageId}" is missing outputs:\n${lines}`,
      EXIT_CODE.MISSING_OUTPUTS,
      'MISSING_OUTPUTS',
    );
    this.stageId = stageId;
    this.missing = missing;
  }
}

export class ConcurrentRunError extends VideoFlowError {
  readonly projectId: string;

  constructor(projectId: string) {
    super(
      `Project "${projectId}" already has a running Agent CLI process.`,
      EXIT_CODE.CONCURRENT_RUN,
      'CONCURRENT_RUN',
    );
    this.projectId = projectId;
  }
}

export class StaleReclaimGuardError extends VideoFlowError {
  readonly projectId: string;
  readonly guardPath: string;

  constructor(projectId: string, guardPath: string) {
    super(
      [
        `Cannot take the run lock for project "${projectId}".`,
        `A stale or empty reclaim guard is at:`,
        `  ${guardPath}`,
        `Confirm every VideoFlow Agent for this project has stopped.`,
        `Then delete that file and retry.`,
      ].join('\n'),
      EXIT_CODE.CONCURRENT_RUN,
      'STALE_RECLAIM_GUARD',
    );
    this.projectId = projectId;
    this.guardPath = guardPath;
  }
}

export class ProjectCompletedError extends VideoFlowError {
  readonly projectId: string;

  constructor(projectId: string) {
    super(
      `Project "${projectId}" is completed. Check out an earlier snapshot to resume.`,
      EXIT_CODE.VALIDATION,
      'PROJECT_COMPLETED',
    );
    this.projectId = projectId;
  }
}

export class SmokePreflightError extends VideoFlowError {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, EXIT_CODE.SMOKE_PREFLIGHT, 'SMOKE_PREFLIGHT', options);
  }
}

export class SmokeAgentError extends VideoFlowError {
  readonly agentExitCode: number | null;

  constructor(message: string, agentExitCode: number | null, options?: { cause?: unknown }) {
    super(message, EXIT_CODE.SMOKE_AGENT, 'SMOKE_AGENT', options);
    this.agentExitCode = agentExitCode;
  }
}

export class SmokeScriptError extends VideoFlowError {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, EXIT_CODE.SMOKE_SCRIPT, 'SMOKE_SCRIPT', options);
  }
}

export class SmokeMediaError extends VideoFlowError {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, EXIT_CODE.SMOKE_MEDIA, 'SMOKE_MEDIA', options);
  }
}

export interface BudgetErrorDetails {
  budget: import('./types.js').IncrementalBudgetSummary;
  nodeId?: string;
  step?: string;
  shotId?: string;
  attemptId?: string;
}

export class BudgetGuardError extends VideoFlowError {
  readonly budget: import('./types.js').IncrementalBudgetSummary;
  readonly nodeId?: string;
  readonly step?: string;
  readonly shotId?: string;
  readonly attemptId?: string;

  constructor(
    message: string,
    exitCode: number,
    code: string,
    details: BudgetErrorDetails,
    options?: { cause?: unknown },
  ) {
    super(message, exitCode, code, options);
    this.budget = details.budget;
    if (details.nodeId !== undefined) this.nodeId = details.nodeId;
    if (details.step !== undefined) this.step = details.step;
    if (details.shotId !== undefined) this.shotId = details.shotId;
    if (details.attemptId !== undefined) this.attemptId = details.attemptId;
  }

  toPayload(): {
    code: string;
    message: string;
    budget: import('./types.js').IncrementalBudgetSummary;
    nodeId?: string;
    step?: string;
    shotId?: string;
  } {
    return {
      code: this.code,
      message: this.message,
      budget: this.budget,
      ...(this.nodeId !== undefined ? { nodeId: this.nodeId } : {}),
      ...(this.step !== undefined ? { step: this.step } : {}),
      ...(this.shotId !== undefined ? { shotId: this.shotId } : {}),
    };
  }
}

export class StalePlanError extends BudgetGuardError {
  constructor(message: string, details: BudgetErrorDetails, options?: { cause?: unknown }) {
    super(message, EXIT_CODE.STALE_PLAN, 'STALE_PLAN', details, options);
  }
}

export class BudgetExceededError extends BudgetGuardError {
  constructor(message: string, details: BudgetErrorDetails, options?: { cause?: unknown }) {
    super(message, EXIT_CODE.BUDGET_EXCEEDED, 'BUDGET_EXCEEDED', details, options);
  }
}

export class PriceUnknownError extends BudgetGuardError {
  constructor(message: string, details: BudgetErrorDetails, options?: { cause?: unknown }) {
    super(message, EXIT_CODE.PRICE_UNKNOWN, 'PRICE_UNKNOWN', details, options);
  }
}

export class ReconciliationRequiredError extends BudgetGuardError {
  constructor(message: string, details: BudgetErrorDetails, options?: { cause?: unknown }) {
    super(message, EXIT_CODE.RECONCILIATION_REQUIRED, 'RECONCILIATION_REQUIRED', details, options);
  }
}

export class LedgerCorruptError extends VideoFlowError {
  readonly source: string;

  constructor(source: string, message?: string, options?: { cause?: unknown }) {
    super(
      message ?? `Cost ledger or budget policy is unreadable or invalid: ${source}.`,
      EXIT_CODE.LEDGER_CORRUPT,
      'LEDGER_CORRUPT',
      options,
    );
    this.source = source;
  }
}

export class OpenMontagePreflightError extends VideoFlowError {
  readonly details: string[];

  constructor(message: string, details: string[] = [], options?: { cause?: unknown }) {
    super(message, EXIT_CODE.OPENMONTAGE_PREFLIGHT, 'OPENMONTAGE_PREFLIGHT', options);
    this.details = details;
  }
}

export class AgentTimeoutError extends VideoFlowError {
  readonly timeoutMs: number;

  constructor(message: string, timeoutMs: number, options?: { cause?: unknown }) {
    super(message, EXIT_CODE.AGENT_TIMEOUT, 'AGENT_TIMEOUT', options);
    this.timeoutMs = timeoutMs;
  }
}
