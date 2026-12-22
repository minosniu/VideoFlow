import { runGit } from '../git/exec.js';

export interface CloneSnapshotRepoOptions {
  url: string;
  targetDir: string;
  env?: NodeJS.ProcessEnv;
}

export interface CloneSnapshotRepoResult {
  url: string;
  targetDir: string;
  fetchedRefs: string[];
}

/**
 * Clone a VideoFlow repository and fetch tags plus refs/videoflow/*
 * so source tracing matches the original repository after cloning.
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
  const refsRes = runGit(
    ['for-each-ref', '--format=%(refname)', 'refs/tags', 'refs/videoflow'],
    { cwd: targetDir, env, allowFail: true },
  );
  const fetchedRefs =
    refsRes.status === 0 ? refsRes.stdout.split(/\r?\n/).filter(Boolean).sort() : [];
  return { url, targetDir, fetchedRefs };
}
