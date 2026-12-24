export const EXIT_CODE = {
  GENERIC: 1,
  VALIDATION: 4,
  GIT: 10,
  LOCKED: 27,
  BLOCKED: 28,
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

export class CheckoutError extends VideoFlowError {
  readonly httpStatus: number;
  readonly items: string[];

  constructor(
    code: string,
    message: string,
    httpStatus: number,
    items: string[] = [],
  ) {
    const exitCode = httpStatus === 400 ? EXIT_CODE.VALIDATION : EXIT_CODE.CONFLICT;
    super(message, exitCode, code);
    this.httpStatus = httpStatus;
    this.items = items;
  }
}

export class ArtifactError extends VideoFlowError {
  readonly httpStatus: number;
  readonly items: string[];

  constructor(
    code: string,
    message: string,
    httpStatus: number,
    items: string[] = [],
  ) {
    const exitCode = httpStatus === 400 || httpStatus === 422 ? EXIT_CODE.VALIDATION : EXIT_CODE.GENERIC;
    super(message, exitCode, code);
    this.httpStatus = httpStatus;
    this.items = items;
  }
}

export const RELEASE_ERROR_STATUS = {
  INVALID_REQUEST: 400,
  INVALID_TAG_NAME: 400,
  INVALID_COMMIT: 400,
  WORKSPACE_MISMATCH: 409,
  TAG_EXISTS: 409,
  TAG_NAME_CONFLICT: 409,
  TOO_MANY_RELEASES: 409,
  RELEASE_FAILED: 500,
} as const;

export type ReleaseErrorCode = keyof typeof RELEASE_ERROR_STATUS;

export class ReleaseError extends VideoFlowError {
  readonly httpStatus: number;
  readonly items: string[];

  constructor(code: ReleaseErrorCode, message: string, items: string[] = []) {
    const httpStatus = RELEASE_ERROR_STATUS[code];
    const exitCode = httpStatus === 400 ? EXIT_CODE.VALIDATION : httpStatus === 409 ? EXIT_CODE.CONFLICT : EXIT_CODE.GENERIC;
    super(message, exitCode, code);
    this.httpStatus = httpStatus;
    this.items = items;
  }
}

export class SaveFailedError extends VideoFlowError {
  readonly phase: 'write' | 'commit';
  readonly rolledBack: string[];
  readonly leftBehind: string[];
  readonly targets: string[];
  readonly orphanObjects?: boolean;

  constructor(
    message: string,
    details: {
      phase: 'write' | 'commit';
      rolledBack: string[];
      leftBehind: string[];
      targets: string[];
      code?: string;
      orphanObjects?: boolean;
    },
  ) {
    super(message, EXIT_CODE.CONFLICT, details.code ?? 'SAVE_FAILED');
    this.phase = details.phase;
    this.rolledBack = details.rolledBack;
    this.leftBehind = details.leftBehind;
    this.targets = details.targets;
    if (details.orphanObjects !== undefined) {
      this.orphanObjects = details.orphanObjects;
    }
  }
}
