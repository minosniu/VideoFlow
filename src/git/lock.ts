import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { LockedError } from '../errors.js';
import { gitStdout } from './exec.js';

const LOCK_CONTENT_RE = /^(\d+)\n([0-9a-f]{32})\n$/;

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

function parseLockContent(raw: string): { pid: number; ownerId: string } | null {
  const m = LOCK_CONTENT_RE.exec(raw);
  if (!m) return null;
  const pid = Number(m[1]);
  if (!Number.isInteger(pid) || pid <= 0) return null;
  return { pid, ownerId: m[2]! };
}

export function lockFilePath(repoDir: string, env?: NodeJS.ProcessEnv): string {
  const gitDir = gitStdout(['rev-parse', '--absolute-git-dir'], { cwd: repoDir, env });
  return path.join(gitDir, 'videoflow-write.lock');
}

export function acquireLock(filePath: string): string {
  const ownerId = randomBytes(16).toString('hex');
  const payload = `${process.pid}\n${ownerId}\n`;

  try {
    fs.writeFileSync(filePath, payload, { flag: 'wx', mode: 0o600 });
    return ownerId;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') {
      throw err;
    }
  }

  let raw = '';
  try {
    raw = fs.readFileSync(filePath, 'utf8');
  } catch {
    throw new LockedError(
      `LOCKED: repository write lock exists and could not be read (${filePath}).`,
    );
  }

  const parsed = parseLockContent(raw);
  if (!parsed) {
    throw new LockedError(
      `LOCKED: repository write lock file is unparseable or legacy format (${filePath}). Remove it manually if no task is running.`,
    );
  }

  if (isProcessAlive(parsed.pid)) {
    throw new LockedError(
      `LOCKED: repository write lock is held by pid ${parsed.pid} (${filePath}).`,
    );
  }

  // Reap dead lock via exclusive .reap sentinel
  const reapPath = `${filePath}.reap`;
  try {
    fs.writeFileSync(reapPath, `${process.pid}\n${ownerId}\n`, { flag: 'wx', mode: 0o600 });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') {
      throw new LockedError(
        `LOCKED: repository write lock reap in progress (${filePath}, ${reapPath}).`,
      );
    }
    throw err;
  }

  try {
    let reRaw = '';
    try {
      reRaw = fs.readFileSync(filePath, 'utf8');
    } catch {
      throw new LockedError(
        `LOCKED: repository write lock changed while reaping (${filePath}).`,
      );
    }
    const reParsed = parseLockContent(reRaw);
    if (
      !reParsed ||
      reParsed.pid !== parsed.pid ||
      reParsed.ownerId !== parsed.ownerId ||
      isProcessAlive(reParsed.pid)
    ) {
      throw new LockedError(
        `LOCKED: repository write lock changed while reaping (${filePath}).`,
      );
    }
    try {
      fs.unlinkSync(filePath);
    } catch {
      // Another process may have removed it.
    }
    try {
      fs.writeFileSync(filePath, payload, { flag: 'wx', mode: 0o600 });
      return ownerId;
    } catch (retryErr) {
      if ((retryErr as NodeJS.ErrnoException).code === 'EEXIST') {
        throw new LockedError(
          `LOCKED: repository write lock was acquired by another task (${filePath}).`,
        );
      }
      throw retryErr;
    }
  } finally {
    try {
      fs.unlinkSync(reapPath);
    } catch {
      // Ignore cleanup errors.
    }
  }
}

export function releaseLock(filePath: string, ownerId: string): void {
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed = parseLockContent(raw);
    if (parsed && parsed.ownerId === ownerId) {
      fs.unlinkSync(filePath);
    }
  } catch {
    // Silent on read error or mismatch.
  }
}

export async function withWriteLock<T>(
  repoDir: string,
  fn: () => Promise<T> | T,
  env?: NodeJS.ProcessEnv,
): Promise<T> {
  const filePath = lockFilePath(repoDir, env);
  const ownerId = acquireLock(filePath);
  try {
    return await fn();
  } finally {
    releaseLock(filePath, ownerId);
  }
}
