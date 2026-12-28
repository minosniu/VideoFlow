import fs from 'node:fs';
import path from 'node:path';
import { computeWorkspaceId } from '../features/cart/index.js';
import { EXIT_CODE, GitError, ReleaseError, VideoFlowError } from '../errors.js';
import { runGit } from './exec.js';
import { lfsAttr, parseLfsPointer } from './lfs.js';
import { withWriteLock } from './lock.js';
import {
  listAnnotatedReleases,
  loadParentsMap,
  MAX_RELEASES,
  MAX_SOURCES_MANIFEST_BYTES,
  nearestUpstreamReleaseShas,
} from '../features/graph/index.js';
import { readBlobsBatch } from './snapshots.js';

export const MAX_RELEASE_BODY_BYTES = 16 * 1024;
export const MAX_RELEASE_MESSAGE_BYTES = 4096;
export const MAX_PREVIEW_FILES = 5000;
export const MAX_PREVIEW_OBJECT_STATS = 5000;

const HEX_OID_RE = /^[0-9a-f]{40}([0-9a-f]{24})?$/;
const HEX_OID_CI_RE = /^[0-9a-f]{40}([0-9a-f]{24})?$/i;
const ALLOWED_KEYS = new Set(['workspaceId', 'sha', 'tag', 'message']);
const INVALID_TAG_CHARS_RE = /[\s\x00-\x1f\x7f^:?*[\\]/;

export function normalizeCommitSha(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!HEX_OID_CI_RE.test(trimmed)) return null;
  return trimmed.toLowerCase();
}

export class ReleasePreviewError extends VideoFlowError {
  readonly httpStatus = 422;
  readonly items: string[];

  constructor(code: 'PREVIEW_TOO_LARGE', message: string, items: string[] = []) {
    super(message, EXIT_CODE.VALIDATION, code);
    this.name = 'ReleasePreviewError';
    this.items = items;
  }
}

export interface PreviewAsset {
  path: string;
  oid: string;
  size: number;
}

export interface ReleasePreview {
  sha: string;
  baseTags: Array<{ tag: string; sha: string }>;
  multipleBaselines: boolean;
  added: PreviewAsset[];
  modified: Array<PreviewAsset & { baseOid: string; baseSize: number }>;
  deleted: PreviewAsset[];
  unchanged: PreviewAsset[];
  reused: Array<PreviewAsset & { sourceSha: string; sourcePath: string; sourceTag?: string }>;
  missingObjects: Array<
    PreviewAsset & { reason: 'missing' | 'size_mismatch' | 'not_file'; actualSize?: number }
  >;
  invalid: Array<{ path: string; reason: string }>;
  diagnostics: Array<{ code: string; [k: string]: unknown }>;
  summary: {
    added: number;
    modified: number;
    deleted: number;
    unchanged: number;
    reused: number;
    missingObjects: number;
    sizeMismatch: number;
  };
}

export interface ReleaseRequest {
  workspaceId: string;
  sha: string;
  tag: string;
  message?: string;
}

export interface ReleaseResult {
  tag: string;
  sha: string;
  tagOid: string;
}

export function validateReleaseRequest(body: unknown): ReleaseRequest {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    throw new ReleaseError('INVALID_REQUEST', 'Request body must be a JSON object.');
  }
  const obj = body as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (!ALLOWED_KEYS.has(key)) {
      throw new ReleaseError('INVALID_REQUEST', `Unknown field: ${key}`);
    }
  }

  const workspaceId = obj['workspaceId'];
  const sha = obj['sha'];
  const tag = obj['tag'];
  const message = obj['message'];

  if (typeof workspaceId !== 'string' || typeof sha !== 'string' || typeof tag !== 'string') {
    throw new ReleaseError('INVALID_REQUEST', 'workspaceId, sha, and tag must be strings.');
  }
  if (message !== undefined && typeof message !== 'string') {
    throw new ReleaseError('INVALID_REQUEST', 'message must be a string if provided.');
  }

  return {
    workspaceId,
    sha,
    tag,
    ...(message !== undefined ? { message } : {}),
  };
}

function validateTagName(repoDir: string, tag: string, env?: NodeJS.ProcessEnv): void {
  if (
    tag.length === 0 ||
    tag.startsWith('-') ||
    tag.endsWith('.lock') ||
    tag.endsWith('/') ||
    tag.includes('..') ||
    INVALID_TAG_CHARS_RE.test(tag)
  ) {
    throw new ReleaseError('INVALID_TAG_NAME', `Invalid tag name: ${tag}`);
  }
  const check = runGit(['check-ref-format', `refs/tags/${tag}`], {
    cwd: repoDir,
    env,
    allowFail: true,
  });
  if (check.status !== 0) {
    throw new ReleaseError('INVALID_TAG_NAME', `Invalid tag name: ${tag}`);
  }
}

function listLfsPointers(
  repoDir: string,
  sha: string,
  maxFiles: number,
  env: NodeJS.ProcessEnv,
): { assets: Map<string, PreviewAsset>; invalid: Array<{ path: string; reason: string }> } {
  const treeOut = runGit(['ls-tree', '-r', '-l', '-z', sha], { cwd: repoDir, env }).stdout;
  const blobs: Array<{ path: string; blobSha: string; blobSize: number }> = [];
  for (const rec of treeOut.split('\0')) {
    if (!rec) continue;
    const tab = rec.indexOf('\t');
    if (tab < 0) continue;
    const meta = rec.slice(0, tab).trim().split(/\s+/);
    const filePath = rec.slice(tab + 1);
    const type = meta[1];
    const blobSha = meta[2] ?? '';
    const sizeRaw = meta[3] ?? '0';
    if (type !== 'blob') continue;
    if (filePath.startsWith('.videoflow/')) continue;
    blobs.push({ path: filePath, blobSha, blobSize: sizeRaw === '-' ? 0 : Number(sizeRaw) });
  }

  if (blobs.length > maxFiles) {
    throw new ReleasePreviewError(
      'PREVIEW_TOO_LARGE',
      `Commit ${sha.slice(0, 7)} has ${blobs.length} files (max ${maxFiles}).`,
    );
  }

  const paths = blobs.map((b) => b.path);
  const attrMap = lfsAttr(repoDir, paths, sha, env);
  const candidateBlobs = blobs.filter((b) => attrMap.get(b.path) === true);

  const assets = new Map<string, PreviewAsset>();
  const invalid: Array<{ path: string; reason: string }> = [];
  const toRead = candidateBlobs.filter((b) => b.blobSize > 0 && b.blobSize <= 1024);
  for (const b of candidateBlobs) {
    if (b.blobSize <= 0 || b.blobSize > 1024) {
      invalid.push({ path: b.path, reason: 'NOT_POINTER' });
    }
  }
  const contents = readBlobsBatch(
    repoDir,
    toRead.map((b) => b.blobSha),
    env,
  );
  for (const b of toRead) {
    const text = contents.get(b.blobSha) ?? '';
    const parsed = parseLfsPointer(text);
    if (!parsed) {
      invalid.push({ path: b.path, reason: 'INVALID_POINTER' });
      continue;
    }
    assets.set(b.path, { path: b.path, oid: parsed.oid, size: parsed.size });
  }

  return { assets, invalid };
}

function realCommonDir(repoDir: string, env: NodeJS.ProcessEnv): string {
  const common = runGit(['rev-parse', '--git-common-dir'], {
    cwd: repoDir,
    env,
    allowFail: true,
  });
  const rawDir = common.status === 0 ? common.stdout.trim() : '';
  const abs =
    rawDir === ''
      ? path.join(repoDir, '.git')
      : path.isAbsolute(rawDir)
        ? rawDir
        : path.resolve(repoDir, rawDir);
  return fs.realpathSync(abs);
}

export function previewRelease(
  repoDir: string,
  shaRaw: unknown,
  opts: { env?: NodeJS.ProcessEnv; maxFiles?: number; maxObjectStats?: number } = {},
): ReleasePreview {
  const env: NodeJS.ProcessEnv = { ...(opts.env ?? process.env), GIT_OPTIONAL_LOCKS: '0' };
  const maxFiles = opts.maxFiles ?? MAX_PREVIEW_FILES;
  const maxObjectStats = opts.maxObjectStats ?? MAX_PREVIEW_OBJECT_STATS;

  const sha = normalizeCommitSha(shaRaw);
  if (!sha) {
    throw new ReleaseError('INVALID_COMMIT', `Invalid commit SHA: ${String(shaRaw)}`);
  }
  const catCommit = runGit(['cat-file', '-t', sha], { cwd: repoDir, env, allowFail: true });
  if (catCommit.status !== 0 || catCommit.stdout.trim() !== 'commit') {
    throw new ReleaseError('INVALID_COMMIT', `Commit not found: ${sha}`);
  }

  const { releases } = listAnnotatedReleases(repoDir, env);
  const releaseShas = new Set(releases.map((r) => r.sha));
  const parentsMap = loadParentsMap(repoDir, [sha, ...releaseShas], env);
  const nearestShas = nearestUpstreamReleaseShas(parentsMap, releaseShas, sha);
  const nearestSet = new Set(nearestShas);

  const baseTags = releases
    .filter((r) => nearestSet.has(r.sha))
    .map((r) => ({ tag: r.tag, sha: r.sha }))
    .sort((a, b) => a.tag.localeCompare(b.tag, undefined, { numeric: true, sensitivity: 'base' }));
  const multipleBaselines = nearestShas.length > 1;

  const targetTree = listLfsPointers(repoDir, sha, maxFiles, env);
  const baseTrees = nearestShas.map((bSha) => listLfsPointers(repoDir, bSha, maxFiles, env).assets);

  const added: PreviewAsset[] = [];
  const modified: Array<PreviewAsset & { baseOid: string; baseSize: number }> = [];
  const deleted: PreviewAsset[] = [];
  const unchanged: PreviewAsset[] = [];

  for (const [assetPath, asset] of targetTree.assets.entries()) {
    const baseEntries: PreviewAsset[] = [];
    for (const bt of baseTrees) {
      const hit = bt.get(assetPath);
      if (hit) baseEntries.push(hit);
    }
    if (baseEntries.length === 0) {
      added.push(asset);
    } else if (baseEntries.some((b) => b.oid === asset.oid)) {
      unchanged.push(asset);
    } else {
      const first = baseEntries[0]!;
      modified.push({ ...asset, baseOid: first.oid, baseSize: first.size });
    }
  }

  const seenDeleted = new Set<string>();
  for (const bt of baseTrees) {
    for (const [assetPath, asset] of bt.entries()) {
      if (!targetTree.assets.has(assetPath) && !seenDeleted.has(assetPath)) {
        seenDeleted.add(assetPath);
        deleted.push(asset);
      }
    }
  }

  // Reused annotation from <sha>:.videoflow/sources.json (minimal parser)
  const diagnostics: Array<{ code: string; [k: string]: unknown }> = [];
  const reused: Array<PreviewAsset & { sourceSha: string; sourcePath: string; sourceTag?: string }> = [];
  const manifestRes = runGit(['cat-file', '-s', `${sha}:.videoflow/sources.json`], {
    cwd: repoDir,
    env,
    allowFail: true,
  });
  if (manifestRes.status === 0) {
    const manifestSize = Number(manifestRes.stdout.trim());
    if (!Number.isFinite(manifestSize) || manifestSize > MAX_SOURCES_MANIFEST_BYTES) {
      diagnostics.push({ code: 'SOURCES_MALFORMED', reason: 'TOO_LARGE' });
    } else {
      const rawRes = runGit(['cat-file', '-p', `${sha}:.videoflow/sources.json`], {
        cwd: repoDir,
        env,
        allowFail: true,
      });
      if (rawRes.status === 0) {
        try {
          const parsed = JSON.parse(rawRes.stdout) as { version?: unknown; items?: unknown };
          if (parsed.version !== 1 || !Array.isArray(parsed.items)) {
            diagnostics.push({ code: 'SOURCES_MALFORMED', reason: 'INVALID_SCHEMA' });
          } else {
            for (const item of parsed.items) {
              if (!item || typeof item !== 'object') continue;
              const rec = item as Record<string, unknown>;
              const target = rec['target'];
              const oid = rec['oid'];
              const sourceSha = rec['sourceSha'];
              const sourcePath = rec['sourcePath'];
              if (
                typeof target !== 'string' ||
                typeof oid !== 'string' ||
                typeof sourceSha !== 'string' ||
                typeof sourcePath !== 'string'
              ) {
                continue;
              }
              const targetAsset = targetTree.assets.get(target);
              if (targetAsset && targetAsset.oid === oid) {
                reused.push({
                  ...targetAsset,
                  sourceSha,
                  sourcePath,
                  ...(typeof rec['sourceTag'] === 'string' ? { sourceTag: rec['sourceTag'] } : {}),
                });
              }
            }
          }
        } catch {
          diagnostics.push({ code: 'SOURCES_MALFORMED', reason: 'INVALID_JSON' });
        }
      }
    }
  }

  // Local LFS object availability via realpath(--git-common-dir) and lstatSync only
  const uniqueOids = new Set<string>();
  for (const a of targetTree.assets.values()) {
    uniqueOids.add(a.oid);
  }
  if (uniqueOids.size > maxObjectStats) {
    throw new ReleasePreviewError(
      'PREVIEW_TOO_LARGE',
      `Commit ${sha.slice(0, 7)} references ${uniqueOids.size} unique LFS objects (max ${maxObjectStats}).`,
    );
  }

  const commonDir = realCommonDir(repoDir, env);
  const statusByOid = new Map<
    string,
    { reason: 'missing' | 'size_mismatch' | 'not_file'; actualSize?: number } | null
  >();
  const missingObjects: Array<
    PreviewAsset & { reason: 'missing' | 'size_mismatch' | 'not_file'; actualSize?: number }
  > = [];
  let sizeMismatch = 0;

  for (const asset of targetTree.assets.values()) {
    let status = statusByOid.get(asset.oid);
    if (status === undefined) {
      const objPath = path.join(
        commonDir,
        'lfs',
        'objects',
        asset.oid.slice(0, 2),
        asset.oid.slice(2, 4),
        asset.oid,
      );
      try {
        const st = fs.lstatSync(objPath);
        if (!st.isFile()) {
          status = { reason: 'not_file' };
        } else if (st.size !== asset.size) {
          status = { reason: 'size_mismatch', actualSize: st.size };
        } else {
          status = null;
        }
      } catch {
        status = { reason: 'missing' };
      }
      statusByOid.set(asset.oid, status);
    }
    if (status !== null) {
      if (status.reason === 'size_mismatch') sizeMismatch++;
      missingObjects.push({ ...asset, ...status });
    }
  }

  return {
    sha,
    baseTags,
    multipleBaselines,
    added,
    modified,
    deleted,
    unchanged,
    reused,
    missingObjects,
    invalid: targetTree.invalid,
    diagnostics,
    summary: {
      added: added.length,
      modified: modified.length,
      deleted: deleted.length,
      unchanged: unchanged.length,
      reused: reused.length,
      missingObjects: missingObjects.length,
      sizeMismatch,
    },
  };
}

export async function createReleaseTag(
  repoDir: string,
  req: ReleaseRequest,
  opts: { env?: NodeJS.ProcessEnv } = {},
): Promise<ReleaseResult> {
  const env = opts.env;

  return withWriteLock(
    repoDir,
    () => {
      // 1. Verify workspaceId matches
      if (computeWorkspaceId(repoDir, env) !== req.workspaceId) {
        throw new ReleaseError('WORKSPACE_MISMATCH', 'workspaceId does not match server repo.');
      }

      // 2. Verify sha is a full hex OID and points to a commit object
      if (!HEX_OID_RE.test(req.sha)) {
        throw new ReleaseError('INVALID_COMMIT', `Invalid commit SHA: ${req.sha}`);
      }
      const catCommit = runGit(['cat-file', '-t', req.sha], {
        cwd: repoDir,
        env,
        allowFail: true,
      });
      if (catCommit.status !== 0 || catCommit.stdout.trim() !== 'commit') {
        throw new ReleaseError('INVALID_COMMIT', `Commit not found: ${req.sha}`);
      }

      // 3. Validate tag name
      validateTagName(repoDir, req.tag, env);

      // 4. Normalize and check message size
      const rawMsg = req.message ?? '';
      const msg = rawMsg.trim() === '' ? `Release ${req.tag}` : rawMsg;
      if (Buffer.byteLength(msg, 'utf8') > MAX_RELEASE_MESSAGE_BYTES) {
        throw new ReleaseError('INVALID_REQUEST', `Release message exceeds ${MAX_RELEASE_MESSAGE_BYTES} bytes.`);
      }

      // 5. Check tag/branch ref collisions
      const tagExists = runGit(['show-ref', '--verify', '--quiet', `refs/tags/${req.tag}`], {
        cwd: repoDir,
        env,
        allowFail: true,
      });
      if (tagExists.status === 0) {
        throw new ReleaseError('TAG_EXISTS', `Tag already exists: ${req.tag}`);
      }
      const branchExists = runGit(['show-ref', '--verify', '--quiet', `refs/heads/${req.tag}`], {
        cwd: repoDir,
        env,
        allowFail: true,
      });
      if (branchExists.status === 0) {
        throw new ReleaseError('TAG_NAME_CONFLICT', `Tag name conflicts with existing branch: ${req.tag}`);
      }

      // 6. Enforce MAX_RELEASES limit on annotated commit tags
      const tagOut = runGit(
        ['for-each-ref', 'refs/tags', '--format=%(refname:strip=2)%00%(objecttype)%00%(*objectname)%00%(*objecttype)%00%(objectname)'],
        { cwd: repoDir, env },
      ).stdout;
      let annotatedCount = 0;
      for (const line of tagOut.split(/\r?\n/)) {
        if (!line) continue;
        const [, objType = '', peeled = '', peeledType = ''] = line.split('\0');
        if (objType === 'tag' && peeledType === 'commit' && peeled) {
          annotatedCount++;
        }
      }
      if (annotatedCount >= MAX_RELEASES) {
        throw new ReleaseError('TOO_MANY_RELEASES', `Maximum number of releases reached (${MAX_RELEASES}).`);
      }

      // 7-8. Create annotated tag via stdin and verify tag object
      try {
        const createRes = runGit(['tag', '-a', '-F', '-', '--', req.tag, req.sha], {
          cwd: repoDir,
          env,
          input: msg,
          allowFail: true,
        });
        if (createRes.status !== 0) {
          const checkRef = runGit(['rev-parse', '--verify', '--quiet', `refs/tags/${req.tag}`], {
            cwd: repoDir,
            env,
            allowFail: true,
          });
          if (checkRef.status === 0) {
            throw new ReleaseError('TAG_EXISTS', `Tag already exists: ${req.tag}`);
          }
          const stderr = createRes.stderr ?? '';
          throw new ReleaseError('RELEASE_FAILED', stderr.trim() || `Failed to create tag ${req.tag}`);
        }

        const revRes = runGit(['rev-parse', `refs/tags/${req.tag}`], { cwd: repoDir, env });
        const tagOid = revRes.stdout.trim();
        const typeRes = runGit(['cat-file', '-t', tagOid], { cwd: repoDir, env });
        if (typeRes.stdout.trim() !== 'tag') {
          throw new ReleaseError('RELEASE_FAILED', `Created ref is not an annotated tag: ${req.tag}`);
        }

        return { tag: req.tag, sha: req.sha, tagOid };
      } catch (err) {
        if (err instanceof ReleaseError) throw err;
        if (err instanceof GitError) {
          const checkRef = runGit(['rev-parse', '--verify', '--quiet', `refs/tags/${req.tag}`], {
            cwd: repoDir,
            env,
            allowFail: true,
          });
          if (checkRef.status === 0) {
            throw new ReleaseError('TAG_EXISTS', `Tag already exists: ${req.tag}`);
          }
          throw new ReleaseError('RELEASE_FAILED', err.message);
        }
        throw err;
      }
    },
    env,
  );
}
