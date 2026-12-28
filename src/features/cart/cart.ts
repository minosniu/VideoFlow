import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  appliedRecordKey,
  readAppliedRecords,
  removeAppliedRecords,
  upsertAppliedRecords,
  type AppliedRecordsMap,
} from '../../apply-records.js';
import { ConflictError, EXIT_CODE, InvalidPathError, VideoFlowError } from '../../errors.js';
import { gitStdout, runGit } from '../../git/exec.js';
import { checkObject, hashFile, lfsAttr, lfsObjectPath, parseLfsPointer } from '../../git/lfs.js';
import { withWriteLock } from '../../git/lock.js';
import { assertPosixRelativePath } from '../../paths.js';

const SHA_RE = /^[0-9a-f]{40}([0-9a-f]{24})?$/;
const OID_RE = /^[0-9a-f]{64}$/;
export const MAX_CART_ITEMS = 500;
export const MAX_CART_BODY_BYTES = 64 * 1024;

export interface CartItemInput {
  sourceSha: string;
  sourcePath: string;
  oid: string;
}

export interface CartRequest {
  workspaceId: string;
  baseSha: string;
  items: CartItemInput[];
}

export interface PlannedCartItem {
  sourceSha: string;
  sourcePath: string;
  oid: string;
  size: number;
  target: string;
  action: 'new' | 'reuse' | 'replace';
  renamed: boolean;
  applied?: boolean;
  appliedStale?: boolean;
  untracked?: boolean;
  mode?: '100644';
  issue?: string;
}

export interface CartSummary {
  applied: boolean;
  newFiles: number;
  renamed: number;
  reused: number;
  replaced?: number;
  newBytes: number;
}

export interface CartPlanResult {
  workspaceId: string;
  baseSha: string;
  items: PlannedCartItem[];
  summary: CartSummary;
}

export interface CartApplyResult extends CartPlanResult {
  rolledBack?: string[];
  leftBehind?: string[];
}

export class CartRollbackError extends VideoFlowError {
  readonly rolledBack: string[];
  readonly leftBehind: string[];

  constructor(message: string, rolledBack: string[], leftBehind: string[], code = 'APPLY_FAILED') {
    super(message, EXIT_CODE.CONFLICT, code);
    this.rolledBack = rolledBack;
    this.leftBehind = leftBehind;
  }
}

export function computeWorkspaceId(repoDir: string, env?: NodeJS.ProcessEnv): string {
  const gitDir = gitStdout(['rev-parse', '--absolute-git-dir'], { cwd: repoDir, env });
  const real = fs.realpathSync(gitDir);
  return createHash('sha256').update(real).digest('hex').slice(0, 16);
}

function hasExactKeys(obj: Record<string, unknown>, keys: string[]): boolean {
  const actual = Object.keys(obj);
  return actual.length === keys.length && keys.every((k) => Object.prototype.hasOwnProperty.call(obj, k));
}

export function validateCartRequest(body: unknown): CartRequest {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new VideoFlowError('Request body must be a JSON object.', EXIT_CODE.VALIDATION, 'INVALID_REQUEST');
  }
  const obj = body as Record<string, unknown>;
  if (!hasExactKeys(obj, ['workspaceId', 'baseSha', 'items'])) {
    throw new VideoFlowError('Request body must have exact keys: workspaceId, baseSha, items.', EXIT_CODE.VALIDATION, 'INVALID_REQUEST');
  }
  if (typeof obj.workspaceId !== 'string' || !/^[0-9a-f]{16}$/.test(obj.workspaceId)) {
    throw new VideoFlowError('Invalid workspaceId.', EXIT_CODE.VALIDATION, 'INVALID_REQUEST');
  }
  if (typeof obj.baseSha !== 'string' || !SHA_RE.test(obj.baseSha)) {
    throw new VideoFlowError('Invalid baseSha.', EXIT_CODE.VALIDATION, 'INVALID_REQUEST');
  }
  if (!Array.isArray(obj.items) || obj.items.length === 0 || obj.items.length > MAX_CART_ITEMS) {
    throw new VideoFlowError(`items must be an array of 1..${MAX_CART_ITEMS} entries.`, EXIT_CODE.VALIDATION, 'INVALID_REQUEST');
  }
  const items: CartItemInput[] = [];
  for (const raw of obj.items) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new VideoFlowError('Each item must be an object.', EXIT_CODE.VALIDATION, 'INVALID_REQUEST');
    }
    const item = raw as Record<string, unknown>;
    if (!hasExactKeys(item, ['sourceSha', 'sourcePath', 'oid'])) {
      throw new VideoFlowError('Each item must have exact keys: sourceSha, sourcePath, oid.', EXIT_CODE.VALIDATION, 'INVALID_REQUEST');
    }
    if (typeof item.sourceSha !== 'string' || !SHA_RE.test(item.sourceSha)) {
      throw new VideoFlowError('Invalid item.sourceSha.', EXIT_CODE.VALIDATION, 'INVALID_REQUEST');
    }
    if (typeof item.sourcePath !== 'string') {
      throw new VideoFlowError('Invalid item.sourcePath.', EXIT_CODE.VALIDATION, 'INVALID_REQUEST');
    }
    const sourcePath = assertPosixRelativePath(item.sourcePath);
    if (typeof item.oid !== 'string' || !OID_RE.test(item.oid)) {
      throw new VideoFlowError('Invalid item.oid.', EXIT_CODE.VALIDATION, 'INVALID_REQUEST');
    }
    items.push({ sourceSha: item.sourceSha, sourcePath, oid: item.oid });
  }
  return { workspaceId: obj.workspaceId, baseSha: obj.baseSha, items };
}

function candidateName(relPath: string, n: number): string {
  if (n <= 1) return relPath;
  const dir = path.posix.dirname(relPath);
  const base = path.posix.basename(relPath);
  const ext = path.posix.extname(base);
  const stem = ext ? base.slice(0, -ext.length) : base;
  const nextBase = `${stem}_${n}${ext}`;
  return dir === '.' ? nextBase : `${dir}/${nextBase}`;
}

function assertSafeTargetPath(repoDir: string, relPath: string): void {
  const normalized = assertPosixRelativePath(relPath);
  const parts = normalized.split('/');
  if (parts.some((p) => p.toLowerCase() === '.git')) {
    throw new InvalidPathError(`Path must not contain .git segment: ${relPath}`);
  }
  let current = repoDir;
  for (let i = 0; i < parts.length - 1; i++) {
    current = path.join(current, parts[i]!);
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(current);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        break;
      }
      throw err;
    }
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new InvalidPathError(`Ancestor is a symlink or not a directory: ${parts.slice(0, i + 1).join('/')}`);
    }
  }
}

const caseInsensitiveCache = new Map<string, boolean>();

export function probeCaseInsensitive(repoDir: string, env?: NodeJS.ProcessEnv): boolean {
  const gitDir = gitStdout(['rev-parse', '--absolute-git-dir'], { cwd: repoDir, env });
  const realGitDir = fs.realpathSync(gitDir);
  const cached = caseInsensitiveCache.get(realGitDir);
  if (cached !== undefined) return cached;

  const tag = `vf-probe-${randomBytes(6).toString('hex')}`;
  const lower = path.join(realGitDir, tag);
  const upper = path.join(realGitDir, tag.toUpperCase());
  let result = false;
  try {
    fs.writeFileSync(lower, '', { flag: 'wx' });
    try {
      fs.lstatSync(upper);
      result = true;
    } catch {
      result = false;
    }
  } catch {
    result = false;
  } finally {
    try {
      fs.unlinkSync(lower);
    } catch {
      // ignore
    }
  }
  caseInsensitiveCache.set(realGitDir, result);
  return result;
}

export function normKey(relPath: string, caseInsensitive: boolean): string {
  const nfc = relPath.normalize('NFC');
  return caseInsensitive ? nfc.toLowerCase() : nfc;
}

function getBaseTreePaths(repoDir: string, baseSha: string, env?: NodeJS.ProcessEnv): Set<string> {
  const out = runGit(['ls-tree', '-r', '--name-only', '-z', baseSha], { cwd: repoDir, env }).stdout;
  return new Set(out.split('\0').filter(Boolean));
}

function getIndexPaths(repoDir: string, env?: NodeJS.ProcessEnv): Set<string> {
  const out = runGit(['ls-files', '-z'], { cwd: repoDir, env }).stdout;
  return new Set(out.split('\0').filter(Boolean));
}

function checkFileDirConflict(
  candidate: string,
  repoDir: string,
  assignedFiles: Set<string>,
  assignedDirs: Set<string>,
  caseInsensitive: boolean,
): boolean {
  const key = normKey(candidate, caseInsensitive);
  if (assignedDirs.has(key)) {
    return true;
  }
  const parts = candidate.split('/');
  for (let i = 1; i < parts.length; i++) {
    const parent = parts.slice(0, i).join('/');
    if (assignedFiles.has(normKey(parent, caseInsensitive))) {
      return true;
    }
    try {
      const st = fs.lstatSync(path.join(repoDir, parent));
      if (!st.isDirectory()) {
        return true;
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw err;
      }
    }
  }
  try {
    const st = fs.lstatSync(path.join(repoDir, candidate));
    if (st.isDirectory()) {
      return true;
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw err;
    }
  }
  return false;
}

export interface PlanCartOptions {
  env?: NodeJS.ProcessEnv;
  caseInsensitive?: boolean;
  appliedRecords?: AppliedRecordsMap;
  mode?: 'apply' | 'save';
  dropPaths?: ReadonlyMap<string, { expectedOid: string; size: number }>;
}

export async function planCart(
  repoDir: string,
  baseSha: string,
  items: CartItemInput[],
  opts: PlanCartOptions = {},
): Promise<CartPlanResult> {
  const workspaceId = computeWorkspaceId(repoDir, opts.env);
  const caseInsensitive = opts.caseInsensitive ?? probeCaseInsensitive(repoDir, opts.env);
  const basePaths = getBaseTreePaths(repoDir, baseSha, opts.env);
  const indexPaths = getIndexPaths(repoDir, opts.env);

  const dropByNorm = new Map<string, { path: string; expectedOid: string; size: number }>();
  if (opts.dropPaths) {
    for (const [dropPath, info] of opts.dropPaths.entries()) {
      dropByNorm.set(normKey(dropPath, caseInsensitive), {
        path: dropPath,
        expectedOid: info.expectedOid,
        size: info.size,
      });
    }
  }

  const assignedByKey = new Map<string, { target: string; oid: string; size: number; action: 'new' | 'reuse' | 'replace' }>();
  const assignedFiles = new Set<string>();
  const assignedDirs = new Set<string>();
  const planned: PlannedCartItem[] = [];
  const appliedRecords = opts.appliedRecords ?? readAppliedRecords(repoDir, opts.env);
  const mode = opts.mode ?? 'apply';

  for (const item of items) {
    assertSafeTargetPath(repoDir, item.sourcePath);

    // 1. Validate source commit and pointer
    const commitOk = runGit(['cat-file', '-e', `${item.sourceSha}^{commit}`], {
      cwd: repoDir,
      env: opts.env,
      allowFail: true,
    });
    if (commitOk.status !== 0) {
      throw new VideoFlowError(`Source commit not found: ${item.sourceSha}`, EXIT_CODE.VALIDATION, 'SOURCE_MISSING');
    }
    const srcAttrs = lfsAttr(repoDir, [item.sourcePath], item.sourceSha, opts.env);
    if (!srcAttrs.get(item.sourcePath)) {
      throw new VideoFlowError(`Source path is not tracked by LFS: ${item.sourcePath}`, EXIT_CODE.VALIDATION, 'NOT_LFS');
    }
    const blobRes = runGit(['cat-file', '-p', `${item.sourceSha}:${item.sourcePath}`], {
      cwd: repoDir,
      env: opts.env,
      allowFail: true,
    });
    if (blobRes.status !== 0) {
      throw new VideoFlowError(`Source blob not found: ${item.sourcePath}`, EXIT_CODE.VALIDATION, 'SOURCE_MISSING');
    }
    const pointer = parseLfsPointer(blobRes.stdout);
    if (!pointer || pointer.oid !== item.oid) {
      throw new VideoFlowError(`Source pointer mismatch for ${item.sourcePath}`, EXIT_CODE.VALIDATION, 'POINTER_MISMATCH');
    }

    // 2. Check for replace match before applied-record lookup (G12)
    let chosen: PlannedCartItem | null = null;
    const srcDrop = dropByNorm.get(normKey(item.sourcePath, caseInsensitive));
    if (srcDrop) {
      if (item.oid === srcDrop.expectedOid) {
        chosen = {
          sourceSha: item.sourceSha,
          sourcePath: item.sourcePath,
          oid: item.oid,
          size: pointer.size,
          target: srcDrop.path,
          action: 'replace',
          renamed: false,
          issue: 'DROP_ADD_SAME_OID',
        };
      } else {
        chosen = {
          sourceSha: item.sourceSha,
          sourcePath: item.sourcePath,
          oid: item.oid,
          size: pointer.size,
          target: srcDrop.path,
          action: 'replace',
          renamed: false,
        };
      }
    }

    // 2a. Check pinned apply record when not a replace match
    const recKey = appliedRecordKey(item);
    const appliedRec = chosen ? undefined : appliedRecords[recKey];
    if (appliedRec) {
      const target = assertPosixRelativePath(appliedRec.target);
      assertSafeTargetPath(repoDir, target);
      const absTarget = path.join(repoDir, target);
      let stat: fs.Stats | null = null;
      try {
        stat = fs.lstatSync(absTarget);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
          throw err;
        }
      }
      if (stat === null) {
        chosen = {
          sourceSha: item.sourceSha,
          sourcePath: item.sourcePath,
          oid: item.oid,
          size: pointer.size,
          target,
          action: mode === 'save' ? 'reuse' : 'new',
          renamed: target !== item.sourcePath,
          applied: true,
          untracked: !indexPaths.has(target),
          mode: '100644',
          ...(mode === 'save' ? { issue: 'APPLIED_FILE_CHANGED' } : {}),
        };
      } else if (stat.isSymbolicLink() || !stat.isFile()) {
        chosen = {
          sourceSha: item.sourceSha,
          sourcePath: item.sourcePath,
          oid: item.oid,
          size: pointer.size,
          target,
          action: 'reuse',
          renamed: target !== item.sourcePath,
          applied: true,
          untracked: !indexPaths.has(target),
          mode: '100644',
          issue: 'APPLIED_FILE_CHANGED',
        };
      } else {
        const existing = await hashFile(absTarget);
        if (existing.size === pointer.size && existing.oid === item.oid) {
          chosen = {
            sourceSha: item.sourceSha,
            sourcePath: item.sourcePath,
            oid: item.oid,
            size: pointer.size,
            target,
            action: 'reuse',
            renamed: target !== item.sourcePath,
            applied: true,
            untracked: !indexPaths.has(target),
            mode: '100644',
          };
        } else {
          let appliedStale = false;
          const headBlob = runGit(['cat-file', '-p', `${baseSha}:${target}`], {
            cwd: repoDir,
            env: opts.env,
            allowFail: true,
          });
          if (headBlob.status === 0) {
            const headPointer = parseLfsPointer(headBlob.stdout);
            if (headPointer && headPointer.oid === existing.oid && headPointer.size === existing.size) {
              appliedStale = true;
            }
          }
          chosen = {
            sourceSha: item.sourceSha,
            sourcePath: item.sourcePath,
            oid: item.oid,
            size: pointer.size,
            target,
            action: 'reuse',
            renamed: target !== item.sourcePath,
            applied: true,
            ...(appliedStale ? { appliedStale: true } : {}),
            untracked: !indexPaths.has(target),
            mode: '100644',
            issue: 'APPLIED_FILE_CHANGED',
          };
        }
      }
    }

    // 2b. Find candidate name when not pinned by apply record
    for (let n = 1; !chosen && n <= 10_000; n++) {
      const candidate = candidateName(item.sourcePath, n);
      const key = normKey(candidate, caseInsensitive);

      if (checkFileDirConflict(candidate, repoDir, assignedFiles, assignedDirs, caseInsensitive)) {
        throw new ConflictError(`File/directory conflict at ${candidate}`);
      }

      const absCandidate = path.join(repoDir, candidate);
      let stat: fs.Stats | null = null;
      try {
        stat = fs.lstatSync(absCandidate);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
          throw err;
        }
      }

      // Deletion in progress
      const inBase = basePaths.has(candidate);
      const inIndex = indexPaths.has(candidate);
      if ((inBase && stat === null) || (inBase && !inIndex && stat !== null)) {
        continue;
      }

      // Do not pick a pure-drop path as a rename candidate (G11)
      if (dropByNorm.has(key)) {
        continue;
      }

      // Assigned earlier in this batch
      const prev = assignedByKey.get(key);
      if (prev) {
        if (prev.oid === item.oid && prev.size === pointer.size) {
          chosen = {
            sourceSha: item.sourceSha,
            sourcePath: item.sourcePath,
            oid: item.oid,
            size: pointer.size,
            target: prev.target,
            action: prev.action,
            renamed: n > 1,
          };
          break;
        }
        if (prev.oid === item.oid && prev.size !== pointer.size) {
          chosen = {
            sourceSha: item.sourceSha,
            sourcePath: item.sourcePath,
            oid: item.oid,
            size: pointer.size,
            target: prev.target,
            action: 'new',
            renamed: n > 1,
            issue: 'POINTER_MISMATCH',
          };
          break;
        }
        continue;
      }

      if (stat === null) {
        // Path free -> reserve as new
        chosen = {
          sourceSha: item.sourceSha,
          sourcePath: item.sourcePath,
          oid: item.oid,
          size: pointer.size,
          target: candidate,
          action: 'new',
          renamed: n > 1,
        };
        break;
      }

      if (stat.isSymbolicLink()) {
        throw new InvalidPathError(`Target is a symlink: ${candidate}`);
      }

      // Check if worktree file is itself a valid LFS pointer
      if (stat.size < 1024) {
        const text = fs.readFileSync(absCandidate, 'utf8');
        if (parseLfsPointer(text) !== null) {
          continue;
        }
      }

      // Hash existing file to check reuse
      const existing = await hashFile(absCandidate);
      if (existing.size === pointer.size && existing.oid === item.oid) {
        chosen = {
          sourceSha: item.sourceSha,
          sourcePath: item.sourcePath,
          oid: item.oid,
          size: pointer.size,
          target: candidate,
          action: 'reuse',
          renamed: n > 1,
        };
        break;
      }
      // Different content -> try next name
    }

    if (!chosen) {
      throw new ConflictError(`Could not find a free target name for ${item.sourcePath}`);
    }

    chosen.untracked = !indexPaths.has(chosen.target);
    chosen.mode = '100644';

    const key = normKey(chosen.target, caseInsensitive);
    if (!assignedByKey.has(key)) {
      assignedByKey.set(key, {
        target: chosen.target,
        oid: chosen.oid,
        size: chosen.size,
        action: chosen.action,
      });
      assignedFiles.add(key);
      const parts = chosen.target.split('/');
      for (let i = 1; i < parts.length; i++) {
        assignedDirs.add(normKey(parts.slice(0, i).join('/'), caseInsensitive));
      }
    }
    planned.push(chosen);
  }

  // 3. Validate tracking and object integrity for every `new` or `replace` target
  const checkTargets = [
    ...new Set(planned.filter((p) => (p.action === 'new' || p.action === 'replace') && !p.issue).map((p) => p.target)),
  ];
  if (checkTargets.length > 0) {
    const wtAttrs = lfsAttr(repoDir, checkTargets, undefined, opts.env);
    const baseAttrs = lfsAttr(repoDir, checkTargets, baseSha, opts.env);
    for (const p of planned) {
      if ((p.action !== 'new' && p.action !== 'replace') || p.issue) continue;
      if (!wtAttrs.get(p.target) || !baseAttrs.get(p.target)) {
        p.issue = 'TRACKING_MISMATCH';
        continue;
      }
      const status = await checkObject(repoDir, p.oid, p.size, opts.env);
      if (status === 'missing') {
        p.issue = 'OBJECT_MISSING';
      } else if (status === 'corrupt') {
        p.issue = 'OBJECT_CORRUPT';
      }
    }
  }

  const distinctNew = new Map<string, number>();
  let reused = 0;
  let renamed = 0;
  let replaced = 0;
  for (const p of planned) {
    if (p.renamed) renamed++;
    if (p.action === 'reuse') reused++;
    if (p.action === 'replace') replaced++;
    if (p.action === 'new') distinctNew.set(normKey(p.target, caseInsensitive), p.size);
  }
  let newBytes = 0;
  for (const size of distinctNew.values()) newBytes += size;

  return {
    workspaceId,
    baseSha,
    items: planned,
    summary: {
      applied: false,
      newFiles: distinctNew.size,
      renamed,
      reused,
      ...(replaced > 0 ? { replaced } : {}),
      newBytes,
    },
  };
}

export interface ApplyCartOptions extends PlanCartOptions {
  beforePublish?: (target: string, tmpPath: string) => void | Promise<void>;
}

async function copyStreamVerified(srcPath: string, dstPath: string): Promise<{ oid: string; size: number }> {
  const hash = createHash('sha256');
  let size = 0;
  const fd = fs.openSync(dstPath, 'wx', 0o644);
  try {
    const stream = fs.createReadStream(srcPath);
    for await (const chunk of stream) {
      const buf = chunk as Buffer;
      hash.update(buf);
      size += buf.length;
      let offset = 0;
      while (offset < buf.length) {
        offset += fs.writeSync(fd, buf, offset, buf.length - offset);
      }
    }
    fs.fsyncSync(fd);
    return { oid: hash.digest('hex'), size };
  } finally {
    fs.closeSync(fd);
  }
}

export async function applyCartLocked(
  repoDir: string,
  req: CartRequest,
  opts: ApplyCartOptions = {},
): Promise<CartApplyResult> {
  const isBare = gitStdout(['rev-parse', '--is-bare-repository'], { cwd: repoDir, env: opts.env });
  if (isBare === 'true') {
    throw new VideoFlowError('Repository is bare.', EXIT_CODE.VALIDATION, 'BARE_REPO');
  }
  fs.accessSync(repoDir, fs.constants.W_OK);

  const headSha = gitStdout(['rev-parse', 'HEAD'], { cwd: repoDir, env: opts.env });
  if (headSha !== req.baseSha) {
    throw new VideoFlowError(
      `BASE_CHANGED: expected ${req.baseSha}, got ${headSha}`,
      EXIT_CODE.CONFLICT,
      'BASE_CHANGED',
    );
  }
  const repoReal = fs.realpathSync(repoDir);

  const createdDirs: string[] = [];
  const createdFiles: Array<{ abs: string; rel: string; dev: number; ino: number; size: number; oid: string }> = [];
  const tmpFiles: string[] = [];

  const rollback = async (): Promise<{ rolledBack: string[]; leftBehind: string[] }> => {
    for (const tmp of tmpFiles) {
      try {
        fs.unlinkSync(tmp);
      } catch {
        // ignore
      }
    }
    const rolledBack: string[] = [];
    const leftBehind: string[] = [];
    for (const rec of [...createdFiles].reverse()) {
      try {
        const st = fs.lstatSync(rec.abs);
        if (st.dev === rec.dev && st.ino === rec.ino && st.size === rec.size) {
          const h = await hashFile(rec.abs);
          if (h.oid === rec.oid && h.size === rec.size) {
            fs.unlinkSync(rec.abs);
            rolledBack.push(rec.rel);
            continue;
          }
        }
        leftBehind.push(rec.rel);
      } catch {
        leftBehind.push(rec.rel);
      }
    }
    for (const dir of [...createdDirs].reverse()) {
      try {
        fs.rmdirSync(dir);
      } catch {
        // only remove if empty
      }
    }
    return { rolledBack, leftBehind };
  };

  try {
    let plan = await planCart(repoDir, req.baseSha, req.items, opts);
    const blocking = plan.items.find((i) => i.issue);
    if (blocking) {
      throw new ConflictError(`${blocking.issue}: ${blocking.target}`);
    }

    const writtenTargets = new Set<string>();
    for (let i = 0; i < plan.items.length; i++) {
      const item = plan.items[i]!;
      if (item.action !== 'new' || writtenTargets.has(item.target)) {
        continue;
      }
      const finalAbs = path.join(repoDir, item.target);
      const parentAbs = path.dirname(finalAbs);

      // Create missing parent dirs and record each one
      const missingDirs: string[] = [];
      let probe = parentAbs;
      while (!fs.existsSync(probe)) {
        missingDirs.push(probe);
        probe = path.dirname(probe);
      }
      for (const d of missingDirs.reverse()) {
        fs.mkdirSync(d);
        createdDirs.push(d);
      }

      const objPath = lfsObjectPath(repoDir, item.oid, opts.env);
      const tmpName = `.${path.basename(finalAbs)}.vf-${randomBytes(6).toString('hex')}.tmp`;
      const tmpAbs = path.join(parentAbs, tmpName);
      tmpFiles.push(tmpAbs);

      const copied = await copyStreamVerified(objPath, tmpAbs);
      if (copied.oid !== item.oid || copied.size !== item.size) {
        throw new ConflictError(`OBJECT_CORRUPT: ${item.target}`);
      }

      if (opts.beforePublish) {
        await opts.beforePublish(item.target, tmpAbs);
      }

      // Recheck HEAD and parent realpath
      const curHead = gitStdout(['rev-parse', 'HEAD'], { cwd: repoDir, env: opts.env });
      if (curHead !== req.baseSha) {
        throw new VideoFlowError(
          `BASE_CHANGED: expected ${req.baseSha}, got ${curHead}`,
          EXIT_CODE.CONFLICT,
          'BASE_CHANGED',
        );
      }
      const expectedParentDir = path.dirname(path.join(repoReal, item.target));
      const actualParentReal = fs.realpathSync(parentAbs);
      if (actualParentReal !== expectedParentDir) {
        throw new InvalidPathError(`Parent directory realpath changed for ${item.target}`);
      }

      try {
        fs.linkSync(tmpAbs, finalAbs);
        fs.unlinkSync(tmpAbs);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'EEXIST') {
          try {
            fs.unlinkSync(tmpAbs);
          } catch {
            // ignore
          }
          // Re-plan this item and every later item in original order
          plan = await planCart(repoDir, req.baseSha, req.items, opts);
          const nextBlocking = plan.items.find((p) => p.issue);
          if (nextBlocking) {
            throw new ConflictError(`${nextBlocking.issue}: ${nextBlocking.target}`);
          }
          i -= 1;
          continue;
        }
        throw err;
      }

      const st = fs.lstatSync(finalAbs);
      createdFiles.push({
        abs: finalAbs,
        rel: item.target,
        dev: st.dev,
        ino: st.ino,
        size: st.size,
        oid: item.oid,
      });
      writtenTargets.add(item.target);
    }

    // Verify reuse targets were not replaced
    for (const item of plan.items) {
      if (item.action === 'reuse') {
        const h = await hashFile(path.join(repoDir, item.target));
        if (h.oid !== item.oid || h.size !== item.size) {
          throw new ConflictError(`REUSE_CHANGED: ${item.target}`);
        }
      }
    }

    const now = new Date().toISOString();
    upsertAppliedRecords(
      repoDir,
      plan.items.map((item) => ({
        key: appliedRecordKey(item),
        record: {
          target: item.target,
          oid: item.oid,
          size: item.size,
          appliedAt: now,
        },
      })),
      opts.env,
    );

    return {
      ...plan,
      summary: {
        ...plan.summary,
        applied: true,
      },
    };
  } catch (err) {
    const { rolledBack, leftBehind } = await rollback();
    const origCode = err instanceof VideoFlowError ? err.code : 'APPLY_FAILED';
    throw new CartRollbackError(
      err instanceof Error ? err.message : String(err),
      rolledBack,
      leftBehind,
      origCode,
    );
  }
}

export async function applyCart(
  repoDir: string,
  req: CartRequest,
  opts: ApplyCartOptions = {},
): Promise<CartApplyResult> {
  return withWriteLock(repoDir, () => applyCartLocked(repoDir, req, opts), opts.env);
}

export interface ReleasedAppliedItem {
  sourceSha: string;
  sourcePath: string;
  oid: string;
  target: string;
}

export interface SkippedAppliedItem {
  sourceSha: string;
  sourcePath: string;
  oid: string;
  reason: 'NOT_STALE' | 'NO_RECORD';
}

export interface ReleaseAppliedResult {
  released: ReleasedAppliedItem[];
  skipped: SkippedAppliedItem[];
}

export async function releaseStaleAppliedRecords(
  repoDir: string,
  req: { workspaceId: string; items: CartItemInput[] },
  opts: { env?: NodeJS.ProcessEnv } = {},
): Promise<ReleaseAppliedResult> {
  return withWriteLock(repoDir, async () => {
    const currentWs = computeWorkspaceId(repoDir, opts.env);
    if (req.workspaceId !== currentWs) {
      throw new VideoFlowError('workspaceId does not match server repo.', EXIT_CODE.CONFLICT, 'WORKSPACE_MISMATCH');
    }
    const head = gitStdout(['rev-parse', 'HEAD'], { cwd: repoDir, env: opts.env });
    const records = readAppliedRecords(repoDir, opts.env);
    const plan = await planCart(repoDir, head, req.items, {
      mode: 'save',
      appliedRecords: records,
      env: opts.env,
    });

    const released: ReleasedAppliedItem[] = [];
    const skipped: SkippedAppliedItem[] = [];
    const keysToRemove: string[] = [];

    for (const item of plan.items) {
      const key = appliedRecordKey(item);
      if (item.issue === 'APPLIED_FILE_CHANGED' && item.appliedStale) {
        released.push({
          sourceSha: item.sourceSha,
          sourcePath: item.sourcePath,
          oid: item.oid,
          target: item.target,
        });
        keysToRemove.push(key);
      } else if (records[key]) {
        skipped.push({
          sourceSha: item.sourceSha,
          sourcePath: item.sourcePath,
          oid: item.oid,
          reason: 'NOT_STALE',
        });
      } else {
        skipped.push({
          sourceSha: item.sourceSha,
          sourcePath: item.sourcePath,
          oid: item.oid,
          reason: 'NO_RECORD',
        });
      }
    }

    if (released.length === 0) {
      throw new VideoFlowError(
        'No stale applied lock records eligible for release.',
        EXIT_CODE.CONFLICT,
        'APPLIED_RELEASE_REJECTED',
      );
    }

    removeAppliedRecords(repoDir, keysToRemove, opts.env);
    return { released, skipped };
  }, opts.env);
}
