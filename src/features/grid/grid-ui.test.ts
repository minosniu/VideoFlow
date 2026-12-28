import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { pathToFileURL } from 'node:url';

const ROOT = process.cwd();
const gridStateUrl = pathToFileURL(path.join(ROOT, 'src', 'features', 'grid', 'grid-state.js')).href;
const previewStateUrl = pathToFileURL(path.join(ROOT, 'src', 'gui', 'preview-state.js')).href;
const i18nUrl = pathToFileURL(path.join(ROOT, 'src', 'gui', 'i18n.js')).href;

describe('v0.5.25 inline grid playback', () => {
  it('U1: createGridState enforces duplicate-first then capacity and preserves order', async () => {
    const { createGridState, GRID_MAX } = await import(gridStateUrl);
    assert.equal(GRID_MAX, 4);

    const grid = createGridState();
    const a1 = { sha: 'aaaaaaa1111111', path: 'clips/a.mp4', oid: 'oid-1' };
    const a2 = { sha: 'bbbbbbb2222222', path: 'clips/a.mp4', oid: 'oid-2' };
    const b = { sha: 'aaaaaaa1111111', path: 'clips/b.mp4', oid: 'oid-3' };
    const c = { sha: 'aaaaaaa1111111', path: 'clips/c.mp4', oid: 'oid-4' };
    const d = { sha: 'aaaaaaa1111111', path: 'clips/d.mp4', oid: 'oid-5' };

    const r1 = grid.add(a1);
    assert.equal(r1.ok, true);
    assert.equal(r1.item.shortSha, 'aaaaaaa');

    // Duplicate exact triple
    assert.deepEqual(grid.add(a1), { ok: false, reason: 'duplicate' });

    // Same path, different sha/oid -> allowed
    assert.equal(grid.add(a2).ok, true);
    assert.equal(grid.add(b).ok, true);
    assert.equal(grid.add(c).ok, true);
    assert.equal(grid.size(), 4);

    // Duplicate when full must report duplicate, not full
    assert.deepEqual(grid.add(a1), { ok: false, reason: 'duplicate' });

    // Fifth distinct item -> full, items unchanged
    assert.deepEqual(grid.add(d), { ok: false, reason: 'full' });
    assert.equal(grid.size(), 4);

    // Remove preserves insertion order
    assert.equal(grid.remove(r1.item.key), true);
    assert.deepEqual(
      grid.items().map((it: { path: string; sha: string }) => `${it.sha.slice(0, 7)}:${it.path}`),
      ['bbbbbbb:clips/a.mp4', 'aaaaaaa:clips/b.mp4', 'aaaaaaa:clips/c.mp4'],
    );

    grid.clear();
    assert.equal(grid.size(), 0);
    assert.deepEqual(grid.items(), []);
  });

  it('U2: gridLayout returns hidden, 1x1, 2x1, 2x2, 2x2 for 0..4', async () => {
    const { gridLayout } = await import(gridStateUrl);
    assert.deepEqual(gridLayout(0), { hidden: true, cols: 0, rows: 0, cls: '' });
    assert.deepEqual(gridLayout(1), { hidden: false, cols: 1, rows: 1, cls: 'n1' });
    assert.deepEqual(gridLayout(2), { hidden: false, cols: 2, rows: 1, cls: 'n2' });
    assert.deepEqual(gridLayout(3), { hidden: false, cols: 2, rows: 2, cls: 'n4' });
    assert.deepEqual(gridLayout(4), { hidden: false, cols: 2, rows: 2, cls: 'n4' });
  });

  it('U3: shouldAutoplayNew follows user-paused semantics', async () => {
    const { shouldAutoplayNew } = await import(gridStateUrl);
    assert.equal(shouldAutoplayNew([]), true);
    assert.equal(
      shouldAutoplayNew([
        { status: 'paused', userPaused: true },
        { status: 'paused', userPaused: true },
      ]),
      false,
    );
    assert.equal(
      shouldAutoplayNew([
        { status: 'ended', userPaused: false },
        { status: 'paused', userPaused: true },
      ]),
      true,
    );
    assert.equal(
      shouldAutoplayNew([
        { status: 'error', userPaused: false },
        { status: 'paused', userPaused: true },
      ]),
      false,
    );
    assert.equal(
      shouldAutoplayNew([{ status: 'blocked', userPaused: false }]),
      true,
    );
    assert.equal(
      shouldAutoplayNew([{ status: 'loading', userPaused: false }]),
      true,
    );
  });

  it('U4: toggleLabelKey returns pauseAll when any cell is playing', async () => {
    const { toggleLabelKey } = await import(gridStateUrl);
    assert.equal(toggleLabelKey([]), 'grid.playAll');
    assert.equal(toggleLabelKey([{ status: 'paused' }, { status: 'ended' }]), 'grid.playAll');
    assert.equal(toggleLabelKey([{ status: 'paused' }, { status: 'playing' }]), 'grid.pauseAll');
  });

  it('U5: isInHoverBridge handles below and above placements', async () => {
    const { isInHoverBridge } = await import(previewStateUrl);
    const anchorBelow = { left: 100, right: 200, top: 100, bottom: 120 };
    const popBelow = { left: 120, right: 460, top: 126, bottom: 350 };
    assert.equal(isInHoverBridge({ x: 150, y: 123 }, anchorBelow, popBelow, 'below'), true);
    assert.equal(isInHoverBridge({ x: 50, y: 123 }, anchorBelow, popBelow, 'below'), false);
    assert.equal(isInHoverBridge({ x: 150, y: 360 }, anchorBelow, popBelow, 'below'), false);

    const anchorAbove = { left: 100, right: 200, top: 600, bottom: 620 };
    const popAbove = { left: 120, right: 460, top: 370, bottom: 594 };
    assert.equal(isInHoverBridge({ x: 150, y: 597 }, anchorAbove, popAbove, 'above'), true);
    assert.equal(isInHoverBridge({ x: 150, y: 630 }, anchorAbove, popAbove, 'above'), false);
  });

  it('U6: placePopover flips above near bottom and stays within viewport margin', async () => {
    const { placePopover } = await import(previewStateUrl);
    const viewport = { width: 1280, height: 720 };
    const popSize = { width: 340, height: 240 };

    const topRes = placePopover({ left: 400, right: 500, top: 100, bottom: 120 }, popSize, viewport);
    assert.equal(topRes.placement, 'below');
    assert.ok(topRes.top >= 120);
    assert.ok(topRes.top + popSize.height <= viewport.height - 8);

    const botRes = placePopover({ left: 400, right: 500, top: 650, bottom: 670 }, popSize, viewport);
    assert.equal(botRes.placement, 'above');
    assert.ok(botRes.top + popSize.height <= 650);
    assert.ok(botRes.top >= 8);
  });

  it('U7: index.html static checks and i18n key parity', async () => {
    const html = fs.readFileSync(path.join(ROOT, 'src', 'gui', 'index.html'), 'utf8');
    assert.ok(html.includes('id="grid-panel"'), 'missing #grid-panel');
    assert.ok(html.includes('id="pop-grid-add"'), 'missing #pop-grid-add');
    assert.ok(html.includes('id="pop-grid-compare"'), 'missing #pop-grid-compare');
    assert.ok(html.includes('id="compare-status"'), 'missing #compare-status');
    assert.ok(html.includes("from '/gui/features/grid/index.js'"), 'missing grid index.js import');
    assert.ok(!html.includes("from '/gui/grid-state.js'"), 'unexpected old grid-state.js import');
    assert.ok(!html.includes("from '/gui/grid-player.js'"), 'unexpected old grid-player.js import');
    assert.ok(html.includes('createGridPlayer as initGridPlayer'), 'missing createGridPlayer as initGridPlayer alias');
    assert.ok(html.includes("from '/gui/features/compare/index.js'"), 'missing compare feature import');
    assert.ok(html.includes("from '/gui/preview-state.js'"), 'missing preview-state.js import');
    const gridPlayerSrc = fs.readFileSync(path.join(ROOT, 'src', 'features', 'grid', 'grid-player.js'), 'utf8');
    assert.ok(gridPlayerSrc.includes("video.setAttribute('muted', '')"), 'missing muted attribute on grid video');
    assert.ok(gridPlayerSrc.includes("video.setAttribute('playsinline', '')"), 'missing playsinline attribute on grid video');

    const guiDir = path.join(ROOT, 'src', 'gui');
    const guiFiles = fs.readdirSync(guiDir).filter((f) => f.endsWith('.js') || f.endsWith('.html'));
    const mediaMatches = guiFiles.flatMap((f) => {
      const content = fs.readFileSync(path.join(guiDir, f), 'utf8');
      return content.match(/\/api\/media\?sha=/g) || [];
    });
    assert.equal(mediaMatches.length, 1, 'expected exactly one /api/media?sha= builder');

    const selectCommitMatch = html.match(/function selectCommit\([^)]*\)\s*\{[\s\S]*?\n    \}/);
    if (selectCommitMatch) {
      assert.ok(!selectCommitMatch[0].includes('grid'), 'selectCommit must not touch grid state');
    }

    const { MESSAGES } = await import(i18nUrl);
    const gridKeys = [
      'grid.add',
      'grid.title',
      'grid.pauseAll',
      'grid.playAll',
      'grid.close',
      'grid.remove',
      'grid.duplicate',
      'grid.full',
      'grid.cannotPlay',
      'grid.ariaLabel',
      'grid.compare',
      'grid.compareMissing',
      'grid.compareChecking',
      'grid.compareCancel',
      'grid.compareBothPresent',
      'grid.compareNeedSlots',
      'grid.compareHeadChanged',
      'grid.compareFailed',
      'grid.compareObjectMissing',
      'grid.compareObjectCorrupt',
      'grid.compareAssetNotFound',
      'grid.markHistory',
      'grid.markCurrent',
    ];
    for (const k of gridKeys) {
      assert.ok(MESSAGES['zh-CN'][k], `missing zh-CN key ${k}`);
      assert.ok(MESSAGES['en-US'][k], `missing en-US key ${k}`);
    }
  });

  it('U8: HTTP server serves all recursively imported /gui/*.js modules with 200', async () => {
    const { startServer } = (await import(
      pathToFileURL(path.resolve('dist/service/server.js')).href
    )) as {
      startServer: (
        repo: string,
        opts: { port: number },
      ) => Promise<{ url: string; close: () => Promise<void> }>;
    };
    const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-grid-srv-'));
    execFileSync('git', ['init', '-b', 'main'], { cwd: tmpRepo, stdio: 'ignore' });
    const srv = await startServer(tmpRepo, { port: 0 });
    try {
      const importRe = /(?:from|import)\s+['"]([^'"]+\.js)['"]/g;
      const visited = new Set<string>();
      const queue: string[] = [];

      const builtHtml = fs.readFileSync(path.join(ROOT, 'dist', 'gui', 'index.html'), 'utf8');
      for (const match of builtHtml.matchAll(importRe)) {
        const spec = match[1];
        if (spec && spec.startsWith('/gui/')) {
          queue.push(spec);
        }
      }

      assert.ok(queue.includes('/gui/features/grid/index.js'), 'index.html must import /gui/features/grid/index.js');
      assert.ok(queue.includes('/gui/preview-state.js'), 'index.html must import /gui/preview-state.js');

      while (queue.length > 0) {
        const modPath = queue.shift()!;
        if (visited.has(modPath)) continue;
        visited.add(modPath);

        const res = await fetch(`${srv.url}${modPath}`);
        assert.equal(res.status, 200, `expected 200 for ${modPath}`);
        assert.match(res.headers.get('content-type') ?? '', /javascript/, `expected javascript content-type for ${modPath}`);
        const body = await res.text();

        for (const match of body.matchAll(importRe)) {
          const spec = match[1];
          if (!spec) continue;
          let resolved: string | null = null;
          if (spec.startsWith('/gui/')) {
            resolved = spec;
          } else if (spec.startsWith('./')) {
            resolved = path.posix.join(path.posix.dirname(modPath), spec);
          }
          if (resolved && !visited.has(resolved)) {
            queue.push(resolved);
          }
        }
      }

      assert.ok(visited.has('/gui/features/grid/index.js'));
      assert.ok(visited.has('/gui/features/grid/grid-state.js'));
      assert.ok(visited.has('/gui/features/grid/grid-player.js'));
      assert.ok(visited.has('/gui/features/compare/index.js'));
      assert.ok(visited.has('/gui/preview-state.js'));
    } finally {
      await srv.close();
      fs.rmSync(tmpRepo, { recursive: true, force: true });
    }
  });
});
