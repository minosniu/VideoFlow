import { computeWorkspaceId } from '../cart.js';
import { GitError, ReleaseError } from '../errors.js';
import { runGit } from './exec.js';
import { withWriteLock } from './lock.js';
import { MAX_RELEASES } from './relations.js';

export const MAX_RELEASE_BODY_BYTES = 16 * 1024;
export const MAX_RELEASE_MESSAGE_BYTES = 4096;

const HEX_OID_RE = /^[0-9a-f]{40}([0-9a-f]{24})?$/;
const ALLOWED_KEYS = new Set(['workspaceId', 'sha', 'tag', 'message']);
const INVALID_TAG_CHARS_RE = /[\s\x00-\x1f\x7f^:?*[\\]/;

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
          const stderr = createRes.stderr ?? '';
          if (stderr.includes('already exists')) {
            throw new ReleaseError('TAG_EXISTS', `Tag already exists: ${req.tag}`);
          }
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
          throw new ReleaseError('RELEASE_FAILED', err.message);
        }
        throw err;
      }
    },
    env,
  );
}
