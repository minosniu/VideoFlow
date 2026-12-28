import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { readAppliedRecords } from './apply-records.js';
import {
  computeWorkspaceId,
  MAX_CART_ITEMS,
  normKey,
  planCart,
  probeCaseInsensitive,
  type CartItemInput,
  type PlannedCartItem,
} from './features/cart/index.js';
import { EXIT_CODE, VideoFlowError } from './errors.js';
import { proposeDraftBranch } from './features/graph/index.js';
import { runGit } from './git/exec.js';
import { hashFile, isSecretPath, lfsAttr, parseLfsPointer } from './git/lfs.js';
import { headRef, headSha } from './git/snapshots.js';
import { assertPosixRelativePath } from './paths.js';

const SHA_RE = /^[0-9a-f]{40}([0-9a-f]{24})?$/;
const OID_RE = /^[0-9a-f]{64}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const MAX_SAVE_BODY_BYTES = 256 * 1024;

export interface SaveDropInput {
  path: string;
  expectedOid: string;
}

export interface PlannedDrop {
  path: string;
  expectedOid: string;
  size: number;
  action: 'drop';
  worktreeExists: boolean;
  replacedBy?: {
    sourceSha: string;
    sourcePath: string;
    oid: string;
  };
}

export interface SavePlanBlocking {
  code: string;
  target: string;
  sourcePath: string;
  sourceSha: string;
}

export interface SavePlanResult {
  workspaceId: string;
  repo: string;
  headRef: string;
  headSha: string;
  detached?: boolean;
  newBranch?: string;
  items: PlannedCartItem[];
  drops?: PlannedDrop[];
  blocking: SavePlanBlocking[];
  planHash: string;
}

export interface SavePlanRequest {
  workspaceId: string;
  items: CartItemInput[];
  drops?: SaveDropInput[];
}

export interface SaveCommitRequest {
  requestId: string;
  message: string;
  planHash: string;
  plan: SavePlanResult;
}

function hasExactKeys(obj: Record<string, unknown>, keys: string[]): boolean {
  const actual = Object.keys(obj);
  return actual.length === keys.length && keys.every((k) => Object.prototype.hasOwnProperty.call(obj, k));
}

function validateItems(rawItems: unknown, allowEmpty = false): CartItemInput[] {
  if (!Array.isArray(rawItems) || rawItems.length > MAX_CART_ITEMS) {
    throw new VideoFlowError(`items must be an array of 0..${MAX_CART_ITEMS} entries.`, EXIT_CODE.VALIDATION, 'INVALID_REQUEST');
  }
  if (!allowEmpty && rawItems.length === 0) {
    throw new VideoFlowError(`items must be an array of 1..${MAX_CART_ITEMS} entries.`, EXIT_CODE.VALIDATION, 'INVALID_REQUEST');
  }
  const items: CartItemInput[] = [];
  for (const raw of rawItems) {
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
  return items;
}

function validateDrops(rawDrops: unknown): SaveDropInput[] {
  if (!Array.isArray(rawDrops) || rawDrops.length > MAX_CART_ITEMS) {
    throw new VideoFlowError(`drops must be an array of 0..${MAX_CART_ITEMS} entries.`, EXIT_CODE.VALIDATION, 'INVALID_REQUEST');
  }
  const drops: SaveDropInput[] = [];
  const seen = new Set<string>();
  for (const raw of rawDrops) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new VideoFlowError('Each drop must be an object.', EXIT_CODE.VALIDATION, 'INVALID_REQUEST');
    }
    const d = raw as Record<string, unknown>;
    if (!hasExactKeys(d, ['path', 'expectedOid'])) {
      throw new VideoFlowError('Each drop must have exact keys: path, expectedOid.', EXIT_CODE.VALIDATION, 'INVALID_REQUEST');
    }
    if (typeof d.path !== 'string') {
      throw new VideoFlowError('Invalid drop.path.', EXIT_CODE.VALIDATION, 'INVALID_REQUEST');
    }
    const dropPath = assertPosixRelativePath(d.path);
    if (dropPath.startsWith('.videoflow/') || dropPath === '.videoflow') {
      throw new VideoFlowError('Cannot drop files under .videoflow/.', EXIT_CODE.VALIDATION, 'INVALID_REQUEST');
    }
    if (typeof d.expectedOid !== 'string' || !OID_RE.test(d.expectedOid)) {
      throw new VideoFlowError('Invalid drop.expectedOid.', EXIT_CODE.VALIDATION, 'INVALID_REQUEST');
    }
    const key = normKey(dropPath, false);
    if (seen.has(key)) {
      throw new VideoFlowError(`Duplicate drop path: ${dropPath}`, EXIT_CODE.VALIDATION, 'INVALID_REQUEST');
    }
    seen.add(key);
    drops.push({ path: dropPath, expectedOid: d.expectedOid });
  }
  return drops;
}

function validatePlannedDrops(rawDrops: unknown): PlannedDrop[] {
  if (!Array.isArray(rawDrops) || rawDrops.length > MAX_CART_ITEMS) {
    throw new VideoFlowError('Invalid plan.drops.', EXIT_CODE.VALIDATION, 'INVALID_REQUEST');
  }
  const drops: PlannedDrop[] = [];
  for (const raw of rawDrops) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new VideoFlowError('Each planned drop must be an object.', EXIT_CODE.VALIDATION, 'INVALID_REQUEST');
    }
    const d = raw as Record<string, unknown>;
    const allowed = new Set(['path', 'expectedOid', 'size', 'action', 'worktreeExists', 'replacedBy']);
    for (const k of Object.keys(d)) {
      if (!allowed.has(k)) {
        throw new VideoFlowError(`Unexpected key in plan.drops: ${k}`, EXIT_CODE.VALIDATION, 'INVALID_REQUEST');
      }
    }
    if (typeof d.path !== 'string') {
      throw new VideoFlowError('Invalid plan.drops.path.', EXIT_CODE.VALIDATION, 'INVALID_REQUEST');
    }
    const dropPath = assertPosixRelativePath(d.path);
    if (typeof d.expectedOid !== 'string' || !OID_RE.test(d.expectedOid)) {
      throw new VideoFlowError('Invalid plan.drops.expectedOid.', EXIT_CODE.VALIDATION, 'INVALID_REQUEST');
    }
    if (typeof d.size !== 'number' || !Number.isInteger(d.size) || d.size < 0) {
      throw new VideoFlowError('Invalid plan.drops.size.', EXIT_CODE.VALIDATION, 'INVALID_REQUEST');
    }
    if (d.action !== 'drop') {
      throw new VideoFlowError('Invalid plan.drops.action.', EXIT_CODE.VALIDATION, 'INVALID_REQUEST');
    }
    if (typeof d.worktreeExists !== 'boolean') {
      throw new VideoFlowError('Invalid plan.drops.worktreeExists.', EXIT_CODE.VALIDATION, 'INVALID_REQUEST');
    }
    const entry: PlannedDrop = {
      path: dropPath,
      expectedOid: d.expectedOid,
      size: d.size,
      action: 'drop',
      worktreeExists: d.worktreeExists,
    };
    if (d.replacedBy !== undefined) {
      if (!d.replacedBy || typeof d.replacedBy !== 'object' || Array.isArray(d.replacedBy)) {
        throw new VideoFlowError('Invalid plan.drops.replacedBy.', EXIT_CODE.VALIDATION, 'INVALID_REQUEST');
      }
      const rb = d.replacedBy as Record<string, unknown>;
      if (!hasExactKeys(rb, ['sourceSha', 'sourcePath', 'oid'])) {
        throw new VideoFlowError('plan.drops.replacedBy must have exact keys: sourceSha, sourcePath, oid.', EXIT_CODE.VALIDATION, 'INVALID_REQUEST');
      }
      if (typeof rb.sourceSha !== 'string' || !SHA_RE.test(rb.sourceSha)) {
        throw new VideoFlowError('Invalid replacedBy.sourceSha.', EXIT_CODE.VALIDATION, 'INVALID_REQUEST');
      }
      if (typeof rb.sourcePath !== 'string') {
        throw new VideoFlowError('Invalid replacedBy.sourcePath.', EXIT_CODE.VALIDATION, 'INVALID_REQUEST');
      }
      const rbPath = assertPosixRelativePath(rb.sourcePath);
      if (typeof rb.oid !== 'string' || !OID_RE.test(rb.oid)) {
        throw new VideoFlowError('Invalid replacedBy.oid.', EXIT_CODE.VALIDATION, 'INVALID_REQUEST');
      }
      entry.replacedBy = { sourceSha: rb.sourceSha, sourcePath: rbPath, oid: rb.oid };
    }
    drops.push(entry);
  }
  return drops;
}

export function validateSavePlanRequest(
  body: unknown,
  opts: { allowDrops?: boolean } = {},
): SavePlanRequest {
  const allowDrops = opts.allowDrops ?? true;
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new VideoFlowError('Request body must be a JSON object.', EXIT_CODE.VALIDATION, 'INVALID_REQUEST');
  }
  const obj = body as Record<string, unknown>;
  const allowedKeys = allowDrops ? new Set(['workspaceId', 'items', 'drops']) : new Set(['workspaceId', 'items']);
  for (const k of Object.keys(obj)) {
    if (!allowedKeys.has(k)) {
      throw new VideoFlowError(`Unexpected key in request body: ${k}`, EXIT_CODE.VALIDATION, 'INVALID_REQUEST');
    }
  }
  if (!Object.prototype.hasOwnProperty.call(obj, 'workspaceId')) {
    throw new VideoFlowError('workspaceId is required.', EXIT_CODE.VALIDATION, 'INVALID_REQUEST');
  }
  if (typeof obj.workspaceId !== 'string' || !/^[0-9a-f]{16}$/.test(obj.workspaceId)) {
    throw new VideoFlowError('Invalid workspaceId.', EXIT_CODE.VALIDATION, 'INVALID_REQUEST');
  }
  if (!allowDrops) {
    if (!Object.prototype.hasOwnProperty.call(obj, 'items')) {
      throw new VideoFlowError('items is required.', EXIT_CODE.VALIDATION, 'INVALID_REQUEST');
    }
    return { workspaceId: obj.workspaceId, items: validateItems(obj.items, false) };
  }
  const items = obj.items === undefined ? [] : validateItems(obj.items, true);
  const drops = obj.drops === undefined ? [] : validateDrops(obj.drops);
  const total = items.length + drops.length;
  if (total < 1 || total > MAX_CART_ITEMS) {
    throw new VideoFlowError(
      `items.length + drops.length must be in 1..${MAX_CART_ITEMS}.`,
      EXIT_CODE.VALIDATION,
      'INVALID_REQUEST',
    );
  }
  return {
    workspaceId: obj.workspaceId,
    items,
    ...(drops.length > 0 ? { drops } : {}),
  };
}

export function validateSaveCommitRequest(body: unknown): SaveCommitRequest {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new VideoFlowError('Request body must be a JSON object.', EXIT_CODE.VALIDATION, 'INVALID_REQUEST');
  }
  const obj = body as Record<string, unknown>;
  if (!hasExactKeys(obj, ['requestId', 'message', 'planHash', 'plan'])) {
    throw new VideoFlowError(
      'Request body must have exact keys: requestId, message, planHash, plan.',
      EXIT_CODE.VALIDATION,
      'INVALID_REQUEST',
    );
  }
  if (typeof obj.requestId !== 'string' || !UUID_RE.test(obj.requestId)) {
    throw new VideoFlowError('Invalid requestId (expected UUID).', EXIT_CODE.VALIDATION, 'INVALID_REQUEST');
  }
  if (typeof obj.message !== 'string' || !obj.message.trim()) {
    throw new VideoFlowError('Commit message is required.', EXIT_CODE.VALIDATION, 'VALIDATION');
  }
  if (typeof obj.planHash !== 'string' || !/^[0-9a-f]{64}$/.test(obj.planHash)) {
    throw new VideoFlowError('Invalid planHash.', EXIT_CODE.VALIDATION, 'INVALID_REQUEST');
  }
  if (!obj.plan || typeof obj.plan !== 'object' || Array.isArray(obj.plan)) {
    throw new VideoFlowError('Invalid plan object.', EXIT_CODE.VALIDATION, 'INVALID_REQUEST');
  }
  const plan = obj.plan as SavePlanResult;
  const planItems = plan.items === undefined ? [] : plan.items;
  const planDrops = plan.drops === undefined ? undefined : validatePlannedDrops(plan.drops);
  if (
    typeof plan.workspaceId !== 'string' ||
    typeof plan.headRef !== 'string' ||
    typeof plan.headSha !== 'string' ||
    !Array.isArray(planItems) ||
    planItems.length + (planDrops?.length ?? 0) < 1 ||
    (plan.newBranch !== undefined && typeof plan.newBranch !== 'string')
  ) {
    throw new VideoFlowError('Invalid plan fields.', EXIT_CODE.VALIDATION, 'INVALID_REQUEST');
  }
  return {
    requestId: obj.requestId,
    message: obj.message,
    planHash: obj.planHash,
    plan: {
      ...plan,
      items: planItems,
      ...(planDrops && planDrops.length > 0 ? { drops: planDrops } : {}),
    },
  };
}

export function checkReplacePairs(
  plan: Pick<SavePlanResult, 'items' | 'drops'>,
  caseInsensitive = false,
): string[] {
  const norm = (p: string) => (caseInsensitive ? p.toLowerCase() : p);
  const errors: string[] = [];
  const replaceItems = (plan.items ?? []).filter((i) => i.action === 'replace');
  const dropsWithReplacedBy = (plan.drops ?? []).filter((d) => d.replacedBy !== undefined);
  const dropsByNormPath = new Map<string, typeof dropsWithReplacedBy>();
  for (const d of plan.drops ?? []) {
    const k = norm(d.path);
    const list = dropsByNormPath.get(k) ?? [];
    list.push(d);
    dropsByNormPath.set(k, list);
  }
  const replacesByNormPath = new Map<string, typeof replaceItems>();
  for (const i of replaceItems) {
    const k = norm(i.target);
    const list = replacesByNormPath.get(k) ?? [];
    list.push(i);
    replacesByNormPath.set(k, list);
  }

  for (const item of replaceItems) {
    const k = norm(item.target);
    const matchingDrops = dropsByNormPath.get(k) ?? [];
    if (matchingDrops.length !== 1) {
      errors.push(`REPLACE_PAIR_INVALID: ${item.target} expected 1 drop, found ${matchingDrops.length}`);
      continue;
    }
    const drop = matchingDrops[0]!;
    if (drop.path !== item.target) {
      errors.push(`REPLACE_PAIR_INVALID: target ${item.target} != drop.path ${drop.path}`);
    }
    const rb = drop.replacedBy;
    if (!rb || rb.sourceSha !== item.sourceSha || rb.sourcePath !== item.sourcePath || rb.oid !== item.oid) {
      errors.push(`REPLACE_PAIR_INVALID: replacedBy mismatch for ${item.target}`);
    }
  }

  for (const drop of dropsWithReplacedBy) {
    const k = norm(drop.path);
    const matchingReplaces = replacesByNormPath.get(k) ?? [];
    if (matchingReplaces.length !== 1) {
      errors.push(`REPLACE_PAIR_INVALID: drop ${drop.path} expected 1 replace item, found ${matchingReplaces.length}`);
    }
  }

  return errors;
}

export function computePlanHash(plan: {
  workspaceId: string;
  headRef: string;
  headSha: string;
  newBranch?: string;
  items: Array<{ sourceSha: string; sourcePath: string; oid: string; target: string; action: string }>;
  drops?: Array<{ path: string; expectedOid: string }>;
}): string {
  const sortedItems = plan.items
    .map((i) => [i.sourceSha, i.sourcePath, i.oid, i.target, i.action] as const)
    .sort((a, b) => a.join('\0').localeCompare(b.join('\0')));
  const payload: Record<string, unknown> = {
    workspaceId: plan.workspaceId,
    headRef: plan.headRef,
    headSha: plan.headSha,
    ...(plan.newBranch !== undefined ? { newBranch: plan.newBranch } : {}),
    items: sortedItems,
  };
  if (plan.drops && plan.drops.length > 0) {
    payload.drops = plan.drops
      .map((d) => [d.path, d.expectedOid] as const)
      .sort((a, b) => a.join('\0').localeCompare(b.join('\0')));
  }
  const canonical = JSON.stringify(payload);
  return createHash('sha256').update(canonical).digest('hex');
}

export async function buildSavePlan(
  repoDir: string,
  req: SavePlanRequest,
  opts: { env?: NodeJS.ProcessEnv; preferredNewBranch?: string; now?: Date; caseInsensitive?: boolean } = {},
): Promise<SavePlanResult> {
  const currentWs = computeWorkspaceId(repoDir, opts.env);
  if (req.workspaceId !== currentWs) {
    throw new VideoFlowError('workspaceId does not match server repo.', EXIT_CODE.CONFLICT, 'WORKSPACE_MISMATCH');
  }
  const rawRef = headRef(repoDir, opts.env);
  const detached = rawRef === null;
  const sha = headSha(repoDir, opts.env);
  const newBranch = detached
    ? proposeDraftBranch(repoDir, sha, {
        now: opts.now,
        preferred: opts.preferredNewBranch,
        env: opts.env,
      })
    : undefined;
  const ref = rawRef ?? 'HEAD';
  const repo = fs.realpathSync(repoDir);
  const appliedRecords = readAppliedRecords(repoDir, opts.env);
  const caseInsensitive = opts.caseInsensitive ?? probeCaseInsensitive(repoDir, opts.env);

  const blocking: SavePlanBlocking[] = [];
  const rawDrops = req.drops ?? [];
  const plannedDrops: PlannedDrop[] = [];
  const validDropMap = new Map<string, { expectedOid: string; size: number }>();

  if (rawDrops.length > 0) {
    const dropPathsList = rawDrops.map((d) => d.path);
    const dropAttrs = lfsAttr(repoDir, dropPathsList, sha, opts.env);

    for (const d of rawDrops) {
      let dropIssue: string | null = null;
      let size = 0;
      let worktreeExists = false;

      if (isSecretPath(d.path)) {
        dropIssue = 'SECRET_PATH';
      }

      if (!dropIssue) {
        const lsRes = runGit(['ls-tree', '-z', sha, '--', d.path], {
          cwd: repoDir,
          env: opts.env,
          allowFail: true,
        });
        const lsLine = lsRes.stdout.split('\0').filter(Boolean)[0] ?? '';
        const mode = lsLine.split(/\s+/)[0] ?? '';
        if (lsRes.status !== 0 || !lsLine || mode !== '100644') {
          dropIssue = 'DROP_NOT_IN_HEAD';
        }
      }

      if (!dropIssue && !dropAttrs.get(d.path)) {
        dropIssue = 'DROP_NOT_LFS';
      }

      if (!dropIssue) {
        const blobRes = runGit(['cat-file', '-p', `${sha}:${d.path}`], {
          cwd: repoDir,
          env: opts.env,
          allowFail: true,
        });
        const pointer = blobRes.status === 0 ? parseLfsPointer(blobRes.stdout) : null;
        if (!pointer) {
          dropIssue = 'POINTER_MISMATCH';
        } else if (pointer.oid !== d.expectedOid) {
          dropIssue = 'DROP_OID_MISMATCH';
        } else {
          size = pointer.size;
        }
      }

      if (!dropIssue) {
        const absPath = path.join(repoDir, d.path);
        let st: fs.Stats | null = null;
        try {
          st = fs.lstatSync(absPath);
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
            throw err;
          }
        }
        if (st !== null) {
          worktreeExists = true;
          if (st.isSymbolicLink() || !st.isFile()) {
            dropIssue = 'DROP_WORKTREE_MODIFIED';
          } else if (st.size < 1024) {
            const text = fs.readFileSync(absPath, 'utf8');
            const ptr = parseLfsPointer(text);
            if (ptr) {
              if (ptr.oid !== d.expectedOid || ptr.size !== size) {
                dropIssue = 'DROP_WORKTREE_MODIFIED';
              }
            } else if (st.size !== size) {
              dropIssue = 'DROP_WORKTREE_MODIFIED';
            } else {
              const h = await hashFile(absPath);
              if (h.oid !== d.expectedOid || h.size !== size) {
                dropIssue = 'DROP_WORKTREE_MODIFIED';
              }
            }
          } else if (st.size !== size) {
            dropIssue = 'DROP_WORKTREE_MODIFIED';
          } else {
            const h = await hashFile(absPath);
            if (h.oid !== d.expectedOid || h.size !== size) {
              dropIssue = 'DROP_WORKTREE_MODIFIED';
            }
          }
        }
      }

      plannedDrops.push({
        path: d.path,
        expectedOid: d.expectedOid,
        size,
        action: 'drop',
        worktreeExists,
      });

      if (dropIssue) {
        blocking.push({
          code: dropIssue,
          target: d.path,
          sourcePath: d.path,
          sourceSha: sha,
        });
      } else {
        validDropMap.set(d.path, { expectedOid: d.expectedOid, size });
      }
    }
  }

  const cartPlan = await planCart(repoDir, sha, req.items, {
    env: opts.env,
    appliedRecords,
    mode: 'save',
    caseInsensitive,
    ...(validDropMap.size > 0 ? { dropPaths: validDropMap } : {}),
  });

  // Detect conflicting targets (same target, different OID)
  const targetOids = new Map<string, string>();
  for (const item of cartPlan.items) {
    const prevOid = targetOids.get(item.target);
    if (prevOid && prevOid !== item.oid) {
      item.issue = 'CONFLICT';
    } else {
      targetOids.set(item.target, item.oid);
    }
  }

  // Check SECRET_PATH
  for (const item of cartPlan.items) {
    if (!item.issue && isSecretPath(item.target)) {
      item.issue = 'SECRET_PATH';
    }
  }

  // Check TARGET_IGNORED for untracked targets
  const untrackedTargets = [...new Set(cartPlan.items.filter((i) => i.untracked && !i.issue).map((i) => i.target))];
  if (untrackedTargets.length > 0) {
    const ignRes = runGit(['check-ignore', '-z', '--stdin'], {
      cwd: repoDir,
      env: opts.env,
      input: `${untrackedTargets.join('\0')}\0`,
      allowFail: true,
    });
    const ignoredSet = new Set(ignRes.stdout.split('\0').filter(Boolean));
    for (const item of cartPlan.items) {
      if (!item.issue && item.untracked && ignoredSet.has(item.target)) {
        item.issue = 'TARGET_IGNORED';
      }
    }
  }

  // Check TARGET_STAGED for both item targets and drop paths
  const allTargets = [...new Set([...cartPlan.items.map((i) => i.target), ...rawDrops.map((d) => d.path)])];
  if (allTargets.length > 0) {
    const stagedRes = runGit(['diff', '--cached', '--name-only', '-z', 'HEAD', '--', ...allTargets], {
      cwd: repoDir,
      env: opts.env,
      allowFail: true,
    });
    const stagedSet = new Set(stagedRes.stdout.split('\0').filter(Boolean));
    for (const item of cartPlan.items) {
      if (!item.issue && stagedSet.has(item.target)) {
        item.issue = 'TARGET_STAGED';
      }
    }
    for (const d of plannedDrops) {
      if (stagedSet.has(d.path) && !blocking.some((b) => b.target === d.path && b.sourceSha === sha)) {
        blocking.push({
          code: 'TARGET_STAGED',
          target: d.path,
          sourcePath: d.path,
          sourceSha: sha,
        });
      }
    }
  }

  // Fill replacedBy on plannedDrops when a replace item matches
  if (plannedDrops.length > 0) {
    const replaceByTarget = new Map<string, PlannedCartItem>();
    for (const item of cartPlan.items) {
      if (item.action === 'replace' && !item.issue) {
        replaceByTarget.set(normKey(item.target, caseInsensitive), item);
      }
    }
    for (const d of plannedDrops) {
      const repl = replaceByTarget.get(normKey(d.path, caseInsensitive));
      if (repl) {
        d.replacedBy = {
          sourceSha: repl.sourceSha,
          sourcePath: repl.sourcePath,
          oid: repl.oid,
        };
      }
    }
  }

  for (const item of cartPlan.items) {
    if (item.issue) {
      blocking.push({
        code: item.issue,
        target: item.target,
        sourcePath: item.sourcePath,
        sourceSha: item.sourceSha,
      });
    }
  }

  const planHash = computePlanHash({
    workspaceId: req.workspaceId,
    headRef: ref,
    headSha: sha,
    ...(newBranch !== undefined ? { newBranch } : {}),
    items: cartPlan.items,
    ...(plannedDrops.length > 0 ? { drops: plannedDrops } : {}),
  });

  return {
    workspaceId: req.workspaceId,
    repo,
    headRef: ref,
    headSha: sha,
    detached,
    ...(newBranch !== undefined ? { newBranch } : {}),
    items: cartPlan.items,
    ...(plannedDrops.length > 0 ? { drops: plannedDrops } : {}),
    blocking,
    planHash,
  };
}
