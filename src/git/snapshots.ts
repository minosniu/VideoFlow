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
