import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PRODUCED_RECORD_FORMAT, validateProducedRecord } from '../contract/evidence.js';
import { BlockedError, ConflictError } from '../errors.js';
import { runGit } from '../git/exec.js';
import { isLfsPath, isSecretPath, parseLfsPointer, sha256File } from '../git/lfs.js';
import { headSha } from '../git/repo.js';
import { assertPosixRelativePath } from '../paths.js';

export interface SaveCandidateInput {
  path: string;
  runRef: string;
  contentId: string;
  candidateGroup?: string;
}

export interface SaveSnapshotOptions {
  repoDir: string;
  paths: string[];
  message?: string;
  evidence?: Array<{ path: string; content: string }>;
  /** Optional candidate outputs: writes one ProducedRecord per candidate. */
  candidates?: SaveCandidateInput[];
  /** Optional pending versions per path: if >1 indistinguishable versions exist, throws CONFLICT AMBIGUOUS_VERSION. */
  pendingVersions?: Record<string, string[]>;
  /** Optional budget check hook (throws BlockedError on insufficient budget). */
  checkBudget?: () => void;
  /** Optional unsettled receipt check hook (throws BlockedError on unfinished receipt). */
  checkReceipts?: () => void;
  /** Optional write lock directory (defaults to repoDir/.git/videoflow-save.lock). */
  useWriteLock?: boolean;
  env?: NodeJS.ProcessEnv;
}

export interface SaveSnapshotResult {
  status: 'saved' | 'NO_CHANGE';
  sha: string;
  parentSha: string | null;
  branchRef: string | null;
  committedPaths: string[];
  evidencePaths: string[];
  summary: string;
}

function lfsObjectPath(repoDir: string, oid: string): string {
  return path.join(repoDir, '.git', 'lfs', 'objects', oid.slice(0, 2), oid.slice(2, 4), oid);
}

function getCurrentBranchRef(repoDir: string, env?: NodeJS.ProcessEnv): string | null {
  const res = runGit(['symbolic-ref', '-q', 'HEAD'], { cwd: repoDir, env, allowFail: true });
  if (res.status !== 0) return null;
  const ref = res.stdout.trim();
  return ref || null;
}

function getHeadOrNull(repoDir: string, env?: NodeJS.ProcessEnv): string | null {
  const res = runGit(['rev-parse', '-q', '--verify', 'HEAD'], { cwd: repoDir, env, allowFail: true });
  if (res.status !== 0) return null;
  const sha = res.stdout.trim();
  return sha || null;
}

/**
 * Commit only the selected paths (plus optional evidence files) using a temporary
 * GIT_INDEX_FILE so the user's real staging area and unrelated staged files stay intact.
 * Works on any branch. Refuses to create empty snapshots (returns NO_CHANGE).
 */
export function saveSnapshot(options: SaveSnapshotOptions): SaveSnapshotResult {
  const { repoDir, env } = options;
  const normalizedPaths = [...new Set(options.paths.map((p) => assertPosixRelativePath(p)))];
  const evidenceItems = (options.evidence ?? []).map((e) => ({
    path: assertPosixRelativePath(e.path),
    content: e.content,
  }));

  // AMBIGUOUS_VERSION gate: refuse to silently pick when multiple pending versions exist for one path
  if (options.pendingVersions) {
    for (const [relPath, versions] of Object.entries(options.pendingVersions)) {
      if (versions.length > 1) {
        throw new ConflictError(
          `CONFLICT AMBIGUOUS_VERSION: ${versions.length} pending versions for ${relPath}; user must choose explicitly`,
        );
      }
    }
  }

  // Budget & receipt gates
  if (options.checkBudget) options.checkBudget();
  if (options.checkReceipts) options.checkReceipts();

  // Per-candidate ProducedRecord generation (each candidate independently pickable)
  if (options.candidates && options.candidates.length > 0) {
    for (let i = 0; i < options.candidates.length; i += 1) {
      const cand = options.candidates[i]!;
      const opId = `prod-${Date.now()}-${i}`;
      const rec = validateProducedRecord({
        format: PRODUCED_RECORD_FORMAT,
        opId,
        runRef: cand.runRef,
        outputs: [{ path: assertPosixRelativePath(cand.path), contentId: cand.contentId }],
        ...(cand.candidateGroup ? { candidateGroup: cand.candidateGroup } : {}),
        createdAt: new Date().toISOString(),
      });
      evidenceItems.push({
        path: `videoflow/produced/${opId}.json`,
        content: `${JSON.stringify(rec, null, 2)}\n`,
      });
    }
  }

  const evidencePaths = evidenceItems.map((e) => e.path);

  const allPaths = [...new Set([...normalizedPaths, ...evidencePaths])];
  if (allPaths.length === 0) {
    throw new BlockedError('SAVE_EMPTY_PATHS', [], 'BLOCKED SAVE_EMPTY_PATHS: no paths specified to save');
  }

  // Secret scan
  for (const relPath of allPaths) {
    if (isSecretPath(relPath) || relPath.endsWith('.pem')) {
      throw new BlockedError(
        'SECRET_PATH',
        [relPath],
        `BLOCKED SECRET_PATH: refusing to save secret file ${relPath}`,
      );
    }
  }

  // Write evidence files to worktree (if provided) so they are committed cleanly
  for (const ev of evidenceItems) {
    const abs = path.resolve(repoDir, ev.path);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, ev.content, 'utf8');
  }

  // LFS verification for selected paths present on disk
  for (const relPath of normalizedPaths) {
    if (!isLfsPath(relPath)) continue;
    const abs = path.resolve(repoDir, relPath);
    if (!fs.existsSync(abs)) continue;
    const stat = fs.statSync(abs);
    if (stat.size <= 1024) {
      const text = fs.readFileSync(abs, 'utf8');
      const ptr = parseLfsPointer(text);
      if (ptr) {
        const objPath = lfsObjectPath(repoDir, ptr.oid);
        if (!fs.existsSync(objPath)) {
          throw new BlockedError(
            'LFS_OBJECT_MISSING',
            [relPath],
            `BLOCKED LFS_OBJECT_MISSING: local LFS object ${ptr.oid} missing for ${relPath}`,
          );
        }
        const actual = sha256File(objPath);
        if (actual.oid !== ptr.oid || actual.bytes !== ptr.bytes) {
          throw new BlockedError(
            'LFS_OBJECT_CORRUPT',
            [relPath],
            `BLOCKED LFS_OBJECT_CORRUPT: local LFS object mismatch for ${relPath}`,
          );
        }
      }
    }
  }

  const lockPath = path.join(repoDir, '.git', 'videoflow-save.lock');
  const acquireLocalLock = options.useWriteLock !== false && fs.existsSync(path.join(repoDir, '.git'));
  if (acquireLocalLock) {
    try {
      const fd = fs.openSync(lockPath, 'wx');
      fs.writeFileSync(fd, `${process.pid}\n${new Date().toISOString()}\n`, 'utf8');
      fs.closeSync(fd);
    } catch {
      throw new BlockedError(
        'LOCKED',
        [lockPath],
        `BLOCKED LOCKED: another saveSnapshot holds ${lockPath}`,
      );
    }
  }

  const parentSha = getHeadOrNull(repoDir, env);
  const branchRef = getCurrentBranchRef(repoDir, env);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-save-idx-'));
  const tmpIndex = path.join(tmpDir, 'index');
  const idxEnv: NodeJS.ProcessEnv = { ...process.env, ...env, GIT_INDEX_FILE: tmpIndex };

  try {
    // Seed temporary index from HEAD if it exists
    if (parentSha) {
      runGit(['read-tree', parentSha], { cwd: repoDir, env: idxEnv });
    }

    // Stage ONLY the requested paths + evidence into the temp index
    for (const relPath of allPaths) {
      const abs = path.resolve(repoDir, relPath);
      if (fs.existsSync(abs)) {
        runGit(['add', '--force', '--', relPath], { cwd: repoDir, env: idxEnv });
      } else {
        runGit(['rm', '--cached', '--ignore-unmatch', '--', relPath], { cwd: repoDir, env: idxEnv });
      }
    }

    const newTreeRes = runGit(['write-tree'], { cwd: repoDir, env: idxEnv });
    const newTreeSha = newTreeRes.stdout.trim();

    if (parentSha) {
      const parentTreeSha = runGit(['rev-parse', `${parentSha}^{tree}`], {
        cwd: repoDir,
        env,
      }).stdout.trim();
      if (newTreeSha === parentTreeSha) {
        return {
          status: 'NO_CHANGE',
          sha: parentSha,
          parentSha,
          branchRef,
          committedPaths: [],
          evidencePaths: [],
          summary: 'No changes in selected paths; no snapshot created.',
        };
      }
    }

    const message = options.message?.trim() || `vf save: ${normalizedPaths.slice(0, 5).join(', ')}`;
    const commitArgs = ['commit-tree', newTreeSha];
    if (parentSha) {
      commitArgs.push('-p', parentSha);
    }
    commitArgs.push('-m', message);
    const newSha = runGit(commitArgs, { cwd: repoDir, env }).stdout.trim();

    if (branchRef) {
      runGit(['update-ref', branchRef, newSha, ...(parentSha ? [parentSha] : [])], {
        cwd: repoDir,
        env,
      });
    } else {
      runGit(['update-ref', '--no-deref', 'HEAD', newSha], { cwd: repoDir, env });
    }

    // Sync the newly saved paths into the real index without disturbing unrelated staged files
    const syncRes = runGit(['reset', '-q', 'HEAD', '--', ...allPaths], {
      cwd: repoDir,
      env,
      allowFail: true,
    });
    if (syncRes.status !== 0) {
      // Ignore if path was deleted in HEAD
    }

    return {
      status: 'saved',
      sha: headSha(repoDir, env),
      parentSha,
      branchRef,
      committedPaths: normalizedPaths,
      evidencePaths,
      summary: `Saved ${normalizedPaths.length} path(s)${evidencePaths.length > 0 ? ` and ${evidencePaths.length} evidence file(s)` : ''} at ${newSha.slice(0, 12)}.`,
    };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    if (acquireLocalLock && fs.existsSync(lockPath)) {
      fs.rmSync(lockPath, { force: true });
    }
  }
}
