/**
 * Pure ES module for commit graph lane layout.
 * Input: array of snapshots in --topo-order with { sha, parents: string[] }.
 * Output: per row { sha, lane, lanesBefore, lanesAfter, edges: [{ fromLane, toLane, parent, parentIndex, dangling }] }.
 */
export function layoutGraph(snapshots) {
  const known = new Set(snapshots.map((s) => s.sha));
  /** @type {Array<string | null>} */
  let lanes = [];
  const rows = [];

  const allocFreeLane = (sha) => {
    const emptyIdx = lanes.indexOf(null);
    if (emptyIdx !== -1) {
      lanes[emptyIdx] = sha;
      return emptyIdx;
    }
    lanes.push(sha);
    return lanes.length - 1;
  };

  for (const snap of snapshots) {
    const lanesBefore = lanes.slice();
    let lane = lanes.indexOf(snap.sha);
    if (lane === -1) {
      lane = allocFreeLane(snap.sha);
    }

    // Reserve next lane state: clear duplicate slots pointing to snap.sha
    const nextLanes = lanes.slice();
    for (let i = 0; i < nextLanes.length; i++) {
      if (nextLanes[i] === snap.sha) {
        nextLanes[i] = null;
      }
    }

    const edges = [];
    const parents = Array.isArray(snap.parents) ? snap.parents : [];

    for (let idx = 0; idx < parents.length; idx++) {
      const parent = parents[idx];
      const dangling = !known.has(parent);
      const existing = nextLanes.indexOf(parent);

      if (dangling) {
        edges.push({ fromLane: lane, toLane: lane, parent, parentIndex: idx + 1, dangling: true });
        continue;
      }

      let toLane;
      if (idx === 0) {
        if (existing !== -1 && existing !== lane) {
          toLane = existing;
        } else {
          nextLanes[lane] = parent;
          toLane = lane;
        }
      } else if (existing !== -1) {
        toLane = existing;
      } else {
        const emptyIdx = nextLanes.indexOf(null);
        if (emptyIdx !== -1) {
          nextLanes[emptyIdx] = parent;
          toLane = emptyIdx;
        } else {
          nextLanes.push(parent);
          toLane = nextLanes.length - 1;
        }
      }
      edges.push({ fromLane: lane, toLane, parent, parentIndex: idx + 1, dangling: false });
    }

    // Trim trailing nulls
    while (nextLanes.length > 0 && nextLanes[nextLanes.length - 1] === null) {
      nextLanes.pop();
    }

    lanes = nextLanes;
    rows.push({
      sha: snap.sha,
      lane,
      lanesBefore,
      lanesAfter: lanes.slice(),
      edges,
    });
  }

  return rows;
}
