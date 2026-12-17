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
  const base = segments[segments.length - 1] ?? '';
  if (/^\..*\.tmp(\.[^/]+)?$/.test(base)) {
    return 'ignore';
  }
  if (first === 'assets' || first === 'renders') {
    return 'assets';
  }
  return 'stateFiles';
}

function assignNormalized(
  out: Record<string, CasDigest>,
  rel: string,
  digest: CasDigest,
): void {
  const existing = out[rel];
  if (existing !== undefined && existing !== digest) {
    throw new InvalidPathError(`Conflicting target entries for ${rel}`);
  }
  out[rel] = digest;
}

export function normalizeTargetMaps(
  targetStateFiles: Record<string, CasDigest>,
  targetAssets: Record<string, CasDigest>,
): WorkspaceMaps {
  const stateFiles: Record<string, CasDigest> = {};
  const assets: Record<string, CasDigest> = {};

  for (const [raw, digest] of Object.entries(targetStateFiles)) {
    if (digest === undefined) {
      continue;
    }
    const rel = assertPosixRelativePath(raw);
    const cls = classifyWorkspacePath(rel);
    if (cls !== 'stateFiles') {
      throw new InvalidPathError(
        cls === 'ignore'
          ? `Path is ignored and cannot be synced: ${raw}`
          : `Path must be a state file, not an asset: ${raw}`,
      );
    }
    assignNormalized(stateFiles, rel, digest);
  }

  for (const [raw, digest] of Object.entries(targetAssets)) {
    if (digest === undefined) {
      continue;
    }
    const rel = assertPosixRelativePath(raw);
    const cls = classifyWorkspacePath(rel);
    if (cls !== 'assets') {
      throw new InvalidPathError(
        cls === 'ignore'
          ? `Path is ignored and cannot be synced: ${raw}`
          : `Path must be an asset, not a state file: ${raw}`,
      );
    }
    assignNormalized(assets, rel, digest);
  }

  return { stateFiles: sortRecord(stateFiles), assets: sortRecord(assets) };
}

function posixRelFromRoot(root: string, abs: string): string {
  const rel = path.relative(root, abs);
  return rel.split(path.sep).join('/');
}

function workspaceMapsDirty(
  maps: WorkspaceMaps,
  head: Snapshot | null,
): boolean {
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

function isEnoent(err: unknown): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    'code' in err &&
    (err as NodeJS.ErrnoException).code === 'ENOENT'
  );
}

function atomicWriteFile(filePath: string, contents: string, mode?: number): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = path.join(
    path.dirname(filePath),
    `.${path.basename(filePath)}.${randomUUID()}.tmp`,
  );
  try {
    const fd = fs.openSync(tmpPath, 'w');
    try {
      fs.writeFileSync(fd, contents);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    if (mode !== undefined) {
      fs.chmodSync(tmpPath, mode);
    }
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // tmp may not exist
    }
    throw err;
  }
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
    provenance?: Snapshot['provenance'];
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
    ...(input.provenance !== undefined ? { provenance: input.provenance } : {}),
    stateFiles: sortRecord(input.stateFiles),
    assets: sortRecord(input.assets),
  };
  writeImmutableJson(filePath, snapshot);
  return snapshot;
}

export function walkWorkspaceFiles(
  projectDir: string,
  onFile: (relPosix: string, absPath: string) => void,
  onDirSymlink?: (relPosix: string, absPath: string) => void,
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
        let resolved: string;
        try {
          resolved = resolveThroughExistingAncestor(childAbs);
        } catch (err) {
          throw new InvalidPathError(
            `Cannot resolve symlink ${childRel}: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
        if (!isPathEqualOrInside(resolved, realRoot)) {
          throw new InvalidPathError(
            `Path escapes the workspace: ${childRel} -> ${resolved}`,
          );
        }
        const targetRel = posixRelFromRoot(realRoot, resolved);
        if (classifyWorkspacePath(targetRel) === 'ignore') {
          throw new InvalidPathError(
            `Symlink targets an ignored path: ${childRel} -> ${targetRel}`,
          );
        }

        let followed: fs.Stats;
        try {
          followed = fs.statSync(childAbs);
        } catch (err) {
          if (isEnoent(err)) {
            throw new InvalidPathError(`Dangling symlink: ${childRel}`);
          }
          throw err;
        }

        if (followed.isDirectory()) {
          onDirSymlink?.(assertPosixRelativePath(childRel), childAbs);
          continue;
        }
        if (followed.isFile()) {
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
  return workspaceMapsDirty(await hashWorkspace(projectDir), head);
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
  const maps = normalizeTargetMaps(targetStateFiles, targetAssets);
  const finalMap: Record<string, CasDigest> = {
    ...maps.stateFiles,
    ...maps.assets,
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
  walkWorkspaceFiles(
    projectDir,
    (rel, abs) => {
      if (!keep.has(rel)) {
        toDelete.push(abs);
      }
    },
    (_rel, abs) => {
      toDelete.push(abs);
    },
  );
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
      if (st.isFile()) {
        const current = await hashFile(dest);
        if (current === digest) {
          continue;
        }
      }
    }
    cas.materialize(digest, dest);
  }
}

export async function prepareSnapshot(
  projectDir: string,
  cas: CasStore,
  label: string,
  now = new Date(),
  overrides?: {
    currentStage?: string;
    parent?: string | null;
    provenance?: Snapshot['provenance'];
  },
): Promise<Snapshot> {
  const meta = loadProjectMetadata(projectDir);
  const maps = await ingestWorkspace(projectDir, cas);
  return writeSnapshotRecord(projectDir, {
    parent: overrides?.parent !== undefined ? overrides.parent : meta.headSnapshotId,
    label,
    workflowId: meta.workflowId,
    workflowCommit: meta.workflowCommit,
    currentStage: overrides?.currentStage ?? meta.currentStage,
    ...(overrides?.provenance !== undefined ? { provenance: overrides.provenance } : {}),
    stateFiles: maps.stateFiles,
    assets: maps.assets,
    now,
  });
}

export async function createSnapshot(
  projectDir: string,
  cas: CasStore,
  label: string,
  now = new Date(),
): Promise<Snapshot> {
  const meta = loadProjectMetadata(projectDir);
  const snapshot = await prepareSnapshot(projectDir, cas, label, now);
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
  const current = await hashWorkspace(projectDir);
  const target = readSnapshot(projectDir, targetSnapId);
  return {
    dirty: workspaceMapsDirty(current, head),
    target,
    diffs: diffAssets(current.assets, target.assets),
  };
}

function metadataAfterCheckout(
  meta: ProjectMetadata,
  headSnapshotId: string,
  currentStage: string,
  updatedAt: string,
): ProjectMetadata {
  return {
    id: meta.id,
    workflowId: meta.workflowId,
    workflowCommit: meta.workflowCommit,
    headSnapshotId,
    currentStage,
    status: 'active',
    createdAt: meta.createdAt,
    updatedAt,
  };
}

async function ingestMissingForceAssets(
  projectDir: string,
  cas: CasStore,
  maps: WorkspaceMaps,
): Promise<void> {
  const realRoot = resolveThroughExistingAncestor(projectDir);
  const pendingPuts: string[] = [];
  const missing: CasDigest[] = [];
  const seenMissing = new Set<CasDigest>();

  const noteMissing = (digest: CasDigest): void => {
    if (!seenMissing.has(digest)) {
      missing.push(digest);
      seenMissing.add(digest);
    }
  };

  for (const digest of Object.values(maps.stateFiles)) {
    if (digest === undefined) {
      continue;
    }
    if (!cas.exists(digest)) {
      noteMissing(digest);
    }
  }

  for (const [rel, digest] of Object.entries(maps.assets)) {
    if (digest === undefined) {
      continue;
    }
    if (cas.exists(digest)) {
      continue;
    }
    const abs = absFromPosix(realRoot, rel);
    let st: fs.Stats;
    try {
      st = fs.lstatSync(abs);
    } catch (err) {
      if (isEnoent(err)) {
        noteMissing(digest);
        continue;
      }
      throw err;
    }
    if (!st.isFile() || st.isSymbolicLink()) {
      noteMissing(digest);
      continue;
    }
    const actual = await hashFile(abs);
    if (actual !== digest) {
      noteMissing(digest);
      continue;
    }
    pendingPuts.push(abs);
  }

  if (missing.length > 0) {
    throw new MissingCasObjectError(missing);
  }
  for (const abs of pendingPuts) {
    await cas.put(abs);
  }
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
  const maps = normalizeTargetMaps(target.stateFiles, targetAssets);

  if (opts.force) {
    await ingestMissingForceAssets(projectDir, cas, maps);
  }

  await syncWorkspace(projectDir, cas, maps.stateFiles, maps.assets);

  if (mapsEqual(maps.assets, target.assets)) {
    const updatedAt = new Date().toISOString();
    writeProjectMetadata(
      projectDir,
      metadataAfterCheckout(meta, target.id, target.currentStage, updatedAt),
    );
    return { headSnapshotId: target.id, snapshot: target, derived: false };
  }

  const derived = writeSnapshotRecord(projectDir, {
    parent: target.id,
    label: opts.label ?? `checkout from ${target.id}`,
    workflowId: target.workflowId,
    workflowCommit: target.workflowCommit,
    currentStage: target.currentStage,
    stateFiles: maps.stateFiles,
    assets: maps.assets,
  });
  writeProjectMetadata(
    projectDir,
    metadataAfterCheckout(
      meta,
      derived.id,
      target.currentStage,
      derived.createdAt,
    ),
  );
  return { headSnapshotId: derived.id, snapshot: derived, derived: true };
}
