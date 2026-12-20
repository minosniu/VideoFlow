import { validateIdentity } from '../contract/index.js';
import type { IdentityRecord } from '../contract/types.js';
import { BlockedError } from '../errors.js';
import { runGit } from '../git/exec.js';
import { listTree, showFileAt } from '../git/repo.js';

export interface IdentityIssue {
  code: 'IDENTITY_RECORD_INVALID';
  file: string;
  message: string;
}

export interface IdentityListResult {
  records: IdentityRecord[];
  issues: IdentityIssue[];
}

export function topoOrderMap(
  repoDir: string,
  sha: string,
  env?: NodeJS.ProcessEnv,
): Map<string, number> {
  const out = new Map<string, number>();
  const res = runGit(['rev-list', '--topo-order', sha], { cwd: repoDir, env });
  const lines = res.stdout.split(/\r?\n/).filter(Boolean);
  // rev-list outputs newest first; reverse index so older commits have smaller numbers
  lines.forEach((commitSha: string, idx: number) => {
    out.set(commitSha, lines.length - idx);
  });
  return out;
}

export function findLastCommitTouching(
  repoDir: string,
  sha: string,
  file: string,
  env?: NodeJS.ProcessEnv,
): string {
  const res = runGit(['log', '-n', '1', '--format=%H', sha, '--', file], { cwd: repoDir, env });
  const commit = res.stdout.trim();
  if (!commit) {
    throw new BlockedError(
      'IDENTITY_COMMIT_MISSING',
      [sha, file],
      `BLOCKED IDENTITY_COMMIT_MISSING: no commit touching ${file} reachable from ${sha}`,
    );
  }
  return commit;
}

export function listIdentityRecordsWithIssuesAt(
  repoDir: string,
  sha: string,
  env?: NodeJS.ProcessEnv,
): IdentityListResult {
  const files = listTree(repoDir, sha, env).filter(
    (p) => p.startsWith('videoflow/identity/') && p.endsWith('.json'),
  );
  const topo = files.length > 1 ? topoOrderMap(repoDir, sha, env) : new Map<string, number>();
  const items: Array<{ file: string; rank: number; record: IdentityRecord }> = [];
  const issues: IdentityIssue[] = [];
  for (const file of files) {
    try {
      const raw = showFileAt(repoDir, sha, file, env);
      const record = validateIdentity(JSON.parse(raw));
      let rank = 0;
      if (files.length > 1) {
        const introducing = findLastCommitTouching(repoDir, sha, file, env);
        rank = topo.get(introducing) ?? 0;
      }
      items.push({ file, rank, record });
    } catch (err) {
      issues.push({
        code: 'IDENTITY_RECORD_INVALID',
        file,
        message: err instanceof Error ? err.message : String(err),
      });
    }
  }
  items.sort((a, b) => a.rank - b.rank || a.file.localeCompare(b.file));
  return { records: items.map((i) => i.record), issues };
}
