import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
// @ts-expect-error runtime ESM import of built server module
import { startServer } from '../../dist/service/server.js';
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

  it('server serves GET /gui/review-grid.js and GET /gui/review-playback.js with 200', async () => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-v0525-gui-'));
    try {
      execFileSync('git', ['init', '-b', 'main'], { cwd: repo, stdio: 'ignore' });
      execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repo, stdio: 'ignore' });
      execFileSync('git', ['config', 'user.email', 'test@example.invalid'], { cwd: repo, stdio: 'ignore' });
      fs.writeFileSync(path.join(repo, 'README.md'), 'hi\n');
      execFileSync('git', ['add', 'README.md'], { cwd: repo, stdio: 'ignore' });
      execFileSync('git', ['commit', '-m', 'init'], { cwd: repo, stdio: 'ignore' });
      const srv = await startServer(repo, { port: 0 });
      try {
        for (const name of ['review-grid.js', 'review-playback.js']) {
          const res = await fetch(`${srv.url}/gui/${name}`);
          assert.equal(res.status, 200, `expected 200 for /gui/${name}`);
        }
      } finally {
        await srv.close();
      }
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  it('index.html has compare bar buttons and direction label', () => {
    const html = fs.readFileSync(path.join(root, 'src/gui/index.html'), 'utf8');
    for (const id of [
      'compare-bar',
      'btn-compare-set-a',
      'btn-compare-set-b',
      'btn-compare-swap',
      'btn-compare-clear',
      'compare-direction',
    ]) {
      assert.ok(html.includes(`id="${id}"`), `missing element id: ${id}`);
    }
    assert.ok(html.includes('compareGate.next()'));
    assert.ok(html.includes('compareGate.isCurrent('));
    for (const key of [
      'compare.setBase',
      'compare.setTarget',
      'compare.swap',
      'compare.clear',
      'compare.direction',
    ]) {
      assert.notEqual(t(key, {}, 'zh-CN'), key, `missing zh-CN key: ${key}`);
      assert.notEqual(t(key, {}, 'en-US'), key, `missing en-US key: ${key}`);
    }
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
