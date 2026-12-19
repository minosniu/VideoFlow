import fs from 'node:fs';
import { BlockedError } from '../errors.js';
import { lfsCheckout, worktreeAdd } from '../git/index.js';
import { inspectRestoredMedia } from '../release/restore.js';
import { workspaceDir } from '../state/paths.js';

export interface ProvisionWorktreeOptions {
  repoDir: string;
  homeDir: string;
  projectId: string;
  attemptId: string;
  branch: string;
  startSha: string;
  env?: NodeJS.ProcessEnv;
}

export function provisionAttemptWorktree(options: ProvisionWorktreeOptions): string {
  const dest = workspaceDir(options.homeDir, options.projectId, options.attemptId);
  if (!fs.existsSync(dest)) {
    worktreeAdd(options.repoDir, dest, options.branch, options.startSha, options.env);
    lfsCheckout(dest, options.env);
  }
  const media = inspectRestoredMedia(dest, options.startSha, options.env);
  const missing = media.filter((item) => item.availability !== 'present');
  if (missing.length > 0) {
    throw new BlockedError(
      'LFS_MISSING',
      missing.map((item) => item.path),
      `BLOCKED LFS_MISSING: ${missing.map((item) => `${item.path} (${item.availability})`).join(', ')}. Run git lfs fetch --all && git lfs checkout.`,
    );
  }
  return dest;
}
