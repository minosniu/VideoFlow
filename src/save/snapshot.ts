import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { BlockedError, EXIT_CODE, SaveFailedError, VideoFlowError } from '../errors.js';
import { proposeDraftBranch, ZERO_OID } from '../features/graph/index.js';
import { readBlobSample } from '../git/blob-sample.js';
import { gitStdout, runGit } from '../git/exec.js';
import { isSecretPath, lfsAttr } from '../git/lfs.js';
import {
  classifyCandidate,
  compareRepoPaths,
  isPolicyExcluded,
  makeLfsPolicy,
  repoExtension,
} from '../git/lfs-policy.js';
import { withWriteLock } from '../git/lock.js';
import { headRef } from '../git/snapshots.js';
import { assertPosixRelativePath } from '../paths.js';
import { checkReceiptsAndBudget } from '../save-checks.js';
import { getHeadShaNullable, listTreeEntries, splitLines } from './git-state.js';
import { lfsWarningHint, verifyLfsFilesInTree } from './lfs-verify.js';
import type { LfsWarning, SaveOptions, SaveResult } from './types.js';

export async function saveSnapshot(repoDir: string, opts: SaveOptions): Promise<SaveResult> {
  if (!opts.message.trim()) {
    throw new VideoFlowError('Commit message is required.', EXIT_CODE.VALIDATION, 'VALIDATION');
  }
  if (opts.paths.length === 0) {
    throw new VideoFlowError('At least one path is required.', EXIT_CODE.VALIDATION, 'VALIDATION');
  }

  const normalizedPaths = [...new Set(opts.paths.map((p) => assertPosixRelativePath(p)))];
  const secrets = normalizedPaths.filter((p) => isSecretPath(p));
  if (secrets.length > 0) {
    throw new BlockedError('SECRET_PATH', secrets);
  }

  return withWriteLock(repoDir, async () => {
    if (opts.expectHead !== undefined) {
      const actualHead = getHeadShaNullable(repoDir, opts.env);
      if (actualHead !== opts.expectHead) {
        throw new VideoFlowError(
          `BASE_CHANGED: expected HEAD ${opts.expectHead}, got ${actualHead ?? 'unborn'}`,
          EXIT_CODE.CONFLICT,
          'BASE_CHANGED',
        );
      }
    }
    if (opts.expectRef !== undefined) {
      const actualRef = headRef(repoDir, opts.env);
      const expectedRef = opts.expectRef === 'HEAD' ? null : opts.expectRef;
      if (actualRef !== expectedRef) {
        throw new VideoFlowError(
          `BASE_CHANGED: expected ref ${opts.expectRef}, got ${actualRef ?? 'HEAD'}`,
          EXIT_CODE.CONFLICT,
          'BASE_CHANGED',
        );
      }
    }

    checkReceiptsAndBudget(repoDir, opts);

    const stagedRes = runGit(['diff', '--cached', '--name-only', '--', ...normalizedPaths], {
      cwd: repoDir,
      env: opts.env,
    });
    const unstagedRes = runGit(['diff', '--name-only', '--', ...normalizedPaths], {
      cwd: repoDir,
      env: opts.env,
    });
    const stagedSet = new Set(splitLines(stagedRes.stdout));
    const conflicts = splitLines(unstagedRes.stdout).filter((p) => stagedSet.has(p));
    if (conflicts.length > 0) {
      throw new BlockedError('STAGED_CONFLICT', conflicts);
    }

    const currentHead = getHeadShaNullable(repoDir, opts.env);
    const headTree = currentHead
      ? gitStdout(['rev-parse', `${currentHead}^{tree}`], { cwd: repoDir, env: opts.env })
      : null;

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-save-idx-'));
    const tmpIndex = path.join(tmpDir, 'index');
    const idxEnv: NodeJS.ProcessEnv = {
      ...process.env,
      ...opts.env,
      GIT_INDEX_FILE: tmpIndex,
    };

    try {
      if (currentHead) {
        runGit(['read-tree', currentHead], { cwd: repoDir, env: idxEnv });
      }
      runGit(['add', '-A', '--', ...normalizedPaths], { cwd: repoDir, env: idxEnv });
      const newTree = gitStdout(['write-tree'], { cwd: repoDir, env: idxEnv });

      if (headTree !== null && newTree === headTree) {
        return { status: 'no_change' };
      }

      let changedFiles: string[];
      if (headTree) {
        const diffRaw = runGit(
          ['diff-tree', '--no-commit-id', '--no-renames', '--name-status', '-r', '-z', headTree, newTree],
          { cwd: repoDir, env: opts.env },
        ).stdout;
        const parts = diffRaw.split('\0').filter(Boolean);
        changedFiles = [];
        for (let i = 0; i + 1 < parts.length; i += 2) {
          const status = parts[i] ?? '';
          const filePath = parts[i + 1] ?? '';
          if (status.startsWith('D')) continue;
          if (filePath) changedFiles.push(filePath);
        }
      } else {
        changedFiles = runGit(['ls-tree', '-r', '--name-only', '-z', newTree], {
          cwd: repoDir,
          env: opts.env,
        })
          .stdout.split('\0')
          .filter(Boolean);
      }

      const badLfs = await verifyLfsFilesInTree(repoDir, newTree, changedFiles, opts.env);
      if (badLfs.length > 0) {
        throw new BlockedError('LFS_INTEGRITY_FAILED', badLfs);
      }

      if (opts.beforeClassify) {
        await opts.beforeClassify();
      }
      const policy = makeLfsPolicy({
        ...(opts.lfsThreshold !== undefined ? { threshold: opts.lfsThreshold } : {}),
        ...(opts.lfsExtensions !== undefined ? { extensions: opts.lfsExtensions } : {}),
      });
      const attrs = lfsAttr(repoDir, changedFiles, newTree, opts.env);
      const treeEntries = listTreeEntries(repoDir, newTree, changedFiles, opts.env);
      const warnings: LfsWarning[] = [];
      for (const relPath of changedFiles) {
        if (attrs.get(relPath)) continue;
        if (isPolicyExcluded(relPath)) continue;
        const entry = treeEntries.get(relPath);
        if (!entry) continue;
        if (entry.mode !== '100644' && entry.mode !== '100755') continue;
        const { sample, atEof } = await readBlobSample(repoDir, entry.oid, undefined, opts.env);
        const reason = classifyCandidate(relPath, entry.size, sample, atEof, policy);
        if (reason) {
          warnings.push({
            code: 'UNTRACKED_LFS_BINARY',
            path: relPath,
            reason,
            hint: lfsWarningHint(repoDir, relPath, reason),
          });
        }
      }
      warnings.sort((a, b) => compareRepoPaths(a.path, b.path));
      if (opts.strictLfs && warnings.length > 0) {
        throw new BlockedError(
          'UNTRACKED_LFS_BINARY',
          warnings.map((w) => w.path),
        );
      }

      const commitArgs = ['commit-tree', newTree];
      if (currentHead) {
        commitArgs.push('-p', currentHead);
      }
      commitArgs.push('-m', opts.message);
      const newSha = gitStdout(commitArgs, { cwd: repoDir, env: opts.env });

      const curRef = headRef(repoDir, opts.env);
      let createdBranch: string | undefined;
      let warning: SaveResult['warning'];
      let hint: string | undefined;
      if (currentHead && curRef === null) {
        createdBranch = proposeDraftBranch(repoDir, currentHead, { env: opts.env });
        const targetRef = `refs/heads/${createdBranch}`;
        const createRes = runGit(
          ['update-ref', '-m', 'videoflow: save on new branch', targetRef, newSha, ZERO_OID],
          { cwd: repoDir, env: opts.env, allowFail: true },
        );
        if (createRes.status !== 0) {
          throw new SaveFailedError(
            `BRANCH_EXISTS: ${createdBranch} already exists`,
            { phase: 'commit', rolledBack: [], leftBehind: [], targets: normalizedPaths, code: 'BRANCH_EXISTS', orphanObjects: true },
          );
        }
        const stillDetached = headRef(repoDir, opts.env) === null;
        const headNow = getHeadShaNullable(repoDir, opts.env);
        if (!stillDetached || headNow !== currentHead) {
          warning = 'HEAD_ATTACH_FAILED';
          hint = `Run: git switch ${createdBranch}`;
        } else {
          const symRes = runGit(
            ['symbolic-ref', '-m', `videoflow: attach HEAD to ${createdBranch}`, 'HEAD', targetRef],
            { cwd: repoDir, env: opts.env, allowFail: true },
          );
          if (symRes.status !== 0) {
            warning = 'HEAD_ATTACH_FAILED';
            hint = `Run: git switch ${createdBranch}`;
          }
        }
      } else {
        const ref = curRef ?? 'HEAD';
        const updateArgs = currentHead
          ? ['update-ref', ref, newSha, currentHead]
          : ['update-ref', ref, newSha];
        runGit(updateArgs, { cwd: repoDir, env: opts.env });
      }

      const resetRes = runGit(['reset', '-q', 'HEAD', '--', ...normalizedPaths], {
        cwd: repoDir,
        env: opts.env,
        allowFail: true,
      });
      if (resetRes.status !== 0 && !warning) {
        warning = 'INDEX_SYNC_FAILED';
        hint = `Run: git reset -q HEAD -- ${normalizedPaths.join(' ')}`;
      }
      return {
        status: 'saved',
        sha: newSha,
        ...(createdBranch ? { createdBranch, detachedFrom: currentHead! } : {}),
        ...(warning ? { warning, hint } : {}),
        ...(warnings.length > 0 ? { warnings } : {}),
      };
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }, opts.env);
}

