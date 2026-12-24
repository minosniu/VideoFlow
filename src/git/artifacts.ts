import path from 'node:path';
import { ArtifactError } from '../errors.js';
import { assertPosixRelativePath } from '../paths.js';
import { runGit, runGitBuffer } from './exec.js';
import { isSecretPath, lfsAttr } from './lfs.js';
import { normalizeCommitSha } from './release.js';

export const MAX_TEXT_ARTIFACT_BYTES = 256 * 1024;

export const TEXT_ARTIFACT_EXTS = new Set([
  '.md',
  '.txt',
  '.json',
  '.jsonl',
  '.srt',
  '.vtt',
  '.ass',
  '.csv',
  '.yaml',
  '.yml',
]);

export interface ArtifactTreeEntry {
  path: string;
  mode: string;
  type?: string;
  blobSha: string;
  blobSize: number;
}

export interface TextArtifact {
  path: string;
  size: number;
  ext: string;
  previewable: boolean;
  reason?: string;
}

export interface ReadTextArtifactResult {
  sha: string;
  path: string;
  size: number;
  ext: string;
  content: string;
}

export function isArtifactRootAllowed(relPath: string): boolean {
  return relPath.startsWith('artifacts/') || relPath === '.videoflow/sources.json';
}

export function isSensitiveArtifactPath(relPath: string): boolean {
  if (isSecretPath(relPath)) return true;
  if (relPath.startsWith('.multica/')) return true;
  const segments = relPath.split('/');
  if (segments.some((seg) => seg === '.ssh')) return true;
  const base = path.posix.basename(relPath).toLowerCase();
  if (
    base === '.env' ||
    base.startsWith('.env.') ||
    base.endsWith('.pem') ||
    base.endsWith('.key') ||
    base === 'id_rsa' ||
    base === 'id_ed25519' ||
    base === 'credentials.json'
  ) {
    return true;
  }
  return false;
}

export function artifactExt(relPath: string): string {
  return path.posix.extname(relPath).toLowerCase();
}

export function classifyTextArtifacts(
  blobs: ArtifactTreeEntry[],
  attrs: Map<string, boolean>,
): TextArtifact[] {
  const result: TextArtifact[] = [];
  for (const blob of blobs) {
    if (blob.type !== undefined && blob.type !== 'blob') continue;
    if (blob.mode === '120000') continue;
    if (attrs.get(blob.path) === true) continue;
    if (!isArtifactRootAllowed(blob.path)) continue;
    if (isSensitiveArtifactPath(blob.path)) continue;
    const ext = artifactExt(blob.path);
    if (!TEXT_ARTIFACT_EXTS.has(ext)) continue;

    if (blob.blobSize > MAX_TEXT_ARTIFACT_BYTES) {
      result.push({
        path: blob.path,
        size: blob.blobSize,
        ext,
        previewable: false,
        reason: 'ARTIFACT_TOO_LARGE',
      });
    } else {
      result.push({
        path: blob.path,
        size: blob.blobSize,
        ext,
        previewable: true,
      });
    }
  }

  result.sort((a, b) => {
    const aGroup = a.path.startsWith('artifacts/') ? 0 : 1;
    const bGroup = b.path.startsWith('artifacts/') ? 0 : 1;
    if (aGroup !== bGroup) return aGroup - bGroup;
    return a.path < b.path ? -1 : a.path > b.path ? 1 : 0;
  });

  return result;
}

export function readTextArtifact(
  repoDir: string,
  shaParam: string,
  relPath: string,
  env?: NodeJS.ProcessEnv,
): ReadTextArtifactResult {
  // 1. Validate sha and path presence
  const sha = normalizeCommitSha(shaParam);
  if (!sha) {
    throw new ArtifactError('INVALID_REQUEST', 'Invalid commit SHA.', 400);
  }
  if (!relPath) {
    throw new ArtifactError('INVALID_REQUEST', 'Missing path parameter.', 400);
  }

  // 2. Validate POSIX relative path and canonical form (D3)
  let normalized: string;
  try {
    normalized = assertPosixRelativePath(relPath);
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Invalid path.';
    throw new ArtifactError('INVALID_PATH', message, 400);
  }
  if (normalized !== relPath) {
    throw new ArtifactError('INVALID_PATH', `Non-canonical path: ${relPath}`, 400);
  }

  // 3. Root allowlist, sensitive rule, and extension allowlist (no git)
  const ext = artifactExt(normalized);
  if (
    !isArtifactRootAllowed(normalized) ||
    isSensitiveArtifactPath(normalized) ||
    !TEXT_ARTIFACT_EXTS.has(ext)
  ) {
    throw new ArtifactError('ARTIFACT_FORBIDDEN', `Artifact path is forbidden: ${normalized}`, 403);
  }

  // 4. Verify commit exists
  const commitCheck = runGit(['cat-file', '-e', `${sha}^{commit}`], {
    cwd: repoDir,
    env,
    allowFail: true,
  });
  if (commitCheck.status !== 0) {
    throw new ArtifactError('ARTIFACT_NOT_FOUND', `Commit not found: ${sha}`, 404);
  }

  // 5. Inspect single tree entry (not recursive)
  const treeRes = runGit(['ls-tree', '-l', '-z', sha, '--', normalized], {
    cwd: repoDir,
    env,
    allowFail: true,
  });
  if (treeRes.status !== 0 || !treeRes.stdout) {
    throw new ArtifactError('ARTIFACT_NOT_FOUND', `Artifact not found: ${normalized}`, 404);
  }
  const entry = treeRes.stdout.split('\0').find(Boolean);
  if (!entry) {
    throw new ArtifactError('ARTIFACT_NOT_FOUND', `Artifact not found: ${normalized}`, 404);
  }
  const tabIdx = entry.indexOf('\t');
  if (tabIdx === -1) {
    throw new ArtifactError('ARTIFACT_NOT_FOUND', `Artifact not found: ${normalized}`, 404);
  }
  const meta = entry.slice(0, tabIdx).trim().split(/\s+/);
  const mode = meta[0] ?? '';
  const type = meta[1] ?? '';
  const oid = meta[2] ?? '';
  const sizeRaw = meta[3] ?? '0';
  if (type !== 'blob' || mode === '120000' || !oid) {
    throw new ArtifactError('ARTIFACT_NOT_FOUND', `Artifact not found: ${normalized}`, 404);
  }

  // 6. Reject LFS-tracked files
  const attrs = lfsAttr(repoDir, [normalized], sha, env);
  if (attrs.get(normalized) === true) {
    throw new ArtifactError('ARTIFACT_FORBIDDEN', `LFS artifact is forbidden: ${normalized}`, 403);
  }

  // 7. Enforce size limit before reading blob content
  const size = sizeRaw === '-' ? 0 : Number(sizeRaw);
  if (!Number.isSafeInteger(size) || size < 0) {
    throw new ArtifactError('ARTIFACT_NOT_FOUND', `Artifact not found: ${normalized}`, 404);
  }
  if (size > MAX_TEXT_ARTIFACT_BYTES) {
    throw new ArtifactError(
      'ARTIFACT_TOO_LARGE',
      `Artifact exceeds maximum size of ${MAX_TEXT_ARTIFACT_BYTES} bytes.`,
      422,
    );
  }

  // 8. Read blob bytes and verify UTF-8 without NUL
  const buf = runGitBuffer(['cat-file', 'blob', oid], {
    cwd: repoDir,
    env,
  }).stdout;
  if (buf.includes(0x00)) {
    throw new ArtifactError('NOT_TEXT', `Artifact contains binary data: ${normalized}`, 415);
  }
  let content: string;
  try {
    content = new TextDecoder('utf-8', { fatal: true }).decode(buf);
  } catch {
    throw new ArtifactError('NOT_TEXT', `Artifact is not valid UTF-8: ${normalized}`, 415);
  }

  // 9. Return artifact payload
  return {
    sha,
    path: normalized,
    size: buf.length,
    ext,
    content,
  };
}
