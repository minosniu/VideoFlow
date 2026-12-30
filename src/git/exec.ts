import { execFileSync } from 'node:child_process';
import { GitError } from '../errors.js';

export interface GitExecOptions {
  cwd: string;
  env?: NodeJS.ProcessEnv;
  allowFail?: boolean;
  input?: string;
  timeoutMs?: number;
  maxBuffer?: number;
}

export interface GitExecResult {
  status: number;
  stdout: string;
  stderr: string;
}

export interface GitBufferResult {
  status: number;
  stdout: Buffer;
  stderr: string;
}

export const DEFAULT_GIT_MAX_BUFFER = 64 * 1024 * 1024;

export function gitEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return {
    ...base,
    GIT_TERMINAL_PROMPT: '0',
    GIT_OPTIONAL_LOCKS: '0',
  };
}

export function runGitBuffer(
  args: string[],
  options: GitExecOptions,
): GitBufferResult {
  try {
    const stdout = execFileSync('git', args, {
      cwd: options.cwd,
      env: gitEnv(options.env ?? process.env),
      timeout: options.timeoutMs ?? 30_000,
      maxBuffer: options.maxBuffer ?? DEFAULT_GIT_MAX_BUFFER,
      ...(options.input !== undefined
        ? { input: options.input, stdio: ['pipe', 'pipe', 'pipe'] }
        : { stdio: ['ignore', 'pipe', 'pipe'] }),
    });
    return {
      status: 0,
      stdout: Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout ?? ''),
      stderr: '',
    };
  } catch (err) {
    const failed = err as {
      status?: number;
      stdout?: Buffer | string;
      stderr?: Buffer | string;
      message?: string;
    };
    const stdoutBuf = Buffer.isBuffer(failed.stdout)
      ? failed.stdout
      : Buffer.from(failed.stdout ?? '');
    const stderrStr = Buffer.isBuffer(failed.stderr)
      ? failed.stderr.toString('utf8')
      : (failed.stderr ?? failed.message ?? String(err));
    const result: GitBufferResult = {
      status: failed.status ?? 1,
      stdout: stdoutBuf,
      stderr: stderrStr,
    };
    if (options.allowFail) {
      return result;
    }
    throw new GitError(`git ${args.join(' ')} failed: ${result.stderr.trim()}`, {
      cause: err,
    });
  }
}

export function runGit(
  args: string[],
  options: GitExecOptions,
): GitExecResult {
  try {
    const stdout = execFileSync('git', args, {
      cwd: options.cwd,
      env: gitEnv(options.env ?? process.env),
      encoding: 'utf8',
      timeout: options.timeoutMs ?? 30_000,
      ...(options.input !== undefined
        ? { input: options.input, stdio: ['pipe', 'pipe', 'pipe'] }
        : { stdio: ['ignore', 'pipe', 'pipe'] }),
    });
    return { status: 0, stdout: stdout ?? '', stderr: '' };
  } catch (err) {
    const failed = err as {
      status?: number;
      stdout?: string;
      stderr?: string;
      message?: string;
    };
    const result = {
      status: failed.status ?? 1,
      stdout: failed.stdout ?? '',
      stderr: failed.stderr ?? failed.message ?? String(err),
    };
    if (options.allowFail) {
      return result;
    }
    throw new GitError(`git ${args.join(' ')} failed: ${result.stderr.trim()}`, {
      cause: err,
    });
  }
}

export function gitStdout(args: string[], options: GitExecOptions): string {
  return runGit(args, options).stdout.trim();
}
