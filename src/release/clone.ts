import { runGit } from '../git/exec.js';
import { readTreeAt } from '../relations/snapshot.js';

export interface CloneSnapshotRepoOptions {
  url: string;
  targetDir: string;
  env?: NodeJS.ProcessEnv;
}

export interface CloneSnapshotRepoResult {
  url: string;
  targetDir: string;
  fetchedRefs: string[];
  missingMedia: string[];
}

/**
 * Clone a VideoFlow repository and fetch tags, refs/videoflow/*, and LFS media objects,
 * reporting any missing local media paths so source tracing stays verifiable offline.
 */
export function cloneSnapshotRepo(options: CloneSnapshotRepoOptions): CloneSnapshotRepoResult {
  const { url, targetDir, env } = options;
  runGit(['clone', url, targetDir], { cwd: process.cwd(), env });
  runGit(['fetch', '--tags', 'origin'], { cwd: targetDir, env, allowFail: true });
  runGit(['fetch', 'origin', '+refs/videoflow/*:refs/videoflow/*'], {
    cwd: targetDir,
    env,
    allowFail: true,
  });
  runGit(['lfs', 'pull'], { cwd: targetDir, env, allowFail: true });
  const refsRes = runGit(
    ['for-each-ref', '--format=%(refname)', 'refs/tags', 'refs/videoflow'],
    { cwd: targetDir, env, allowFail: true },
  );
  const fetchedRefs =
    refsRes.status === 0 ? refsRes.stdout.split(/\r?\n/).filter(Boolean).sort() : [];
  const missingSet = new Set<string>();
  const scanTargets = ['HEAD', ...fetchedRefs];
  for (const ref of scanTargets) {
    const revRes = runGit(['rev-parse', '-q', '--verify', `${ref}^{commit}`], {
      cwd: targetDir,
      env,
      allowFail: true,
    });
    if (revRes.status !== 0 || !revRes.stdout.trim()) continue;
    const tree = readTreeAt(targetDir, revRes.stdout.trim(), env);
    for (const e of tree) {
      if (e.lfs && !e.lfs.localAvailable) missingSet.add(e.path);
    }
  }
  const missingMedia = [...missingSet].sort();
  return { url, targetDir, fetchedRefs, missingMedia };
}
