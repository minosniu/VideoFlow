import assert from 'node:assert/strict';
import path from 'node:path';
import { describe, it } from 'node:test';
import { pathToFileURL } from 'node:url';

const ROOT = process.cwd();
const compareStateUrl = pathToFileURL(path.join(ROOT, 'src', 'features', 'compare', 'index.js')).href;
const revisionSyncUrl = pathToFileURL(path.join(ROOT, 'src', 'features', 'graph', 'gui', 'index.js')).href;

const SHA_S = 'a'.repeat(40);
const SHA_H = 'b'.repeat(40);
const OID_1 = '1'.repeat(64);
const OID_2 = '2'.repeat(64);

describe('v0.5.26 compare state & poller ordering (A3)', () => {
  it('compareButtonState handles hidden, disabled-missing, and enabled', async () => {
    const { compareButtonState } = await import(compareStateUrl);
    const modifiedVideo = { kind: 'video', diffStatus: 'modified', localAvailable: true };

    assert.equal(compareButtonState({ isHead: true, headSha: SHA_H, asset: modifiedVideo }), 'hidden');
    assert.equal(compareButtonState({ isHead: false, headSha: '', asset: modifiedVideo }), 'hidden');
    assert.equal(
      compareButtonState({ isHead: false, headSha: SHA_H, asset: { ...modifiedVideo, kind: 'image' } }),
      'hidden',
    );
    assert.equal(
      compareButtonState({ isHead: false, headSha: SHA_H, asset: { ...modifiedVideo, diffStatus: 'same' } }),
      'hidden',
    );
    assert.equal(
      compareButtonState({ isHead: false, headSha: SHA_H, asset: { ...modifiedVideo, localAvailable: false } }),
      'disabled-missing',
    );
    assert.equal(compareButtonState({ isHead: false, headSha: SHA_H, asset: modifiedVideo }), 'enabled');
  });

  it('buildComparePair validates seq, SHAs, OIDs, and builds full-id pair', async () => {
    const { buildComparePair } = await import(compareStateUrl);
    const listCtx = { seq: 5, sha: SHA_S, headSha: SHA_H };
    const asset = { path: 'clips/a.mp4', oid: OID_1, baseOid: OID_2 };

    const ok = buildComparePair({ listCtx, asset, selectedSha: SHA_S, pageHead: SHA_H, assetSeq: 5 });
    assert.equal(ok.ok, true);
    assert.deepEqual(ok.history, { sha: SHA_S, path: 'clips/a.mp4', oid: OID_1 });
    assert.deepEqual(ok.current, { sha: SHA_H, path: 'clips/a.mp4', oid: OID_2 });

    assert.equal(
      buildComparePair({ listCtx, asset, selectedSha: SHA_S, pageHead: SHA_H, assetSeq: 6 }).ok,
      false,
    );
    assert.equal(
      buildComparePair({ listCtx, asset, selectedSha: SHA_H, pageHead: SHA_H, assetSeq: 5 }).ok,
      false,
    );
    assert.equal(
      buildComparePair({ listCtx, asset, selectedSha: SHA_S, pageHead: SHA_S, assetSeq: 5 }).ok,
      false,
    );
    assert.equal(
      buildComparePair({
        listCtx,
        asset: { ...asset, oid: OID_1, baseOid: OID_1 },
        selectedSha: SHA_S,
        pageHead: SHA_H,
        assetSeq: 5,
      }).ok,
      false,
    );
    assert.equal(
      buildComparePair({
        listCtx,
        asset: { ...asset, oid: 'short' },
        selectedSha: SHA_S,
        pageHead: SHA_H,
        assetSeq: 5,
      }).ok,
      false,
    );
  });

  it('checkProbeResponse requires 206, bytes 0-0/N, and length 1', async () => {
    const { checkProbeResponse } = await import(compareStateUrl);
    assert.equal(checkProbeResponse({ status: 206, contentRange: 'bytes 0-0/1024', byteLength: 1 }).ok, true);
    assert.equal(checkProbeResponse({ status: 200, contentRange: 'bytes 0-0/1024', byteLength: 1 }).ok, false);
    assert.equal(checkProbeResponse({ status: 206, contentRange: 'bytes 0-1/1024', byteLength: 1 }).ok, false);
    assert.equal(checkProbeResponse({ status: 206, contentRange: 'bytes 0-0/1024', byteLength: 0 }).ok, false);
  });

  it('createCompareController deduplicates same pair and aborts superseded pair', async () => {
    const { createCompareController } = await import(compareStateUrl);
    const ctrl = createCompareController();

    const t1 = ctrl.start('pair-1', ['k1', 'k2']);
    assert.ok(t1);
    assert.equal(ctrl.isCurrent(t1.token), true);
    assert.deepEqual(ctrl.pendingKeys(), ['k1', 'k2']);
    // Same pair in flight returns null
    assert.equal(ctrl.start('pair-1', ['k1', 'k2']), null);

    // New pair invalidates old token first, then aborts old signal
    const t2 = ctrl.start('pair-2', ['k3']);
    assert.ok(t2);
    assert.equal(ctrl.isCurrent(t1.token), false);
    assert.equal(t1.signal.aborted, true);
    assert.equal(ctrl.isCurrent(t2.token), true);
    assert.equal(t2.signal.aborted, false);

    ctrl.cancel();
    assert.equal(ctrl.isCurrent(t2.token), false);
    assert.equal(t2.signal.aborted, true);
    assert.deepEqual(ctrl.pendingKeys(), []);
  });

  it('createHeadTracker rejects stale tickets and poller forwards headSha + ticket', async () => {
    const { createHeadTracker } = await import(compareStateUrl);
    const { createRevisionPoller } = await import(revisionSyncUrl);
    const tracker = createHeadTracker();

    const t1 = tracker.begin();
    const t2 = tracker.begin();
    assert.equal(tracker.accept(t2), true);
    assert.equal(tracker.accept(t1), false);

    const t3 = tracker.begin();
    tracker.markListLoaded();
    assert.equal(tracker.accept(t3), false);

    const t4 = tracker.begin();
    assert.equal(tracker.accept(t4), true);

    const seen: Array<{ headSha: string | null; accepted: boolean }> = [];
    const poller = createRevisionPoller({
      getRevision: async () => ({
        ok: true,
        status: 200,
        json: async () => ({ revision: 'r1', headSha: SHA_H }),
      }),
      getBaseline: () => 'r1',
      beginHeadTicket: () => tracker.begin(),
      onHead: (headSha: string | null, ticket: number) => {
        seen.push({ headSha, accepted: tracker.accept(ticket) });
      },
      setInterval: () => 1,
      clearInterval: () => {},
      isVisible: () => true,
    });
    await poller.tick();
    assert.deepEqual(seen, [{ headSha: SHA_H, accepted: true }]);
  });

  it('hasHeadChanged does not false-trigger on HEAD view with same headSha (F1/F4)', async () => {
    const { hasHeadChanged } = await import(compareStateUrl);
    // No list loaded yet
    assert.equal(hasHeadChanged(null, SHA_H), false);
    // HEAD view: listCtx.headSha stores the page HEAD (not compareTo=null)
    const headListCtx = { seq: 1, sha: SHA_H, headSha: SHA_H, compareTo: null };
    assert.equal(hasHeadChanged(headListCtx, SHA_H), false);
    // HEAD actually moved while viewing HEAD
    assert.equal(hasHeadChanged(headListCtx, SHA_S), true);
    // Non-HEAD view with matching HEAD
    const histListCtx = { seq: 2, sha: SHA_S, headSha: SHA_H, compareTo: SHA_H };
    assert.equal(hasHeadChanged(histListCtx, SHA_H), false);
    // Non-HEAD view when HEAD disappears (null)
    assert.equal(hasHeadChanged(histListCtx, null), true);
  });
});
