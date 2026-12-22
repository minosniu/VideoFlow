import { runGit } from './exec.js';

export interface SnapshotNode {
  sha: string;
  parents: string[];
  subject: string;
  committedAt: string;
  refs: string[];
  releases: string[];
  trailers: Record<string, string>;
}

export interface SnapshotGraph {
  format: 1;
  repoDir: string;
  snapshots: SnapshotNode[];
  edges: Array<{ child: string; parent: string; parentIndex: number }>;
}

export function listSnapshots(repoDir: string, env?: NodeJS.ProcessEnv): SnapshotGraph {
  const format = '%H%x00%P%x00%s%x00%cI%x00%D%x00%(trailers:separator=%x1f)';
  const res = runGit(['log', '--all', '--topo-order', `--format=${format}`], { cwd: repoDir, env });
  const snapshots: SnapshotNode[] = [];
  const edges: Array<{ child: string; parent: string; parentIndex: number }> = [];

  for (const line of res.stdout.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const [sha = '', parentsRaw = '', subject = '', committedAt = '', refsRaw = '', trailersRaw = ''] =
      line.split('\x00');
    const parents = parentsRaw.trim() ? parentsRaw.trim().split(/\s+/) : [];
    const refs = refsRaw
      .split(',')
      .map((r: string) => r.trim())
      .filter(Boolean);
    const releases = refs
      .filter((r: string) => r.startsWith('tag: V'))
      .map((r: string) => r.slice('tag: '.length));
    const trailers: Record<string, string> = {};
    for (const entry of trailersRaw.split('\x1f')) {
      const idx = entry.indexOf(':');
      if (idx > 0) {
        const key = entry.slice(0, idx).trim();
        const val = entry.slice(idx + 1).trim();
        if (key) trailers[key] = val;
      }
    }
    snapshots.push({ sha, parents, subject, committedAt, refs, releases, trailers });
    parents.forEach((parent: string, idx: number) => {
      edges.push({ child: sha, parent, parentIndex: idx + 1 });
    });
  }

  return { format: 1, repoDir, snapshots, edges };
}

export function resolveParentSha(
  repoDir: string,
  sha: string,
  parentIndex: number,
  env?: NodeJS.ProcessEnv,
): string {
  const res = runGit(['rev-parse', `${sha}^${parentIndex}`], { cwd: repoDir, env });
  return res.stdout.trim();
}

export function isShallowRepo(repoDir: string, env?: NodeJS.ProcessEnv): boolean {
  const res = runGit(['rev-parse', '--is-shallow-repository'], { cwd: repoDir, env });
  return res.stdout.trim() === 'true';
}

export interface CommitSummary {
  subject: string;
  committedAt: string;
}

export function readCommitSummaries(
  repoDir: string,
  fullShas: string[],
  env?: NodeJS.ProcessEnv,
): Map<string, CommitSummary> {
  const map = new Map<string, CommitSummary>();
  const unique = [...new Set(fullShas.filter(Boolean))];
  if (unique.length === 0) return map;
  const res = runGit(
    ['log', '--no-walk=unsorted', '--format=%H%x00%s%x00%cI', ...unique],
    { cwd: repoDir, env, maxBuffer: 64 * 1024 * 1024 },
  );
  for (const line of res.stdout.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const [sha = '', subject = '', committedAt = ''] = line.split('\x00');
    if (sha) {
      map.set(sha, { subject, committedAt });
    }
  }
  return map;
}

export function readCommitParents(
  repoDir: string,
  shas: string[],
  env?: NodeJS.ProcessEnv,
): Map<string, string[]> {
  const parentsMap = new Map<string, string[]>();
  const unique = [...new Set(shas.filter(Boolean))];
  if (unique.length === 0) return parentsMap;
  const res = runGit(['rev-list', '--parents', '--topo-order', ...unique], {
    cwd: repoDir,
    env,
    maxBuffer: 64 * 1024 * 1024,
  });
  for (const line of res.stdout.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const parts = trimmed.split(/\s+/);
    const sha = parts[0];
    if (sha) {
      parentsMap.set(sha, parts.slice(1));
    }
  }
  return parentsMap;
}
