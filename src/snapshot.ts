import { randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { CasStore } from './cas.js';
import { hashFile } from './cas.js';
import {
  DirtyWorkspaceError,
  InvalidIdError,
  InvalidPathError,
  MissingCasObjectError,
  SnapshotNotFoundError,
} from './errors.js';
import {
  assertCasDigest,
  assertPosixRelativePath,
  isPathEqualOrInside,
  resolvePathInsideDir,
  resolveThroughExistingAncestor,
} from './paths.js';
import type {
  AssetDiffEntry,
  CasDigest,
  CheckoutPlan,
  CheckoutResult,
  ProjectMetadata,
  Snapshot,
} from './types.js';

export const IGNORE_DIR_NAMES = new Set(['.vf', '.git', 'node_modules']);
export const SNAPSHOT_ID_PATTERN = /^snap-\d{8}-\d{6}-[0-9a-f]{4}$/;

export type PathClass = 'assets' | 'stateFiles' | 'ignore';

export interface WorkspaceMaps {
  stateFiles: Record<string, CasDigest>;
  assets: Record<string, CasDigest>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function sortRecord<T>(record: Record<string, T>): Record<string, T> {
  const out: Record<string, T> = {};
  for (const key of Object.keys(record).sort()) {
    const value = record[key];
    if (value !== undefined) {
      out[key] = value;
    }
  }
  return out;
}

export function mapsEqual(
  left: Record<string, CasDigest>,
  right: Record<string, CasDigest>,
): boolean {
  const leftKeys = Object.keys(left).sort();
  const rightKeys = Object.keys(right).sort();
  if (leftKeys.length !== rightKeys.length) {
    return false;
  }
  for (let i = 0; i < leftKeys.length; i += 1) {
    const key = leftKeys[i];
    if (key === undefined || left[key] !== right[key]) {
      return false;
    }
  }
  return true;
}

export function classifyWorkspacePath(relPosix: string): PathClass {
  const normalized = relPosix.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  if (normalized.length === 0) {
    return 'ignore';
  }
  const segments = normalized.split('/');
  for (const segment of segments) {
    if (IGNORE_DIR_NAMES.has(segment)) {
      return 'ignore';
    }
  }
  const first = segments[0];
  if (first === 'assets' || first === 'renders') {
    return 'assets';
  }
  return 'stateFiles';
}

export function assertSnapshotId(id: string): void {
  if (!SNAPSHOT_ID_PATTERN.test(id)) {
    throw new InvalidIdError(
      `Invalid snapshot id "${id}". Use snap-YYYYMMDD-HHMMSS-<4hex>.`,
    );
  }
}

function formatStamp(date: Date): string {
  const y = date.getUTCFullYear().toString().padStart(4, '0');
  const m = (date.getUTCMonth() + 1).toString().padStart(2, '0');
  const d = date.getUTCDate().toString().padStart(2, '0');
  const H = date.getUTCHours().toString().padStart(2, '0');
  const M = date.getUTCMinutes().toString().padStart(2, '0');
  const S = date.getUTCSeconds().toString().padStart(2, '0');
  return `${y}${m}${d}-${H}${M}${S}`;
}

export function newSnapshotId(date = new Date()): string {
  return `snap-${formatStamp(date)}-${randomBytes(2).toString('hex')}`;
}

export function snapshotsDir(projectDir: string): string {
  return path.join(projectDir, '.vf', 'snapshots');
}

export function snapshotFilePath(projectDir: string, snapshotId: string): string {
  assertSnapshotId(snapshotId);
  return path.join(snapshotsDir(projectDir), `${snapshotId}.json`);
}

export function projectMetadataPath(projectDir: string): string {
  return path.join(projectDir, '.vf', 'project.json');
}

function atomicWriteFile(filePath: string, contents: string, mode?: number): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = path.join(
    path.dirname(filePath),
    `.${path.basename(filePath)}.${randomUUID()}.tmp`,
  );
  const fd = fs.openSync(tmpPath, 'w');
  try {
    fs.writeFileSync(fd, contents);
    fs.fsyncSync(fd);
  } catch (err) {
    try {
      fs.closeSync(fd);
    } catch {
      // already failed
    }
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // tmp may not exist
    }
    throw err;
  }
  fs.closeSync(fd);
  if (mode !== undefined) {
    fs.chmodSync(tmpPath, mode);
  }
  fs.renameSync(tmpPath, filePath);
}

function writeImmutableJson(filePath: string, data: unknown): void {
  if (fs.existsSync(filePath)) {
    throw new Error(`Refusing to overwrite immutable file ${filePath}`);
  }
  atomicWriteFile(filePath, `${JSON.stringify(data, null, 2)}\n`, 0o444);
}

export function loadProjectMetadata(projectDir: string): ProjectMetadata {
  const filePath = projectMetadataPath(projectDir);
  const parsed: unknown = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  if (!isRecord(parsed)) {
    throw new Error(`Invalid project metadata: ${filePath}`);
  }
  if (typeof parsed.id !== 'string' || typeof parsed.workflowId !== 'string') {
    throw new Error(`Invalid project metadata: ${filePath}`);
  }
  return parsed as unknown as ProjectMetadata;
}

export function writeProjectMetadata(
  projectDir: string,
  metadata: ProjectMetadata,
): void {
  atomicWriteFile(
    projectMetadataPath(projectDir),
    `${JSON.stringify(metadata, null, 2)}\n`,
  );
}

function isSnapshot(value: unknown): value is Snapshot {
  if (!isRecord(value)) {
    return false;
  }
  if (typeof value.id !== 'string' || !SNAPSHOT_ID_PATTERN.test(value.id)) {
    return false;
  }
  if (value.parent !== null && typeof value.parent !== 'string') {
    return false;
  }
  if (
    typeof value.createdAt !== 'string' ||
    typeof value.label !== 'string' ||
    typeof value.workflowId !== 'string' ||
    typeof value.workflowCommit !== 'string' ||
    typeof value.currentStage !== 'string'
  ) {
    return false;
  }
  if (!isRecord(value.stateFiles) || !isRecord(value.assets)) {
    return false;
  }
  for (const digest of [
    ...Object.values(value.stateFiles),
    ...Object.values(value.assets),
  ]) {
    if (typeof digest !== 'string') {
      return false;
    }
    try {
      assertCasDigest(digest);
    } catch {
      return false;
    }
  }
  return true;
}

export function readSnapshot(projectDir: string, snapshotId: string): Snapshot {
  const filePath = snapshotFilePath(projectDir, snapshotId);
  if (!fs.existsSync(filePath)) {
    throw new SnapshotNotFoundError(snapshotId);
  }
  const parsed: unknown = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  if (!isSnapshot(parsed)) {
    throw new Error(`Invalid snapshot JSON: ${filePath}`);
  }
  return parsed;
}

export function listSnapshots(projectDir: string): Snapshot[] {
  const dir = snapshotsDir(projectDir);
  if (!fs.existsSync(dir)) {
    return [];
  }
  const snapshots: Snapshot[] = [];
  for (const name of fs.readdirSync(dir)) {
    if (!name.endsWith('.json')) {
      continue;
    }
    const id = name.slice(0, -'.json'.length);
    if (!SNAPSHOT_ID_PATTERN.test(id)) {
      continue;
    }
    snapshots.push(readSnapshot(projectDir, id));
  }
  snapshots.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
  return snapshots;
}

export function writeSnapshotRecord(
  projectDir: string,
  input: {
    parent: string | null;
    label: string;
    workflowId: string;
    workflowCommit: string;
    currentStage: string;
    stateFiles: Record<string, CasDigest>;
    assets: Record<string, CasDigest>;
    createdAt?: string;
    now?: Date;
  },
): Snapshot {
  const now = input.now ?? new Date();
  const createdAt = input.createdAt ?? now.toISOString();
  fs.mkdirSync(snapshotsDir(projectDir), { recursive: true });

  let id = newSnapshotId(now);
  let filePath = snapshotFilePath(projectDir, id);
  let guard = 0;
  while (fs.existsSync(filePath)) {
    guard += 1;
    if (guard > 16) {
      throw new Error('Could not allocate a unique snapshot id');
    }
    id = newSnapshotId(now);
    filePath = snapshotFilePath(projectDir, id);
  }

  const snapshot: Snapshot = {
    id,
    parent: input.parent,
    createdAt,
    label: input.label,
    workflowId: input.workflowId,
    workflowCommit: input.workflowCommit,
    currentStage: input.currentStage,
    stateFiles: sortRecord(input.stateFiles),
    assets: sortRecord(input.assets),
  };
  writeImmutableJson(filePath, snapshot);
  return snapshot;
}

export function walkWorkspaceFiles(
  projectDir: string,
  onFile: (relPosix: string, absPath: string) => void,
): void {
  const realRoot = resolveThroughExistingAncestor(projectDir);

  const walk = (absDir: string, relPosix: string, seen: Set<string>): void => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(absDir, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      const childRel = relPosix.length === 0 ? entry.name : `${relPosix}/${entry.name}`;
      const childAbs = path.join(absDir, entry.name);
      const lst = fs.lstatSync(childAbs);

      if (lst.isSymbolicLink()) {
        const resolved = resolveThroughExistingAncestor(childAbs);
        if (!isPathEqualOrInside(resolved, realRoot)) {
          throw new InvalidPathError(
            `Path escapes the workspace: ${childRel} -> ${resolved}`,
          );
        }
        const followed = fs.statSync(childAbs);
        if (followed.isDirectory()) {
          const key = `${followed.dev}:${followed.ino}`;
          if (seen.has(key)) {
            continue;
          }
          if (classifyWorkspacePath(childRel) === 'ignore') {
            continue;
          }
          seen.add(key);
          walk(childAbs, childRel, seen);
        } else if (followed.isFile()) {
          if (classifyWorkspacePath(childRel) === 'ignore') {
            continue;
          }
          onFile(assertPosixRelativePath(childRel), childAbs);
        }
        continue;
      }

      if (lst.isDirectory()) {
        if (classifyWorkspacePath(childRel) === 'ignore') {
          continue;
        }
        const key = `${lst.dev}:${lst.ino}`;
        if (seen.has(key)) {
          continue;
        }
        seen.add(key);
        walk(childAbs, childRel, seen);
        continue;
      }

      if (lst.isFile()) {
        if (classifyWorkspacePath(childRel) === 'ignore') {
          continue;
        }
        onFile(assertPosixRelativePath(childRel), childAbs);
      }
    }
  };

  const rootStat = fs.statSync(realRoot);
  walk(realRoot, '', new Set([`${rootStat.dev}:${rootStat.ino}`]));
}

export async function hashWorkspace(projectDir: string): Promise<WorkspaceMaps> {
  const stateFiles: Record<string, CasDigest> = {};
  const assets: Record<string, CasDigest> = {};
  const files: Array<{ rel: string; abs: string; cls: PathClass }> = [];
  walkWorkspaceFiles(projectDir, (rel, abs) => {
    files.push({ rel, abs, cls: classifyWorkspacePath(rel) });
  });
  for (const file of files) {
    const digest = await hashFile(file.abs);
    if (file.cls === 'assets') {
      assets[file.rel] = digest;
    } else if (file.cls === 'stateFiles') {
      stateFiles[file.rel] = digest;
    }
  }
  return { stateFiles: sortRecord(stateFiles), assets: sortRecord(assets) };
}

export async function ingestWorkspace(
  projectDir: string,
  cas: CasStore,
): Promise<WorkspaceMaps> {
  const stateFiles: Record<string, CasDigest> = {};
  const assets: Record<string, CasDigest> = {};
  const files: Array<{ rel: string; abs: string; cls: PathClass }> = [];
  walkWorkspaceFiles(projectDir, (rel, abs) => {
    files.push({ rel, abs, cls: classifyWorkspacePath(rel) });
  });
  for (const file of files) {
    const digest = await cas.put(file.abs);
    if (file.cls === 'assets') {
      assets[file.rel] = digest;
    } else if (file.cls === 'stateFiles') {
      stateFiles[file.rel] = digest;
    }
  }
  return { stateFiles: sortRecord(stateFiles), assets: sortRecord(assets) };
}

export async function isWorkspaceDirty(
  projectDir: string,
  head: Snapshot | null,
): Promise<boolean> {
  const maps = await hashWorkspace(projectDir);
  if (head === null) {
    return (
      Object.keys(maps.stateFiles).length + Object.keys(maps.assets).length > 0
    );
  }
  return (
    !mapsEqual(maps.stateFiles, head.stateFiles) ||
    !mapsEqual(maps.assets, head.assets)
  );
}

export function diffAssets(
  current: Record<string, CasDigest>,
  target: Record<string, CasDigest>,
): AssetDiffEntry[] {
  const paths = new Set([...Object.keys(current), ...Object.keys(target)]);
  const entries: AssetDiffEntry[] = [];
  for (const rel of [...paths].sort()) {
    const currentDigest = current[rel];
    const targetDigest = target[rel];
    if (currentDigest !== undefined && targetDigest === undefined) {
      entries.push({ path: rel, status: 'only_current', currentDigest });
    } else if (currentDigest === undefined && targetDigest !== undefined) {
      entries.push({ path: rel, status: 'only_target', targetDigest });
    } else if (currentDigest !== targetDigest) {
      entries.push({
        path: rel,
        status: 'modified',
        currentDigest,
        targetDigest,
      });
    } else {
      entries.push({
        path: rel,
        status: 'unchanged',
        currentDigest,
        targetDigest,
      });
    }
  }
  return entries;
}

function pruneEmptyDirs(dir: string, root: string): void {
  if (!isPathEqualOrInside(dir, root)) {
    return;
  }

  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }

  for (const entry of entries) {
    if (IGNORE_DIR_NAMES.has(entry.name)) {
      continue;
    }
    const child = path.join(dir, entry.name);
    let lst: fs.Stats;
    try {
      lst = fs.lstatSync(child);
    } catch {
      continue;
    }
    if (lst.isDirectory() && !lst.isSymbolicLink()) {
      pruneEmptyDirs(child, root);
    }
  }

  if (dir === root) {
    return;
  }
  const leftover = fs.readdirSync(dir);
  if (leftover.length === 0) {
    fs.rmdirSync(dir);
  }
}

function absFromPosix(root: string, relPosix: string): string {
  return path.join(root, ...assertPosixRelativePath(relPosix).split('/'));
}

export async function syncWorkspace(
  projectDir: string,
  cas: CasStore,
  targetStateFiles: Record<string, CasDigest>,
  targetAssets: Record<string, CasDigest>,
): Promise<void> {
  const finalMap: Record<string, CasDigest> = {
    ...targetStateFiles,
    ...targetAssets,
  };

  const missing: CasDigest[] = [];
  const seenMissing = new Set<CasDigest>();
  for (const digest of Object.values(finalMap)) {
    if (digest === undefined) {
      continue;
    }
    if (!cas.exists(digest) && !seenMissing.has(digest)) {
      missing.push(digest);
      seenMissing.add(digest);
    }
  }
  if (missing.length > 0) {
    throw new MissingCasObjectError(missing);
  }

  const realRoot = resolveThroughExistingAncestor(projectDir);
  const keep = new Set(Object.keys(finalMap));
  const toDelete: string[] = [];
  walkWorkspaceFiles(projectDir, (rel, abs) => {
    if (!keep.has(rel)) {
      toDelete.push(abs);
    }
  });
  for (const abs of toDelete) {
    fs.unlinkSync(abs);
  }
  pruneEmptyDirs(realRoot, realRoot);

  for (const [rel, digest] of Object.entries(finalMap)) {
    if (digest === undefined) {
      continue;
    }
    const dest = absFromPosix(realRoot, rel);
    if (fs.existsSync(dest)) {
      const st = fs.lstatSync(dest);
      if (st.isFile() || st.isSymbolicLink()) {
        if (st.isFile()) {
          const current = await hashFile(dest);
          if (current === digest) {
            continue;
          }
        }
      }
    }
    cas.materialize(digest, dest);
  }
}

export async function createSnapshot(
  projectDir: string,
  cas: CasStore,
  label: string,
  now = new Date(),
): Promise<Snapshot> {
  const meta = loadProjectMetadata(projectDir);
  const maps = await ingestWorkspace(projectDir, cas);
  const snapshot = writeSnapshotRecord(projectDir, {
    parent: meta.headSnapshotId,
    label,
    workflowId: meta.workflowId,
    workflowCommit: meta.workflowCommit,
    currentStage: meta.currentStage,
    stateFiles: maps.stateFiles,
    assets: maps.assets,
    now,
  });
  writeProjectMetadata(projectDir, {
    ...meta,
    headSnapshotId: snapshot.id,
    updatedAt: snapshot.createdAt,
  });
  return snapshot;
}

export async function planCheckout(
  projectDir: string,
  targetSnapId: string,
): Promise<CheckoutPlan> {
  const meta = loadProjectMetadata(projectDir);
  const head = meta.headSnapshotId
    ? readSnapshot(projectDir, meta.headSnapshotId)
    : null;
  const dirty = await isWorkspaceDirty(projectDir, head);
  const target = readSnapshot(projectDir, targetSnapId);
  const current = await hashWorkspace(projectDir);
  return {
    dirty,
    target,
    diffs: diffAssets(current.assets, target.assets),
  };
}

export async function applyCheckout(
  projectDir: string,
  cas: CasStore,
  targetSnapId: string,
  targetAssets: Record<string, CasDigest>,
  opts: { force?: boolean; label?: string } = {},
): Promise<CheckoutResult> {
  const meta = loadProjectMetadata(projectDir);
  const head = meta.headSnapshotId
    ? readSnapshot(projectDir, meta.headSnapshotId)
    : null;
  const dirty = await isWorkspaceDirty(projectDir, head);
  if (dirty && !opts.force) {
    throw new DirtyWorkspaceError();
  }

  const target = readSnapshot(projectDir, targetSnapId);

  if (opts.force) {
    for (const [rel, digest] of Object.entries(targetAssets)) {
      if (digest === undefined) {
        continue;
      }
      if (!cas.exists(digest)) {
        const abs = resolvePathInsideDir(projectDir, rel);
        const actual = await cas.put(abs);
        if (actual !== digest) {
          throw new MissingCasObjectError(
            [digest],
            `Kept file ${rel} hashed to ${actual}, not ${digest}.`,
          );
        }
      }
    }
  }

  await syncWorkspace(projectDir, cas, target.stateFiles, targetAssets);

  if (mapsEqual(targetAssets, target.assets)) {
    writeProjectMetadata(projectDir, {
      ...meta,
      headSnapshotId: target.id,
      currentStage: target.currentStage,
      updatedAt: new Date().toISOString(),
    });
    return { headSnapshotId: target.id, snapshot: target, derived: false };
  }

  const derived = writeSnapshotRecord(projectDir, {
    parent: target.id,
    label: opts.label ?? `checkout from ${target.id}`,
    workflowId: target.workflowId,
    workflowCommit: target.workflowCommit,
    currentStage: target.currentStage,
    stateFiles: target.stateFiles,
    assets: targetAssets,
  });
  writeProjectMetadata(projectDir, {
    ...meta,
    headSnapshotId: derived.id,
    currentStage: target.currentStage,
    updatedAt: derived.createdAt,
  });
  return { headSnapshotId: derived.id, snapshot: derived, derived: true };
}
