export const EXIT_CODE = {
  GENERIC: 1,
  HOME_INSIDE_REPO: 2,
  CONFIG: 3,
  VALIDATION: 4,
  GIT: 10,
  PROJECT_NOT_FOUND: 12,
  PROJECT_EXISTS: 13,
  RECONCILIATION_REQUIRED: 24,
  LEDGER_CORRUPT: 25,
  OPENMONTAGE_PREFLIGHT: 26,
  LOCKED: 27,
  BLOCKED: 28,
  NOT_IMPLEMENTED: 29,
  CONFLICT: 30,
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
      `VIDEOFLOW_HOME must stay outside the VideoFlow checkout. home=${homeDir} repo=${repoDir}`,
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

export class GitError extends VideoFlowError {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, EXIT_CODE.GIT, 'GIT', options);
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

export class BlockedError extends VideoFlowError {
  readonly reasonCode: string;
  readonly items: string[];

  constructor(reasonCode: string, items: string[], message?: string) {
    const listed = items.length > 0 ? items.join(', ') : '(none)';
    super(
      message ?? `BLOCKED ${reasonCode}: ${listed}`,
      EXIT_CODE.BLOCKED,
      'BLOCKED',
    );
    this.reasonCode = reasonCode;
    this.items = items;
  }
}

export class LockedError extends VideoFlowError {
  constructor(message = 'LOCKED: repository write lock is held by another task.') {
    super(message, EXIT_CODE.LOCKED, 'LOCKED');
  }
}

export class ConflictError extends VideoFlowError {
  constructor(message: string) {
    super(message, EXIT_CODE.CONFLICT, 'CONFLICT');
  }
}

export class ReconciliationRequiredError extends VideoFlowError {
  readonly items: string[];

  constructor(items: string[], message?: string) {
    super(
      message ?? `RECONCILIATION_REQUIRED: ${items.join(', ')}`,
      EXIT_CODE.RECONCILIATION_REQUIRED,
      'RECONCILIATION_REQUIRED',
    );
    this.items = items;
  }
}

export class NotImplementedError extends VideoFlowError {
  readonly command: string;

  constructor(command: string) {
    super(
      `Command "${command}" is reserved for a later v0.4.2 phase and is not implemented yet.`,
      EXIT_CODE.NOT_IMPLEMENTED,
      'NOT_IMPLEMENTED',
    );
    this.command = command;
  }
}

export type ErrorNextAction = 'retry' | 'fix_input' | 'await_approval' | 'escalate';

export interface StructuredErrorJson {
  ok: false;
  step: string;
  code: string;
  exitCode: number;
  message: string;
  items: string[];
  stage?: string;
  runId?: string;
  completed: string[];
  next: ErrorNextAction;
}

export interface PipelineErrorContext {
  step: string;
  stage?: string;
  runId?: string;
  completed?: string[];
}

export function attachPipelineContext<T>(err: T, context: PipelineErrorContext): T {
  if (err && typeof err === 'object' && !(err as { pipelineContext?: PipelineErrorContext }).pipelineContext) {
    (err as { pipelineContext?: PipelineErrorContext }).pipelineContext = context;
  }
  return err;
}

export function toErrorJson(
  err: unknown,
  context: PipelineErrorContext,
): StructuredErrorJson {
  const attached =
    err && typeof err === 'object'
      ? (err as { pipelineContext?: PipelineErrorContext }).pipelineContext
      : undefined;
  const effective = attached ?? context;
  const completed = effective.completed ?? [];
  if (err instanceof BlockedError) {
    const next: ErrorNextAction =
      err.reasonCode === 'APPROVAL_ALREADY_CONSUMED' ||
      err.reasonCode === 'APPROVAL_COMMENT_REUSED' ||
      err.reasonCode === 'APPROVAL_RESERVATION_CONFLICT'
        ? 'escalate'
        : err.reasonCode.includes('APPROVAL')
          ? 'await_approval'
          : err.reasonCode === 'RECEIPT_MISSING' ||
              err.reasonCode === 'RECEIPT_DIGEST_MISMATCH' ||
              err.reasonCode === 'COVERAGE_INCOMPLETE' ||
              err.reasonCode === 'UNKNOWN_FILE'
            ? 'fix_input'
            : 'escalate';
    return {
      ok: false,
      step: effective.step,
      code: err.reasonCode,
      exitCode: err.exitCode,
      message: err.message,
      items: err.items,
      ...(effective.stage ? { stage: effective.stage } : {}),
      ...(effective.runId ? { runId: effective.runId } : {}),
      completed,
      next,
    };
  }
  if (err instanceof LockedError) {
    return {
      ok: false,
      step: effective.step,
      code: 'LOCKED',
      exitCode: err.exitCode,
      message: err.message,
      items: [],
      ...(effective.stage ? { stage: effective.stage } : {}),
      ...(effective.runId ? { runId: effective.runId } : {}),
      completed,
      next: 'retry',
    };
  }
  if (err instanceof VideoFlowError) {
    return {
      ok: false,
      step: effective.step,
      code: err.code,
      exitCode: err.exitCode,
      message: err.message,
      items: [],
      ...(effective.stage ? { stage: effective.stage } : {}),
      ...(effective.runId ? { runId: effective.runId } : {}),
      completed,
      next: 'escalate',
    };
  }
  return {
    ok: false,
    step: effective.step,
    code: 'INTERNAL',
    exitCode: EXIT_CODE.BLOCKED,
    message: err instanceof Error ? err.message : String(err),
    items: [],
    ...(effective.stage ? { stage: effective.stage } : {}),
    ...(effective.runId ? { runId: effective.runId } : {}),
    completed,
    next: 'escalate',
  };
}
