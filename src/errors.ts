export const EXIT_CODE = {
  GENERIC: 1,
  HOME_INSIDE_REPO: 2,
  CONFIG: 3,
  VALIDATION: 4,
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
