import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
function findRepoDir(startDir: string): string {
  let current = startDir;
  while (true) {
    if (fs.existsSync(path.join(current, 'src', 'gui', 'public', 'app.js'))) {
      return current;
    }
    const parent = path.dirname(current);
    if (parent === current) {
      throw new Error('Could not locate repo root.');
    }
    current = parent;
  }
}
const REPO_DIR = findRepoDir(TEST_DIR);
const APP_JS_SOURCE = fs.readFileSync(
  path.join(REPO_DIR, 'src', 'gui', 'public', 'app.js'),
  'utf8',
);

const EXPECTED_EMPTY_BANNER =
  '当前 VIDEOFLOW_HOME 下没有项目。请在仓库根目录另开一个终端。设置相同的 VIDEOFLOW_HOME。运行 node dist/cli.js init demo --workflow animated-explainer。然后点击 Refresh。';

class FakeElement {
  tagName: string;
  id = '';
  className = '';
  textContent = '';
  value = '';
  hidden = false;
  disabled = false;
  checked = false;
  selected = false;
  type = '';
  src = '';
  alt = '';
  scrollTop = 0;
  scrollHeight = 0;
  currentTime = 0;
  paused = true;
  pauseCalls = 0;
  loadCalls = 0;
  dataset: Record<string, string> = {};
  attributes = new Map<string, string>();
  children: FakeElement[] = [];
  listeners = new Map<string, Array<(event: unknown) => void>>();
  classList = {
    add: (...names: string[]) => {
      const set = new Set(this.className.split(/\s+/).filter(Boolean));
      for (const n of names) set.add(n);
      this.className = [...set].join(' ');
    },
    remove: (...names: string[]) => {
      const set = new Set(this.className.split(/\s+/).filter(Boolean));
      for (const n of names) set.delete(n);
      this.className = [...set].join(' ');
    },
    contains: (name: string) => this.className.split(/\s+/).includes(name),
  };

  constructor(tagName: string, id = '') {
    this.tagName = tagName.toUpperCase();
    this.id = id;
  }

  get firstChild(): FakeElement | null {
    return this.children[0] ?? null;
  }

  removeChild(child: FakeElement): void {
    const idx = this.children.indexOf(child);
    if (idx !== -1) this.children.splice(idx, 1);
  }

  append(...nodes: Array<FakeElement | string>): void {
    for (const node of nodes) {
      if (typeof node === 'string') {
        this.textContent += node;
      } else {
        this.children.push(node);
      }
    }
  }

  setAttribute(name: string, val: string): void {
    this.attributes.set(name, val);
    if (name === 'src') this.src = val;
  }

  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null;
  }

  removeAttribute(name: string): void {
    this.attributes.delete(name);
    if (name === 'src') this.src = '';
  }

  addEventListener(type: string, cb: (event: unknown) => void): void {
    const list = this.listeners.get(type) ?? [];
    list.push(cb);
    this.listeners.set(type, list);
  }

  dispatch(type: string, event: Record<string, unknown> = {}): void {
    const ev = {
      preventDefault: () => {},
      ...event,
    };
    for (const cb of this.listeners.get(type) ?? []) {
      cb(ev);
    }
  }

  querySelector(selector: string): FakeElement | null {
    if (selector === 'button[type="submit"]') {
      return this.children.find((c) => c.tagName === 'BUTTON' && c.type === 'submit') ?? null;
    }
    return null;
  }

  requestSubmit(): void {
    this.dispatch('submit');
  }

  pause(): void {
    this.paused = true;
    this.pauseCalls += 1;
  }

  load(): void {
    this.loadCalls += 1;
  }

  play(): Promise<void> {
    this.paused = false;
    return Promise.resolve();
  }
}

interface MockResponse {
  status?: number;
  body?: unknown;
}

type FetchHandler = (url: string, options?: Record<string, unknown>) => Promise<MockResponse> | MockResponse;

function createAppHarness(fetchHandler: FetchHandler) {
  const elements = new Map<string, FakeElement>();
  const make = (id: string, tag = 'div'): FakeElement => {
    const el = new FakeElement(tag, id);
    elements.set(`#${id}`, el);
    return el;
  };

  make('project-select', 'select');
  make('refresh-btn', 'button');
  const statusBanner = make('status-banner', 'div');
  statusBanner.hidden = true;
  make('progress-meta', 'div');
  make('stage-list', 'ul');
  make('output-checks', 'div');
  const snapForm = make('snap-form', 'form');
  const snapBtn = new FakeElement('button');
  snapBtn.type = 'submit';
  snapForm.append(snapBtn);
  make('snap-label', 'input');
  make('next-btn', 'button');
  make('agent-select', 'select');
  make('instruction', 'textarea');
  make('run-btn', 'button');
  make('abort-btn', 'button');
  make('run-log', 'pre');
  make('file-list', 'ul');
  make('file-preview', 'div');
  make('snapshot-list', 'ul');
  const checkoutModal = make('checkout-modal', 'div');
  checkoutModal.hidden = true;
  make('checkout-title', 'h3');
  make('checkout-dirty', 'div');
  make('checkout-force', 'input');
  make('exact-align-btn', 'button');
  make('checkout-cancel', 'button');
  make('checkout-confirm', 'button');
  make('diff-list', 'ul');
  make('storyboard-meta', 'div');
  make('storyboard-player', 'video');
  make('storyboard-player-status', 'div');
  make('storyboard-shots', 'div');
  make('edit-selected-label', 'div');
  make('edit-clear-selection', 'button');
  make('edit-form', 'form');
  make('edit-instruction', 'input');
  make('edit-preview-btn', 'button');
  make('edit-cancel-btn', 'button');
  make('edit-confirm-btn', 'button');
  const editRefusalBox = make('edit-refusal-box', 'div');
  editRefusalBox.hidden = true;
  make('edit-refusal-title', 'div');
  make('edit-refusal-message', 'div');
  make('edit-refusal-details', 'div');
  make('edit-review-budget-btn', 'button');
  const editPreviewPanel = make('edit-preview-panel', 'div');
  editPreviewPanel.hidden = true;
  make('edit-diff-summary', 'div');
  make('edit-l7-warning', 'div');
  make('edit-warnings-list', 'ul');
  make('edit-budget-summary', 'div');
  make('edit-steps-list', 'ul');
  const editRollbackRow = make('edit-rollback-row', 'div');
  editRollbackRow.hidden = true;
  make('edit-rollback-label', 'div');
  make('edit-rollback-btn', 'button');
  const editLog = make('edit-log', 'pre');
  editLog.hidden = true;

  const requests: Array<{ url: string; method: string }> = [];

  const fetchMock = async (url: string, options?: Record<string, unknown>) => {
    requests.push({
      url,
      method: typeof options?.method === 'string' ? options.method : 'GET',
    });
    const res = await fetchHandler(url, options);
    const status = res.status ?? 200;
    const text =
      res.body === undefined
        ? ''
        : typeof res.body === 'string'
          ? res.body
          : JSON.stringify(res.body);
    return {
      ok: status >= 200 && status < 300,
      status,
      text: async () => text,
    };
  };

  class FakeEventSource {
    url: string;
    closed = false;
    constructor(url: string) {
      this.url = url;
    }
    addEventListener(): void {}
    close(): void {
      this.closed = true;
    }
  }

  const context = vm.createContext({
    document: {
      querySelector: (sel: string) => elements.get(sel) ?? null,
      createElement: (tag: string) => new FakeElement(tag),
    },
    window: {
      location: { search: '' },
    },
    URLSearchParams,
    TextDecoder,
    fetch: fetchMock,
    EventSource: FakeEventSource,
    MessageEvent: class MessageEvent {},
    console,
    setTimeout,
    clearTimeout,
  });

  vm.runInContext(APP_JS_SOURCE, context, { filename: 'src/gui/public/app.js' });

  return {
    el: (id: string) => elements.get(`#${id}`)!,
    snapBtn,
    requests,
    flush: async () => {
      for (let i = 0; i < 6; i += 1) {
        await new Promise((r) => setImmediate(r));
      }
    },
  };
}

function demoFixtures(url: string): MockResponse {
  if (url === '/api/config') {
    return { body: { agents: ['mock'], defaultAgent: 'mock' } };
  }
  if (url === '/api/projects/demo') {
    return {
      body: {
        metadata: { currentStage: 'script', status: 'in_progress', headSnapshotId: 'snap-1' },
        workflow: {
          name: 'Animated Explainer',
          stages: [{ id: 'script', contract: { gate: 'manual', snapshot: true } }],
        },
        outputs: { checks: [] },
        dirty: false,
      },
    };
  }
  if (url === '/api/projects/demo/files') {
    return { body: { files: [] } };
  }
  if (url === '/api/projects/demo/snapshots') {
    return { body: [] };
  }
  if (url === '/api/projects/demo/storyboard') {
    return {
      body: {
        headSnapshotId: 'snap-1',
        dirty: false,
        finalVideoUrl: '/api/projects/demo/files/out/final.mp4',
        shots: [
          {
            id: 'scene_01',
            index: 1,
            durationMs: 3000,
            visual: 'Blue sky',
            narration: 'Sky is blue',
          },
        ],
      },
    };
  }
  return { status: 404, body: { error: `Unhandled ${url}` } };
}

describe('GUI app.js empty-state guidance and transitions', () => {
  it('shows persistent empty guidance, disables project actions, and sends zero empty-ID requests', async () => {
    const h = createAppHarness((url) => {
      if (url === '/api/config') return { body: { agents: ['mock'], defaultAgent: 'mock' } };
      if (url === '/api/projects') return { body: { projects: [] } };
      return { status: 404, body: { error: `Unexpected ${url}` } };
    });

    await h.flush();

    assert.equal(h.el('status-banner').hidden, false);
    assert.equal(h.el('status-banner').textContent, EXPECTED_EMPTY_BANNER);
    assert.equal(h.el('project-select').children[0]?.textContent, 'No projects');
    assert.equal(h.el('refresh-btn').disabled, false);
    assert.equal(h.el('run-btn').disabled, true);
    assert.equal(h.el('next-btn').disabled, true);
    assert.equal(h.snapBtn.disabled, true);
    assert.equal(h.el('edit-preview-btn').disabled, true);
    assert.equal(h.el('edit-confirm-btn').disabled, true);

    // Synthetic clicks and form submits while empty must NOT send any empty-ID request
    const beforeCount = h.requests.length;
    h.el('run-btn').dispatch('click');
    h.el('next-btn').dispatch('click');
    h.el('snap-form').dispatch('submit');
    h.el('edit-form').dispatch('submit');
    h.el('edit-confirm-btn').dispatch('click');
    h.el('edit-rollback-btn').dispatch('click');
    await h.flush();
    assert.equal(h.requests.length, beforeCount);
    assert.equal(
      h.requests.some((r) => r.url.includes('/api/projects//')),
      false,
    );
  });

  it('transitions empty -> loaded -> empty (clearing video, storyboard, preview) -> error -> empty -> loaded', async () => {
    let mode: 'empty' | 'demo' | 'error' = 'empty';
    const h = createAppHarness((url) => {
      if (url === '/api/projects') {
        if (mode === 'error') {
          return { status: 500, body: { error: 'Simulated projects 500' } };
        }
        if (mode === 'empty') {
          return { body: { projects: [] } };
        }
        return { body: { projects: [{ id: 'demo', workflowId: 'animated-explainer' }] } };
      }
      return demoFixtures(url);
    });

    // 1. Initial empty
    await h.flush();
    assert.equal(h.el('status-banner').hidden, false);
    assert.equal(h.el('status-banner').textContent, EXPECTED_EMPTY_BANNER);

    // 2. Load demo via Refresh
    mode = 'demo';
    h.el('refresh-btn').dispatch('click');
    await h.flush();
    assert.equal(h.el('status-banner').hidden, true);
    assert.equal(h.el('project-select').value, 'demo');
    assert.equal(h.el('run-btn').disabled, false);
    assert.equal(h.el('next-btn').disabled, false);
    assert.equal(h.snapBtn.disabled, false);
    assert.equal(h.el('edit-preview-btn').disabled, false);
    assert.equal(h.el('storyboard-player').src, '/api/projects/demo/files/out/final.mp4');
    assert.equal(h.el('storyboard-shots').children.length, 1);

    // 3. Refresh returns empty -> clears video, storyboard, and restores guidance
    mode = 'empty';
    h.el('refresh-btn').dispatch('click');
    await h.flush();
    assert.equal(h.el('status-banner').hidden, false);
    assert.equal(h.el('status-banner').textContent, EXPECTED_EMPTY_BANNER);
    assert.equal(h.el('storyboard-player').src, '');
    assert.ok(h.el('storyboard-player').pauseCalls >= 1);
    assert.equal(h.el('storyboard-shots').children.length, 0);
    assert.equal(h.el('edit-preview-panel').hidden, true);
    assert.equal(h.el('checkout-modal').hidden, true);
    assert.equal(h.el('run-btn').disabled, true);
    assert.equal(h.el('next-btn').disabled, true);
    assert.equal(h.snapBtn.disabled, true);
    assert.equal(h.el('edit-preview-btn').disabled, true);

    // 4. Refresh returns 500 -> shows actual error, NOT empty guidance
    mode = 'error';
    h.el('refresh-btn').dispatch('click');
    await h.flush();
    assert.equal(h.el('status-banner').hidden, false);
    assert.equal(h.el('status-banner').textContent, 'Simulated projects 500');
    assert.equal(h.el('run-btn').disabled, true);
    assert.equal(h.el('refresh-btn').disabled, false);

    // 5. Refresh returns empty -> replaces error with empty guidance
    mode = 'empty';
    h.el('refresh-btn').dispatch('click');
    await h.flush();
    assert.equal(h.el('status-banner').hidden, false);
    assert.equal(h.el('status-banner').textContent, EXPECTED_EMPTY_BANNER);

    // 6. Refresh returns demo -> clears banner and restores buttons
    mode = 'demo';
    h.el('refresh-btn').dispatch('click');
    await h.flush();
    assert.equal(h.el('status-banner').hidden, true);
    assert.equal(h.el('run-btn').disabled, false);
    assert.equal(h.el('next-btn').disabled, false);
    assert.equal(h.snapBtn.disabled, false);
    assert.equal(h.el('edit-preview-btn').disabled, false);
  });

  it('ignores stale project detail responses that resolve after a newer empty refresh', async () => {
    let releaseDetail!: () => void;
    const detailGate = new Promise<void>((resolve) => {
      releaseDetail = resolve;
    });
    let mode: 'demo' | 'empty' = 'demo';

    const h = createAppHarness(async (url) => {
      if (url === '/api/projects') {
        return {
          body: {
            projects: mode === 'demo' ? [{ id: 'demo', workflowId: 'animated-explainer' }] : [],
          },
        };
      }
      if (url === '/api/projects/demo') {
        await detailGate;
      }
      return demoFixtures(url);
    });

    // Wait a tick so initial boot is awaiting /api/projects/demo
    await h.flush();
    mode = 'empty';
    h.el('refresh-btn').dispatch('click');
    await h.flush();

    assert.equal(h.el('status-banner').textContent, EXPECTED_EMPTY_BANNER);
    assert.equal(h.el('run-btn').disabled, true);

    // Now resolve the stale detail response; UI must remain empty!
    releaseDetail();
    await h.flush();
    assert.equal(h.el('status-banner').textContent, EXPECTED_EMPTY_BANNER);
    assert.equal(h.el('run-btn').disabled, true);
    assert.equal(h.el('storyboard-shots').children.length, 0);
  });

  it('clears editPreview and rollback state when Refresh switches to a different project', async () => {
    let activeProjects = [
      { id: 'demo', workflowId: 'animated-explainer' },
      { id: 'other', workflowId: 'animated-explainer' },
    ];
    const h = createAppHarness((url) => {
      if (url === '/api/projects') return { body: { projects: activeProjects } };
      if (url === '/api/projects/demo/edits/preview') {
        return {
          body: {
            previewId: 'prev-1',
            indexStatus: 'fresh',
            diff: {
              shotIndex: 1,
              shotId: 'scene_01',
              before: 'Blue sky',
              after: 'Night sky',
            },
            warnings: [],
            steps: [],
          },
        };
      }
      if (url.startsWith('/api/projects/other')) {
        return demoFixtures(url.replace('/api/projects/other', '/api/projects/demo'));
      }
      return demoFixtures(url);
    });

    await h.flush();
    assert.equal(h.el('project-select').value, 'demo');

    // Create an edit preview on demo
    h.el('edit-instruction').value = '第一镜头改为夜景';
    h.el('edit-form').dispatch('submit');
    await h.flush();
    assert.equal(h.el('edit-preview-panel').hidden, false);
    assert.equal(h.el('edit-confirm-btn').disabled, false);

    // Refresh now returns only 'other' -> switches project and clears demo's editPreview
    activeProjects = [{ id: 'other', workflowId: 'animated-explainer' }];
    h.el('refresh-btn').dispatch('click');
    await h.flush();
    assert.equal(h.el('project-select').value, 'other');
    assert.equal(h.el('edit-preview-panel').hidden, true);
    assert.equal(h.el('edit-confirm-btn').disabled, true);
    assert.equal(h.el('edit-rollback-row').hidden, true);
  });
});
