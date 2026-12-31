import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { pathToFileURL } from 'node:url';

function makeFakeElement() {
  const appended: Array<{ tag: string; attrs: Record<string, string>; textContent: string; className: string }> = [];
  const calls: string[] = [];
  return {
    textContent: '',
    className: '',
    style: { display: '' },
    hidden: false,
    disabled: false,
    dataset: {} as Record<string, string>,
    title: '',
    _compareAsset: null as unknown,
    appended,
    calls,
    removeAttribute(k: string) {
      if (k === 'title') this.title = '';
    },
    replaceChildren() {
      calls.push('replaceChildren');
      appended.length = 0;
    },
    append(...nodes: Array<{ tag: string; attrs: Record<string, string>; textContent: string; className: string }>) {
      calls.push('append');
      appended.push(...nodes);
    },
  };
}

function makeFakeDoc() {
  return {
    createElement(tag: string) {
      const attrs: Record<string, string> = {};
      return {
        tag,
        attrs,
        className: '',
        textContent: '',
        setAttribute(k: string, v: string) {
          attrs[k] = v;
        },
      };
    },
  };
}

describe('v0.5.35 T3: GUI modules and allowlist', () => {
  it('createToast coalesces rapid calls and hides after durationMs from the second call', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { createToast } = (await import(pathToFileURL(path.resolve('dist/gui/toast.js')).href)) as {
      createToast: (el: ReturnType<typeof makeFakeElement>, opts?: { durationMs?: number }) => {
        show: (message: string, kind?: string) => void;
      };
    };
    const el = makeFakeElement();
    const toast = createToast(el, { durationMs: 3500 });

    toast.show('first', 'ok');
    assert.equal(el.textContent, 'first');
    assert.equal(el.className, 'ok');
    assert.equal(el.style.display, 'block');

    t.mock.timers.tick(2000);
    toast.show('second', 'error');
    assert.equal(el.textContent, 'second');
    assert.equal(el.className, 'error');
    assert.equal(el.style.display, 'block');

    // After 1600ms more (3600ms from first, only 1600ms from second), still visible
    t.mock.timers.tick(1600);
    assert.equal(el.style.display, 'block');

    // After 1900ms more (3500ms from second), hidden
    t.mock.timers.tick(1900);
    assert.equal(el.style.display, 'none');
  });

  it('renderPopoverContent orders stopMedia before replaceChildren, handles stale tokens and all asset kinds', async () => {
    const { renderPopoverContent } = (await import(
      pathToFileURL(path.resolve('dist/gui/popover-content.js')).href
    )) as {
      renderPopoverContent: (opts: Record<string, unknown>) => boolean;
    };

    const runCase = (asset: { path: string; kind: string; oid: string; localAvailable: boolean }, isCurrentVal: boolean) => {
      const titleEl = makeFakeElement();
      const bodyEl = makeFakeElement();
      const addBtn = makeFakeElement();
      const cmpBtn = makeFakeElement();
      const events: string[] = [];
      const origReplace = bodyEl.replaceChildren.bind(bodyEl);
      bodyEl.replaceChildren = () => {
        events.push('replaceChildren');
        origReplace();
      };
      const rendered = renderPopoverContent({
        titleEl,
        bodyEl,
        addBtn,
        cmpBtn,
        asset,
        sha: 'a'.repeat(40),
        headSha: 'b'.repeat(40),
        compareBlocked: false,
        isCurrent: () => isCurrentVal,
        mediaUrl: (sha: string, p: string) => `/api/media?sha=${sha}&path=${p}`,
        t: (k: string) => k,
        compareButtonState: () => 'enabled',
        stopMedia: () => events.push('stopMedia'),
        doc: makeFakeDoc(),
      });
      return { rendered, titleEl, bodyEl, addBtn, cmpBtn, events };
    };

    // video
    const v = runCase({ path: 'clip.mp4', kind: 'video', oid: '1'.repeat(64), localAvailable: true }, true);
    assert.equal(v.rendered, true);
    assert.deepEqual(v.events, ['stopMedia', 'replaceChildren']);
    assert.equal(v.addBtn.hidden, false);
    assert.equal(v.bodyEl.appended[0]?.tag, 'video');

    // image
    const img = runCase({ path: 'frame.png', kind: 'image', oid: '2'.repeat(64), localAvailable: true }, true);
    assert.equal(img.rendered, true);
    assert.equal(img.addBtn.hidden, true);
    assert.equal(img.bodyEl.appended[0]?.tag, 'img');

    // audio
    const aud = runCase({ path: 'vo.wav', kind: 'audio', oid: '3'.repeat(64), localAvailable: true }, true);
    assert.equal(aud.rendered, true);
    assert.equal(aud.bodyEl.appended[0]?.tag, 'audio');

    // missing object
    const miss = runCase({ path: 'gone.mp4', kind: 'video', oid: '4'.repeat(64), localAvailable: false }, true);
    assert.equal(miss.rendered, true);
    assert.equal(miss.bodyEl.appended[0]?.textContent, 'preview.missingObject');

    // other unsupported
    const oth = runCase({ path: 'x.blend', kind: 'other', oid: '5'.repeat(64), localAvailable: true }, true);
    assert.equal(oth.rendered, true);
    assert.equal(oth.bodyEl.appended[0]?.textContent, 'preview.unsupported');

    // stale token
    const stale = runCase({ path: 'clip.mp4', kind: 'video', oid: '1'.repeat(64), localAvailable: true }, false);
    assert.equal(stale.rendered, false);
    assert.deepEqual(stale.events, ['stopMedia', 'replaceChildren']);
    assert.equal(stale.bodyEl.appended.length, 0);
  });

  it('server serves allowlisted toast.js and popover-content.js with 200 and rejects unlisted files with 404', async () => {
    const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-gui-allow-'));
    try {
      execFileSync('git', ['init', '-b', 'main'], { cwd: tmpRepo, stdio: 'ignore' });
      const { startServer } = (await import(pathToFileURL(path.resolve('dist/service/server.js')).href)) as {
        startServer: (repo: string, opts: { port: number }) => Promise<{ url: string; close: () => Promise<void> }>;
      };
      const srv = await startServer(tmpRepo, { port: 0 });
      try {
        for (const name of ['toast.js', 'popover-content.js']) {
          const res = await fetch(`${srv.url}/gui/${name}`);
          assert.equal(res.status, 200, `expected 200 for /gui/${name}`);
          assert.match(res.headers.get('content-type') ?? '', /text\/javascript/);
        }
        const bad1 = await fetch(`${srv.url}/gui/popover-content2.js`);
        assert.equal(bad1.status, 404);
        const bad2 = await fetch(`${srv.url}/gui/../save.js`);
        assert.equal(bad2.status, 404);
      } finally {
        await srv.close();
      }
    } finally {
      fs.rmSync(tmpRepo, { recursive: true, force: true });
    }
  });
});
