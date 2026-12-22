import { isLfsPath } from '../git/lfs.js';
import { listTags, showFileAt } from '../git/repo.js';
import { isShallowRepo, readCommitParents } from '../git/snapshots.js';
import { verifyRelease } from '../release/release.js';
import type { ReleaseBody, ReleaseRemixRef } from '../contract/types.js';

const RELEASE_TAG_RE = /^V([1-9][0-9]*)$/;

export interface ReleaseGraphNode {
  releaseId: string;
  number: number;
  snapshotSha: string;
  attemptId: string;
  remix?: ReleaseRemixRef;
}

export interface ReleaseGraphEdge {
  from: string;
  to: string;
}

export interface ReleaseGraphDiagnostic {
  releaseId?: string;
  code: string;
  message: string;
}

export interface ReleaseGraph {
  format: 1;
  projectId: string;
  nodes: ReleaseGraphNode[];
  solidEdges: ReleaseGraphEdge[];
  dashedEdges: ReleaseGraphEdge[];
  diagnostics: ReleaseGraphDiagnostic[];
}

function releaseNumber(id: string): number {
  return Number(id.slice(1));
}

function compareReleaseIds(a: string, b: string): number {
  return releaseNumber(a) - releaseNumber(b);
}

function compareEdges(a: ReleaseGraphEdge, b: ReleaseGraphEdge): number {
  const fromDiff = compareReleaseIds(a.from, b.from);
  if (fromDiff !== 0) return fromDiff;
  return compareReleaseIds(a.to, b.to);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function isValidRemixRecordPath(recordPath: string, planId: string): boolean {
  return recordPath === `videoflow/remixes/${planId}.json`;
}

function isValidRemixResultPath(resultPath: string, planId: string, resultId: string): boolean {
  return resultPath === `videoflow/remixes/${planId}/results/${resultId}.json`;
}

interface RawSelection {
  kind?: string;
  target?: string;
  sourceSha?: string;
  sourcePath?: string;
  sourceReleaseId?: string;
  narrationSegments?: Array<{ path?: string; id?: string }>;
}

interface RawRemixRecord {
  planId?: string;
  planDigest?: string;
  attemptId?: string;
  selections?: unknown;
}

interface RawResultEntry {
  target?: string;
  kind?: string;
  sourceSha?: string;
  sourcePath?: string;
  sourceReleaseId?: string;
}

interface RawResultRecord {
  planId?: string;
  resultId?: string;
  attemptId?: string;
  entries?: unknown;
}

type SelectionSlot =
  | { conflict: false; selection: RawSelection }
  | { conflict: true; releaseIds: string[] };

function collectAncestors(sha: string, parentsMap: Map<string, string[]>): Set<string> {
  const visited = new Set<string>();
  const stack: string[] = [...(parentsMap.get(sha) ?? [])];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    if (visited.has(cur)) continue;
    visited.add(cur);
    const parents = parentsMap.get(cur);
    if (parents) {
      for (const p of parents) {
        if (!visited.has(p)) stack.push(p);
      }
    }
  }
  return visited;
}

function buildSolidEdges(
  nodes: ReleaseGraphNode[],
  shaToReleases: Map<string, string[]>,
  parentsMap: Map<string, string[]>,
): ReleaseGraphEdge[] {
  const ancestorCache = new Map<string, Set<string>>();
  const getAncestors = (sha: string): Set<string> => {
    let cached = ancestorCache.get(sha);
    if (!cached) {
      cached = collectAncestors(sha, parentsMap);
      ancestorCache.set(sha, cached);
    }
    return cached;
  };

  const isStrictAncestor = (aSha: string, bSha: string): boolean => {
    if (aSha === bSha) return false;
    return getAncestors(bSha).has(aSha);
  };

  const edgeSet = new Set<string>();
  const edges: ReleaseGraphEdge[] = [];

  for (const node of nodes) {
    const startParents = parentsMap.get(node.snapshotSha) ?? [];
    if (startParents.length === 0) continue;

    // Walk from parents, stopping when hitting a commit that carries at least one release
    const visited = new Set<string>();
    const candidateShas = new Set<string>();
    const stack: string[] = [...startParents];

    while (stack.length > 0) {
      const cur = stack.pop()!;
      if (visited.has(cur)) continue;
      visited.add(cur);
      if (cur !== node.snapshotSha && shaToReleases.has(cur)) {
        candidateShas.add(cur);
        continue;
      }
      const parents = parentsMap.get(cur) ?? [];
      for (const p of parents) {
        if (!visited.has(p)) stack.push(p);
      }
    }

    // Finding 4: drop any candidate release SHA that is a strict ancestor of another candidate
    const candidates = [...candidateShas];
    const nearestShas = candidates.filter(
      (a) => !candidates.some((b) => b !== a && isStrictAncestor(a, b)),
    );

    for (const parentSha of nearestShas) {
      const parentReleases = shaToReleases.get(parentSha) ?? [];
      for (const from of parentReleases) {
        const key = `${from}->${node.releaseId}`;
        if (!edgeSet.has(key)) {
          edgeSet.add(key);
          edges.push({ from, to: node.releaseId });
        }
      }
    }
  }

  return edges.sort(compareEdges);
}

function registerSelection(
  map: Map<string, SelectionSlot>,
  key: string,
  selection: RawSelection,
): void {
  const existing = map.get(key);
  if (!existing) {
    map.set(key, { conflict: false, selection });
    return;
  }
  if (existing.conflict) {
    if (selection.sourceReleaseId && !existing.releaseIds.includes(selection.sourceReleaseId)) {
      existing.releaseIds.push(selection.sourceReleaseId);
    }
    return;
  }
  const prevId = existing.selection.sourceReleaseId;
  const nextId = selection.sourceReleaseId;
  if (prevId && nextId && prevId !== nextId) {
    map.set(key, { conflict: true, releaseIds: [prevId, nextId] });
  }
}

function resolveSourceRelease(options: {
  node: ReleaseGraphNode;
  entry: RawResultEntry;
  selection: RawSelection;
  shaToReleases: Map<string, string[]>;
  validReleaseById: Map<string, ReleaseGraphNode>;
  diagnostics: ReleaseGraphDiagnostic[];
}): string | undefined {
  const { node, entry, selection, shaToReleases, validReleaseById, diagnostics } = options;
  const sourceSha = entry.sourceSha!;
  const entryRelId = isNonEmptyString(entry.sourceReleaseId) ? entry.sourceReleaseId : undefined;
  const selRelId = isNonEmptyString(selection.sourceReleaseId) ? selection.sourceReleaseId : undefined;

  if (entryRelId && selRelId && entryRelId !== selRelId) {
    diagnostics.push({
      releaseId: node.releaseId,
      code: 'REMIX_SOURCE_RELEASE_CONFLICT',
      message: `${node.releaseId}: conflicting sourceReleaseId (${entryRelId} vs ${selRelId}) for target ${entry.target}`,
    });
    return undefined;
  }

  const explicitReleaseId = entryRelId ?? selRelId;
  if (explicitReleaseId) {
    const matched = validReleaseById.get(explicitReleaseId);
    if (!matched) {
      diagnostics.push({
        releaseId: node.releaseId,
        code: 'REMIX_SOURCE_RELEASE_UNKNOWN',
        message: `${node.releaseId}: unknown sourceReleaseId ${explicitReleaseId} for target ${entry.target}`,
      });
      return undefined;
    }
    if (matched.snapshotSha !== sourceSha) {
      diagnostics.push({
        releaseId: node.releaseId,
        code: 'REMIX_SOURCE_SHA_MISMATCH',
        message: `${node.releaseId}: sourceReleaseId ${explicitReleaseId} does not match sourceSha ${sourceSha} for target ${entry.target}`,
      });
      return undefined;
    }
    return matched.releaseId;
  }

  const bySha = shaToReleases.get(sourceSha) ?? [];
  if (bySha.length === 1) {
    return bySha[0];
  }
  diagnostics.push({
    releaseId: node.releaseId,
    code: bySha.length === 0 ? 'REMIX_SOURCE_UNPUBLISHED' : 'REMIX_SOURCE_AMBIGUOUS',
    message:
      bySha.length === 0
        ? `${node.releaseId}: sourceSha ${sourceSha} has no matching release in this project for target ${entry.target}`
        : `${node.releaseId}: sourceSha ${sourceSha} matches multiple releases (${bySha.join(', ')}) for target ${entry.target}`,
  });
  return undefined;
}

function buildDashedEdges(options: {
  repoDir: string;
  nodes: ReleaseGraphNode[];
  shaToReleases: Map<string, string[]>;
  validReleaseById: Map<string, ReleaseGraphNode>;
  diagnostics: ReleaseGraphDiagnostic[];
  noRemixReleases: string[];
  env?: NodeJS.ProcessEnv;
}): ReleaseGraphEdge[] {
  const { repoDir, nodes, shaToReleases, validReleaseById, diagnostics, noRemixReleases, env } = options;
  const edgeSet = new Set<string>();
  const edges: ReleaseGraphEdge[] = [];

  for (const node of nodes) {
    if (!node.remix) {
      noRemixReleases.push(node.releaseId);
      continue;
    }

    const { planId, planDigest, recordPath, resultId, resultPath } = node.remix;
    if (!isValidRemixRecordPath(recordPath, planId)) {
      diagnostics.push({
        releaseId: node.releaseId,
        code: 'REMIX_RECORD_PATH_INVALID',
        message: `${node.releaseId}: invalid remix recordPath ${recordPath}`,
      });
      continue;
    }
    if (!isValidRemixResultPath(resultPath, planId, resultId)) {
      diagnostics.push({
        releaseId: node.releaseId,
        code: 'REMIX_RESULT_PATH_INVALID',
        message: `${node.releaseId}: invalid remix resultPath ${resultPath}`,
      });
      continue;
    }

    let remixRecord: RawRemixRecord;
    try {
      const parsed: unknown = JSON.parse(showFileAt(repoDir, node.snapshotSha, recordPath, env));
      if (!isPlainObject(parsed)) {
        throw new Error('not an object');
      }
      remixRecord = parsed as RawRemixRecord;
    } catch {
      diagnostics.push({
        releaseId: node.releaseId,
        code: 'REMIX_RECORD_UNREADABLE',
        message: `${node.releaseId}: cannot read remix record ${recordPath} at snapshot ${node.snapshotSha}`,
      });
      continue;
    }

    let resultRecord: RawResultRecord;
    try {
      const parsed: unknown = JSON.parse(showFileAt(repoDir, node.snapshotSha, resultPath, env));
      if (!isPlainObject(parsed)) {
        throw new Error('not an object');
      }
      resultRecord = parsed as RawResultRecord;
    } catch {
      diagnostics.push({
        releaseId: node.releaseId,
        code: 'REMIX_RESULT_UNREADABLE',
        message: `${node.releaseId}: cannot read remix result ${resultPath} at snapshot ${node.snapshotSha}`,
      });
      continue;
    }

    if (
      remixRecord.planId !== planId ||
      remixRecord.planDigest !== planDigest ||
      remixRecord.attemptId !== node.attemptId
    ) {
      diagnostics.push({
        releaseId: node.releaseId,
        code: 'REMIX_RECORD_MISMATCH',
        message: `${node.releaseId}: remix record ${recordPath} does not match release body (planId/planDigest/attemptId)`,
      });
      continue;
    }

    if (
      resultRecord.planId !== planId ||
      resultRecord.resultId !== resultId ||
      (resultRecord.attemptId !== undefined && resultRecord.attemptId !== node.attemptId)
    ) {
      diagnostics.push({
        releaseId: node.releaseId,
        code: 'REMIX_RESULT_MISMATCH',
        message: `${node.releaseId}: remix result ${resultPath} does not match release body (planId/resultId/attemptId)`,
      });
      continue;
    }

    if (!Array.isArray(remixRecord.selections)) {
      diagnostics.push({
        releaseId: node.releaseId,
        code: 'REMIX_RECORD_INVALID',
        message: `${node.releaseId}: remix record ${recordPath} selections is not an array`,
      });
      continue;
    }

    if (!Array.isArray(resultRecord.entries)) {
      diagnostics.push({
        releaseId: node.releaseId,
        code: 'REMIX_RESULT_INVALID',
        message: `${node.releaseId}: remix result ${resultPath} entries is not an array`,
      });
      continue;
    }

    const selectionMap = new Map<string, SelectionSlot>();
    for (let i = 0; i < remixRecord.selections.length; i += 1) {
      const rawSel = remixRecord.selections[i];
      if (!isPlainObject(rawSel)) {
        diagnostics.push({
          releaseId: node.releaseId,
          code: 'REMIX_SELECTION_INVALID',
          message: `${node.releaseId}: remix selection[${i}] is not an object`,
        });
        continue;
      }
      if (!isNonEmptyString(rawSel.sourceSha) || !isNonEmptyString(rawSel.target) || !isNonEmptyString(rawSel.sourcePath)) {
        diagnostics.push({
          releaseId: node.releaseId,
          code: 'REMIX_SELECTION_INVALID',
          message: `${node.releaseId}: remix selection[${i}] is missing valid string sourceSha/target/sourcePath`,
        });
        continue;
      }
      const sel: RawSelection = {
        ...(isNonEmptyString(rawSel.kind) ? { kind: rawSel.kind } : {}),
        target: rawSel.target,
        sourceSha: rawSel.sourceSha,
        sourcePath: rawSel.sourcePath,
        ...(isNonEmptyString(rawSel.sourceReleaseId) ? { sourceReleaseId: rawSel.sourceReleaseId } : {}),
      };
      if (Array.isArray(rawSel.narrationSegments)) {
        const validSegs: Array<{ path?: string; id?: string }> = [];
        for (const rawSeg of rawSel.narrationSegments) {
          if (!isPlainObject(rawSeg)) continue;
          const seg: { path?: string; id?: string } = {};
          if (isNonEmptyString(rawSeg.id)) seg.id = rawSeg.id;
          if (isNonEmptyString(rawSeg.path)) seg.path = rawSeg.path;
          if (seg.path) validSegs.push(seg);
        }
        sel.narrationSegments = validSegs;
      }

      const selKey = `${sel.sourceSha}\0${sel.target}\0${sel.sourcePath}`;
      registerSelection(selectionMap, selKey, sel);
      if (Array.isArray(sel.narrationSegments)) {
        for (const seg of sel.narrationSegments) {
          if (seg.id && seg.path) {
            registerSelection(selectionMap, `${sel.sourceSha}\0${seg.id}\0${seg.path}`, sel);
          }
          if (seg.path) {
            registerSelection(selectionMap, `${sel.sourceSha}\0${sel.target}\0${seg.path}`, sel);
          }
        }
      }
    }

    for (let i = 0; i < resultRecord.entries.length; i += 1) {
      const rawEntry = resultRecord.entries[i];
      if (!isPlainObject(rawEntry)) {
        diagnostics.push({
          releaseId: node.releaseId,
          code: 'REMIX_ENTRY_INVALID',
          message: `${node.releaseId}: remix entry[${i}] is not an object`,
        });
        continue;
      }
      if (rawEntry.kind !== 'reuse' && rawEntry.kind !== 'inherit') {
        continue;
      }
      if (!isNonEmptyString(rawEntry.sourceSha) || !isNonEmptyString(rawEntry.target) || !isNonEmptyString(rawEntry.sourcePath)) {
        diagnostics.push({
          releaseId: node.releaseId,
          code: 'REMIX_ENTRY_INCOMPLETE',
          message: `${node.releaseId}: remix entry[${i}] for target ${typeof rawEntry.target === 'string' ? rawEntry.target : '(unknown)'} is missing valid string sourceSha/target/sourcePath`,
        });
        continue;
      }

      const entry: RawResultEntry = {
        kind: rawEntry.kind,
        target: rawEntry.target,
        sourceSha: rawEntry.sourceSha,
        sourcePath: rawEntry.sourcePath,
        ...(isNonEmptyString(rawEntry.sourceReleaseId) ? { sourceReleaseId: rawEntry.sourceReleaseId } : {}),
      };

      const key = `${entry.sourceSha}\0${entry.target}\0${entry.sourcePath}`;
      const slot = selectionMap.get(key);
      if (!slot) {
        diagnostics.push({
          releaseId: node.releaseId,
          code: 'REMIX_ENTRY_UNMATCHED',
          message: `${node.releaseId}: remix entry (${entry.target}, ${entry.sourcePath}) does not match any selection`,
        });
        continue;
      }
      if (slot.conflict) {
        diagnostics.push({
          releaseId: node.releaseId,
          code: 'REMIX_SELECTION_CONFLICT',
          message: `${node.releaseId}: multiple selections match (${entry.target}, ${entry.sourcePath}) with conflicting sourceReleaseId (${slot.releaseIds.join(' vs ')})`,
        });
        continue;
      }
      const selection = slot.selection;

      // Check media: narration selection counts as media if any segment is LFS media
      const isMedia =
        isLfsPath(entry.sourcePath!) ||
        (Array.isArray(selection.narrationSegments) &&
          selection.narrationSegments.some((s) => typeof s.path === 'string' && isLfsPath(s.path)));
      if (!isMedia) {
        continue;
      }

      const from = resolveSourceRelease({
        node,
        entry,
        selection,
        shaToReleases,
        validReleaseById,
        diagnostics,
      });
      if (!from || from === node.releaseId) continue;

      const edgeKey = `${from}->${node.releaseId}`;
      if (!edgeSet.has(edgeKey)) {
        edgeSet.add(edgeKey);
        edges.push({ from, to: node.releaseId });
      }
    }
  }

  return edges.sort(compareEdges);
}

export type ReleaseAdmissionResult =
  | { ok: true; body: ReleaseBody; snapshotSha: string }
  | { ok: false; code: 'RELEASE_ID_MISMATCH' | 'RELEASE_PROJECT_MISMATCH'; message: string };

export function admitRelease(options: {
  projectId: string;
  releaseId: string;
  verified: { body: ReleaseBody; snapshotSha: string };
}): ReleaseAdmissionResult {
  const { body, snapshotSha } = options.verified;
  if (body.releaseId !== options.releaseId) {
    return {
      ok: false,
      code: 'RELEASE_ID_MISMATCH',
      message: `${options.releaseId}: excluded (body.releaseId is ${body.releaseId})`,
    };
  }
  if (body.projectId !== options.projectId) {
    return {
      ok: false,
      code: 'RELEASE_PROJECT_MISMATCH',
      message: `${options.releaseId}: excluded (body.projectId is ${body.projectId}, expected ${options.projectId})`,
    };
  }
  return { ok: true, body, snapshotSha };
}

export type CurrentView =
  | { kind: 'production' }
  | { kind: 'release'; releaseId: string; snapshotSha: string }
  | { kind: 'snapshot'; snapshotSha: string; ref: string }
  | { kind: 'stale-release'; releaseId: string; snapshotSha: string };

export function resolveCurrentView(
  nodes: ReadonlyArray<{ releaseId: string; snapshotSha: string }>,
  active: { projectId: string; mode: string; ref: string; snapshotSha: string } | null,
  projectId: string,
): CurrentView {
  if (!active || active.projectId !== projectId || active.mode !== 'readonly') {
    return { kind: 'production' };
  }
  const match = nodes.find(
    (n) => n.releaseId === active.ref && n.snapshotSha === active.snapshotSha,
  );
  if (match) {
    return { kind: 'release', releaseId: match.releaseId, snapshotSha: match.snapshotSha };
  }
  if (RELEASE_TAG_RE.test(active.ref)) {
    return { kind: 'stale-release', releaseId: active.ref, snapshotSha: active.snapshotSha };
  }
  return { kind: 'snapshot', snapshotSha: active.snapshotSha, ref: active.ref };
}

export function buildReleaseGraph(options: {
  repoDir: string;
  projectId: string;
  env?: NodeJS.ProcessEnv;
}): ReleaseGraph {
  const tags = listTags(options.repoDir, options.env)
    .filter((t) => RELEASE_TAG_RE.test(t))
    .sort(compareReleaseIds);

  const nodes: ReleaseGraphNode[] = [];
  const diagnostics: ReleaseGraphDiagnostic[] = [];
  const shaToReleases = new Map<string, string[]>();
  const validReleaseById = new Map<string, ReleaseGraphNode>();

  for (const tag of tags) {
    let body: ReleaseBody;
    let snapshotSha: string;
    try {
      const verified = verifyRelease({
        repoDir: options.repoDir,
        releaseId: tag,
        env: options.env,
      });
      body = verified.body;
      snapshotSha = verified.snapshotSha;
    } catch (err) {
      diagnostics.push({
        releaseId: tag,
        code: 'RELEASE_INVALID',
        message: `${tag}: excluded (${err instanceof Error ? err.message : String(err)})`,
      });
      continue;
    }

    const admission = admitRelease({
      projectId: options.projectId,
      releaseId: tag,
      verified: { body, snapshotSha },
    });
    if (!admission.ok) {
      diagnostics.push({
        releaseId: tag,
        code: admission.code,
        message: admission.message,
      });
      continue;
    }

    const node: ReleaseGraphNode = {
      releaseId: tag,
      number: releaseNumber(tag),
      snapshotSha,
      attemptId: body.attemptId,
      ...(body.remix ? { remix: body.remix } : {}),
    };
    nodes.push(node);
    validReleaseById.set(tag, node);
    const list = shaToReleases.get(snapshotSha) ?? [];
    list.push(tag);
    shaToReleases.set(snapshotSha, list);
  }

  if (nodes.length === 0) {
    diagnostics.push({
      code: 'NO_RELEASES',
      message: `No valid releases found for project ${options.projectId}.`,
    });
    return {
      format: 1,
      projectId: options.projectId,
      nodes: [],
      solidEdges: [],
      dashedEdges: [],
      diagnostics,
    };
  }

  if (isShallowRepo(options.repoDir, options.env)) {
    diagnostics.push({
      code: 'SHALLOW_REPO',
      message: 'Repository is a shallow clone; solid inheritance lines may be incomplete.',
    });
  }

  const parentsMap = readCommitParents(
    options.repoDir,
    nodes.map((n) => n.snapshotSha),
    options.env,
  );
  const solidEdges = buildSolidEdges(nodes, shaToReleases, parentsMap);

  const noRemixReleases: string[] = [];
  const dashedEdges = buildDashedEdges({
    repoDir: options.repoDir,
    nodes,
    shaToReleases,
    validReleaseById,
    diagnostics,
    noRemixReleases,
    env: options.env,
  });

  if (noRemixReleases.length > 0) {
    diagnostics.push({
      code: 'NO_REMIX_REF',
      message: `Releases without a usable remix reference (no dashed lines inferred): ${noRemixReleases.join(', ')}`,
    });
  }

  return {
    format: 1,
    projectId: options.projectId,
    nodes,
    solidEdges,
    dashedEdges,
    diagnostics,
  };
}

export function formatReleaseGraphMermaid(graph: ReleaseGraph): string {
  const lines: string[] = ['flowchart LR'];
  for (const node of graph.nodes) {
    lines.push(`    ${node.releaseId}[${node.releaseId}]`);
  }
  if (graph.solidEdges.length > 0) {
    for (const edge of graph.solidEdges) {
      lines.push(`    ${edge.from} --> ${edge.to}`);
    }
  }
  if (graph.dashedEdges.length > 0) {
    for (const edge of graph.dashedEdges) {
      lines.push(`    ${edge.from} -.-> ${edge.to}`);
    }
  }
  return `${lines.join('\n')}\n`;
}

export function formatReleaseGraphDiagnostics(graph: ReleaseGraph): string {
  if (graph.diagnostics.length === 0) return '';
  return `${graph.diagnostics.map((d) => `WARN ${d.code}: ${d.message}`).join('\n')}\n`;
}
