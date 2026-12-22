import { gitStdout, listTree, resolveCommitSha, showFileAt } from '../core/index.js';
import { readEditDecisionsAt, readScenePlanAt } from '../readers/openmontage/index.js';
import { capabilities, type CapabilityEntry } from './capabilities.js';
import type { EvidenceRecord } from './trace.js';

export interface FileTreeDiffEntry {
  path: string;
  status: 'added' | 'removed' | 'modified' | 'source_changed';
  fromBlob?: string;
  toBlob?: string;
}

export interface OrderDiff {
  reordered: boolean;
  fromOrder: string[];
  toOrder: string[];
  added: string[];
  removed: string[];
  ambiguous: {
    from: Record<string, unknown>[];
    to: Record<string, unknown>[];
  };
}

export interface CutParamChange {
  id: string;
  field: 'source' | 'in_seconds' | 'out_seconds' | 'speed' | 'source_provenance';
  from: unknown;
  to: unknown;
}

export interface InfoNotice {
  code: 'AV_OVERRUN' | 'MUSIC_OVERRUN' | 'ONE_SIDED_CAPABILITY';
  message: string;
  detail?: Record<string, unknown>;
}

export interface EditDiffResult {
  format: 1;
  from: { rev: string; sha: string };
  to: { rev: string; sha: string };
  sharedCapabilities: CapabilityEntry[];
  files: FileTreeDiffEntry[];
  scenes: OrderDiff | { status: 'skipped_one_sided' | 'unavailable'; missingOn: ('from' | 'to')[] };
  cuts:
    | {
        status: 'ok';
        order: OrderDiff;
        changes: CutParamChange[];
      }
    | {
        status: 'skipped_one_sided' | 'unavailable';
        missingOn: ('from' | 'to')[];
      };
  info: InfoNotice[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readTreeBlobs(repoDir: string, sha: string, env?: NodeJS.ProcessEnv): Map<string, string> {
  const map = new Map<string, string>();
  const out = gitStdout(['ls-tree', '-r', sha], { cwd: repoDir, env });
  for (const line of out.split('\n')) {
    if (!line.trim()) continue;
    // format: <mode> <type> <object>\t<path>
    const tab = line.indexOf('\t');
    if (tab === -1) continue;
    const meta = line.slice(0, tab).trim().split(/\s+/);
    const relPath = line.slice(tab + 1);
    if (meta[2]) map.set(relPath, meta[2]);
  }
  return map;
}

function readEvidenceByTarget(
  repoDir: string,
  sha: string,
  env?: NodeJS.ProcessEnv,
): Map<string, EvidenceRecord> {
  const byKey = new Map<string, EvidenceRecord>();
  const files = listTree(repoDir, sha, env).filter(
    (p) => p.startsWith('videoflow/evidence/') && p.endsWith('.json'),
  );
  for (const file of files) {
    try {
      const parsed: unknown = JSON.parse(showFileAt(repoDir, sha, file, env));
      if (isRecord(parsed) && parsed.kind === 'videoflow.evidence') {
        const ev = parsed as unknown as EvidenceRecord;
        const key = ev.use.cutId ?? ev.use.path;
        if (key) byKey.set(key, ev);
      }
    } catch {
      // Ignore corrupt evidence records in diff
    }
  }
  return byKey;
}

function extractStableId(item: Record<string, unknown>, keys: string[]): string | undefined {
  for (const key of keys) {
    const val = item[key];
    if (typeof val === 'string' && val.trim().length > 0) {
      return val;
    }
  }
  return undefined;
}

function compareOrderedItems(
  fromItems: unknown[],
  toItems: unknown[],
  idKeys: string[],
): OrderDiff {
  const fromIds: string[] = [];
  const toIds: string[] = [];
  const fromCounts = new Map<string, number>();
  const toCounts = new Map<string, number>();
  const ambiguousFrom: Record<string, unknown>[] = [];
  const ambiguousTo: Record<string, unknown>[] = [];

  for (const raw of fromItems) {
    if (!isRecord(raw)) continue;
    const id = extractStableId(raw, idKeys);
    if (!id) {
      ambiguousFrom.push(raw);
      continue;
    }
    fromCounts.set(id, (fromCounts.get(id) ?? 0) + 1);
  }
  for (const raw of toItems) {
    if (!isRecord(raw)) continue;
    const id = extractStableId(raw, idKeys);
    if (!id) {
      ambiguousTo.push(raw);
      continue;
    }
    toCounts.set(id, (toCounts.get(id) ?? 0) + 1);
  }

  for (const raw of fromItems) {
    if (!isRecord(raw)) continue;
    const id = extractStableId(raw, idKeys);
    if (!id) continue;
    if ((fromCounts.get(id) ?? 0) > 1) {
      ambiguousFrom.push(raw);
    } else {
      fromIds.push(id);
    }
  }
  for (const raw of toItems) {
    if (!isRecord(raw)) continue;
    const id = extractStableId(raw, idKeys);
    if (!id) continue;
    if ((toCounts.get(id) ?? 0) > 1) {
      ambiguousTo.push(raw);
    } else {
      toIds.push(id);
    }
  }

  const fromSet = new Set(fromIds);
  const toSet = new Set(toIds);
  const added = toIds.filter((id) => !fromSet.has(id));
  const removed = fromIds.filter((id) => !toSet.has(id));
  const commonFrom = fromIds.filter((id) => toSet.has(id));
  const commonTo = toIds.filter((id) => fromSet.has(id));
  const reordered =
    commonFrom.length === commonTo.length &&
    commonFrom.some((id, idx) => commonTo[idx] !== id);

  return {
    reordered,
    fromOrder: fromIds,
    toOrder: toIds,
    added,
    removed,
    ambiguous: { from: ambiguousFrom, to: ambiguousTo },
  };
}

function sourceSig(ev: EvidenceRecord | undefined): string | null {
  if (!ev) return null;
  return `${ev.source.releaseId ?? ''}:${ev.source.sha}:${ev.source.path}`;
}

/**
 * Compare two revisions (`vf diff A B`).
 * 1. Compare file trees first.
 * 2. Using only capabilities both sides share, report scene reorder vs cut reorder,
 *    in/out/speed/source changes, and ambiguous items side-by-side without auto-pairing.
 * 3. If only one side has edit_decisions or scene_plan, do not treat the other side as empty.
 * 4. AV/music overrun is reported in `info[]` (informational, never an error).
 */
export function diffRevisions(
  repoDir: string,
  fromRev: string,
  toRev: string,
  env?: NodeJS.ProcessEnv,
): EditDiffResult {
  const fromSha = resolveCommitSha(repoDir, fromRev, env);
  const toSha = resolveCommitSha(repoDir, toRev, env);

  const fromCaps = capabilities(repoDir, fromSha, env);
  const toCaps = capabilities(repoDir, toSha, env);
  const toCapMap = new Map(toCaps.map((c) => [c.op, c]));

  const sharedCapabilities: CapabilityEntry[] = fromCaps.map((fc) => {
    const tc = toCapMap.get(fc.op)!;
    const enabled = fc.enabled && tc.enabled;
    return {
      op: fc.op,
      enabled,
      status: enabled ? 'ok' : !fc.enabled ? fc.status : tc.status,
      missing: [...new Set([...fc.missing, ...tc.missing])],
      reason: enabled ? undefined : fc.reason ?? tc.reason,
    };
  });

  const fromBlobs = readTreeBlobs(repoDir, fromSha, env);
  const toBlobs = readTreeBlobs(repoDir, toSha, env);
  const fromEv = readEvidenceByTarget(repoDir, fromSha, env);
  const toEv = readEvidenceByTarget(repoDir, toSha, env);

  const allPaths = [...new Set([...fromBlobs.keys(), ...toBlobs.keys()])].sort();
  const files: FileTreeDiffEntry[] = [];
  for (const relPath of allPaths) {
    const fb = fromBlobs.get(relPath);
    const tb = toBlobs.get(relPath);
    if (fb === undefined && tb !== undefined) {
      files.push({ path: relPath, status: 'added', toBlob: tb });
    } else if (fb !== undefined && tb === undefined) {
      files.push({ path: relPath, status: 'removed', fromBlob: fb });
    } else if (fb !== tb) {
      files.push({ path: relPath, status: 'modified', fromBlob: fb, toBlob: tb });
    } else {
      // Identical bytes: check if provenance evidence source changed.
      const fSig = sourceSig(fromEv.get(relPath));
      const tSig = sourceSig(toEv.get(relPath));
      if (fSig !== tSig && (fSig !== null || tSig !== null)) {
        files.push({ path: relPath, status: 'source_changed', fromBlob: fb, toBlob: tb });
      }
    }
  }

  const info: InfoNotice[] = [];

  // Scene plan comparison (separate from cuts)
  const fromScene = readScenePlanAt(repoDir, fromSha, env);
  const toScene = readScenePlanAt(repoDir, toSha, env);
  let scenes: EditDiffResult['scenes'];
  if (fromScene.status === 'ok' && toScene.status === 'ok') {
    scenes = compareOrderedItems(
      Array.isArray(fromScene.data?.scenes) ? fromScene.data.scenes : [],
      Array.isArray(toScene.data?.scenes) ? toScene.data.scenes : [],
      ['id', 'scene_id', 'sceneId'],
    );
  } else {
    const missingOn: ('from' | 'to')[] = [];
    if (fromScene.status !== 'ok') missingOn.push('from');
    if (toScene.status !== 'ok') missingOn.push('to');
    scenes = {
      status: missingOn.length === 1 ? 'skipped_one_sided' : 'unavailable',
      missingOn,
    };
    if (missingOn.length === 1) {
      info.push({
        code: 'ONE_SIDED_CAPABILITY',
        message: `scene_plan.json is missing on ${missingOn[0]} side; not treating it as an empty plan.`,
      });
    }
  }

  // Edit decisions comparison (separate from scenes)
  const fromEdit = readEditDecisionsAt(repoDir, fromSha, env);
  const toEdit = readEditDecisionsAt(repoDir, toSha, env);
  let cuts: EditDiffResult['cuts'];
  if (fromEdit.status === 'ok' && toEdit.status === 'ok') {
    const fromCutsArr = Array.isArray(fromEdit.data?.cuts) ? fromEdit.data.cuts : [];
    const toCutsArr = Array.isArray(toEdit.data?.cuts) ? toEdit.data.cuts : [];
    const order = compareOrderedItems(fromCutsArr, toCutsArr, ['id', 'cut_id', 'cutId']);

    const fromById = new Map<string, Record<string, unknown>>();
    const toById = new Map<string, Record<string, unknown>>();
    const uniqueFromIds = new Set(order.fromOrder);
    const uniqueToIds = new Set(order.toOrder);

    for (const raw of fromCutsArr) {
      if (!isRecord(raw)) continue;
      const id = extractStableId(raw, ['id', 'cut_id', 'cutId']);
      if (id && uniqueFromIds.has(id)) fromById.set(id, raw);
    }
    for (const raw of toCutsArr) {
      if (!isRecord(raw)) continue;
      const id = extractStableId(raw, ['id', 'cut_id', 'cutId']);
      if (id && uniqueToIds.has(id)) toById.set(id, raw);
    }

    const changes: CutParamChange[] = [];
    for (const id of order.fromOrder) {
      const fc = fromById.get(id);
      const tc = toById.get(id);
      if (!fc || !tc) continue;
      for (const field of ['source', 'in_seconds', 'out_seconds', 'speed'] as const) {
        if (fc[field] !== tc[field]) {
          changes.push({ id, field, from: fc[field], to: tc[field] });
        }
      }
      const fSig = sourceSig(fromEv.get(id));
      const tSig = sourceSig(toEv.get(id));
      if (fSig !== tSig && (fSig !== null || tSig !== null)) {
        changes.push({ id, field: 'source_provenance', from: fSig, to: tSig });
      }
    }

    // Check AV / music overrun on the target revision (informational only).
    let maxVisualOut = 0;
    for (const raw of toCutsArr) {
      if (!isRecord(raw)) continue;
      const role = typeof raw.role === 'string' ? raw.role : 'visual';
      const out = typeof raw.out_seconds === 'number' ? raw.out_seconds : 0;
      if (role === 'visual' && out > maxVisualOut) maxVisualOut = out;
    }
    if (maxVisualOut > 0) {
      for (const raw of toCutsArr) {
        if (!isRecord(raw)) continue;
        const role = typeof raw.role === 'string' ? raw.role : 'visual';
        const out = typeof raw.out_seconds === 'number' ? raw.out_seconds : 0;
        const id = extractStableId(raw, ['id', 'cut_id', 'cutId']) ?? 'unknown';
        if (role === 'narration' && out > maxVisualOut) {
          info.push({
            code: 'AV_OVERRUN',
            message: `Narration "${id}" ends at ${out}s, beyond visual end ${maxVisualOut}s.`,
            detail: { id, out_seconds: out, visual_end_seconds: maxVisualOut },
          });
        } else if (role === 'music' && out > maxVisualOut) {
          info.push({
            code: 'MUSIC_OVERRUN',
            message: `Music "${id}" ends at ${out}s, beyond visual end ${maxVisualOut}s.`,
            detail: { id, out_seconds: out, visual_end_seconds: maxVisualOut },
          });
        }
      }
    }

    cuts = { status: 'ok', order, changes };
  } else {
    const missingOn: ('from' | 'to')[] = [];
    if (fromEdit.status !== 'ok') missingOn.push('from');
    if (toEdit.status !== 'ok') missingOn.push('to');
    cuts = {
      status: missingOn.length === 1 ? 'skipped_one_sided' : 'unavailable',
      missingOn,
    };
    if (missingOn.length === 1) {
      info.push({
        code: 'ONE_SIDED_CAPABILITY',
        message: `edit_decisions.json is missing on ${missingOn[0]} side; not treating it as an empty timeline.`,
      });
    }
  }

  return {
    format: 1,
    from: { rev: fromRev, sha: fromSha },
    to: { rev: toRev, sha: toSha },
    sharedCapabilities,
    files,
    scenes,
    cuts,
    info,
  };
}
