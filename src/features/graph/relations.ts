import { EXIT_CODE, VideoFlowError } from '../../errors.js';
import { gitStdout, runGit } from '../../git/exec.js';
import { EXCLUDED_REF_ARGS } from '../../git/ref-scope.js';
import { lfsAttr, parseLfsPointer } from '../../git/lfs.js';
import { readBlobsBatch } from '../../git/snapshots.js';

export const SOURCES_MANIFEST_PATH = '.videoflow/sources.json';
export const MAX_SOURCES_MANIFEST_BYTES = 256 * 1024;
export const MAX_RELEASES = 500;

const SHA_RE = /^[0-9a-f]{40}([0-9a-f]{24})?$/;
const OID_RE = /^[0-9a-f]{64}$/;
const VALID_KINDS = new Set(['image', 'video', 'audio', 'other']);

export interface ReleaseNode {
  id: string;
  tag: string;
  sha: string;
  tagOid?: string;
}

export interface AncestryEdge {
  from: string;
  to: string;
}

export interface ReuseItem {
  sourceSha: string;
  sourcePath: string;
  sourceTag?: string;
  oid: string;
  target: string;
  kind: 'image' | 'video' | 'audio' | 'other';
  size: number;
  ownerSha: string;
}

export interface ReuseEdge {
  from: string;
  to: string;
  items: ReuseItem[];
}

export interface Diagnostic {
  code: string;
  [key: string]: unknown;
}

export interface ReleaseGraph {
  nodes: ReleaseNode[];
  ancestryEdges: AncestryEdge[];
  reuseEdges: ReuseEdge[];
  diagnostics: Diagnostic[];
}

export interface SnapshotReuseEdge {
  from: string;
  to: string;
  items: ReuseItem[];
  dangling?: true;
}

export interface SnapshotReuseResult {
  edges: SnapshotReuseEdge[];
  diagnostics: Diagnostic[];
}

/**
 * Natural sort comparator (locale-independent): splits into digit and non-digit
 * chunks, comparing digit chunks as BigInt and tie-breaking by raw string.
 */
export function compareNatural(a: string, b: string): number {
  const re = /(\d+|\D+)/g;
  const pa = a.match(re) ?? [];
  const pb = b.match(re) ?? [];
  const len = Math.min(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const ca = pa[i]!;
    const cb = pb[i]!;
    if (ca === cb) continue;
    const da = /^\d+$/.test(ca);
    const db = /^\d+$/.test(cb);
    if (da && db) {
      const ba = BigInt(ca);
      const bb = BigInt(cb);
      if (ba !== bb) return ba < bb ? -1 : 1;
      // Same numeric value (e.g. "02" vs "2"): fall through to length/string
      if (ca.length !== cb.length) return ca.length < cb.length ? -1 : 1;
    } else if (da !== db) {
      return da ? -1 : 1;
    } else {
      return ca < cb ? -1 : 1;
    }
  }
  if (pa.length !== pb.length) return pa.length < pb.length ? -1 : 1;
  return a < b ? -1 : a > b ? 1 : 0;
}

interface Ctx {
  repoDir: string;
  env?: NodeJS.ProcessEnv;
  blobCache: Map<string, string | null>;
  lfsCache: Map<string, Map<string, boolean>>;
  commitExistsCache: Map<string, boolean>;
}

function createCtx(repoDir: string, env?: NodeJS.ProcessEnv): Ctx {
  return {
    repoDir,
    env,
    blobCache: new Map(),
    lfsCache: new Map(),
    commitExistsCache: new Map(),
  };
}

function prefetchBlobs(ctx: Ctx, blobShas: string[]): void {
  const missing = [...new Set(blobShas)].filter((s) => s && !ctx.blobCache.has(s));
  if (missing.length === 0) return;
  const batch = readBlobsBatch(ctx.repoDir, missing, ctx.env);
  for (const sha of missing) {
    ctx.blobCache.set(sha, batch.has(sha) ? batch.get(sha)! : null);
  }
}

function getBlobAt(ctx: Ctx, treeish: string, filePath: string): { sha: string; content: string } | null {
  const rev = runGit(['rev-parse', '--verify', `${treeish}:${filePath}`], {
    cwd: ctx.repoDir,
    env: ctx.env,
    allowFail: true,
  });
  if (rev.status !== 0) return null;
  const sha = rev.stdout.trim();
  if (!sha) return null;
  if (!ctx.blobCache.has(sha)) {
    prefetchBlobs(ctx, [sha]);
  }
  const content = ctx.blobCache.get(sha);
  if (content === null || content === undefined) return null;
  return { sha, content };
}

function getTreeBlobSha(ctx: Ctx, treeish: string, filePath: string): string | null {
  const rev = runGit(['rev-parse', '--verify', `${treeish}:${filePath}`], {
    cwd: ctx.repoDir,
    env: ctx.env,
    allowFail: true,
  });
  if (rev.status !== 0) return null;
  const sha = rev.stdout.trim();
  return sha || null;
}

function isLfsAt(ctx: Ctx, treeish: string, filePath: string): boolean {
  let map = ctx.lfsCache.get(treeish);
  if (!map) {
    map = new Map();
    ctx.lfsCache.set(treeish, map);
  }
  if (map.has(filePath)) return map.get(filePath)!;
  const attrs = lfsAttr(ctx.repoDir, [filePath], treeish, ctx.env);
  const val = attrs.get(filePath) === true;
  map.set(filePath, val);
  return val;
}

function commitExists(ctx: Ctx, sha: string): boolean {
  if (ctx.commitExistsCache.has(sha)) return ctx.commitExistsCache.get(sha)!;
  const res = runGit(['cat-file', '-e', `${sha}^{commit}`], {
    cwd: ctx.repoDir,
    env: ctx.env,
    allowFail: true,
  });
  const ok = res.status === 0;
  ctx.commitExistsCache.set(sha, ok);
  return ok;
}

function sortDiagnostics(diags: Diagnostic[]): Diagnostic[] {
  return [...diags].sort((a, b) => {
    if (a.code !== b.code) return a.code < b.code ? -1 : 1;
    const ja = JSON.stringify(a);
    const jb = JSON.stringify(b);
    return ja < jb ? -1 : ja > jb ? 1 : 0;
  });
}

interface RawManifestItem {
  sourceSha: string;
  sourcePath: string;
  sourceTag?: string;
  oid: string;
  target: string;
  kind: 'image' | 'video' | 'audio' | 'other';
  size: number;
}

interface OwnedManifest {
  ownerSha: string;
  parents: string[];
  blobSha: string;
  items: ReuseItem[];
  missingSourceItems: ReuseItem[];
}

function parseManifest(
  ownerSha: string,
  content: string,
): { items: RawManifestItem[] } | { reason: string } {
  if (Buffer.byteLength(content, 'utf8') > MAX_SOURCES_MANIFEST_BYTES) {
    return { reason: 'TOO_LARGE' };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    return { reason: 'INVALID_JSON' };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { reason: 'INVALID_ROOT' };
  }
  const obj = parsed as Record<string, unknown>;
  if (obj.version !== 1) {
    return { reason: 'UNSUPPORTED_VERSION' };
  }
  if (!Array.isArray(obj.items)) {
    return { reason: 'MISSING_ITEMS' };
  }

  const items: RawManifestItem[] = [];
  for (const raw of obj.items) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return { reason: 'INVALID_ITEM' };
    }
    const r = raw as Record<string, unknown>;
    if (typeof r.sourceSha !== 'string' || !SHA_RE.test(r.sourceSha)) {
      return { reason: 'INVALID_SOURCE_SHA' };
    }
    if (typeof r.sourcePath !== 'string' || !r.sourcePath) {
      return { reason: 'INVALID_SOURCE_PATH' };
    }
    if (r.sourceTag !== undefined && typeof r.sourceTag !== 'string') {
      return { reason: 'INVALID_SOURCE_TAG' };
    }
    if (typeof r.oid !== 'string' || !OID_RE.test(r.oid)) {
      return { reason: 'INVALID_OID' };
    }
    if (typeof r.target !== 'string' || !r.target) {
      return { reason: 'INVALID_TARGET' };
    }
    if (typeof r.kind !== 'string' || !VALID_KINDS.has(r.kind)) {
      return { reason: 'INVALID_KIND' };
    }
    if (typeof r.size !== 'number' || !Number.isSafeInteger(r.size) || r.size < 0) {
      return { reason: 'INVALID_SIZE' };
    }
    const item: RawManifestItem = {
      sourceSha: r.sourceSha,
      sourcePath: r.sourcePath,
      oid: r.oid,
      target: r.target,
      kind: r.kind as RawManifestItem['kind'],
      size: r.size,
    };
    if (r.sourceTag !== undefined) {
      item.sourceTag = r.sourceTag;
    }
    items.push(item);
  }
  return { items };
}

function collectOwnedManifests(
  ctx: Ctx,
  diagnostics: Diagnostic[],
): OwnedManifest[] {
  const logOut = runGit(
    ['log', ...EXCLUDED_REF_ARGS, '--all', '--full-history', '--reverse', '--topo-order', '--format=%H %P', '--', SOURCES_MANIFEST_PATH],
    { cwd: ctx.repoDir, env: ctx.env, allowFail: true },
  ).stdout;

  const ownedBlobs = new Set<string>();
  const owned: OwnedManifest[] = [];

  for (const line of logOut.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const parts = trimmed.split(/\s+/);
    const sha = parts[0]!;
    const parents = parts.slice(1);

    const mBlobSha = getTreeBlobSha(ctx, sha, SOURCES_MANIFEST_PATH);
    if (!mBlobSha) continue;

    // Must differ from every parent's M (or parent has no M)
    let matchesAnyParent = false;
    for (const p of parents) {
      const pBlobSha = getTreeBlobSha(ctx, p, SOURCES_MANIFEST_PATH);
      if (pBlobSha === mBlobSha) {
        matchesAnyParent = true;
        break;
      }
    }
    if (matchesAnyParent) continue;

    // Restore detection: if this exact manifest blob was already owned earlier, skip
    if (ownedBlobs.has(mBlobSha)) continue;
    ownedBlobs.add(mBlobSha);

    const mBlob = getBlobAt(ctx, sha, SOURCES_MANIFEST_PATH);
    if (!mBlob) continue;

    const parsed = parseManifest(sha, mBlob.content);
    if ('reason' in parsed) {
      diagnostics.push({
        code: 'SOURCES_MALFORMED',
        ownerSha: sha,
        reason: parsed.reason,
      });
      continue;
    }

    const validItems: ReuseItem[] = [];
    const missingSourceItems: ReuseItem[] = [];

    for (const rawItem of parsed.items) {
      const item: ReuseItem = { ...rawItem, ownerSha: sha };

      // Check sourceSha existence
      if (!commitExists(ctx, item.sourceSha)) {
        diagnostics.push({
          code: 'SOURCE_SHA_MISSING',
          ownerSha: sha,
          sourceSha: item.sourceSha,
          target: item.target,
        });
        missingSourceItems.push(item);
        continue;
      }

      // Restore check on target: if any parent of ownerSha already has target with same oid, skip silently
      let isRestore = false;
      for (const p of parents) {
        const pBlob = getBlobAt(ctx, p, item.target);
        if (pBlob) {
          const ptr = parseLfsPointer(pBlob.content);
          if (ptr && ptr.oid === item.oid) {
            isRestore = true;
            break;
          }
        }
      }
      if (isRestore) continue;

      // Two-sided LFS + OID verification
      if (!isLfsAt(ctx, item.sourceSha, item.sourcePath)) {
        diagnostics.push({
          code: 'SOURCE_VERIFY_FAILED',
          side: 'source',
          ownerSha: sha,
          target: item.target,
        });
        continue;
      }
      const srcBlob = getBlobAt(ctx, item.sourceSha, item.sourcePath);
      const srcPtr = srcBlob ? parseLfsPointer(srcBlob.content) : null;
      if (!srcPtr || srcPtr.oid !== item.oid) {
        diagnostics.push({
          code: 'SOURCE_VERIFY_FAILED',
          side: 'source',
          ownerSha: sha,
          target: item.target,
        });
        continue;
      }

      if (!isLfsAt(ctx, sha, item.target)) {
        diagnostics.push({
          code: 'SOURCE_VERIFY_FAILED',
          side: 'target',
          ownerSha: sha,
          target: item.target,
        });
        continue;
      }
      const dstBlob = getBlobAt(ctx, sha, item.target);
      const dstPtr = dstBlob ? parseLfsPointer(dstBlob.content) : null;
      if (!dstPtr || dstPtr.oid !== item.oid) {
        diagnostics.push({
          code: 'SOURCE_VERIFY_FAILED',
          side: 'target',
          ownerSha: sha,
          target: item.target,
        });
        continue;
      }

      validItems.push(item);
    }

    owned.push({
      ownerSha: sha,
      parents,
      blobSha: mBlobSha,
      items: validItems,
      missingSourceItems,
    });
  }

  return owned;
}

export function buildSnapshotReuse(
  repoDir: string,
  env?: NodeJS.ProcessEnv,
): SnapshotReuseResult {
  const ctx = createCtx(repoDir, env);
  const diagnostics: Diagnostic[] = [];
  const owned = collectOwnedManifests(ctx, diagnostics);

  const edgeMap = new Map<string, SnapshotReuseEdge>();
  for (const m of owned) {
    for (const item of m.items) {
      if (item.sourceSha === m.ownerSha) continue;
      const key = `${item.sourceSha}\0${m.ownerSha}`;
      let edge = edgeMap.get(key);
      if (!edge) {
        edge = { from: item.sourceSha, to: m.ownerSha, items: [] };
        edgeMap.set(key, edge);
      }
      edge.items.push(item);
    }
    for (const item of m.missingSourceItems) {
      const key = `${item.sourceSha}\0${m.ownerSha}\0dangling`;
      let edge = edgeMap.get(key);
      if (!edge) {
        edge = { from: item.sourceSha, to: m.ownerSha, items: [], dangling: true };
        edgeMap.set(key, edge);
      }
      edge.items.push(item);
    }
  }

  return {
    edges: [...edgeMap.values()],
    diagnostics: sortDiagnostics(diagnostics),
  };
}

export interface AnnotatedRelease {
  tag: string;
  sha: string;
  tagOid?: string;
}

export function listAnnotatedReleases(
  repoDir: string,
  env?: NodeJS.ProcessEnv,
): { releases: AnnotatedRelease[]; lightweight: string[] } {
  const tagOut = runGit(
    ['for-each-ref', 'refs/tags', '--format=%(refname:strip=2)%00%(objecttype)%00%(*objectname)%00%(*objecttype)%00%(objectname)'],
    { cwd: repoDir, env },
  ).stdout;

  const releases: AnnotatedRelease[] = [];
  const lightweight: string[] = [];
  for (const line of tagOut.split(/\r?\n/)) {
    if (!line) continue;
    const [tag = '', objType = '', peeled = '', peeledType = '', objName = ''] = line.split('\0');
    if (objType === 'tag' && peeledType === 'commit' && peeled) {
      releases.push({ tag, sha: peeled, ...(objName ? { tagOid: objName } : {}) });
    } else if (objType === 'commit') {
      lightweight.push(tag);
    }
  }

  if (releases.length > MAX_RELEASES) {
    throw new VideoFlowError(
      `TOO_MANY_RELEASES: found ${releases.length} annotated tags (max ${MAX_RELEASES})`,
      EXIT_CODE.VALIDATION,
      'TOO_MANY_RELEASES',
    );
  }

  return { releases, lightweight };
}

export function loadParentsMap(
  repoDir: string,
  shas: string[],
  env?: NodeJS.ProcessEnv,
): Map<string, string[]> {
  const parentsMap = new Map<string, string[]>();
  if (shas.length === 0) return parentsMap;
  const revOut = gitStdout(['rev-list', '--parents', ...shas], { cwd: repoDir, env });
  for (const line of revOut.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const parts = line.trim().split(/\s+/);
    parentsMap.set(parts[0]!, parts.slice(1));
  }
  return parentsMap;
}

export function nearestUpstreamReleaseShas(
  parentsMap: Map<string, string[]>,
  releaseShas: Set<string>,
  targetSha: string,
  isAncestorCache: Map<string, boolean> = new Map(),
): string[] {
  function isStrictAncestor(cand: string, desc: string): boolean {
    if (cand === desc) return false;
    const key = `${cand}\0${desc}`;
    if (isAncestorCache.has(key)) return isAncestorCache.get(key)!;
    const visited = new Set<string>();
    const stack = [...(parentsMap.get(desc) ?? [])];
    while (stack.length > 0) {
      const cur = stack.pop()!;
      if (cur === cand) {
        isAncestorCache.set(key, true);
        return true;
      }
      if (visited.has(cur)) continue;
      visited.add(cur);
      const ps = parentsMap.get(cur);
      if (ps) {
        for (const p of ps) stack.push(p);
      }
    }
    isAncestorCache.set(key, false);
    return false;
  }

  const candidates = new Set<string>();
  const visited = new Set<string>();
  const stack = [...(parentsMap.get(targetSha) ?? [])];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    if (visited.has(cur)) continue;
    visited.add(cur);
    if (releaseShas.has(cur) && cur !== targetSha) {
      candidates.add(cur);
      continue; // stop at any release sha
    }
    const ps = parentsMap.get(cur);
    if (ps) {
      for (const p of ps) stack.push(p);
    }
  }

  const candList = [...candidates];
  return candList.filter(
    (u) => !candList.some((other) => other !== u && isStrictAncestor(u, other)),
  );
}

export function buildReleaseGraph(
  repoDir: string,
  env?: NodeJS.ProcessEnv,
): ReleaseGraph {
  const ctx = createCtx(repoDir, env);
  const diagnostics: Diagnostic[] = [];

  // 1. Enumerate tags
  const { releases: rawReleases, lightweight } = listAnnotatedReleases(repoDir, env);
  for (const tag of lightweight) {
    diagnostics.push({ code: 'TAG_LIGHTWEIGHT', tag });
  }

  // 2. Natural sort & assign ids n0..
  rawReleases.sort((a, b) => compareNatural(a.tag, b.tag));
  const nodes: ReleaseNode[] = rawReleases.map((r, idx) => ({
    id: `n${idx}`,
    tag: r.tag,
    sha: r.sha,
    ...(r.tagOid ? { tagOid: r.tagOid } : {}),
  }));

  if (nodes.length === 0) {
    return {
      nodes: [],
      ancestryEdges: [],
      reuseEdges: [],
      diagnostics: sortDiagnostics(diagnostics),
    };
  }

  const nodeIndexById = new Map<string, number>();
  const nodesBySha = new Map<string, ReleaseNode[]>();
  for (let i = 0; i < nodes.length; i++) {
    const n = nodes[i]!;
    nodeIndexById.set(n.id, i);
    let list = nodesBySha.get(n.sha);
    if (!list) {
      list = [];
      nodesBySha.set(n.sha, list);
    }
    list.push(n);
  }
  const releaseShas = new Set(nodesBySha.keys());

  // 3. Load commit graph once
  const parentsMap = loadParentsMap(repoDir, [...releaseShas], env);
  const isAncestorCache = new Map<string, boolean>();

  // 4. Ancestry edges (nearest upstream release with transitive reduction)
  const nearestUpstreamBySha = new Map<string, string[]>();
  const ancestryEdgeSet = new Set<string>();
  const ancestryEdges: AncestryEdge[] = [];

  for (const tSha of releaseShas) {
    const nearest = nearestUpstreamReleaseShas(parentsMap, releaseShas, tSha, isAncestorCache);
    nearestUpstreamBySha.set(tSha, nearest);

    const targetNodes = nodesBySha.get(tSha) ?? [];
    for (const uSha of nearest) {
      const sourceNodes = nodesBySha.get(uSha) ?? [];
      for (const sn of sourceNodes) {
        for (const tn of targetNodes) {
          const key = `${sn.id}\0${tn.id}`;
          if (ancestryEdgeSet.has(key)) continue;
          ancestryEdgeSet.add(key);
          ancestryEdges.push({ from: sn.id, to: tn.id });
        }
      }
    }
  }

  // 5 & 6. Collect and validate owned manifests
  const owned = collectOwnedManifests(ctx, diagnostics);
  const ownedBySha = new Map<string, OwnedManifest>();
  for (const m of owned) {
    ownedBySha.set(m.ownerSha, m);
  }

  // 7. Release reuse edges
  const reuseEdgeMap = new Map<string, { from: string; to: string; itemsByKey: Map<string, ReuseItem> }>();

  for (const [tSha, targetNodes] of nodesBySha) {
    const nearest = nearestUpstreamBySha.get(tSha) ?? [];
    const args = ['rev-list', tSha];
    if (nearest.length > 0) {
      args.push('--not', ...nearest);
    }
    const rangeOut = runGit(args, { cwd: repoDir, env, allowFail: true }).stdout;
    const rangeShas = rangeOut.split(/\r?\n/).filter(Boolean);

    for (const cSha of rangeShas) {
      const manifest = ownedBySha.get(cSha);
      if (!manifest) continue;
      for (const item of manifest.items) {
        const matches = nodesBySha.get(item.sourceSha) ?? [];
        if (matches.length === 0) {
          for (const tn of targetNodes) {
            diagnostics.push({
              code: 'UNPUBLISHED_SOURCE',
              target: item.target,
              sourceSha: item.sourceSha,
              sourcePath: item.sourcePath,
              release: tn.tag,
            });
          }
          continue;
        }

        let selectedSource: ReleaseNode | null = null;
        if (item.sourceTag) {
          const tagged = matches.find((n) => n.tag === item.sourceTag);
          if (!tagged) {
            diagnostics.push({
              code: 'TAG_TARGET_MISMATCH',
              sourceTag: item.sourceTag,
              sourceSha: item.sourceSha,
              target: item.target,
              ownerSha: item.ownerSha,
            });
            continue;
          }
          selectedSource = tagged;
        } else if (matches.length > 1) {
          diagnostics.push({
            code: 'AMBIGUOUS_SOURCE_TAG',
            sourceSha: item.sourceSha,
            target: item.target,
            candidates: matches.map((n) => n.tag),
          });
          continue;
        } else {
          selectedSource = matches[0]!;
        }

        for (const tn of targetNodes) {
          if (selectedSource.id === tn.id) continue;
          const edgeKey = `${selectedSource.id}\0${tn.id}`;
          let edge = reuseEdgeMap.get(edgeKey);
          if (!edge) {
            edge = { from: selectedSource.id, to: tn.id, itemsByKey: new Map() };
            reuseEdgeMap.set(edgeKey, edge);
          }
          const itemKey = `${item.ownerSha}\0${item.target}`;
          if (!edge.itemsByKey.has(itemKey)) {
            edge.itemsByKey.set(itemKey, item);
          }
        }
      }
    }
  }

  // 8. Output order
  const sortByIndices = (a: { from: string; to: string }, b: { from: string; to: string }): number => {
    const fa = nodeIndexById.get(a.from) ?? 0;
    const fb = nodeIndexById.get(b.from) ?? 0;
    if (fa !== fb) return fa - fb;
    const ta = nodeIndexById.get(a.to) ?? 0;
    const tb = nodeIndexById.get(b.to) ?? 0;
    return ta - tb;
  };

  ancestryEdges.sort(sortByIndices);
  const reuseEdges: ReuseEdge[] = [...reuseEdgeMap.values()]
    .map((e) => ({
      from: e.from,
      to: e.to,
      items: [...e.itemsByKey.values()],
    }))
    .sort(sortByIndices);

  return {
    nodes,
    ancestryEdges,
    reuseEdges,
    diagnostics: sortDiagnostics(diagnostics),
  };
}

function escapeMermaidLabel(label: string): string {
  return label
    .replace(/\r?\n/g, ' ')
    .replace(/"/g, '#quot;')
    .replace(/\(/g, '#40;')
    .replace(/\)/g, '#41;');
}

export function toMermaidReleaseGraph(graph: ReleaseGraph): string {
  const lines: string[] = [
    'flowchart LR',
    '%% --> nearest upstream release (git ancestry)',
    '%% -.-> LFS asset reuse',
  ];
  for (const n of graph.nodes) {
    lines.push(`  ${n.id}["${escapeMermaidLabel(n.tag)}"]`);
  }
  for (const e of graph.ancestryEdges) {
    lines.push(`  ${e.from} --> ${e.to}`);
  }
  for (const e of graph.reuseEdges) {
    lines.push(`  ${e.from} -.-> ${e.to}`);
  }
  return `${lines.join('\n')}\n`;
}
