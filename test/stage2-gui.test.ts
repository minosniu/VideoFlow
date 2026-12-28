import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';

describe('Stage 2 GUI modules and i18n', () => {
  it('pickBranchRef skips refs/* decorations', async () => {
    const { pickBranchRef } = await import(path.resolve('dist/gui/checkout-state.js'));
    assert.equal(pickBranchRef(['refs/multica/local-state/agent/a/b', 'refs/videoflow/sources/abc']), null);
    assert.equal(pickBranchRef(['refs/multica/x', 'HEAD -> main']), 'main');
    assert.equal(pickBranchRef(['tag: v1.0.0', 'feat/demo']), 'feat/demo');
  });

  it('deep-link parses, resolves, and builds URL search strings', async () => {
    const { parseDeepLink, resolveInitialSelection, buildDeepLinkSearch } = await import(
      path.resolve('dist/gui/deep-link.js')
    );
    const shaA = 'a'.repeat(40);
    const shaB = 'b'.repeat(40);
    const parsed = parseDeepLink(`?sha=${shaA.toUpperCase()}&filter=releases`);
    assert.deepEqual(parsed, { sha: shaA, invalidSha: false, filter: 'releases' });

    const invalid = parseDeepLink('?sha=not-a-sha&filter=bogus');
    assert.deepEqual(invalid, { sha: null, invalidSha: true, filter: null });

    assert.deepEqual(resolveInitialSelection(invalid, [{ sha: shaA }], shaB), {
      sha: shaB,
      warning: 'deeplink.invalidSha',
    });
    assert.deepEqual(resolveInitialSelection(parsed, [{ sha: shaB }], shaB), {
      sha: shaB,
      warning: 'deeplink.missingSha',
    });
    assert.deepEqual(resolveInitialSelection(parsed, [{ sha: shaA }, { sha: shaB }], shaB), {
      sha: shaA,
      warning: null,
    });
    assert.equal(buildDeepLinkSearch({ sha: shaA, filter: 'releases' }), `?sha=${shaA}&filter=releases`);
  });

  it('read-only view helpers disable writes and switch release modal', async () => {
    const { cartButtonState, releaseModalView, canCheckout } = await import(
      path.resolve('dist/gui/readonly-view.js')
    );
    assert.deepEqual(cartButtonState({ checkedCount: 2, hasMissing: false, readOnly: true }), {
      applyDisabled: true,
      saveDisabled: true,
      saveDisabledReason: 'READ_ONLY',
    });
    assert.deepEqual(cartButtonState({ checkedCount: 2, hasMissing: false, readOnly: false }), {
      applyDisabled: false,
      saveDisabled: false,
    });
    assert.deepEqual(releaseModalView(true), {
      buttonKey: 'release.previewButton',
      showInputs: false,
      showConfirm: false,
    });
    assert.equal(canCheckout(true), false);
    assert.equal(canCheckout(false), true);
  });

  it('createGraphRefresher commits baseline only when all three succeed and seq is fresh', async () => {
    const { createGraphRefresher } = await import(path.resolve('dist/gui/features/graph/index.js'));
    const calls: string[] = [];
    const refresher = createGraphRefresher({
      getRevision: async () => {
        calls.push('rev');
        return { ok: true, status: 200, json: async () => ({ revision: 'r1' }) };
      },
      getSnapshots: async () => {
        calls.push('snap');
        return { ok: true, status: 200, json: async () => ({ snapshots: [] }) };
      },
      getReleaseGraph: async () => {
        calls.push('rel');
        return { ok: true, status: 200, json: async () => ({ nodes: [] }) };
      },
    });
    const res = await refresher.refresh();
    assert.equal(res.committed, true);
    assert.equal(refresher.getBaseline(), 'r1');
    assert.equal(calls[0], 'rev');

    // If revision fails, baseline stays r1
    const failRev = createGraphRefresher({
      getRevision: async () => ({ ok: false, status: 500, json: async () => ({}) }),
      getSnapshots: async () => ({ ok: true, status: 200, json: async () => ({ snapshots: [] }) }),
      getReleaseGraph: async () => ({ ok: true, status: 200, json: async () => ({ nodes: [] }) }),
    });
    failRev.setBaseline('r0');
    const res2 = await failRev.refresh();
    assert.equal(res2.committed, false);
    assert.equal(failRev.getBaseline(), 'r0');
  });

  it('createRevisionPoller skips in-flight, pauses when hidden, and stops on 401', async () => {
    const { createRevisionPoller } = await import(path.resolve('dist/gui/features/graph/index.js'));
    let visible = true;
    let changed = '';
    let unauth = 0;
    let rev = 'r1';
    let status = 200;
    const poller = createRevisionPoller({
      getBaseline: () => 'r1',
      isVisible: () => visible,
      getRevision: async () => ({ ok: status === 200, status, json: async () => ({ revision: rev }) }),
      onChanged: (r: string) => {
        changed = r;
      },
      onUnauthorized: () => {
        unauth++;
      },
      setInterval: () => 1,
      clearInterval: () => {},
    });

    poller.start();
    assert.equal(poller.isRunning(), true);
    visible = false;
    poller.onVisibilityChange();
    assert.equal(poller.isRunning(), false);

    visible = true;
    rev = 'r2';
    await poller.tick();
    assert.equal(changed, 'r2');

    status = 401;
    await poller.tick();
    assert.equal(unauth, 1);
    assert.equal(poller.isStoppedForAuth(), true);
    assert.equal(poller.isRunning(), false);
  });

  it('i18n has all new Stage 2 keys in both zh-CN and en-US', async () => {
    const { MESSAGES } = await import(path.resolve('dist/gui/i18n.js'));
    const required = [
      'toolbar.refresh',
      'sync.changed',
      'sync.refreshNow',
      'sync.reauth',
      'deeplink.invalidSha',
      'deeplink.missingSha',
      'readonly.badge',
      'readonly.blocked',
      'release.previewButton',
    ];
    for (const k of required) {
      assert.ok(k in MESSAGES['zh-CN'], `missing zh-CN key: ${k}`);
      assert.ok(k in MESSAGES['en-US'], `missing en-US key: ${k}`);
    }
  });

  it('v0.5.21 S3: static checks on index.html and new i18n keys', async () => {
    const html = fs.readFileSync(path.resolve('src/gui/index.html'), 'utf8');
    // Uses createGraphRefresher
    assert.match(html, /import\s*\{[^}]*createGraphRefresher[^}]*\}\s*from\s*'\/gui\/features\/graph\/index\.js'/);
    // reuse-popover Escape handler present
    assert.match(html, /reuse-popover['"]\)\.style\.display\s*===\s*'block'/);
    // Checkout button guard
    assert.equal(/<button[^>]*id="[^"]*checkout[^"]*"/i.test(html), false);
    // btn-copy-link present
    assert.match(html, /id="btn-copy-link"/);
    // RESULT_UNKNOWN keeps PENDING_KEY
    assert.match(html, /data\.code\s*===\s*'RESULT_UNKNOWN'/);
    const catchBlock = html.slice(html.indexOf("$('save-confirm').addEventListener"));
    const saveEnd = catchBlock.indexOf('finally {');
    const saveBody = catchBlock.slice(0, saveEnd);
    const saveCatch = saveBody.slice(saveBody.indexOf('} catch'));
    assert.equal(saveCatch.includes('removeItem(PENDING_KEY)'), false);

    const { MESSAGES } = await import(path.resolve('dist/gui/i18n.js'));
    const s3Keys = [
      'cart.alreadyAdded',
      'cart.availabilityPending',
      'cart.availabilityFailed',
      'save.resultUnknown',
      'reconcile.retry',
      'link.copy',
      'link.copied',
      'link.copyFallback',
      'graph.dblClickHint',
      'graph.moreBranches',
      'loading.assets',
      'loading.applying',
      'loading.planning',
      'loading.saving',
      'loading.checkout',
    ];
    for (const k of s3Keys) {
      assert.ok(k in MESSAGES['zh-CN'], `missing zh-CN key: ${k}`);
      assert.ok(k in MESSAGES['en-US'], `missing en-US key: ${k}`);
    }
  });

  it('v0.5.23: cartButtonState covers all 4 disable reasons and precedence', async () => {
    const { cartButtonState } = await import(path.resolve('dist/gui/readonly-view.js'));
    assert.deepEqual(
      cartButtonState({ checkedCount: 1, checkedDropCount: 0, hasMissing: true, invalidDropCount: 1, readOnly: true }),
      { applyDisabled: true, saveDisabled: true, saveDisabledReason: 'READ_ONLY' },
    );
    assert.deepEqual(
      cartButtonState({ checkedCount: 1, checkedDropCount: 0, hasMissing: true, invalidDropCount: 1, readOnly: false }),
      { applyDisabled: true, saveDisabled: true, saveDisabledReason: 'INVALID_DROP' },
    );
    assert.deepEqual(
      cartButtonState({ checkedCount: 0, checkedDropCount: 0, hasMissing: false, invalidDropCount: 0, readOnly: false }),
      { applyDisabled: true, saveDisabled: true, saveDisabledReason: 'EMPTY' },
    );
    assert.deepEqual(
      cartButtonState({ checkedCount: 1, checkedDropCount: 0, hasMissing: true, invalidDropCount: 0, readOnly: false }),
      { applyDisabled: true, saveDisabled: true, saveDisabledReason: 'MISSING' },
    );
    assert.deepEqual(
      cartButtonState({ checkedCount: 0, checkedDropCount: 1, hasMissing: false, invalidDropCount: 0, readOnly: false }),
      { applyDisabled: true, applyDisabledReason: 'HAS_REPLACE_OR_DROP', saveDisabled: false },
    );
    const html = fs.readFileSync(path.resolve('src/gui/index.html'), 'utf8');
    assert.equal(/id="[^"]*checkout[^"]*"/i.test(html), false);
  });
});
