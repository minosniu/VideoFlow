/**
 * Pure ES module for commit graph lane layout and colour assignment.
 * Input:
 *   snapshots: array of commits in --topo-order with { sha, parents: string[] }.
 *   options: { headSha?: string | null }.
 * Output:
 *   { rows, segments, lines, width, mainlineConfirmed, headIndex }
 */

export const GRAPH_PALETTE = {
  blue: '#58a6ff',
  orange: '#f0883e',
  purple: '#bc8cff',
  cyan: '#39c5cf',
  pink: '#f778ba',
  yellow: '#e3b341',
};

const SIDE_COLOR_ORDER = ['purple', 'cyan', 'pink', 'yellow'];
const FALLBACK_COLOR_ORDER = ['orange', 'purple', 'cyan', 'pink', 'yellow'];

/**
 * @param {Array<{ sha: string, parents?: string[] }>} snapshots
 * @param {{ headSha?: string | null }} [options]
 */
export function layoutGraph(snapshots, options = {}) {
  const list = Array.isArray(snapshots) ? snapshots : [];
  if (list.length === 0) {
    return {
      rows: [],
      segments: [],
      lines: [],
      width: 0,
      mainlineConfirmed: false,
      headIndex: -1,
    };
  }

  const bySha = new Map();
  const known = new Set();
  for (let i = 0; i < list.length; i++) {
    const s = list[i];
    bySha.set(s.sha, s);
    known.add(s.sha);
  }

  const requestedHead = options && typeof options.headSha === 'string' && options.headSha.length > 0
    ? options.headSha
    : null;
  const headIndex = requestedHead ? list.findIndex((s) => s.sha === requestedHead) : -1;
  const mainlineConfirmed = headIndex !== -1;

  // Determine the seed SHA for the main line (first-parent chain).
  const mainSeedSha = mainlineConfirmed ? requestedHead : list[0].sha;
  const mainlineSet = new Set();
  {
    let cur = mainSeedSha;
    while (cur && !mainlineSet.has(cur) && bySha.has(cur)) {
      mainlineSet.add(cur);
      const node = bySha.get(cur);
      const parents = Array.isArray(node.parents) ? node.parents : [];
      cur = parents.length > 0 && known.has(parents[0]) ? parents[0] : null;
    }
  }

  const MAIN_LINE_ID = 0;
  let nextLineId = 1;

  /** @type {Map<number, { id: number, colorId: string, startRow: number, endRow: number, bends: Array<{ row: number, fromLane: number, toLane: number }>, openedByMainAtRow: number, openedByMainParentIdx: number, lanesByRow: Map<number, number> }>} */
  const lineMap = new Map();
  const ensureLine = (id, rowIdx) => {
    let info = lineMap.get(id);
    if (!info) {
      info = {
        id,
        colorId: id === MAIN_LINE_ID ? 'blue' : '',
        startRow: rowIdx,
        endRow: rowIdx,
        bends: [],
        openedByMainAtRow: -1,
        openedByMainParentIdx: -1,
        lanesByRow: new Map(),
      };
      lineMap.set(id, info);
    } else {
      if (rowIdx < info.startRow) info.startRow = rowIdx;
      if (rowIdx > info.endRow) info.endRow = rowIdx;
    }
    return info;
  };

  /** @type {Array<{ sha: string, lineId: number } | null>} */
  let lanes = [{ sha: mainSeedSha, lineId: MAIN_LINE_ID }];
  ensureLine(MAIN_LINE_ID, mainlineConfirmed ? headIndex : 0);

  const rows = [];
  const segments = [];
  let maxWidth = 1;

  const allocFreeLane = (slot, targetLanes, reserveLane0, excludedLanes = null) => {
    const start = reserveLane0 ? 1 : 0;
    for (let i = start; i < targetLanes.length; i++) {
      if (targetLanes[i] === null && (!excludedLanes || !excludedLanes.has(i))) {
        targetLanes[i] = slot;
        return i;
      }
    }
    while (targetLanes.length < start) {
      targetLanes.push(null);
    }
    let idx = targetLanes.length;
    while (excludedLanes && excludedLanes.has(idx)) {
      targetLanes.push(null);
      idx++;
    }
    targetLanes.push(slot);
    return idx;
  };

  const findLaneOfSha = (targetLanes, sha) => {
    for (let i = 0; i < targetLanes.length; i++) {
      if (targetLanes[i] && targetLanes[i].sha === sha) return i;
    }
    return -1;
  };

  for (let r = 0; r < list.length; r++) {
    const snap = list[r];
    const isMainline = mainlineSet.has(snap.sha);
    const parents = Array.isArray(snap.parents) ? snap.parents : [];

    // Locate or allocate the lane for snap.sha
    let lane = -1;
    let lineId = -1;
    if (isMainline) {
      lane = 0;
      lineId = MAIN_LINE_ID;
      // If another lane already held snap.sha, it converges here (cleared below).
      if (!lanes[0] || lanes[0].sha !== snap.sha) {
        lanes[0] = { sha: snap.sha, lineId: MAIN_LINE_ID };
      }
    } else {
      lane = findLaneOfSha(lanes, snap.sha);
      if (lane !== -1) {
        lineId = lanes[lane].lineId;
      } else {
        lineId = nextLineId++;
        lane = allocFreeLane({ sha: snap.sha, lineId }, lanes, Boolean(lanes[0] && lanes[0].lineId === MAIN_LINE_ID));
      }
    }

    const rowLineInfo = ensureLine(lineId, r);
    rowLineInfo.lanesByRow.set(r, lane);

    rows.push({
      sha: snap.sha,
      lane,
      lineId,
      colorId: isMainline ? 'blue' : '',
      isMainline,
    });

    if (lane + 1 > maxWidth) maxWidth = lane + 1;

    // Build nextLanes by preserving all pass-through slots except those matching snap.sha.
    /** @type {Array<{ sha: string, lineId: number } | null>} */
    const nextLanes = lanes.map((slot) => (slot && slot.sha === snap.sha ? null : slot));

    // Reserve lane 0 for the main line whenever the main line is active or this row is on the main line
    // (even when its first parent is missing/dangling, so side lines never steal lane 0).
    const reserveLane0 =
      Boolean(nextLanes[0] && nextLanes[0].lineId === MAIN_LINE_ID) || isMainline;

    // Track temporary lanes allocated for dangling stubs in this transition so they don't collide.
    const stubUsed = new Set();

    // Record outgoing edges from (r, lane).
    for (let idx = 0; idx < parents.length; idx++) {
      const parent = parents[idx];
      const dangling = !known.has(parent);

      if (dangling) {
        let stubLane = -1;
        // A first-parent dangling edge may use the node's own lane if free below.
        if (idx === 0 && !nextLanes[lane] && !stubUsed.has(lane)) {
          stubLane = lane;
        } else {
          // Pick a free lane not occupied in nextLanes or already used by another stub.
          for (let i = reserveLane0 ? 1 : 0; i < nextLanes.length; i++) {
            if (nextLanes[i] === null && !stubUsed.has(i)) {
              stubLane = i;
              break;
            }
          }
          if (stubLane === -1) {
            let candidate = Math.max(nextLanes.length, reserveLane0 ? 1 : 0);
            while (stubUsed.has(candidate)) candidate++;
            stubLane = candidate;
          }
        }
        stubUsed.add(stubLane);
        if (stubLane + 1 > maxWidth) maxWidth = stubLane + 1;

        segments.push({
          lineId,
          colorId: isMainline ? 'blue' : '',
          fromRow: r,
          fromLane: lane,
          toRow: r + 1,
          toLane: stubLane,
          kind: 'dangling',
          parent,
          parentIndex: idx + 1,
        });
        continue;
      }

      const existing = findLaneOfSha(nextLanes, parent);

      if (idx === 0) {
        if (isMainline) {
          // Main-line node keeps its first parent in lane 0 even if another lane tracks it.
          nextLanes[0] = { sha: parent, lineId: MAIN_LINE_ID };
          ensureLine(MAIN_LINE_ID, r + 1);
          segments.push({
            lineId: MAIN_LINE_ID,
            colorId: 'blue',
            fromRow: r,
            fromLane: lane,
            toRow: r + 1,
            toLane: 0,
            kind: 'solid',
            parent,
            parentIndex: 1,
          });
        } else if (existing !== -1 && existing !== lane) {
          const targetLineId = nextLanes[existing].lineId;
          rowLineInfo.bends.push({ row: r, fromLane: lane, toLane: existing });
          segments.push({
            lineId,
            colorId: '',
            fromRow: r,
            fromLane: lane,
            toRow: r + 1,
            toLane: existing,
            kind: 'solid',
            parent,
            parentIndex: 1,
          });
        } else {
          nextLanes[lane] = { sha: parent, lineId };
          ensureLine(lineId, r + 1);
          segments.push({
            lineId,
            colorId: '',
            fromRow: r,
            fromLane: lane,
            toRow: r + 1,
            toLane: lane,
            kind: 'solid',
            parent,
            parentIndex: 1,
          });
        }
      } else {
        if (existing !== -1) {
          const targetLineId = nextLanes[existing].lineId;
          ensureLine(targetLineId, r + 1);
          segments.push({
            lineId: targetLineId,
            colorId: '',
            fromRow: r,
            fromLane: lane,
            toRow: r + 1,
            toLane: existing,
            kind: 'solid',
            parent,
            parentIndex: idx + 1,
          });
        } else {
          const newLineId = nextLineId++;
          const newLane = allocFreeLane({ sha: parent, lineId: newLineId }, nextLanes, reserveLane0, stubUsed);
          const newLineInfo = ensureLine(newLineId, r);
          newLineInfo.endRow = Math.max(newLineInfo.endRow, r + 1);
          if (isMainline) {
            newLineInfo.openedByMainAtRow = r;
            newLineInfo.openedByMainParentIdx = idx;
          }
          if (newLane !== lane) {
            newLineInfo.bends.push({ row: r, fromLane: lane, toLane: newLane });
          }
          newLineInfo.lanesByRow.set(r + 1, newLane);
          if (newLane + 1 > maxWidth) maxWidth = newLane + 1;
          segments.push({
            lineId: newLineId,
            colorId: '',
            fromRow: r,
            fromLane: lane,
            toRow: r + 1,
            toLane: newLane,
            kind: 'solid',
            parent,
            parentIndex: idx + 1,
          });
        }
      }
    }

    // Emit pass-through segments for every occupied lane in lanes that was not snap.sha.
    for (let i = 0; i < lanes.length; i++) {
      const slot = lanes[i];
      if (!slot) continue;
      if (slot.sha === snap.sha) {
        // Duplicate lane converging into snap.sha's lane
        if (i !== lane) {
          const dupLineInfo = ensureLine(slot.lineId, r + 1);
          dupLineInfo.bends.push({ row: r, fromLane: i, toLane: lane });
          segments.push({
            lineId: slot.lineId,
            colorId: slot.lineId === MAIN_LINE_ID ? 'blue' : '',
            fromRow: r,
            fromLane: i,
            toRow: r + 1,
            toLane: lane,
            kind: 'solid',
          });
        }
        continue;
      }

      // Do not draw a pass-through segment for the main line before HEAD actually appears.
      if (slot.lineId === MAIN_LINE_ID && mainlineConfirmed && r < headIndex) {
        continue;
      }

      // Pass-through lane: keep in nextLanes at the same index (unless merged into lane 0 by mainline).
      const targetLane = nextLanes[i] && nextLanes[i].sha === slot.sha ? i : findLaneOfSha(nextLanes, slot.sha);
      if (targetLane !== -1) {
        const ptInfo = ensureLine(slot.lineId, r + 1);
        ptInfo.lanesByRow.set(r + 1, targetLane);
        if (targetLane !== i) {
          ptInfo.bends.push({ row: r, fromLane: i, toLane: targetLane });
        }
        segments.push({
          lineId: slot.lineId,
          colorId: slot.lineId === MAIN_LINE_ID ? 'blue' : '',
          fromRow: r,
          fromLane: i,
          toRow: r + 1,
          toLane: targetLane,
          kind: 'solid',
        });
      }
    }

    // Trim trailing nulls
    while (nextLanes.length > 0 && nextLanes[nextLanes.length - 1] === null) {
      nextLanes.pop();
    }

    if (nextLanes.length > maxWidth) maxWidth = nextLanes.length;
    lanes = nextLanes;
  }

  // Second pass: deterministic colour assignment.
  const allLines = Array.from(lineMap.values());

  // 1. Main line is always blue.
  const mainLine = lineMap.get(MAIN_LINE_ID);
  if (mainLine) mainLine.colorId = 'blue';

  // 2. First new side line opened along the main line gets reserved orange.
  let orangeLineId = -1;
  const mainOpened = allLines
    .filter((l) => l.id !== MAIN_LINE_ID && l.openedByMainAtRow !== -1)
    .sort((a, b) =>
      a.openedByMainAtRow !== b.openedByMainAtRow
        ? a.openedByMainAtRow - b.openedByMainAtRow
        : a.openedByMainParentIdx - b.openedByMainParentIdx
    );
  if (mainOpened.length > 0) {
    orangeLineId = mainOpened[0].id;
    mainOpened[0].colorId = 'orange';
  }

  // Helper: check if two lines occupy adjacent lanes in any overlapping row.
  const isAdjacentOverlap = (a, b) => {
    for (const [row, laneA] of a.lanesByRow.entries()) {
      const laneB = b.lanesByRow.get(row);
      if (laneB !== undefined && Math.abs(laneA - laneB) === 1) {
        return true;
      }
    }
    return false;
  };

  // Helper: check if two lines share the same lane immediately before/after.
  const isSameLaneNeighbor = (a, b) => {
    for (const [row, laneA] of a.lanesByRow.entries()) {
      const laneBPrev = b.lanesByRow.get(row - 1);
      const laneBNext = b.lanesByRow.get(row + 1);
      if (laneBPrev === laneA || laneBNext === laneA) return true;
    }
    return false;
  };

  // 3. Assign remaining lines in startRow order (tie-break by id).
  const remaining = allLines
    .filter((l) => l.id !== MAIN_LINE_ID && l.id !== orangeLineId)
    .sort((a, b) => (a.startRow !== b.startRow ? a.startRow - b.startRow : a.id - b.id));

  for (const line of remaining) {
    const adjColors = new Set();
    const sameLaneColors = new Set();
    for (const other of allLines) {
      if (other.id === line.id || !other.colorId) continue;
      if (isAdjacentOverlap(line, other)) adjColors.add(other.colorId);
      if (isSameLaneNeighbor(line, other)) sameLaneColors.add(other.colorId);
    }

    let chosen = null;
    for (const c of SIDE_COLOR_ORDER) {
      if (!adjColors.has(c) && !sameLaneColors.has(c)) {
        chosen = c;
        break;
      }
    }
    if (!chosen) {
      for (const c of FALLBACK_COLOR_ORDER) {
        if (!adjColors.has(c)) {
          chosen = c;
          break;
        }
      }
    }
    line.colorId = chosen || SIDE_COLOR_ORDER[0];
  }

  // Stamp resolved colour IDs onto rows and segments.
  for (const row of rows) {
    row.colorId = lineMap.get(row.lineId)?.colorId || 'purple';
  }
  for (const seg of segments) {
    seg.colorId = lineMap.get(seg.lineId)?.colorId || 'purple';
  }

  const lines = allLines.map((l) => ({
    id: l.id,
    colorId: l.colorId,
    startRow: l.startRow,
    endRow: l.endRow,
    bends: l.bends,
  }));

  return {
    rows,
    segments,
    lines,
    width: maxWidth,
    mainlineConfirmed,
    headIndex,
  };
}

/**
 * Greedy interval-based lane allocator for dashed reuse edges drawn in a
 * corridor to the left of the commit lanes.
 *
 * @param {Map<string, number> | Record<string, number>} rowsIndexBySha
 * @param {Array<{ from: string, to: string, dangling?: boolean }>} edges
 * @returns {{ corridorLanes: number, paths: Array<{ fromRow: number, toRow: number, corridorLane: number, edgeKey: string, dangling: boolean }> }}
 */
export function layoutReuseCorridor(rowsIndexBySha, edges) {
  const getRow = (sha) =>
    rowsIndexBySha instanceof Map ? rowsIndexBySha.get(sha) : rowsIndexBySha?.[sha];

  /** @type {Array<{ fromRow: number, toRow: number, minRow: number, maxRow: number, edgeKey: string, dangling: boolean }>} */
  const items = [];
  for (const e of edges ?? []) {
    const toRow = getRow(e.to);
    if (typeof toRow !== 'number') continue;
    const dangling = Boolean(e.dangling);
    const fromRow = dangling ? toRow : getRow(e.from);
    if (typeof fromRow !== 'number') continue;
    if (!dangling && fromRow === toRow) continue;
    const minRow = Math.min(fromRow, toRow);
    const maxRow = Math.max(fromRow, toRow);
    const edgeKey = `${e.from}->${e.to}${dangling ? ':dangling' : ''}`;
    items.push({ fromRow, toRow, minRow, maxRow, edgeKey, dangling });
  }

  // Sort by start row ascending, then span length ascending for tighter packing.
  items.sort((a, b) => {
    if (a.minRow !== b.minRow) return a.minRow - b.minRow;
    const spanA = a.maxRow - a.minRow;
    const spanB = b.maxRow - b.minRow;
    if (spanA !== spanB) return spanA - spanB;
    return a.edgeKey < b.edgeKey ? -1 : a.edgeKey > b.edgeKey ? 1 : 0;
  });

  /** @type {Array<Array<{ minRow: number, maxRow: number }>>} */
  const laneIntervals = [];
  /** @type {Array<{ fromRow: number, toRow: number, corridorLane: number, edgeKey: string, dangling: boolean }>} */
  const paths = [];

  for (const item of items) {
    let assigned = -1;
    for (let l = 0; l < laneIntervals.length; l++) {
      const overlaps = laneIntervals[l].some(
        (iv) => item.minRow <= iv.maxRow && item.maxRow >= iv.minRow,
      );
      if (!overlaps) {
        assigned = l;
        break;
      }
    }
    if (assigned === -1) {
      assigned = laneIntervals.length;
      laneIntervals.push([]);
    }
    laneIntervals[assigned].push({ minRow: item.minRow, maxRow: item.maxRow });
    paths.push({
      fromRow: item.fromRow,
      toRow: item.toRow,
      corridorLane: assigned,
      edgeKey: item.edgeKey,
      dangling: item.dangling,
    });
  }

  return { corridorLanes: laneIntervals.length, paths };
}

/**
 * Build a unified graph view model from raw commits and optional release graph data.
 * Pure function: never mutates inputs.
 *
 * @param {Array<{ sha: string, parents?: string[], subject?: string, refs?: string[] }>} commits
 * @param {{ nodes?: Array<{ id: string, tag: string, sha: string, tagOid?: string }>, ancestryEdges?: Array<{ from: string, to: string }>, reuseEdges?: Array<{ from: string, to: string, items?: Array<any> }>, diagnostics?: Array<any>, snapshotReuse?: { edges?: Array<{ from: string, to: string, dangling?: boolean, items?: Array<any> }>, diagnostics?: Array<any> } } | null} releaseData
 * @param {'all' | 'releases'} [filter]
 * @returns {{ commits: Array<{ sha: string, parents: string[], [k: string]: any }>, tagsBySha: Map<string, Array<{ tag: string, tagOid?: string }>>, reuseEdges: Array<any>, diagnostics: Array<any> }}
 */
export function buildUnifiedGraph(commits, releaseData, filter = 'all') {
  const inputCommits = Array.isArray(commits) ? commits : [];
  const nodes = Array.isArray(releaseData?.nodes) ? releaseData.nodes : [];

  /** @type {Map<string, string>} */
  const idToSha = new Map();
  /** @type {Map<string, Array<{ tag: string, tagOid?: string }>>} */
  const tagsBySha = new Map();

  for (const n of nodes) {
    if (!n || typeof n.id !== 'string' || typeof n.sha !== 'string') continue;
    idToSha.set(n.id, n.sha);
    let list = tagsBySha.get(n.sha);
    if (!list) {
      list = [];
      tagsBySha.set(n.sha, list);
    }
    const entry = { tag: n.tag };
    if (n.tagOid !== undefined) entry.tagOid = n.tagOid;
    list.push(entry);
  }

  if (filter === 'releases') {
    if (!releaseData) {
      return {
        commits: [],
        tagsBySha,
        reuseEdges: [],
        diagnostics: [],
      };
    }

    const visibleCommits = [];
    const visibleShas = new Set();
    /** @type {Map<string, string[]>} */
    const parentsBySha = new Map();

    for (const c of inputCommits) {
      if (tagsBySha.has(c.sha)) {
        visibleShas.add(c.sha);
        parentsBySha.set(c.sha, []);
        visibleCommits.push(c);
      }
    }

    for (const e of releaseData.ancestryEdges ?? []) {
      const fromSha = idToSha.get(e.from);
      const toSha = idToSha.get(e.to);
      if (!fromSha || !toSha) continue;
      if (!visibleShas.has(fromSha) || !visibleShas.has(toSha)) continue;
      if (fromSha === toSha) continue;
      const plist = parentsBySha.get(toSha);
      if (plist && !plist.includes(fromSha)) {
        plist.push(fromSha);
      }
    }

    const outCommits = visibleCommits.map((c) => ({
      ...c,
      parents: [...(parentsBySha.get(c.sha) ?? [])],
    }));

    /** @type {Map<string, { from: string, to: string, items: Array<any>, seenItems: Set<string> }>} */
    const mergedEdges = new Map();
    for (const e of releaseData.reuseEdges ?? []) {
      const fromSha = idToSha.get(e.from);
      const toSha = idToSha.get(e.to);
      if (!fromSha || !toSha) continue;
      if (!visibleShas.has(fromSha) || !visibleShas.has(toSha)) continue;
      if (fromSha === toSha) continue;
      const key = `${fromSha}\0${toSha}`;
      let merged = mergedEdges.get(key);
      if (!merged) {
        merged = { from: fromSha, to: toSha, items: [], seenItems: new Set() };
        mergedEdges.set(key, merged);
      }
      for (const it of e.items ?? []) {
        const itemKey = `${it.ownerSha ?? ''}\0${it.target ?? ''}`;
        if (!merged.seenItems.has(itemKey)) {
          merged.seenItems.add(itemKey);
          merged.items.push({ ...it });
        }
      }
    }

    const reuseEdges = Array.from(mergedEdges.values()).map(({ from, to, items }) => ({
      from,
      to,
      items,
    }));

    const diagnostics = Array.isArray(releaseData.diagnostics)
      ? releaseData.diagnostics.map((d) => ({ ...d }))
      : [];

    return {
      commits: outCommits,
      tagsBySha,
      reuseEdges,
      diagnostics,
    };
  }

  // 'all' mode
  const outCommits = inputCommits.map((c) => ({
    ...c,
    parents: Array.isArray(c.parents) ? [...c.parents] : [],
  }));

  const rawReuseEdges = Array.isArray(releaseData?.snapshotReuse?.edges)
    ? releaseData.snapshotReuse.edges
    : [];
  const reuseEdges = rawReuseEdges.map((e) => ({
    ...e,
    ...(Array.isArray(e.items) ? { items: e.items.map((it) => ({ ...it })) } : {}),
  }));

  const diagnostics = Array.isArray(releaseData?.snapshotReuse?.diagnostics)
    ? releaseData.snapshotReuse.diagnostics.map((d) => ({ ...d }))
    : [];

  return {
    commits: outCommits,
    tagsBySha,
    reuseEdges,
    diagnostics,
  };
}

/**
 * Pure helper to determine effective graph view state.
 *
 * @param {{ filter: 'all' | 'releases', releaseStatus: 'idle' | 'loading' | 'loaded' | 'error', releaseCount: number, visibleShas: Set<string> | string[], selectedSha: string }} input
 */
export function resolveGraphView({
  filter,
  releaseStatus,
  releaseCount,
  visibleShas,
  selectedSha,
}) {
  const tagsEnabled = releaseStatus === 'loaded';
  const effectiveFilter = filter === 'releases' && releaseStatus === 'loaded' ? 'releases' : 'all';
  const shaSet = visibleShas instanceof Set ? visibleShas : new Set(visibleShas ?? []);
  const selectionHidden = Boolean(
    effectiveFilter === 'releases' && selectedSha && !shaSet.has(selectedSha),
  );
  const showRetry = releaseStatus === 'error';
  const showEmptyReleases = effectiveFilter === 'releases' && releaseCount === 0;
  return {
    effectiveFilter,
    selectionHidden,
    tagsEnabled,
    showRetry,
    showEmptyReleases,
  };
}
