import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { appliedRecordKey, removeAppliedRecords } from './apply-records.js';
import { applyCartLocked, CartRollbackError } from './cart.js';
import { BlockedError, EXIT_CODE, SaveFailedError, VideoFlowError } from './errors.js';
import { proposeDraftBranch, ZERO_OID } from './git/draft-branch.js';
import { gitStdout, runGit } from './git/exec.js';
import { checkObject, hashFile, isSecretPath, lfsAttr, parseLfsPointer } from './git/lfs.js';
import { withWriteLock } from './git/lock.js';
import { assetKindFromPath, headRef, headSha } from './git/snapshots.js';
import { assertPosixRelativePath } from './paths.js';
import { checkReceiptsAndBudget, type SaveCheckOptions } from './save-checks.js';
import { buildSavePlan, type SavePlanResult } from './save-plan.js';

export interface SaveOptions extends SaveCheckOptions {
  message: string;
  paths: string[];
  env?: NodeJS.ProcessEnv;
  expectHead?: string;
  expectRef?: string;
}

export interface SaveResult {
  status: 'saved' | 'no_change';
  sha?: string;
  parent?: string;
  ref?: string;
  createdBranch?: string;
  detachedFrom?: string;
  targets?: string[];
  replayed?: boolean;
  warning?: 'INDEX_SYNC_FAILED' | 'WORKTREE_SYNC_FAILED' | 'HEAD_ATTACH_FAILED' | 'SOURCE_PIN_FAILED';
  hint?: string;
}

export interface SaveCartPlanOptions extends SaveCheckOptions {
  requestId: string;
  message: string;
  plan: SavePlanResult;
  planHash: string;
  env?: NodeJS.ProcessEnv;
  now?: Date;
  beforePublish?: (target: string, tmpPath: string) => void | Promise<void>;
  beforeUpdateRef?: () => void | Promise<void>;
  beforeAttachHead?: () => void | Promise<void>;
  afterUpdateRef?: () => void | Promise<void>;
}

interface SaveJournal {
  requestId: string;
  ref: string;
  oldSha: string;
  candidateSha: string;
  planHash: string;
  targets: string[];
  state: 'pending' | 'committed';
  createdBranch?: string;
}

export interface SaveRequestStatus {
  status: 'committed' | 'not_committed' | 'unknown';
  sha?: string;
  ref?: string;
  createdBranch?: string;
  hint?: string;
}

export class PlanChangedError extends VideoFlowError {
  readonly freshPlan: SavePlanResult;

  constructor(message: string, freshPlan: SavePlanResult) {
    super(message, EXIT_CODE.CONFLICT, 'PLAN_CHANGED');
    this.freshPlan = freshPlan;
  }
}

export function getHeadShaNullable(repoDir: string, env?: NodeJS.ProcessEnv): string | null {
  const res = runGit(['rev-parse', '--verify', 'HEAD'], { cwd: repoDir, env, allowFail: true });
  return res.status === 0 ? res.stdout.trim() : null;
}

function getHeadRefOrHead(repoDir: string, env?: NodeJS.ProcessEnv): string {
  return headRef(repoDir, env) ?? 'HEAD';
}

function splitLines(raw: string): string[] {
  return raw
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function journalPath(repoDir: string, requestId: string, env?: NodeJS.ProcessEnv): string {
  const gitDir = gitStdout(['rev-parse', '--absolute-git-dir'], { cwd: repoDir, env });
  return path.join(fs.realpathSync(gitDir), 'videoflow', 'save-requests', `${requestId}.json`);
}

function readJournal(repoDir: string, requestId: string, env?: NodeJS.ProcessEnv): SaveJournal | null {
  const filePath = journalPath(repoDir, requestId, env);
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8')) as SaveJournal;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return null;
    }
    throw err;
  }
}

function writeJournal(repoDir: string, entry: SaveJournal, env?: NodeJS.ProcessEnv): void {
  const filePath = journalPath(repoDir, entry.requestId, env);
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = path.join(dir, `.${entry.requestId}.${randomBytes(6).toString('hex')}.tmp`);
  const fd = fs.openSync(tmpPath, 'w', 0o600);
  try {
    fs.writeFileSync(fd, JSON.stringify(entry, null, 2), 'utf8');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmpPath, filePath);
}

function isAncestorOrEqual(repoDir: string, ancestor: string, ref: string, env?: NodeJS.ProcessEnv): boolean {
  const res = runGit(['merge-base', '--is-ancestor', ancestor, ref], {
    cwd: repoDir,
    env,
    allowFail: true,
  });
  return res.status === 0;
}

export function getSaveRequestStatus(
  repoDir: string,
  requestId: string,
  env?: NodeJS.ProcessEnv,
): SaveRequestStatus {
  const j = readJournal(repoDir, requestId, env);
  if (!j) {
    return { status: 'not_committed' };
  }
  if (j.state === 'committed' || isAncestorOrEqual(repoDir, j.candidateSha, j.ref, env)) {
    return {
      status: 'committed',
      sha: j.candidateSha,
      ref: j.ref,
      ...(j.createdBranch ? { createdBranch: j.createdBranch } : {}),
    };
  }
  const refRes = runGit(['rev-parse', '--verify', j.ref], { cwd: repoDir, env, allowFail: true });
  if (j.state === 'pending' && j.createdBranch && refRes.status !== 0) {
    return { status: 'not_committed', ref: j.ref };
  }
  const currentRefSha = refRes.status === 0 ? refRes.stdout.trim() : '';
  if (j.state === 'pending' && currentRefSha === j.oldSha) {
    return { status: 'not_committed', ref: j.ref };
  }
  return {
    status: 'unknown',
    ref: j.ref,
    hint: `Run: git log -n 5 ${j.ref}`,
  };
}

async function verifyLfsFilesInTree(
  repoDir: string,
  newTree: string,
  relPaths: string[],
  env?: NodeJS.ProcessEnv,
): Promise<string[]> {
  const attrs = lfsAttr(repoDir, relPaths, newTree, env);
  const badLfs: string[] = [];
  for (const relPath of relPaths) {
    if (!attrs.get(relPath)) continue;
    const absPath = path.join(repoDir, relPath);
    if (!fs.existsSync(absPath) || !fs.statSync(absPath).isFile()) {
      continue;
    }
    const blobRes = runGit(['cat-file', '-p', `${newTree}:${relPath}`], {
      cwd: repoDir,
      env,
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
    const objStatus = await checkObject(repoDir, pointer.oid, pointer.size, env);
    if (objStatus !== 'ok') {
      badLfs.push(`${relPath}:object-${objStatus}`);
    }
  }
  return badLfs;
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
      const badLfs = await verifyLfsFilesInTree(repoDir, newTree, changedFiles, opts.env);
      if (badLfs.length > 0) {
        throw new BlockedError('LFS_INTEGRITY_FAILED', badLfs);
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
      };
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }, opts.env);
}

const SOURCES_MANIFEST_PATH = '.videoflow/sources.json';
const MAX_SOURCES_MANIFEST_BYTES = 256 * 1024;

export interface SourcesManifestItem {
  sourceSha: string;
  sourcePath: string;
  oid: string;
  target: string;
  kind: 'image' | 'video' | 'audio' | 'other';
  size: number;
}

export interface SourcesManifest {
  version: 1;
  items: SourcesManifestItem[];
}

export function buildSourcesManifest(
  planItems: ReadonlyArray<{
    sourceSha: string;
    sourcePath: string;
    oid: string;
    target: string;
    size: number;
  }>,
  changedTargets: ReadonlyArray<string>,
): { manifest: SourcesManifest; json: string } {
  const changedSet = new Set(changedTargets);
  const byTarget = new Map<string, SourcesManifestItem>();
  for (const item of planItems) {
    if (!changedSet.has(item.target)) continue;
    if (byTarget.has(item.target)) continue;
    byTarget.set(item.target, {
      sourceSha: item.sourceSha,
      sourcePath: item.sourcePath,
      oid: item.oid,
      target: item.target,
      kind: assetKindFromPath(item.target),
      size: item.size,
    });
  }
  const items = [...byTarget.values()].sort((a, b) =>
    a.target < b.target ? -1 : a.target > b.target ? 1 : 0,
  );
  const manifest: SourcesManifest = { version: 1, items };
  const json = JSON.stringify(manifest, null, 2) + '\n';
  if (Buffer.byteLength(json, 'utf8') > MAX_SOURCES_MANIFEST_BYTES) {
    throw new VideoFlowError(
      `SOURCES_MALFORMED: manifest exceeds ${MAX_SOURCES_MANIFEST_BYTES} bytes`,
      EXIT_CODE.VALIDATION,
      'SOURCES_MALFORMED',
    );
  }
  return { manifest, json };
}

function checkSourcesPathConflict(
  repoDir: string,
  headCommit: string,
  env?: NodeJS.ProcessEnv,
): void {
  const headBlobRes = runGit(['rev-parse', '--verify', `${headCommit}:${SOURCES_MANIFEST_PATH}`], {
    cwd: repoDir,
    env,
    allowFail: true,
  });
  const headBlob = headBlobRes.status === 0 ? headBlobRes.stdout.trim() : '';

  const indexBlobRes = runGit(['rev-parse', '--verify', `:${SOURCES_MANIFEST_PATH}`], {
    cwd: repoDir,
    env,
    allowFail: true,
  });
  if (indexBlobRes.status === 0 && indexBlobRes.stdout.trim() !== headBlob) {
    throw new VideoFlowError(
      `SOURCES_PATH_CONFLICT: staged ${SOURCES_MANIFEST_PATH} differs from HEAD`,
      EXIT_CODE.CONFLICT,
      'SOURCES_PATH_CONFLICT',
    );
  }

  const wtPath = path.join(repoDir, SOURCES_MANIFEST_PATH);
  if (fs.existsSync(wtPath)) {
    const wtBlob = gitStdout(['hash-object', '--no-filters', '--', SOURCES_MANIFEST_PATH], {
      cwd: repoDir,
      env,
    });
    if (wtBlob !== headBlob) {
      throw new VideoFlowError(
        `SOURCES_PATH_CONFLICT: worktree ${SOURCES_MANIFEST_PATH} differs from HEAD`,
        EXIT_CODE.CONFLICT,
        'SOURCES_PATH_CONFLICT',
      );
    }
  }
}

function pinUntaggedSourceShas(
  repoDir: string,
  sourceShas: Iterable<string>,
  env?: NodeJS.ProcessEnv,
): string[] {
  const distinct = [...new Set(sourceShas)];
  const failed: string[] = [];
  if (distinct.length === 0) return failed;

  for (const sha of distinct) {
    try {
      const refName = `refs/videoflow/sources/${sha}`;
      const existing = runGit(['rev-parse', '--verify', refName], {
        cwd: repoDir,
        env,
        allowFail: true,
      });
      if (existing.status === 0) continue;

      const containingRes = runGit(
        ['for-each-ref', '--contains', sha, '--format=%(refname)', 'refs/tags', 'refs/heads'],
        { cwd: repoDir, env, allowFail: true },
      );
      if (containingRes.status !== 0) {
        failed.push(sha);
        continue;
      }
      if (containingRes.stdout.trim().length > 0) continue;

      const upd = runGit(['update-ref', refName, sha], { cwd: repoDir, env, allowFail: true });
      if (upd.status !== 0) {
        failed.push(sha);
      }
    } catch {
      failed.push(sha);
    }
  }
  return failed;
}

export async function saveCartPlan(
  repoDir: string,
  opts: SaveCartPlanOptions,
): Promise<SaveResult> {
  if (!opts.message.trim()) {
    throw new VideoFlowError('Commit message is required.', EXIT_CODE.VALIDATION, 'VALIDATION');
  }

  return withWriteLock(repoDir, async () => {
    // 0. Replay check
    const existing = readJournal(repoDir, opts.requestId, opts.env);
    if (existing) {
      if (
        existing.state === 'committed' ||
        isAncestorOrEqual(repoDir, existing.candidateSha, existing.ref, opts.env)
      ) {
        return {
          status: 'saved',
          sha: existing.candidateSha,
          parent: existing.oldSha,
          ref: existing.ref,
          ...(existing.createdBranch ? { createdBranch: existing.createdBranch, detachedFrom: existing.oldSha } : {}),
          targets: existing.targets,
          replayed: true,
        };
      }
      const refRes = runGit(['rev-parse', '--verify', existing.ref], {
        cwd: repoDir,
        env: opts.env,
        allowFail: true,
      });
      if (existing.state === 'pending' && existing.createdBranch && refRes.status !== 0) {
        throw new VideoFlowError(
          `REQUEST_ID_USED: ${opts.requestId} is pending and not committed.`,
          EXIT_CODE.CONFLICT,
          'REQUEST_ID_USED',
        );
      }
      const currentRefSha = refRes.status === 0 ? refRes.stdout.trim() : '';
      if (existing.state === 'pending' && currentRefSha === existing.oldSha) {
        throw new VideoFlowError(
          `REQUEST_ID_USED: ${opts.requestId} is pending and not committed.`,
          EXIT_CODE.CONFLICT,
          'REQUEST_ID_USED',
        );
      }
      throw new VideoFlowError(
        `RESULT_UNKNOWN for requestId ${opts.requestId}. Run: git log -n 5 ${existing.ref}`,
        EXIT_CODE.CONFLICT,
        'RESULT_UNKNOWN',
      );
    }

    // 1. Verify repo state and plan
    const isBare = gitStdout(['rev-parse', '--is-bare-repository'], { cwd: repoDir, env: opts.env });
    if (isBare === 'true') {
      throw new VideoFlowError('Repository is bare.', EXIT_CODE.VALIDATION, 'BARE_REPO');
    }
    const rawCurrentRef = headRef(repoDir, opts.env);
    const detached = rawCurrentRef === null;
    const effectiveCurrentRef = rawCurrentRef ?? 'HEAD';
    const currentHead = headSha(repoDir, opts.env);

    // Check target/oid conflict in incoming plan items
    const targetOidCheck = new Map<string, string>();
    for (const item of opts.plan.items) {
      const prev = targetOidCheck.get(item.target);
      if (prev && prev !== item.oid) {
        throw new VideoFlowError(`CONFLICT: different OIDs for target ${item.target}`, EXIT_CODE.CONFLICT, 'CONFLICT');
      }
      targetOidCheck.set(item.target, item.oid);
    }

    // Precheck that every distinct sourceSha exists as a commit in the object store
    const distinctSourceShas = [...new Set(opts.plan.items.map((i) => i.sourceSha))];
    for (const srcSha of distinctSourceShas) {
      const exists = runGit(['cat-file', '-e', `${srcSha}^{commit}`], {
        cwd: repoDir,
        env: opts.env,
        allowFail: true,
      });
      if (exists.status !== 0) {
        throw new VideoFlowError(
          `SOURCE_SHA_MISSING: ${srcSha} is not a commit in this repository`,
          EXIT_CODE.VALIDATION,
          'SOURCE_SHA_MISSING',
        );
      }
    }

    const freshPlan = await buildSavePlan(
      repoDir,
      {
        workspaceId: opts.plan.workspaceId,
        items: opts.plan.items.map((i) => ({
          sourceSha: i.sourceSha,
          sourcePath: i.sourcePath,
          oid: i.oid,
        })),
      },
      {
        env: opts.env,
        preferredNewBranch: opts.plan.newBranch,
        now: opts.now,
      },
    );

    if (
      effectiveCurrentRef !== opts.plan.headRef ||
      currentHead !== opts.plan.headSha ||
      (detached && opts.plan.newBranch !== freshPlan.newBranch) ||
      freshPlan.planHash !== opts.planHash
    ) {
      throw new PlanChangedError('PLAN_CHANGED: repository state changed since confirmation.', freshPlan);
    }

    if (freshPlan.blocking.length > 0) {
      const first = freshPlan.blocking[0]!;
      throw new BlockedError(
        first.code,
        freshPlan.blocking.map((b) => b.target),
      );
    }

    checkReceiptsAndBudget(repoDir, opts);
    checkSourcesPathConflict(repoDir, currentHead, opts.env);

    const targets = [...new Set(freshPlan.items.map((i) => i.target))];

    // 2 & 3. Write phase (persists apply records on success)
    const itemsToApply = freshPlan.items.map((i) => ({
      sourceSha: i.sourceSha,
      sourcePath: i.sourcePath,
      oid: i.oid,
    }));
    const hasNew = freshPlan.items.some((i) => i.action === 'new');
    if (hasNew) {
      try {
        await applyCartLocked(
          repoDir,
          {
            workspaceId: freshPlan.workspaceId,
            baseSha: currentHead,
            items: itemsToApply,
          },
          { env: opts.env, beforePublish: opts.beforePublish },
        );
      } catch (err) {
        if (err instanceof CartRollbackError) {
          throw new SaveFailedError(err.message, {
            phase: 'write',
            rolledBack: err.rolledBack,
            leftBehind: err.leftBehind,
            targets,
            code: err.code,
          });
        }
        throw err;
      }
    }

    // 4. Candidate tree in temp index
    const headTree = gitStdout(['rev-parse', `${currentHead}^{tree}`], { cwd: repoDir, env: opts.env });
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-save-plan-idx-'));
    const tmpIndex = path.join(tmpDir, 'index');
    const idxEnv: NodeJS.ProcessEnv = {
      ...process.env,
      ...opts.env,
      GIT_INDEX_FILE: tmpIndex,
    };

    try {
      runGit(['read-tree', currentHead], { cwd: repoDir, env: idxEnv });
      runGit(['add', '--', ...targets], { cwd: repoDir, env: idxEnv });
      const newTree = gitStdout(['write-tree'], { cwd: repoDir, env: idxEnv });

      if (newTree === headTree) {
        removeAppliedRecords(
          repoDir,
          freshPlan.items.map((i) => appliedRecordKey(i)),
          opts.env,
        );
        return { status: 'no_change' };
      }

      // 5. Verify tree
      const diffRaw = runGit(['diff-tree', '-r', '--no-renames', '--name-status', '-z', headTree, newTree], {
        cwd: repoDir,
        env: opts.env,
      }).stdout;
      const tokens = diffRaw.split('\0').filter(Boolean);
      const targetSet = new Set(targets);
      const changedTargets: string[] = [];
      for (let i = 0; i < tokens.length; i += 2) {
        const status = tokens[i] ?? '';
        const p = tokens[i + 1] ?? '';
        if ((status !== 'A' && status !== 'M') || !targetSet.has(p)) {
          throw new VideoFlowError(
            `TREE_VERIFY_FAILED: unexpected change ${status} ${p}`,
            EXIT_CODE.CONFLICT,
            'TREE_VERIFY_FAILED',
          );
        }
        changedTargets.push(p);
      }

      const planByTarget = new Map<string, { oid: string; size: number }>();
      for (const item of freshPlan.items) {
        planByTarget.set(item.target, { oid: item.oid, size: item.size });
      }
      const treeAttrs = lfsAttr(repoDir, changedTargets, newTree, opts.env);
      for (const rel of changedTargets) {
        const lsLine = gitStdout(['ls-tree', '-z', newTree, '--', rel], { cwd: repoDir, env: opts.env });
        const mode = lsLine.split(/\s+/)[0] ?? '';
        if (mode !== '100644') {
          throw new VideoFlowError(
            `TREE_VERIFY_FAILED: invalid mode ${mode} for ${rel}`,
            EXIT_CODE.CONFLICT,
            'TREE_VERIFY_FAILED',
          );
        }
        if (!treeAttrs.get(rel)) {
          throw new VideoFlowError(
            `TREE_VERIFY_FAILED: ${rel} is not filter=lfs in tree`,
            EXIT_CODE.CONFLICT,
            'TREE_VERIFY_FAILED',
          );
        }
        const absPath = path.join(repoDir, rel);
        const st = fs.lstatSync(absPath);
        if (st.isSymbolicLink() || !st.isFile()) {
          throw new VideoFlowError(
            `TREE_VERIFY_FAILED: ${rel} is not a regular file`,
            EXIT_CODE.CONFLICT,
            'TREE_VERIFY_FAILED',
          );
        }
        const blob = gitStdout(['cat-file', '-p', `${newTree}:${rel}`], { cwd: repoDir, env: opts.env });
        const pointer = parseLfsPointer(blob);
        const expected = planByTarget.get(rel);
        if (!pointer || !expected || pointer.oid !== expected.oid || pointer.size !== expected.size) {
          throw new VideoFlowError(
            `TREE_VERIFY_FAILED: pointer mismatch for ${rel}`,
            EXIT_CODE.CONFLICT,
            'TREE_VERIFY_FAILED',
          );
        }
      }
      const badLfs = await verifyLfsFilesInTree(repoDir, newTree, changedTargets, opts.env);
      if (badLfs.length > 0) {
        throw new BlockedError('LFS_INTEGRITY_FAILED', badLfs);
      }

      // 5b. Build and write .videoflow/sources.json into a second tree (after verification)
      const { manifest, json: manifestJson } = buildSourcesManifest(freshPlan.items, changedTargets);
      const manifestBlob = runGit(['hash-object', '-w', '--no-filters', '--stdin'], {
        cwd: repoDir,
        env: opts.env,
        input: manifestJson,
      }).stdout.trim();
      runGit(['update-index', '--add', '--cacheinfo', `100644,${manifestBlob},${SOURCES_MANIFEST_PATH}`], {
        cwd: repoDir,
        env: idxEnv,
      });
      const finalTree = gitStdout(['write-tree'], { cwd: repoDir, env: idxEnv });

      // 6. Commit
      const candidateSha = gitStdout(['commit-tree', finalTree, '-p', currentHead, '-m', opts.message], {
        cwd: repoDir,
        env: opts.env,
      });

      // 7. Journal pending
      const createdBranch = detached ? freshPlan.newBranch! : undefined;
      const targetRef = createdBranch ? `refs/heads/${createdBranch}` : effectiveCurrentRef;
      const journal: SaveJournal = {
        requestId: opts.requestId,
        ref: targetRef,
        oldSha: currentHead,
        candidateSha,
        planHash: opts.planHash,
        targets,
        state: 'pending',
        ...(createdBranch ? { createdBranch } : {}),
      };
      writeJournal(repoDir, journal, opts.env);

      if (opts.beforeUpdateRef) {
        await opts.beforeUpdateRef();
      }

      // 8. CAS update-ref
      let warning: SaveResult['warning'];
      let hint: string | undefined;
      if (createdBranch) {
        const updRes = runGit(
          ['update-ref', '-m', 'videoflow: save on new branch', targetRef, candidateSha, ZERO_OID],
          { cwd: repoDir, env: opts.env, allowFail: true },
        );
        if (updRes.status !== 0) {
          throw new SaveFailedError(
            `Branch ${createdBranch} already exists: ${updRes.stderr.trim() || 'ref exists'}`,
            { phase: 'commit', rolledBack: [], leftBehind: [], targets, code: 'BRANCH_EXISTS', orphanObjects: true },
          );
        }

        if (opts.beforeAttachHead) {
          await opts.beforeAttachHead();
        }

        // 8b. Re-check HEAD still detached at currentHead
        const stillDetached = headRef(repoDir, opts.env) === null;
        const headNow = getHeadShaNullable(repoDir, opts.env);
        if (!stillDetached || headNow !== currentHead) {
          warning = 'HEAD_ATTACH_FAILED';
          hint = `Run: git switch ${createdBranch}`;
        } else {
          // 8c. Attach HEAD to the newly created branch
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
        const updRes = runGit(['update-ref', targetRef, candidateSha, currentHead], {
          cwd: repoDir,
          env: opts.env,
          allowFail: true,
        });
        if (updRes.status !== 0) {
          throw new SaveFailedError(
            `CAS update-ref failed for ${targetRef}: ${updRes.stderr.trim() || 'ref moved'}`,
            { phase: 'commit', rolledBack: [], leftBehind: [], targets, code: 'CONFLICT', orphanObjects: true },
          );
        }
      }

      if (opts.afterUpdateRef) {
        await opts.afterUpdateRef();
      }

      writeJournal(repoDir, { ...journal, state: 'committed' }, opts.env);

      // 8d. Pin untagged source SHAs
      const failedPins = pinUntaggedSourceShas(
        repoDir,
        manifest.items.map((i) => i.sourceSha),
        opts.env,
      );
      if (failedPins.length > 0) {
        const pinCmd = `Run: ${failedPins.map((s) => `git update-ref refs/videoflow/sources/${s} ${s}`).join(' && ')}`;
        if (!warning) {
          warning = 'SOURCE_PIN_FAILED';
          hint = pinCmd;
        } else {
          hint = hint ? `${hint}; ${pinCmd}` : pinCmd;
        }
      }

      // 8e. Sync .videoflow/sources.json into the working tree so checkout sees a clean tree
      const manifestAbs = path.join(repoDir, SOURCES_MANIFEST_PATH);
      const manifestTmp = `${manifestAbs}.vf-${randomBytes(6).toString('hex')}.tmp`;
      try {
        fs.mkdirSync(path.dirname(manifestAbs), { recursive: true });
        const fd = fs.openSync(manifestTmp, 'wx', 0o644);
        try {
          fs.writeFileSync(fd, manifestJson, 'utf8');
          fs.fsyncSync(fd);
        } finally {
          fs.closeSync(fd);
        }
        fs.renameSync(manifestTmp, manifestAbs);
      } catch {
        fs.rmSync(manifestTmp, { force: true });
        if (!warning) {
          warning = 'WORKTREE_SYNC_FAILED';
          hint = `Run: git checkout HEAD -- ${SOURCES_MANIFEST_PATH}`;
        }
      }

      // 9. Index sync
      const syncPaths = [...changedTargets, SOURCES_MANIFEST_PATH];
      const resetRes = runGit(['reset', '-q', 'HEAD', '--', ...syncPaths], {
        cwd: repoDir,
        env: opts.env,
        allowFail: true,
      });
      if (resetRes.status !== 0 && !warning) {
        warning = 'INDEX_SYNC_FAILED';
        hint = `Run: git reset -q HEAD -- ${syncPaths.join(' ')}`;
      }

      // 10. Clean up consumed apply records
      removeAppliedRecords(
        repoDir,
        freshPlan.items.map((i) => appliedRecordKey(i)),
        opts.env,
      );

      return {
        status: 'saved',
        sha: candidateSha,
        parent: currentHead,
        ref: targetRef,
        ...(createdBranch ? { createdBranch, detachedFrom: currentHead } : {}),
        targets,
        ...(warning ? { warning, hint } : {}),
      };
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }, opts.env);
}
