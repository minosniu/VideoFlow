import fs from 'node:fs';
import { gitStdout, runGit, runGitBuffer } from './exec.js';
import { EXCLUDED_REF_ARGS } from './ref-scope.js';
import { lfsAttr, lfsObjectPath, parseLfsPointer, resolveGitCommonDir } from './lfs.js';
import { classifyTextArtifacts, type TextArtifact } from './artifacts.js';
import { EXIT_CODE, VideoFlowError } from '../errors.js';
import { assertPosixRelativePath } from '../paths.js';
import { mimeFromPath } from '../gui/range.js';

export type AssetKind = 'image' | 'video' | 'audio' | 'other';

export function assetKindFromPath(filePath: string): AssetKind {
  const mime = mimeFromPath(filePath);
  if (mime.startsWith('image/')) return 'image';
  if (mime.startsWith('video/')) return 'video';
  if (mime.startsWith('audio/')) return 'audio';
  return 'other';
}

export function headSha(repoDir: string, env?: NodeJS.ProcessEnv): string {
  return gitStdout(['rev-parse', 'HEAD'], { cwd: repoDir, env });
}

export function headRef(repoDir: string, env?: NodeJS.ProcessEnv): string | null {
  const res = runGit(['symbolic-ref', '-q', 'HEAD'], { cwd: repoDir, env, allowFail: true });
  if (res.status !== 0) return null;
  const ref = res.stdout.trim();
  return ref || null;
}

export interface SnapshotNode {
  sha: string;
  parents: string[];
  subject: string;
  committedAt: string;
  refs: string[];
}

export interface SnapshotGraph {
  snapshots: SnapshotNode[];
  edges: Array<{ child: string; parent: string; parentIndex: number }>;
}

export interface SnapshotAsset {
  path: string;
  oid: string;
  size: number;
  kind: AssetKind;
  localAvailable: boolean;
}

export interface InvalidAsset {
  path: string;
  reason: string;
}

export interface SnapshotAssetsResult {
  sha: string;
  allAssets: SnapshotAsset[];
  invalid: InvalidAsset[];
  textArtifacts: TextArtifact[];
}

export function listSnapshots(repoDir: string, env?: NodeJS.ProcessEnv): SnapshotGraph {
  const format = '%H%x00%P%x00%s%x00%cI%x00%D';
  const res = runGit(['log', ...EXCLUDED_REF_ARGS, '--all', '--topo-order', `--format=${format}`], {
    cwd: repoDir,
    env,
  });
  const snapshots: SnapshotNode[] = [];
  const edges: Array<{ child: string; parent: string; parentIndex: number }> = [];

  for (const line of res.stdout.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const [sha = '', parentsRaw = '', subject = '', committedAt = '', refsRaw = ''] =
      line.split('\x00');
    const parents = parentsRaw.trim() ? parentsRaw.trim().split(/\s+/) : [];
    const refs = refsRaw
      .split(',')
      .map((r) => r.trim())
      .filter(Boolean);
    snapshots.push({ sha, parents, subject, committedAt, refs });
    parents.forEach((parent, idx) => {
      edges.push({ child: sha, parent, parentIndex: idx + 1 });
    });
  }

  return { snapshots, edges };
}

export function assertRefSyntax(ref: string): string {
  if (
    !ref ||
    ref.startsWith('-') ||
    ref.includes('..') ||
    /[\s\x00-\x1f\x7f]/.test(ref)
  ) {
    throw new VideoFlowError(`Invalid ref syntax: ${ref}`, EXIT_CODE.VALIDATION, 'INVALID_REQUEST');
  }
  return ref;
}

export function resolveCommitOrNull(
  repoDir: string,
  ref: string,
  env?: NodeJS.ProcessEnv,
): string | null {
  assertRefSyntax(ref);
  const res = runGit(['rev-parse', '--verify', `${ref}^{commit}`], {
    cwd: repoDir,
    env,
    allowFail: true,
  });
  if (res.status !== 0) return null;
  const sha = res.stdout.trim();
  return sha || null;
}

export function resolveCommit(
  repoDir: string,
  ref: string,
  env?: NodeJS.ProcessEnv,
): string {
  return gitStdout(['rev-parse', '--verify', `${ref}^{commit}`], { cwd: repoDir, env });
}

interface TreeBlob {
  path: string;
  mode: string;
  type: string;
  blobSha: string;
  blobSize: number;
}

export function readBlobsBatch(
  repoDir: string,
  blobShas: string[],
  env?: NodeJS.ProcessEnv,
): Map<string, string> {
  const result = new Map<string, string>();
  const unique = [...new Set(blobShas)];
  if (unique.length === 0) {
    return result;
  }
  const raw = runGitBuffer(['cat-file', '--batch'], {
    cwd: repoDir,
    env,
    input: `${unique.join('\n')}\n`,
  }).stdout;

  let offset = 0;
  for (let i = 0; i < unique.length && offset < raw.length; i++) {
    const nl = raw.indexOf(0x0a, offset);
    if (nl === -1) break;
    const header = raw.subarray(offset, nl).toString('utf8');
    offset = nl + 1;
    const parts = header.split(' ');
    const sha = parts[0] ?? '';
    const type = parts[1] ?? '';
    if (type === 'missing') {
      continue;
    }
    const byteLen = Number(parts[2] ?? '0');
    if (!Number.isSafeInteger(byteLen) || byteLen < 0) {
      break;
    }
    const end = Math.min(offset + byteLen, raw.length);
    result.set(sha, raw.subarray(offset, end).toString('utf8'));
    offset = end;
    if (raw[offset] === 0x0a) {
      offset += 1;
    }
  }
  return result;
}

export function readSingleLfsAsset(
  repoDir: string,
  sha: string,
  relPath: string,
  env?: NodeJS.ProcessEnv,
): { oid: string; size: number } | null {
  const normalized = assertPosixRelativePath(relPath);
  if (normalized !== relPath) {
    throw new Error(`Non-canonical path: ${relPath}`);
  }
  if (normalized.startsWith('.videoflow/')) {
    return null;
  }
  const attrs = lfsAttr(repoDir, [normalized], sha, env);
  if (attrs.get(normalized) !== true) {
    return null;
  }
  const sizeRes = runGit(['cat-file', '-s', `${sha}:${normalized}`], {
    cwd: repoDir,
    env,
    allowFail: true,
  });
  if (sizeRes.status !== 0) {
    return null;
  }
  const blobSize = Number(sizeRes.stdout.trim());
  if (!Number.isSafeInteger(blobSize) || blobSize <= 0 || blobSize > 1024) {
    return null;
  }
  const contentRes = runGit(['cat-file', '-p', `${sha}:${normalized}`], {
    cwd: repoDir,
    env,
    allowFail: true,
  });
  if (contentRes.status !== 0) {
    return null;
  }
  return parseLfsPointer(contentRes.stdout);
}

export function readSnapshotPointers(
  repoDir: string,
  sha: string,
  env?: NodeJS.ProcessEnv,
  _opts?: { commonDir?: string },
): Map<string, { oid: string; size: number }> {
  const treeOut = runGit(['ls-tree', '-r', '-l', '-z', sha], { cwd: repoDir, env }).stdout;
  const blobs: TreeBlob[] = [];
  for (const entry of treeOut.split('\0')) {
    if (!entry) continue;
    const tabIdx = entry.indexOf('\t');
    if (tabIdx === -1) continue;
    const meta = entry.slice(0, tabIdx).trim().split(/\s+/);
    const filePath = entry.slice(tabIdx + 1);
    const mode = meta[0] ?? '';
    const type = meta[1] ?? '';
    const blobSha = meta[2] ?? '';
    const sizeRaw = meta[3] ?? '0';
    if (type !== 'blob') continue;
    const blobSize = sizeRaw === '-' ? 0 : Number(sizeRaw);
    blobs.push({ path: filePath, mode, type, blobSha, blobSize });
  }

  const attrs = lfsAttr(
    repoDir,
    blobs.map((b) => b.path),
    sha,
    env,
  );

  const lfsBlobs = blobs.filter((b) => !b.path.startsWith('.videoflow/') && attrs.get(b.path) === true);
  const pointerCandidates = lfsBlobs.filter((b) => b.blobSize > 0 && b.blobSize <= 1024);
  const contents = readBlobsBatch(
    repoDir,
    pointerCandidates.map((b) => b.blobSha),
    env,
  );

  const pointers = new Map<string, { oid: string; size: number }>();
  for (const blob of pointerCandidates) {
    const content = contents.get(blob.blobSha);
    if (content === undefined) continue;
    const pointer = parseLfsPointer(content);
    if (!pointer) continue;
    pointers.set(blob.path, { oid: pointer.oid, size: pointer.size });
  }
  return pointers;
}

export function readSnapshotAssets(
  repoDir: string,
  sha: string,
  env?: NodeJS.ProcessEnv,
  opts?: { commonDir?: string },
): SnapshotAssetsResult {
  const treeOut = runGit(['ls-tree', '-r', '-l', '-z', sha], { cwd: repoDir, env }).stdout;
  const blobs: TreeBlob[] = [];
  for (const entry of treeOut.split('\0')) {
    if (!entry) continue;
    const tabIdx = entry.indexOf('\t');
    if (tabIdx === -1) continue;
    const meta = entry.slice(0, tabIdx).trim().split(/\s+/);
    const filePath = entry.slice(tabIdx + 1);
    const mode = meta[0] ?? '';
    const type = meta[1] ?? '';
    const blobSha = meta[2] ?? '';
    const sizeRaw = meta[3] ?? '0';
    if (type !== 'blob') continue;
    const blobSize = sizeRaw === '-' ? 0 : Number(sizeRaw);
    blobs.push({ path: filePath, mode, type, blobSha, blobSize });
  }

  const attrs = lfsAttr(
    repoDir,
    blobs.map((b) => b.path),
    sha,
    env,
  );

  const lfsBlobs = blobs.filter((b) => !b.path.startsWith('.videoflow/') && attrs.get(b.path) === true);
  const pointerCandidates = lfsBlobs.filter((b) => b.blobSize > 0 && b.blobSize <= 1024);
  const contents = readBlobsBatch(
    repoDir,
    pointerCandidates.map((b) => b.blobSha),
    env,
  );

  const commonDir = opts?.commonDir ?? resolveGitCommonDir(repoDir, env);
  const allAssets: SnapshotAsset[] = [];
  const invalid: InvalidAsset[] = [];

  for (const blob of lfsBlobs) {
    if (blob.blobSize <= 0 || blob.blobSize > 1024) {
      invalid.push({ path: blob.path, reason: 'INVALID_POINTER' });
      continue;
    }
    const content = contents.get(blob.blobSha);
    if (content === undefined) {
      invalid.push({ path: blob.path, reason: 'BLOB_MISSING' });
      continue;
    }
    const pointer = parseLfsPointer(content);
    if (!pointer) {
      invalid.push({ path: blob.path, reason: 'INVALID_POINTER' });
      continue;
    }
    const objPath = lfsObjectPath(repoDir, pointer.oid, env, commonDir);
    let localAvailable = false;
    try {
      const st = fs.lstatSync(objPath);
      localAvailable = st.isFile() && st.size === pointer.size;
    } catch {
      localAvailable = false;
    }
    allAssets.push({
      path: blob.path,
      oid: pointer.oid,
      size: pointer.size,
      kind: assetKindFromPath(blob.path),
      localAvailable,
    });
  }

  const textArtifacts = classifyTextArtifacts(blobs, attrs);

  return { sha, allAssets, invalid, textArtifacts };
}
