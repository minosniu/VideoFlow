import fs from 'node:fs';
import path from 'node:path';
import { CheckoutError, LockedError } from '../errors.js';
import { gitStdout, runGit } from './exec.js';
import { withWriteLock } from './lock.js';

export const MAX_CHECKOUT_BODY_BYTES = 4096;
const CHECKOUT_TIMEOUT_MS = 300_000;
const HEX_OID_RE = /^[0-9a-f]{40}([0-9a-f]{24})?$/;
const MAX_ITEMS = 50;

export interface CheckoutRequest {
  sha: string;
  ref?: string;
  expectedTagOid?: string;
}

export interface CheckoutResult {
  ok: true;
  headSha: string;
  headRef: string;
  previousRef: string;
  detached: boolean;
  changed: boolean;
}

const ALLOWED_KEYS = new Set(['sha', 'ref', 'expectedTagOid']);

export function validateCheckoutRequest(body: unknown): CheckoutRequest {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    throw new CheckoutError('INVALID_REQUEST', 'Request body must be a JSON object.', 400);
  }
  const obj = body as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (!ALLOWED_KEYS.has(key)) {
      throw new CheckoutError('INVALID_REQUEST', `Unknown field: ${key}`, 400);
    }
  }

  const sha = obj['sha'];
  if (typeof sha !== 'string' || !HEX_OID_RE.test(sha)) {
    throw new CheckoutError('INVALID_COMMIT', 'Invalid commit SHA.', 400);
  }

  const ref = obj['ref'];
  if (ref !== undefined) {
    if (typeof ref !== 'string' || ref.length === 0 || ref.length > 255 || ref.startsWith('-')) {
      throw new CheckoutError('INVALID_REQUEST', 'Invalid ref name.', 400);
    }
  }

  const expectedTagOid = obj['expectedTagOid'];
  if (expectedTagOid !== undefined) {
    if (typeof expectedTagOid !== 'string' || !HEX_OID_RE.test(expectedTagOid)) {
      throw new CheckoutError('INVALID_REQUEST', 'Invalid expectedTagOid.', 400);
    }
    if (ref === undefined) {
      throw new CheckoutError('INVALID_REQUEST', 'ref is required when expectedTagOid is provided.', 400);
    }
  }

  return {
    sha,
    ...(ref !== undefined ? { ref } : {}),
    ...(expectedTagOid !== undefined ? { expectedTagOid } : {}),
  };
}

function readHeadState(repoDir: string, env?: NodeJS.ProcessEnv): { sha: string; ref: string | null } {
  const sha = gitStdout(['rev-parse', 'HEAD'], { cwd: repoDir, env });
  const sym = runGit(['symbolic-ref', '--short', '-q', 'HEAD'], {
    cwd: repoDir,
    env,
    allowFail: true,
  });
  const ref = sym.status === 0 && sym.stdout.trim() ? sym.stdout.trim() : null;
  return { sha, ref };
}

function parseDirtyPorcelainZ(stdout: string): string[] {
  const items: string[] = [];
  const parts = stdout.split('\0');
  let i = 0;
  while (i < parts.length && items.length < MAX_ITEMS) {
    const entry = parts[i++] ?? '';
    if (!entry) continue;
    const status = entry.slice(0, 2);
    const filePath = entry.slice(3);
    if (filePath) items.push(filePath);
    if (status.includes('R') || status.includes('C')) {
      // Next NUL token is the original path
      i++;
    }
  }
  return items;
}

function findUntrackedOrIgnoredCollisions(
  repoDir: string,
  targetSha: string,
  env?: NodeJS.ProcessEnv,
): string[] {
  const diffRes = runGit(
    ['diff', '--name-only', '-z', '--no-renames', '--diff-filter=A', 'HEAD', targetSha],
    { cwd: repoDir, env },
  );
  const paths = diffRes.stdout.split('\0').filter((p) => p.length > 0);
  const conflicts = new Set<string>();

  for (const relPath of paths) {
    if (conflicts.size >= MAX_ITEMS) break;
    const absPath = path.join(repoDir, relPath);
    try {
      fs.lstatSync(absPath);
      conflicts.add(relPath);
      continue;
    } catch {
      // Path does not exist; check parent prefixes for file-vs-dir collisions
    }

    const segments = relPath.split('/');
    for (let i = 1; i < segments.length; i++) {
      const prefix = segments.slice(0, i).join('/');
      const absPrefix = path.join(repoDir, prefix);
      try {
        const st = fs.lstatSync(absPrefix);
        if (!st.isDirectory()) {
          conflicts.add(prefix);
          break;
        }
      } catch {
        // Prefix doesn't exist, no collision here
        break;
      }
    }
  }

  return [...conflicts].slice(0, MAX_ITEMS);
}

export async function checkoutCommit(
  repoDir: string,
  req: CheckoutRequest,
  opts: { env?: NodeJS.ProcessEnv } = {},
): Promise<CheckoutResult> {
  const env = opts.env;

  if (req.ref !== undefined) {
    const checkArgs =
      req.expectedTagOid !== undefined
        ? ['check-ref-format', `refs/tags/${req.ref}`]
        : ['check-ref-format', '--branch', req.ref];
    const checkRef = runGit(checkArgs, {
      cwd: repoDir,
      env,
      allowFail: true,
    });
    if (checkRef.status !== 0) {
      throw new CheckoutError('INVALID_REQUEST', `Invalid ref name: ${req.ref}`, 400);
    }
  }

  try {
    return await withWriteLock(
      repoDir,
      async () => {
        // 1. Verify target commit exists
        const catRes = runGit(['cat-file', '-e', `${req.sha}^{commit}`], {
          cwd: repoDir,
          env,
          allowFail: true,
        });
        if (catRes.status !== 0) {
          throw new CheckoutError('INVALID_COMMIT', `Commit not found: ${req.sha}`, 404);
        }

        // 2. Verify expectedTagOid if provided
        if (req.expectedTagOid !== undefined && req.ref !== undefined) {
          const tagOidRes = runGit(['rev-parse', '--verify', '-q', `refs/tags/${req.ref}`], {
            cwd: repoDir,
            env,
            allowFail: true,
          });
          const tagCommitRes = runGit(
            ['rev-parse', '--verify', '-q', `refs/tags/${req.ref}^{commit}`],
            { cwd: repoDir, env, allowFail: true },
          );
          if (
            tagOidRes.status !== 0 ||
            tagCommitRes.status !== 0 ||
            tagOidRes.stdout.trim() !== req.expectedTagOid ||
            tagCommitRes.stdout.trim() !== req.sha
          ) {
            throw new CheckoutError(
              'TAG_TARGET_MISMATCH',
              `Tag refs/tags/${req.ref} no longer points to expected object/commit.`,
              409,
            );
          }
        }

        // 3. Decide attach vs detach
        let targetBranch: string | null = null;
        if (req.expectedTagOid === undefined && req.ref !== undefined) {
          const branchRes = runGit(['rev-parse', '--verify', '-q', `refs/heads/${req.ref}`], {
            cwd: repoDir,
            env,
            allowFail: true,
          });
          if (branchRes.status === 0 && branchRes.stdout.trim() === req.sha) {
            targetBranch = req.ref;
          }
        }

        // 4. Current HEAD state & idempotency check
        const before = readHeadState(repoDir, env);
        const previousRef = before.ref ?? 'detached';
        const targetDetached = targetBranch === null;
        const alreadyThere =
          before.sha === req.sha &&
          (targetDetached ? before.ref === null : before.ref === targetBranch);

        if (alreadyThere) {
          return {
            ok: true,
            headSha: before.sha,
            headRef: previousRef,
            previousRef,
            detached: before.ref === null,
            changed: false,
          };
        }

        // 5. Check tracked changes
        const statusRes = runGit(
          ['status', '--porcelain=v1', '-z', '--untracked-files=no'],
          { cwd: repoDir, env },
        );
        if (statusRes.stdout.length > 0) {
          throw new CheckoutError(
            'DIRTY_WORKTREE',
            'Worktree has uncommitted tracked changes.',
            409,
            parseDirtyPorcelainZ(statusRes.stdout),
          );
        }

        // 6. Check untracked/ignored collisions
        const collisions = findUntrackedOrIgnoredCollisions(repoDir, req.sha, env);
        if (collisions.length > 0) {
          throw new CheckoutError(
            'DIRTY_WORKTREE',
            'Worktree has untracked or ignored files that would be overwritten.',
            409,
            collisions,
          );
        }

        // 7. Execute checkout
        if (targetBranch !== null) {
          runGit(['checkout', '-q', targetBranch, '--'], {
            cwd: repoDir,
            env,
            timeoutMs: CHECKOUT_TIMEOUT_MS,
          });
        } else {
          runGit(['checkout', '-q', '--detach', req.sha], {
            cwd: repoDir,
            env,
            timeoutMs: CHECKOUT_TIMEOUT_MS,
          });
        }

        const after = readHeadState(repoDir, env);
        return {
          ok: true,
          headSha: after.sha,
          headRef: after.ref ?? 'detached',
          previousRef,
          detached: after.ref === null,
          changed: true,
        };
      },
      env,
    );
  } catch (err) {
    if (err instanceof LockedError) {
      throw new CheckoutError('LOCK_BUSY', err.message, 409);
    }
    throw err;
  }
}
