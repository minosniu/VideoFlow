import fs from 'node:fs';
import path from 'node:path';
import { LockedError } from '../errors.js';
import { gitStdout } from './exec.js';

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

export function lockFilePath(repoDir: string, env?: NodeJS.ProcessEnv): string {
  const gitDir = gitStdout(['rev-parse', '--absolute-git-dir'], { cwd: repoDir, env });
  return path.join(gitDir, 'videoflow-write.lock');
}

function acquireLock(filePath: string): void {
  try {
    fs.writeFileSync(filePath, `${process.pid}\n`, { flag: 'wx', mode: 0o600 });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') {
      throw err;
    }
    let existingPid = -1;
    try {
      existingPid = Number(fs.readFileSync(filePath, 'utf8').trim());
    } catch {
      existingPid = -1;
    }
    if (!isProcessAlive(existingPid)) {
      try {
        fs.unlinkSync(filePath);
      } catch {
        // Another process removed or replaced it.
      }
      try {
        fs.writeFileSync(filePath, `${process.pid}\n`, { flag: 'wx', mode: 0o600 });
        return;
      } catch (retryErr) {
        if ((retryErr as NodeJS.ErrnoException).code !== 'EEXIST') {
          throw retryErr;
        }
      }
    }
    throw new LockedError(
      `LOCKED: repository write lock is held by ${existingPid > 0 ? `pid ${existingPid}` : 'another task'}.`,
    );
  }
}

export async function withWriteLock<T>(
  repoDir: string,
  fn: () => Promise<T> | T,
  env?: NodeJS.ProcessEnv,
): Promise<T> {
  const filePath = lockFilePath(repoDir, env);
  acquireLock(filePath);
  try {
    return await fn();
  } finally {
    try {
      fs.unlinkSync(filePath);
    } catch {
      // Ignore cleanup errors.
    }
  }
}
