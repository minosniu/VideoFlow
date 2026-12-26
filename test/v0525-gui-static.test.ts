import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
// @ts-expect-error runtime ESM import of browser module
import { t } from '../../src/gui/i18n.js';

describe('v0.5.25 T6: GUI static checks & allowlist', () => {
  const root = path.resolve(process.cwd());

  it('index.html imports review-grid and review-playback, uses latest gate & headTargetActions, and drops a.baseOid', () => {
    const html = fs.readFileSync(path.join(root, 'src/gui/index.html'), 'utf8');
    assert.ok(html.includes("from '/gui/review-grid.js'"));
    assert.ok(html.includes("from '/gui/review-playback.js'"));
    assert.ok(html.includes('createLatestGate'));
    assert.ok(html.includes('headTargetActions'));
    assert.ok(html.includes('ensureHeadUnchanged'));
    assert.equal(html.includes('expectedOid: a.baseOid'), false);
  });

  it('server.ts GUI_JS_ALLOWLIST includes review-grid.js and review-playback.js', () => {
    const srv = fs.readFileSync(path.join(root, 'src/service/server.ts'), 'utf8');
    assert.ok(srv.includes("'review-grid.js'"));
    assert.ok(srv.includes("'review-playback.js'"));
  });

  it('i18n has grid.* and playback.* keys in both zh-CN and en-US', () => {
    for (const key of [
      'grid.button',
      'grid.add',
      'grid.sideBySide',
      'grid.title',
      'grid.close',
      'grid.listen',
      'grid.zoom',
      'grid.remove',
      'grid.syncSample',
      'playback.linked',
      'playback.playAll',
      'playback.pauseAll',
      'playback.loop',
      'error.HEAD_CHANGED',
    ]) {
      assert.notEqual(t(key, {}, 'zh-CN'), key, `missing zh-CN key: ${key}`);
      assert.notEqual(t(key, {}, 'en-US'), key, `missing en-US key: ${key}`);
    }
  });
});
