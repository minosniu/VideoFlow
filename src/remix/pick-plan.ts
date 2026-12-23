import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { saveSnapshot } from '../archive/save.js';
import { PICK_RECORD_FORMAT, validatePickRecord } from '../contract/evidence.js';
import type { EvidencePointerRef, PickRecord } from '../contract/evidence.js';
import { BlockedError, ConflictError } from '../errors.js';
import { runGit } from '../git/exec.js';
import { validateJsonAgainstSchema } from '../openmontage.js';
import { checkSnapshotCapabilities } from '../relations/capabilities.js';
import { readNativeAt, readTreeAt, resolveSnapshot } from '../relations/snapshot.js';

export interface PickSelection {
  sourceRef: string;
  sourcePath: string;
  mode: 'import' | 'replace';
  targetPath: string;
  uses?: EvidencePointerRef[];
  adoptCut?: boolean;
  /** Optional explicit JSON Pointer when updating edit_decisions.json */
  cutPointer?: string;
}

export interface PickPlanItem {
  selection: PickSelection;
  sourceSha: string;
  sourceBlobSha: string;
  sourceContentId: string;
  targetExisted: boolean;
  targetBlobShaBefore: string | null;
}

export interface PickPlanResult {
  baseSha: string;
  planDigest: string;
  items: PickPlanItem[];
  keptPaths: string[];
  conflicts: string[];
}

function computePlanDigest(baseSha: string, items: PickPlanItem[]): string {
  const payload = JSON.stringify({
    baseSha,
    items: items.map((i) => ({
      sourceSha: i.sourceSha,
      sourcePath: i.selection.sourcePath,
      sourceBlobSha: i.sourceBlobSha,
      targetPath: i.selection.targetPath,
      targetBlobShaBefore: i.targetBlobShaBefore,
      mode: i.selection.mode,
    })),
  });
  return createHash('sha256').update(payload).digest('hex');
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
  const baseMap = new Map(baseTree.map((e) => [e.path, e]));

  for (const sel of selections) {
    if (sel.mode === 'replace' && !caps.canRemixReplace) {
      conflicts.push(
        `Target ${base.sha.slice(0, 7)} does not support replace: ${caps.reasons.map((r) => r.message).join('; ')}`,
      );
    }
    if (sel.cutPointer && !/^\/cuts\/\d+$/.test(sel.cutPointer)) {
      const edData = baseNative.editDecisions.data as { cuts?: Array<Record<string, unknown>> } | undefined;
      const allCuts = Array.isArray(edData?.cuts) ? edData.cuts : [];
      const sceneMatched = allCuts
        .map((c, idx) => ({ c, idx }))
        .filter(({ c }) => c.scene_id === sel.cutPointer || c.logical_scene_id === sel.cutPointer || c.id === sel.cutPointer)
        .map(({ idx }) => `/cuts/${idx}`);
      const candidates = sceneMatched.length > 0 ? sceneMatched : allCuts.map((_, idx) => `/cuts/${idx}`);
      conflicts.push(
        `AMBIGUOUS_TARGET: cutPointer "${sel.cutPointer}" is not an explicit JSON Pointer (candidates: ${candidates.join(', ') || 'none'})`,
      );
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
    const existing = baseMap.get(sel.targetPath);
    items.push({
      selection: sel,
      sourceSha: src.sha,
      sourceBlobSha: srcEntry.blobSha,
      sourceContentId: contentId,
      targetExisted: existing !== undefined,
      targetBlobShaBefore: existing?.blobSha ?? null,
    });
  }

  const keptPaths = baseTree
    .map((e) => e.path)
    .filter((p) => !p.startsWith('videoflow/') && !seenTargets.has(p))
    .sort();

  return {
    baseSha: base.sha,
    planDigest: computePlanDigest(base.sha, items),
    items,
    keptPaths,
    conflicts,
  };
}

export interface ApplyPickRemixOptions {
  /** If provided, apply rejects if the target base or any target blob changed since preview. */
  expectedPlanDigest?: string;
  env?: NodeJS.ProcessEnv;
}

/**
 * Apply a planned pick remix:
 * - Re-checks conflicts and optional expectedPlanDigest before any write.
 * - Copies source blobs as raw binary Buffers (never utf8-decoded).
 * - Pins each source commit under refs/videoflow/sources/<opId>/<idx>.
 * - Writes videoflow/picks/<opId>.json evidence and commits via saveSnapshot.
 */
export function applyPickRemix(
  repoDir: string,
  baseRef: string,
  selections: PickSelection[],
  envOrOptions?: NodeJS.ProcessEnv | ApplyPickRemixOptions,
): { sha: string; opId: string; pickRecords: PickRecord[]; pinnedRefs: string[]; schemaStatus: 'verified' | 'unverified' | 'not_applicable' } {
  const opts: ApplyPickRemixOptions =
    envOrOptions && ('expectedPlanDigest' in envOrOptions || 'env' in envOrOptions)
      ? (envOrOptions as ApplyPickRemixOptions)
      : { env: envOrOptions as NodeJS.ProcessEnv | undefined };
  const env = opts.env;

  const plan = planPickRemix(repoDir, baseRef, selections, env);
  if (plan.conflicts.length > 0) {
    throw new ConflictError(`CONFLICT REMIX_PLAN: ${plan.conflicts.join(' | ')}`);
  }
  if (opts.expectedPlanDigest && plan.planDigest !== opts.expectedPlanDigest) {
    throw new ConflictError(
      `CONFLICT TARGET_CHANGED: plan digest changed since preview (expected ${opts.expectedPlanDigest}, got ${plan.planDigest})`,
    );
  }

  const opId = `pick-${randomUUID().slice(0, 12)}`;
  const pathsToSave: string[] = [];
  const evidence: Array<{ path: string; content: string }> = [];
  const pickRecords: PickRecord[] = [];
  const pinnedRefs: string[] = [];
  let schemaStatus: 'verified' | 'unverified' | 'not_applicable' = 'not_applicable';

  for (let i = 0; i < plan.items.length; i += 1) {
    const item = plan.items[i]!;
    let rawBuf: Buffer;
    try {
      rawBuf = execFileSync('git', ['cat-file', 'blob', item.sourceBlobSha], {
        cwd: repoDir,
        env: env ? { ...process.env, ...env } : process.env,
        maxBuffer: 64 * 1024 * 1024,
      });
    } catch {
      throw new BlockedError(
        'SOURCE_UNREADABLE',
        [item.selection.sourcePath],
        `Cannot read blob ${item.sourceBlobSha} for ${item.selection.sourcePath}`,
      );
    }

    const targetAbs = path.resolve(repoDir, item.selection.targetPath);
    fs.mkdirSync(path.dirname(targetAbs), { recursive: true });
    fs.writeFileSync(targetAbs, rawBuf);
    pathsToSave.push(item.selection.targetPath);

    // Pin source ref so non-ancestor sources stay reachable
    const pinRef = `refs/videoflow/sources/${opId}/${i}`;
    runGit(['update-ref', pinRef, item.sourceSha], { cwd: repoDir, env });
    pinnedRefs.push(pinRef);

    // Optional cutPointer update in edit_decisions.json (blocks on missing file or out-of-range index)
    if (item.selection.cutPointer) {
      const m = /^\/cuts\/(\d+)$/.exec(item.selection.cutPointer);
      if (!m) {
        throw new BlockedError(
          'AMBIGUOUS_TARGET',
          [item.selection.cutPointer],
          `BLOCKED AMBIGUOUS_TARGET: cutPointer must be an explicit JSON Pointer like /cuts/0, got ${item.selection.cutPointer}`,
        );
      }
      const edPath = path.resolve(repoDir, 'edit_decisions.json');
      if (!fs.existsSync(edPath)) {
        throw new BlockedError(
          'EDIT_DECISIONS_MISSING',
          ['edit_decisions.json'],
          `BLOCKED EDIT_DECISIONS_MISSING: cannot apply cutPointer ${item.selection.cutPointer} because edit_decisions.json is missing`,
        );
      }
      const prevEdContent = fs.readFileSync(edPath, 'utf8');
      const ed = JSON.parse(prevEdContent) as { cuts?: Array<Record<string, unknown>> };
      const idx = Number(m[1]);
      if (!Array.isArray(ed.cuts) || idx < 0 || idx >= ed.cuts.length || !ed.cuts[idx]) {
        throw new BlockedError(
          'CUT_OUT_OF_RANGE',
          [item.selection.cutPointer],
          `BLOCKED CUT_OUT_OF_RANGE: ${item.selection.cutPointer} is out of bounds (cuts length=${Array.isArray(ed.cuts) ? ed.cuts.length : 0})`,
        );
      }
      ed.cuts[idx] = { ...ed.cuts[idx], source: item.selection.targetPath };
      fs.writeFileSync(edPath, `${JSON.stringify(ed, null, 2)}\n`, 'utf8');
      // Read back to confirm integrity; restore previous content on failure
      const readBack = JSON.parse(fs.readFileSync(edPath, 'utf8')) as { cuts?: Array<{ source?: string }> };
      if (readBack.cuts?.[idx]?.source !== item.selection.targetPath) {
        fs.writeFileSync(edPath, prevEdContent, 'utf8');
        throw new BlockedError(
          'EDIT_DECISIONS_WRITE_FAILED',
          [item.selection.cutPointer],
          `BLOCKED EDIT_DECISIONS_WRITE_FAILED: read-back mismatch at ${item.selection.cutPointer}`,
        );
      }
      // Validate against native $OPENMONTAGE_DIR/schemas/ when OPENMONTAGE_DIR is configured
      const omDir = env?.OPENMONTAGE_DIR ?? process.env.OPENMONTAGE_DIR;
      if (omDir) {
        const schemaCheck = validateJsonAgainstSchema(
          omDir,
          env?.PYTHON_BIN ?? process.env.PYTHON_BIN ?? 'python3',
          'schemas/artifacts/edit_decisions.schema.json',
          edPath,
          env ?? process.env,
        );
        if (!schemaCheck.valid) {
          const errMsg = schemaCheck.error ?? 'native schema validation failed';
          if (!errMsg.includes("No module named 'jsonschema'")) {
            fs.writeFileSync(edPath, prevEdContent, 'utf8');
            throw new BlockedError(
              'EDIT_DECISIONS_SCHEMA_INVALID',
              [item.selection.cutPointer],
              `BLOCKED EDIT_DECISIONS_SCHEMA_INVALID: ${errMsg}`,
            );
          }
          schemaStatus = 'unverified';
        } else {
          schemaStatus = 'verified';
        }
      } else {
        schemaStatus = 'unverified';
      }
      if (!pathsToSave.includes('edit_decisions.json')) {
        pathsToSave.push('edit_decisions.json');
      }
    }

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
      schemaStatus,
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

  return { sha: saved.sha, opId, pickRecords, pinnedRefs, schemaStatus };
}
