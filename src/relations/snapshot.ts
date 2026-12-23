import fs from 'node:fs';
import path from 'node:path';
import { BlockedError } from '../errors.js';
import { runGit } from '../git/exec.js';
import { isLfsPath, parseLfsPointer } from '../git/lfs.js';
import { readTagObject, resolveTagOid } from '../git/repo.js';

export interface ResolvedSnapshot {
  ref: string;
  sha: string;
  kind: 'commit' | 'tag' | 'branch' | 'head';
  tagOid?: string;
  tagName?: string;
  tagBody?: string;
}

export interface SnapshotTreeEntry {
  path: string;
  mode: string;
  blobSha: string;
  size: number;
  isLfs: boolean;
  lfs?: {
    oid: string;
    bytes: number;
    localAvailable: boolean;
  };
  corruptPointer?: boolean;
}

export interface NativeArtifactState<T = unknown> {
  path: string;
  status: 'present' | 'missing' | 'corrupt';
  data?: T;
  error?: string;
}

export interface SnapshotNativeState {
  assetManifest: NativeArtifactState;
  scenePlan: NativeArtifactState;
  editDecisions: NativeArtifactState;
}

function lfsObjectPath(repoDir: string, oid: string): string {
  return path.join(repoDir, '.git', 'lfs', 'objects', oid.slice(0, 2), oid.slice(2, 4), oid);
}

/**
 * Resolve a snapshot ref (HEAD, commit SHA, branch, or tag) without touching the worktree.
 * Tags always go through resolveTagOid then readTagObject so corrupt tag objects error clearly.
 */
export function resolveSnapshot(
  repoDir: string,
  ref: string,
  env?: NodeJS.ProcessEnv,
): ResolvedSnapshot {
  const trimmed = ref.trim();
  if (!trimmed) {
    throw new BlockedError('SNAPSHOT_NOT_FOUND', [''], 'Snapshot ref is empty');
  }

  // Check if ref is a tag first (or refs/tags/...)
  const tagCandidate = trimmed.startsWith('refs/tags/') ? trimmed.slice('refs/tags/'.length) : trimmed;
  const tagOid = resolveTagOid(repoDir, tagCandidate, env);
  if (tagOid !== null) {
    const typeRes = runGit(['cat-file', '-t', tagOid], { cwd: repoDir, env, allowFail: true });
    if (typeRes.status !== 0) {
      throw new BlockedError(
        'TAG_CORRUPT',
        [tagCandidate],
        `BLOCKED TAG_CORRUPT: cannot read tag object ${tagOid} for ${tagCandidate}`,
      );
    }
    const objType = typeRes.stdout.trim();
    if (objType === 'tag') {
      const tagObj = readTagObject(repoDir, tagOid, tagCandidate, env);
      if (tagObj === null) {
        throw new BlockedError(
          'TAG_CORRUPT',
          [tagCandidate],
          `BLOCKED TAG_CORRUPT: annotated tag ${tagCandidate} (${tagOid}) is corrupt or mismatched`,
        );
      }
      return {
        ref: trimmed,
        sha: tagObj.targetSha,
        kind: 'tag',
        tagOid: tagObj.objectId,
        tagName: tagObj.tagName,
        tagBody: tagObj.body,
      };
    }
    if (objType === 'commit') {
      // Lightweight tag
      return {
        ref: trimmed,
        sha: tagOid,
        kind: 'tag',
        tagOid,
        tagName: tagCandidate,
      };
    }
    throw new BlockedError(
      'TAG_CORRUPT',
      [tagCandidate],
      `BLOCKED TAG_CORRUPT: tag ${tagCandidate} points to unexpected object type ${objType}`,
    );
  }

  // Resolve commit / HEAD / branch
  const revRes = runGit(['rev-parse', '-q', '--verify', `${trimmed}^{commit}`], {
    cwd: repoDir,
    env,
    allowFail: true,
  });
  if (revRes.status !== 0 || !revRes.stdout.trim()) {
    throw new BlockedError('SNAPSHOT_NOT_FOUND', [trimmed], `Snapshot ref not found: ${trimmed}`);
  }
  const sha = revRes.stdout.trim();
  let kind: ResolvedSnapshot['kind'] = 'commit';
  if (trimmed === 'HEAD') {
    kind = 'head';
  } else {
    const branchRes = runGit(['rev-parse', '-q', '--verify', `refs/heads/${trimmed}`], {
      cwd: repoDir,
      env,
      allowFail: true,
    });
    if (branchRes.status === 0 && branchRes.stdout.trim() === sha) {
      kind = 'branch';
    }
  }
  return { ref: trimmed, sha, kind };
}

/**
 * Read the full tree at a commit SHA without touching the worktree.
 */
export function readTreeAt(
  repoDir: string,
  sha: string,
  env?: NodeJS.ProcessEnv,
): SnapshotTreeEntry[] {
  const res = runGit(['ls-tree', '-r', '-l', sha], { cwd: repoDir, env, allowFail: true });
  if (res.status !== 0) {
    throw new BlockedError('SNAPSHOT_NOT_FOUND', [sha], `Cannot read tree for commit ${sha}`);
  }
  const lines = res.stdout.split(/\r?\n/).filter(Boolean);
  const entries: SnapshotTreeEntry[] = [];
  for (const line of lines) {
    // Format: <mode> <type> <object> <size>\t<path>
    const tabIdx = line.indexOf('\t');
    if (tabIdx < 0) continue;
    const meta = line.slice(0, tabIdx).trim().split(/\s+/);
    const relPath = line.slice(tabIdx + 1);
    const mode = meta[0] ?? '';
    const type = meta[1] ?? '';
    const blobSha = meta[2] ?? '';
    const sizeStr = meta[3] ?? '0';
    if (type !== 'blob') continue;
    const size = sizeStr === '-' ? 0 : Number(sizeStr);
    const isLfs = isLfsPath(relPath);
    const entry: SnapshotTreeEntry = {
      path: relPath,
      mode,
      blobSha,
      size: Number.isFinite(size) ? size : 0,
      isLfs,
    };
    if (isLfs && entry.size <= 1024) {
      const blobRes = runGit(['cat-file', 'blob', blobSha], { cwd: repoDir, env, allowFail: true });
      if (blobRes.status === 0) {
        const ptr = parseLfsPointer(blobRes.stdout);
        if (ptr) {
          const objFile = lfsObjectPath(repoDir, ptr.oid);
          entry.lfs = {
            oid: ptr.oid,
            bytes: ptr.bytes,
            localAvailable: fs.existsSync(objFile),
          };
        } else if (blobRes.stdout.startsWith('version https://git-lfs.github.com/spec/v1')) {
          entry.corruptPointer = true;
        }
      }
    }
    entries.push(entry);
  }
  return entries;
}

function readJsonArtifactAt(
  repoDir: string,
  sha: string,
  treePaths: Set<string>,
  candidates: string[],
  env?: NodeJS.ProcessEnv,
): NativeArtifactState {
  for (const relPath of candidates) {
    if (!treePaths.has(relPath)) continue;
    const res = runGit(['show', `${sha}:${relPath}`], { cwd: repoDir, env, allowFail: true });
    if (res.status !== 0) {
      return { path: relPath, status: 'corrupt', error: `Failed to read ${relPath} at ${sha}` };
    }
    try {
      const data = JSON.parse(res.stdout) as unknown;
      return { path: relPath, status: 'present', data };
    } catch (err) {
      return {
        path: relPath,
        status: 'corrupt',
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }
  return { path: candidates[0] ?? '', status: 'missing' };
}

/**
 * Read native OpenMontage JSON artifacts at a commit SHA using git show only.
 * Never reads the worktree.
 */
export function readNativeAt(
  repoDir: string,
  sha: string,
  treeEntries?: SnapshotTreeEntry[],
  env?: NodeJS.ProcessEnv,
): SnapshotNativeState {
  const entries = treeEntries ?? readTreeAt(repoDir, sha, env);
  const paths = new Set(entries.map((e) => e.path));
  return {
    assetManifest: readJsonArtifactAt(
      repoDir,
      sha,
      paths,
      ['asset_manifest.json', 'artifacts/asset_manifest.json'],
      env,
    ),
    scenePlan: readJsonArtifactAt(
      repoDir,
      sha,
      paths,
      ['scene_plan.json', 'artifacts/scene_plan.json'],
      env,
    ),
    editDecisions: readJsonArtifactAt(
      repoDir,
      sha,
      paths,
      ['edit_decisions.json', 'artifacts/edit_decisions.json'],
      env,
    ),
  };
}
