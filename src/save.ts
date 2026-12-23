import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { BlockedError, EXIT_CODE, VideoFlowError } from './errors.js';
import { gitStdout, runGit } from './git/exec.js';
import { checkObject, hashFile, isSecretPath, lfsAttr, parseLfsPointer } from './git/lfs.js';
import { withWriteLock } from './git/lock.js';
import { assertPosixRelativePath } from './paths.js';
import { checkReceiptsAndBudget, type SaveCheckOptions } from './save-checks.js';

export interface SaveOptions extends SaveCheckOptions {
  message: string;
  paths: string[];
  env?: NodeJS.ProcessEnv;
}

export interface SaveResult {
  status: 'saved' | 'no_change';
  sha?: string;
  warning?: 'INDEX_SYNC_FAILED';
  hint?: string;
}

function getHeadSha(repoDir: string, env?: NodeJS.ProcessEnv): string | null {
  const res = runGit(['rev-parse', '--verify', 'HEAD'], { cwd: repoDir, env, allowFail: true });
  return res.status === 0 ? res.stdout.trim() : null;
}

function getHeadRef(repoDir: string, env?: NodeJS.ProcessEnv): string {
  const res = runGit(['symbolic-ref', '-q', 'HEAD'], { cwd: repoDir, env, allowFail: true });
  return res.status === 0 ? res.stdout.trim() : 'HEAD';
}

function splitLines(raw: string): string[] {
  return raw
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);
}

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

    const headSha = getHeadSha(repoDir, opts.env);
    const headTree = headSha
      ? gitStdout(['rev-parse', `${headSha}^{tree}`], { cwd: repoDir, env: opts.env })
      : null;

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-save-idx-'));
    const tmpIndex = path.join(tmpDir, 'index');
    const idxEnv: NodeJS.ProcessEnv = {
      ...process.env,
      ...opts.env,
      GIT_INDEX_FILE: tmpIndex,
    };

    try {
      if (headSha) {
        runGit(['read-tree', headSha], { cwd: repoDir, env: idxEnv });
      }
      runGit(['add', '-A', '--', ...normalizedPaths], { cwd: repoDir, env: idxEnv });
      const newTree = gitStdout(['write-tree'], { cwd: repoDir, env: idxEnv });

      if (headTree !== null && newTree === headTree) {
        return { status: 'no_change' };
      }

      // LFS integrity check for all changed files in newTree (supports directory paths like media/)
      const changedRaw = headTree
        ? runGit(['diff-tree', '--no-commit-id', '--name-only', '-r', '-z', headTree, newTree], {
            cwd: repoDir,
            env: opts.env,
          }).stdout
        : runGit(['ls-tree', '-r', '--name-only', '-z', newTree], {
            cwd: repoDir,
            env: opts.env,
          }).stdout;
      const changedFiles = changedRaw.split('\0').filter(Boolean);
      const attrs = lfsAttr(repoDir, changedFiles, newTree, opts.env);
      const badLfs: string[] = [];
      for (const relPath of changedFiles) {
        if (!attrs.get(relPath)) continue;
        const absPath = path.join(repoDir, relPath);
        if (!fs.existsSync(absPath) || !fs.statSync(absPath).isFile()) {
          continue; // File was deleted in this save
        }
        const blobRes = runGit(['cat-file', '-p', `${newTree}:${relPath}`], {
          cwd: repoDir,
          env: opts.env,
          allowFail: true,
        });
        if (blobRes.status !== 0) continue;
        const pointer = parseLfsPointer(blobRes.stdout);
        if (!pointer) {
          badLfs.push(`${relPath}:invalid-pointer`);
          continue;
        }
        const wtHash = await hashFile(absPath);
        if (pointer.oid !== wtHash.oid || pointer.size !== wtHash.size) {
          badLfs.push(`${relPath}:pointer-mismatch`);
          continue;
        }
        const objStatus = await checkObject(repoDir, pointer.oid, pointer.size, opts.env);
        if (objStatus !== 'ok') {
          badLfs.push(`${relPath}:object-${objStatus}`);
        }
      }
      if (badLfs.length > 0) {
        throw new BlockedError('LFS_INTEGRITY_FAILED', badLfs);
      }

      const commitArgs = ['commit-tree', newTree];
      if (headSha) {
        commitArgs.push('-p', headSha);
      }
      commitArgs.push('-m', opts.message);
      const newSha = gitStdout(commitArgs, { cwd: repoDir, env: opts.env });

      const ref = getHeadRef(repoDir, opts.env);
      const updateArgs = headSha
        ? ['update-ref', ref, newSha, headSha]
        : ['update-ref', ref, newSha];
      runGit(updateArgs, { cwd: repoDir, env: opts.env });

      const resetRes = runGit(['reset', '-q', 'HEAD', '--', ...normalizedPaths], {
        cwd: repoDir,
        env: opts.env,
        allowFail: true,
      });
      if (resetRes.status !== 0) {
        return {
          status: 'saved',
          sha: newSha,
          warning: 'INDEX_SYNC_FAILED',
          hint: `Run: git reset -q HEAD -- ${normalizedPaths.join(' ')}`,
        };
      }
      return { status: 'saved', sha: newSha };
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }, opts.env);
}
