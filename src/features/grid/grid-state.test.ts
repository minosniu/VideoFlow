import assert from 'node:assert/strict';
import path from 'node:path';
import { describe, it } from 'node:test';
import { pathToFileURL } from 'node:url';

const ROOT = process.cwd();
const gridStateUrl = pathToFileURL(path.join(ROOT, 'src', 'features', 'grid', 'grid-state.js')).href;

describe('v0.5.26 grid state (R1)', () => {
  it('single and batch add via planGridAdd without mutating state', async () => {
    const { createGridState, gridKey, planGridAdd } = await import(gridStateUrl);
    const grid = createGridState({ max: 4 });
    const a = { sha: 'a'.repeat(40), path: 'clips/a.mp4', oid: '1'.repeat(64) };
    const b = { sha: 'b'.repeat(40), path: 'clips/b.mp4', oid: '2'.repeat(64) };
    const c = { sha: 'c'.repeat(40), path: 'clips/c.mp4', oid: '3'.repeat(64) };
    const d = { sha: 'd'.repeat(40), path: 'clips/d.mp4', oid: '4'.repeat(64) };

    assert.equal(grid.add(a).ok, true);
    assert.deepEqual(grid.keys(), [gridKey(a)]);

    // Single duplicate
    const dupPlan = planGridAdd(grid.keys(), [a], 4);
    assert.equal(dupPlan.need, 0);
    assert.equal(dupPlan.present.length, 1);
    assert.equal(dupPlan.reason, 'duplicate');

    // Batch de-duplicates inputs and filters existing
    const batchPlan = planGridAdd(grid.keys(), [a, b, b], 4);
    assert.equal(batchPlan.toAdd.length, 1);
    assert.equal(batchPlan.toAdd[0].key, gridKey(b));
    assert.equal(batchPlan.present.length, 1);
    assert.equal(batchPlan.free, 3);
    assert.equal(batchPlan.need, 1);
    assert.equal(batchPlan.reason, null);

    // Batch where all are already present
    const allPresent = planGridAdd(grid.keys(), [a, a], 4);
    assert.equal(allPresent.need, 0);
    assert.equal(allPresent.reason, 'all-present');

    // Insufficient capacity for batch
    grid.add(b);
    grid.add(c);
    assert.equal(grid.size(), 3);
    const e = { sha: 'e'.repeat(40), path: 'clips/e.mp4', oid: '5'.repeat(64) };
    const insuf = planGridAdd(grid.keys(), [d, e], 4);
    assert.equal(insuf.free, 1);
    assert.equal(insuf.need, 2);
    assert.equal(insuf.reason, 'insufficient');
    // Single add when full
    grid.add(d);
    const full = planGridAdd(grid.keys(), [e], 4);
    assert.equal(full.free, 0);
    assert.equal(full.need, 1);
    assert.equal(full.reason, 'full');
    assert.equal(grid.size(), 4);
  });

  it('remove and close isolate each release step error and continue', async () => {
    const { createPlayerTable, gridKey } = await import(gridStateUrl);
    const logged: Array<{ key: string; step: string; error: unknown }> = [];
    const table = createPlayerTable({
      logError: (entry: { key: string; step: string; error: unknown }) => logged.push(entry),
    });

    const a = { sha: 'a'.repeat(40), path: 'clips/a.mp4', oid: '1'.repeat(64) };
    const b = { sha: 'b'.repeat(40), path: 'clips/b.mp4', oid: '2'.repeat(64) };
    const instA = { key: gridKey(a), ...a, mounted: true, releasing: false };
    const instB = { key: gridKey(b), ...b, mounted: true, releasing: false };
    table.set(instA.key, instA);
    table.set(instB.key, instB);

    const calls: string[] = [];
    const res = table.release(instA, {
      removeMember: () => {
        calls.push('removeMember');
        throw new Error('member fail');
      },
      removeNode: () => {
        calls.push('removeNode');
      },
      unbind: () => {
        calls.push('unbind');
        throw new Error('unbind fail');
      },
      pause: () => {
        calls.push('pause');
      },
      clearSrc: () => {
        calls.push('clearSrc');
      },
      load: () => {
        calls.push('load');
      },
    });

    assert.equal(res.released, true);
    assert.equal(res.errors.length, 2);
    assert.deepEqual(logged.map((l) => l.step), ['removeMember', 'unbind']);
    assert.deepEqual(calls, ['removeMember', 'removeNode', 'unbind', 'pause', 'clearSrc', 'load']);
    assert.equal(instA.releasing, true);
    assert.equal(instA.mounted, false);
    assert.equal(table.has(instA.key), false);
    assert.equal(table.has(instB.key), true);

    // Calling release twice is a no-op
    const res2 = table.release(instA, { pause: () => calls.push('pause-again') });
    assert.equal(res2.released, false);
    assert.equal(calls.includes('pause-again'), false);

    // releaseAll releases remaining instances
    const allRes = table.releaseAll(table.values(), {
      pause: () => calls.push('pause-b'),
    });
    assert.equal(allRes.releasedCount, 1);
    assert.equal(table.size(), 0);
  });

  it('commitBatch rolls back only batch instances on failure', async () => {
    const { commitBatch, createGridState, createPlayerTable, gridKey } = await import(gridStateUrl);
    const grid = createGridState({ max: 4 });
    const table = createPlayerTable();

    const existing = { sha: '0'.repeat(40), path: 'clips/old.mp4', oid: '0'.repeat(64) };
    const oldInst = { key: gridKey(existing), ...existing, mounted: true, releasing: false };
    grid.add(existing);
    table.set(oldInst.key, oldInst);

    const a = { sha: 'a'.repeat(40), path: 'clips/a.mp4', oid: '1'.repeat(64) };
    const b = { sha: 'b'.repeat(40), path: 'clips/b.mp4', oid: '2'.repeat(64) };
    const instA = { key: gridKey(a), ...a, mounted: false, releasing: false };
    const instB = { key: gridKey(b), ...b, mounted: false, releasing: false };

    const released: string[] = [];
    const res = commitBatch({
      grid,
      table,
      batch: [instA, instB],
      mountAll: () => {
        throw new Error('mount boom');
      },
      releaseOps: {
        removeNode: (inst: { key: string }) => released.push(inst.key),
      },
    });

    assert.equal(res.ok, false);
    assert.deepEqual(released, [instA.key, instB.key]);
    assert.equal(grid.size(), 1);
    assert.equal(grid.has(oldInst.key), true);
    assert.equal(table.isLive(oldInst.key, oldInst), true);
    assert.equal(table.has(instA.key), false);
    assert.equal(table.has(instB.key), false);
  });

  it('re-add same video invalidates old instance in isLive()', async () => {
    const { createPlayerTable, gridKey } = await import(gridStateUrl);
    const table = createPlayerTable();
    const item = { sha: 'a'.repeat(40), path: 'clips/a.mp4', oid: '1'.repeat(64) };
    const key = gridKey(item);
    const oldInst = { key, ...item, mounted: true, releasing: false };
    table.set(key, oldInst);
    assert.equal(table.isLive(key, oldInst), true);

    table.release(oldInst, {});
    assert.equal(table.isLive(key, oldInst), false);

    const newInst = { key, ...item, mounted: true, releasing: false };
    table.set(key, newInst);
    assert.equal(table.isLive(key, oldInst), false);
    assert.equal(table.isLive(key, newInst), true);
  });
});
