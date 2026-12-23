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
  let missingMedia: string[] = [];
  const headRes = runGit(['rev-parse', '-q', '--verify', 'HEAD'], { cwd: targetDir, env, allowFail: true });
  if (headRes.status === 0 && headRes.stdout.trim()) {
    const tree = readTreeAt(targetDir, headRes.stdout.trim(), env);
    missingMedia = tree.filter((e) => e.lfs && !e.lfs.localAvailable).map((e) => e.path);
  }
  return { url, targetDir, fetchedRefs, missingMedia };
}
