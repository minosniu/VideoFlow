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
