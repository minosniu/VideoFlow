import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { saveSnapshot } from '../archive/save.js';
import { PICK_RECORD_FORMAT, validatePickRecord } from '../contract/evidence.js';
import type { EvidencePointerRef, PickRecord } from '../contract/evidence.js';
import { BlockedError, ConflictError } from '../errors.js';
import { runGit } from '../git/exec.js';
import { checkSnapshotCapabilities } from '../relations/capabilities.js';
import { readNativeAt, readTreeAt, resolveSnapshot } from '../relations/snapshot.js';

export interface PickSelection {
  sourceRef: string;
  sourcePath: string;
  mode: 'import' | 'replace';
  targetPath: string;
  uses?: EvidencePointerRef[];
  adoptCut?: boolean;
}

export interface PickPlanItem {
  selection: PickSelection;
  sourceSha: string;
  sourceBlobSha: string;
  sourceContentId: string;
  targetExisted: boolean;
}

export interface PickPlanResult {
  baseSha: string;
  items: PickPlanItem[];
  keptPaths: string[];
  conflicts: string[];
}

/**
 * Read-only remix pick planner. Never writes to the worktree or git refs.
 * Detects conflicting targets competing for the same destination path.
 */
export function planPickRemix(
  repoDir: string,
  baseRef: string,
  selections: PickSelection[],
  env?: NodeJS.ProcessEnv,
): PickPlanResult {
  const base = resolveSnapshot(repoDir, baseRef, env);
  const baseTree = readTreeAt(repoDir, base.sha, env);
  const baseNative = readNativeAt(repoDir, base.sha, baseTree, env);
  const caps = checkSnapshotCapabilities(baseTree, baseNative);

  const conflicts: string[] = [];
  const seenTargets = new Set<string>();
  const items: PickPlanItem[] = [];
  const basePaths = new Set(baseTree.map((e) => e.path));

  for (const sel of selections) {
    if (sel.mode === 'replace' && !caps.canRemixReplace) {
      conflicts.push(`Target ${base.sha.slice(0, 7)} does not support replace: ${caps.reasons.map((r) => r.message).join('; ')}`);
    }
    if (seenTargets.has(sel.targetPath)) {
      conflicts.push(`CONFLICT: multiple selections target ${sel.targetPath}`);
    }
    seenTargets.add(sel.targetPath);

    const src = resolveSnapshot(repoDir, sel.sourceRef, env);
    const srcTree = readTreeAt(repoDir, src.sha, env);
    const srcEntry = srcTree.find((e) => e.path === sel.sourcePath);
    if (!srcEntry) {
      conflicts.push(`Source ${sel.sourcePath} not found in snapshot ${src.sha.slice(0, 7)}`);
      continue;
    }
    const contentId = srcEntry.lfs?.oid ?? createHash('sha256').update(srcEntry.blobSha).digest('hex');
    items.push({
      selection: sel,
      sourceSha: src.sha,
      sourceBlobSha: srcEntry.blobSha,
      sourceContentId: contentId,
      targetExisted: basePaths.has(sel.targetPath),
    });
  }

  const keptPaths = baseTree
    .map((e) => e.path)
    .filter((p) => !p.startsWith('videoflow/') && !seenTargets.has(p))
    .sort();

  return {
    baseSha: base.sha,
    items,
    keptPaths,
    conflicts,
  };
}

/**
 * Apply a planned pick remix: re-checks conflicts, copies source blobs into target paths,
 * writes videoflow/picks/<opId>.json evidence, and commits via saveSnapshot.
 */
export function applyPickRemix(
  repoDir: string,
  baseRef: string,
  selections: PickSelection[],
  env?: NodeJS.ProcessEnv,
): { sha: string; opId: string; pickRecords: PickRecord[] } {
  const plan = planPickRemix(repoDir, baseRef, selections, env);
  if (plan.conflicts.length > 0) {
    throw new ConflictError(`CONFLICT REMIX_PLAN: ${plan.conflicts.join(' | ')}`);
  }
  const opId = `pick-${randomUUID().slice(0, 12)}`;
  const pathsToSave: string[] = [];
  const evidence: Array<{ path: string; content: string }> = [];
  const pickRecords: PickRecord[] = [];

  for (let i = 0; i < plan.items.length; i += 1) {
    const item = plan.items[i]!;
    const blobRes = runGit(['cat-file', 'blob', item.sourceBlobSha], { cwd: repoDir, env, allowFail: true });
    if (blobRes.status !== 0) {
      throw new BlockedError(
        'SOURCE_UNREADABLE',
        [item.selection.sourcePath],
        `Cannot read blob ${item.sourceBlobSha} for ${item.selection.sourcePath}`,
      );
    }
    const targetAbs = path.resolve(repoDir, item.selection.targetPath);
    fs.mkdirSync(path.dirname(targetAbs), { recursive: true });
    fs.writeFileSync(targetAbs, blobRes.stdout, 'utf8');
    pathsToSave.push(item.selection.targetPath);

    const pickRec = validatePickRecord({
      format: PICK_RECORD_FORMAT,
      opId: `${opId}-${i}`,
      source: {
        sha: item.sourceSha,
        path: item.selection.sourcePath,
      },
      target: {
        path: item.selection.targetPath,
        contentId: item.sourceContentId,
        uses: item.selection.uses ?? [],
      },
      mode: item.selection.mode,
      adoptCut: item.selection.adoptCut ?? false,
      createdAt: new Date().toISOString(),
    });
    pickRecords.push(pickRec);
    evidence.push({
      path: `videoflow/picks/${pickRec.opId}.json`,
      content: `${JSON.stringify(pickRec, null, 2)}\n`,
    });
  }

  const saved = saveSnapshot({
    repoDir,
    paths: pathsToSave,
    evidence,
    message: `vf remix apply: ${opId} (${plan.items.length} pick(s))`,
    env,
  });

  return { sha: saved.sha, opId, pickRecords };
}
