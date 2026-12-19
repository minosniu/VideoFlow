import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { LockedError } from '../errors.js';
import { writeJsonDurable } from '../budget.js';
import { lockPath, projectStateDir } from './paths.js';

export interface WriteLock {
  pid: number;
  token: string;
  owner: string;
  createdAt: string;
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function readLock(filePath: string): WriteLock | null {
  if (!fs.existsSync(filePath)) {
    return null;
  }
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8')) as WriteLock;
  } catch {
    return null;
  }
}

export function acquireWriteLock(
  homeDir: string,
  projectId: string,
  owner: string,
): WriteLock {
  fs.mkdirSync(projectStateDir(homeDir, projectId), { recursive: true });
  const filePath = lockPath(homeDir, projectId);
  const existing = readLock(filePath);
  if (existing !== null) {
    if (pidAlive(existing.pid)) {
      throw new LockedError(
        `LOCKED: write lock held by pid ${existing.pid} owner ${existing.owner}`,
      );
    }
    fs.unlinkSync(filePath);
  }
  const lock: WriteLock = {
    pid: process.pid,
    token: randomUUID(),
    owner,
    createdAt: new Date().toISOString(),
  };
  try {
    const fd = fs.openSync(filePath, 'wx');
    fs.writeFileSync(fd, `${JSON.stringify(lock, null, 2)}\n`, 'utf8');
    fs.closeSync(fd);
  } catch (err) {
    const current = readLock(filePath);
    throw new LockedError(
      `LOCKED: write lock held by pid ${current?.pid ?? 'unknown'} owner ${current?.owner ?? 'unknown'}`,
    );
    void err;
  }
  return lock;
}

export function releaseWriteLock(
  homeDir: string,
  projectId: string,
  token: string,
): void {
  const filePath = lockPath(homeDir, projectId);
  const existing = readLock(filePath);
  if (existing === null) {
    return;
  }
  if (existing.token !== token) {
    throw new LockedError('LOCKED: refusing to release a foreign write lock');
  }
  fs.unlinkSync(filePath);
}

export function writeLockForTest(
  homeDir: string,
  projectId: string,
  lock: WriteLock,
): void {
  fs.mkdirSync(projectStateDir(homeDir, projectId), { recursive: true });
  writeJsonDurable(lockPath(homeDir, projectId), lock);
}
