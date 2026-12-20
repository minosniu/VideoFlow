import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { LockedError } from '../errors.js';
import { writeJsonDurable } from '../budget.js';
import { lockPath, projectStateDir } from './paths.js';

export interface LockWriter {
  pid: number;
  token: string;
  outputScope: string;
  registeredAt: string;
}

export interface WriteLock {
  pid: number;
  token: string;
  owner: string;
  executionEpoch?: number;
  writers?: LockWriter[];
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

function hasAliveWriters(lock: WriteLock): boolean {
  if (pidAlive(lock.pid)) return true;
  if (Array.isArray(lock.writers)) {
    return lock.writers.some((w) => pidAlive(w.pid));
  }
  return false;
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

export function readWriteLock(homeDir: string, projectId: string): WriteLock | null {
  return readLock(lockPath(homeDir, projectId));
}

export function acquireWriteLock(
  homeDir: string,
  projectId: string,
  owner: string,
): WriteLock {
  fs.mkdirSync(projectStateDir(homeDir, projectId), { recursive: true });
  const filePath = lockPath(homeDir, projectId);
  const existing = readLock(filePath);
  let nextEpoch = 1;
  if (existing !== null) {
    if (hasAliveWriters(existing)) {
      throw new LockedError(
        `LOCKED: write lock held by pid ${existing.pid} owner ${existing.owner}`,
      );
    }
    nextEpoch = (existing.executionEpoch ?? 1) + 1;
    fs.unlinkSync(filePath);
  }
  const lock: WriteLock = {
    pid: process.pid,
    token: randomUUID(),
    owner,
    executionEpoch: nextEpoch,
    writers: [],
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

export function registerLockWriter(
  homeDir: string,
  projectId: string,
  lockToken: string,
  writer: Omit<LockWriter, 'registeredAt'>,
): WriteLock {
  const filePath = lockPath(homeDir, projectId);
  const existing = readLock(filePath);
  if (existing === null || existing.token !== lockToken) {
    throw new LockedError('LOCKED: refusing to register writer on a foreign or missing write lock');
  }
  const writers = [...(existing.writers ?? [])];
  writers.push({ ...writer, registeredAt: new Date().toISOString() });
  const updated: WriteLock = { ...existing, writers };
  writeJsonDurable(filePath, updated);
  return updated;
}

export function unregisterLockWriter(
  homeDir: string,
  projectId: string,
  lockToken: string,
  writerToken: string,
): WriteLock | null {
  const filePath = lockPath(homeDir, projectId);
  const existing = readLock(filePath);
  if (existing === null) return null;
  if (existing.token !== lockToken) {
    throw new LockedError('LOCKED: refusing to unregister writer on a foreign write lock');
  }
  const writers = (existing.writers ?? []).filter((w) => w.token !== writerToken);
  const updated: WriteLock = { ...existing, writers };
  writeJsonDurable(filePath, updated);
  return updated;
}

export function takeoverWriteLock(
  homeDir: string,
  projectId: string,
  expectedToken: string,
  newOwner: string,
): WriteLock {
  const filePath = lockPath(homeDir, projectId);
  const existing = readLock(filePath);
  if (existing === null) {
    throw new LockedError('LOCKED: no existing write lock to take over');
  }
  if (existing.token !== expectedToken) {
    throw new LockedError('LOCKED: lock token mismatch; another taker already won');
  }
  if (hasAliveWriters(existing)) {
    throw new LockedError('LOCKED: cannot take over lock while parent or child writer is still alive');
  }
  const markerPath = `${filePath}.takeover-${expectedToken}`;
  let markerFd: number;
  try {
    markerFd = fs.openSync(markerPath, 'wx');
    fs.writeFileSync(markerFd, `${process.pid}:${newOwner}\n`, 'utf8');
    fs.closeSync(markerFd);
  } catch {
    throw new LockedError('LOCKED: lock takeover already claimed by another taker');
  }
  try {
    const recheck = readLock(filePath);
    if (recheck === null || recheck.token !== expectedToken || hasAliveWriters(recheck)) {
      throw new LockedError('LOCKED: lock changed during takeover');
    }
    const next: WriteLock = {
      pid: process.pid,
      token: randomUUID(),
      owner: newOwner,
      executionEpoch: (recheck.executionEpoch ?? 1) + 1,
      writers: [],
      createdAt: new Date().toISOString(),
    };
    writeJsonDurable(filePath, next);
    return next;
  } finally {
    fs.rmSync(markerPath, { force: true });
  }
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
