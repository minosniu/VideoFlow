import { EXIT_CODE, VideoFlowError } from '../../errors.js';
import { runGit } from '../../git/exec.js';

const DRAFT_BRANCH_RE = /^draft\/\d{8}-\d{4}-[0-9a-f]{7}(-([2-9]|[1-9]\d))?$/;
export const ZERO_OID = '0'.repeat(40);

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

export function formatDraftBranch(sha: string, now: Date = new Date()): string {
  const y = now.getFullYear();
  const m = pad2(now.getMonth() + 1);
  const d = pad2(now.getDate());
  const hh = pad2(now.getHours());
  const mm = pad2(now.getMinutes());
  const sha7 = sha.slice(0, 7).toLowerCase();
  return `draft/${y}${m}${d}-${hh}${mm}-${sha7}`;
}

export function isDraftBranchName(name: string, sha: string, repoDir?: string, env?: NodeJS.ProcessEnv): boolean {
  if (!DRAFT_BRANCH_RE.test(name)) return false;
  const sha7 = sha.slice(0, 7).toLowerCase();
  const prefix = `draft/`;
  const rest = name.slice(prefix.length);
  // rest is YYYYMMDD-HHmm-<sha7>[-N]
  const nameSha7 = rest.slice(14, 21);
  if (nameSha7 !== sha7) return false;
  if (repoDir) {
    const res = runGit(['check-ref-format', '--branch', name], {
      cwd: repoDir,
      env,
      allowFail: true,
    });
    if (res.status !== 0) return false;
  }
  return true;
}

function refExists(repoDir: string, ref: string, env?: NodeJS.ProcessEnv): boolean {
  const res = runGit(['show-ref', '--verify', '--quiet', ref], {
    cwd: repoDir,
    env,
    allowFail: true,
  });
  return res.status === 0;
}

export function isBranchNameFree(repoDir: string, name: string, env?: NodeJS.ProcessEnv): boolean {
  const fullRef = `refs/heads/${name}`;
  if (refExists(repoDir, fullRef, env)) return false;

  // Check if any ref exists under refs/heads/<name>/
  const childRes = runGit(['for-each-ref', '--count=1', '--format=%(refname)', `${fullRef}/`], {
    cwd: repoDir,
    env,
    allowFail: true,
  });
  if (childRes.status === 0 && childRes.stdout.trim().length > 0) return false;

  // Check prefix refs (D/F conflicts, e.g. refs/heads/draft)
  const parts = name.split('/');
  for (let i = 1; i < parts.length; i++) {
    const prefixRef = `refs/heads/${parts.slice(0, i).join('/')}`;
    if (refExists(repoDir, prefixRef, env)) return false;
  }

  return true;
}

export function proposeDraftBranch(
  repoDir: string,
  sha: string,
  opts: { now?: Date; preferred?: string; env?: NodeJS.ProcessEnv } = {},
): string {
  if (
    opts.preferred &&
    isDraftBranchName(opts.preferred, sha, repoDir, opts.env) &&
    isBranchNameFree(repoDir, opts.preferred, opts.env)
  ) {
    return opts.preferred;
  }

  const base = formatDraftBranch(sha, opts.now);
  if (isBranchNameFree(repoDir, base, opts.env)) {
    return base;
  }

  // If refs/heads/draft itself exists, no draft/* suffix can ever be free
  if (refExists(repoDir, 'refs/heads/draft', opts.env)) {
    throw new VideoFlowError(
      'BRANCH_NAME_UNAVAILABLE: branch "draft" exists; rename or delete it and retry.',
      EXIT_CODE.CONFLICT,
      'BRANCH_NAME_UNAVAILABLE',
    );
  }

  for (let n = 2; n <= 99; n++) {
    const candidate = `${base}-${n}`;
    if (isBranchNameFree(repoDir, candidate, opts.env)) {
      return candidate;
    }
  }

  throw new VideoFlowError(
    `BRANCH_NAME_UNAVAILABLE: all draft branch names for ${base} (-2..-99) are taken.`,
    EXIT_CODE.CONFLICT,
    'BRANCH_NAME_UNAVAILABLE',
  );
}
