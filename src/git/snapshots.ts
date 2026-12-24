import fs from 'node:fs';
import { gitStdout, runGit } from './exec.js';
import { EXCLUDED_REF_ARGS } from './ref-scope.js';
import { lfsAttr, lfsObjectPath, parseLfsPointer } from './lfs.js';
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

export function resolveCommit(
  repoDir: string,
  ref: string,
  env?: NodeJS.ProcessEnv,
): string {
  return gitStdout(['rev-parse', '--verify', `${ref}^{commit}`], { cwd: repoDir, env });
}

interface TreeBlob {
  path: string;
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
  const raw = runGit(['cat-file', '--batch'], {
    cwd: repoDir,
    env,
    input: `${unique.join('\n')}\n`,
  }).stdout;

  let offset = 0;
  for (let i = 0; i < unique.length && offset < raw.length; i++) {
    const nl = raw.indexOf('\n', offset);
    if (nl === -1) break;
    const header = raw.slice(offset, nl);
    offset = nl + 1;
    const parts = header.split(' ');
    const sha = parts[0] ?? '';
    const type = parts[1] ?? '';
    if (type === 'missing') {
      continue;
    }
    const byteLen = Number(parts[2] ?? '0');
    // cat-file --batch returns byte length; compute buffer slice safely for UTF-8 content
    const restBuf = Buffer.from(raw.slice(offset), 'utf8');
    const content = restBuf.subarray(0, byteLen).toString('utf8');
    const consumedChars = Buffer.from(content, 'utf8').toString('utf8').length;
    result.set(sha, content);
    offset += consumedChars;
    if (raw[offset] === '\n') {
      offset += 1;
    }
  }
  return result;
}

export function readSnapshotAssets(
  repoDir: string,
  sha: string,
  env?: NodeJS.ProcessEnv,
): SnapshotAssetsResult {
  const treeOut = runGit(['ls-tree', '-r', '-l', '-z', sha], { cwd: repoDir, env }).stdout;
  const blobs: TreeBlob[] = [];
  for (const entry of treeOut.split('\0')) {
    if (!entry) continue;
    const tabIdx = entry.indexOf('\t');
    if (tabIdx === -1) continue;
    const meta = entry.slice(0, tabIdx).trim().split(/\s+/);
    const filePath = entry.slice(tabIdx + 1);
    const type = meta[1];
    const blobSha = meta[2] ?? '';
    const sizeRaw = meta[3] ?? '0';
    if (type !== 'blob') continue;
    if (filePath.startsWith('.videoflow/')) continue;
    const blobSize = sizeRaw === '-' ? 0 : Number(sizeRaw);
    blobs.push({ path: filePath, blobSha, blobSize });
  }

  const attrs = lfsAttr(
    repoDir,
    blobs.map((b) => b.path),
    sha,
    env,
  );

  const lfsBlobs = blobs.filter((b) => attrs.get(b.path) === true);
  const contents = readBlobsBatch(
    repoDir,
    lfsBlobs.map((b) => b.blobSha),
    env,
  );

  const allAssets: SnapshotAsset[] = [];
  const invalid: InvalidAsset[] = [];

  for (const blob of lfsBlobs) {
    if (blob.blobSize >= 1024) {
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
    const objPath = lfsObjectPath(repoDir, pointer.oid, env);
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

  return { sha, allAssets, invalid };
}
