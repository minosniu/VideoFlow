import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
// @ts-expect-error runtime ESM import of browser module
import { createCartState } from '../../src/gui/cart-state.js';
// @ts-expect-error runtime ESM import of browser module
import { ensureHeadUnchanged, headTargetActions } from '../../src/gui/readonly-view.js';

describe('v0.5.25 T3: Shared H-target rule (G8)', () => {
  const H = '5'.repeat(40);
  const A = '2'.repeat(40);
  const B = '3'.repeat(40);
  const head = {
    sha: H,
    status: 'ok',
    assets: new Map([
      ['shots/intro.mp4', { oid: 'c'.repeat(64), size: 300 }],
      ['shots/same.mp4', { oid: 's'.repeat(64), size: 100 }],
    ]),
    invalid: new Set(['shots/bad.mp4']),
  };

  it('G8: headTargetActions uses H target OID even when A != H', () => {
    const act = headTargetActions({
      source: { sha: B, path: 'shots/intro.mp4', oid: 'b'.repeat(64), localAvailable: true, baseOid: 'a'.repeat(64) },
      head,
      readOnly: false,
    });
    assert.equal(act.canReplace, true);
    assert.equal(act.canCopy, true);
    assert.deepEqual(act.target, {
      headSha: H,
      expectedOid: 'c'.repeat(64),
      oldSize: 300,
    });
    // Ensure A != H is not confused with HEAD
    assert.notEqual(A, H);
  });

  it('G8: headTargetActions covers readOnly, HEAD_UNKNOWN, missingLocal, TARGET_INVALID, HEAD drop, add, inUse', () => {
    assert.equal(headTargetActions({ source: { sha: B, path: 'x.mp4', oid: '1'.repeat(64) }, head, readOnly: true }).disabledReason, 'READ_ONLY');
    assert.equal(headTargetActions({ source: { sha: B, path: 'x.mp4', oid: '1'.repeat(64) }, head: { sha: '', status: 'loading' } }).disabledReason, 'HEAD_UNKNOWN');
    assert.equal(headTargetActions({ source: { sha: B, path: 'x.mp4', oid: '1'.repeat(64), localAvailable: false }, head }).label, 'missingLocal');
    assert.equal(headTargetActions({ source: { sha: B, path: 'shots/bad.mp4', oid: '1'.repeat(64), localAvailable: true }, head }).disabledReason, 'TARGET_INVALID');
    assert.equal(headTargetActions({ source: { sha: H, path: 'shots/intro.mp4', oid: 'c'.repeat(64), localAvailable: true }, head }).canDrop, true);
    assert.equal(headTargetActions({ source: { sha: B, path: 'shots/new.mp4', oid: 'n'.repeat(64), localAvailable: true }, head }).canAdd, true);
    assert.equal(headTargetActions({ source: { sha: B, path: 'shots/same.mp4', oid: 's'.repeat(64), localAvailable: true }, head }).label, 'inUse');
  });

  it('G8: ensureHeadUnchanged detects moved HEAD, empty head, and revision failure', async () => {
    assert.deepEqual(await ensureHeadUnchanged(async () => ({ headSha: H }), ''), { ok: false, reason: 'HEAD_EMPTY' });
    assert.deepEqual(await ensureHeadUnchanged(async () => ({ headSha: H }), H), { ok: true });
    assert.deepEqual(await ensureHeadUnchanged(async () => ({ headSha: B }), H), { ok: false, reason: 'HEAD_CHANGED', headSha: B });
    assert.deepEqual(await ensureHeadUnchanged(async () => { throw new Error('net'); }, H), { ok: false, reason: 'REVISION_FAILED' });
  });

  it('G8: reconcileDropsWithHead marks replace as HEAD_CHANGED before OID check and keeps expectedOid', () => {
    const cart = createCartState({ workspaceId: 'ws', storage: null });
    cart.addReplace({
      path: 'shots/intro.mp4',
      expectedOid: 'c'.repeat(64),
      oldSize: 300,
      headSha: H,
      sourceSha: B,
      sourcePath: 'shots/intro.mp4',
      oid: 'b'.repeat(64),
      size: 200,
      kind: 'video',
      localAvailable: true,
    });
    const newHead = '9'.repeat(40);
    const res = cart.reconcileDropsWithHead(newHead, [{ path: 'shots/intro.mp4', oid: 'c'.repeat(64) }]);
    assert.equal(res.invalid, 1);
    const [rep] = cart.replaces();
    assert.equal(rep.invalid, true);
    assert.equal(rep.invalidReason, 'HEAD_CHANGED');
    assert.equal(rep.expectedOid, 'c'.repeat(64));
  });
});
