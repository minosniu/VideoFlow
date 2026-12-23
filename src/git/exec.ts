import { execFileSync } from 'node:child_process';
import { GitError } from '../errors.js';

export interface GitExecOptions {
  cwd: string;
  env?: NodeJS.ProcessEnv;
  allowFail?: boolean;
  input?: string;
  timeoutMs?: number;
}

export interface GitExecResult {
  status: number;
  stdout: string;
  stderr: string;
}

function gitEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return {
    ...base,
    GIT_TERMINAL_PROMPT: '0',
    GIT_OPTIONAL_LOCKS: '0',
  };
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
