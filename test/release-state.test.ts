import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { pathToFileURL } from 'node:url';

const ROOT = process.cwd();

async function loadReleaseState() {
  const url = pathToFileURL(path.join(ROOT, 'src', 'gui', 'release-state.js')).href;
  return import(url);
}

describe('release-state.js and index.html modularization guards', () => {
  it('manages seq, AbortController, stale responses, and close', async () => {
    const { createReleaseState } = await loadReleaseState();
    const s = createReleaseState();

    const r1 = s.open('aaa');
    assert.equal(r1.seq, 1);
    assert.equal(r1.signal.aborted, false);

    const r2 = s.open('bbb');
    assert.equal(r2.seq, 2);
    assert.equal(r1.signal.aborted, true);
    assert.equal(r2.signal.aborted, false);

    assert.equal(s.acceptPreview(r1.seq, { summary: {} }), false);
    assert.equal(s.acceptPreview(r2.seq, { summary: { added: 1 } }), true);
    assert.equal(s.snapshot().status, 'ready');

    const r3 = s.setTarget('ccc');
    assert.equal(r3.seq, 3);
    assert.equal(s.snapshot().status, 'loading');

    const abortErr = Object.assign(new Error('aborted'), { name: 'AbortError' });
    assert.equal(s.failPreview(r3.seq, abortErr), false);
    assert.equal(s.snapshot().status, 'loading');

    assert.equal(s.failPreview(r3.seq, new Error('boom')), true);
    assert.equal(s.snapshot().status, 'unavailable');

    const r4 = s.open('ddd');
    s.close();
    assert.equal(r4.signal.aborted, true);
    assert.equal(s.acceptPreview(r4.seq, { summary: {} }), false);
    assert.equal(s.snapshot().isOpen, false);
  });

  it('summarizePreview handles 0, 1, and multiple bases with missing/sizeMismatch', async () => {
    const { summarizePreview } = await loadReleaseState();
    const zero = summarizePreview({
      baseTags: [],
      multipleBaselines: false,
      summary: { added: 3, modified: 0, deleted: 0, unchanged: 0, reused: 1, missingObjects: 0, sizeMismatch: 0 },
    });
    assert.deepEqual(zero.baseTags, []);
    assert.equal(zero.counts.added, 3);
    assert.equal(zero.counts.reused, 1);

    const multi = summarizePreview({
      baseTags: [{ tag: 'v1', sha: 'a' }, { tag: 'v2', sha: 'b' }],
      multipleBaselines: true,
      summary: { added: 1, modified: 2, deleted: 1, unchanged: 4, reused: 0, missingObjects: 2, sizeMismatch: 1 },
    });
    assert.deepEqual(multi.baseTags, ['v1', 'v2']);
    assert.equal(multi.multipleBaselines, true);
    assert.equal(multi.missingCount, 2);
    assert.equal(multi.sizeMismatchCount, 1);
  });

  it('normalizeTagInput and releaseErrorText', async () => {
    const { normalizeTagInput, releaseErrorText } = await loadReleaseState();
    assert.deepEqual(normalizeTagInput('   '), { errorKey: 'release.tagRequired' });
    assert.deepEqual(normalizeTagInput(' v1.0.0 '), { tag: 'v1.0.0' });

    const t = (key: string) => (key === 'error.TAG_EXISTS' ? 'Tag already exists' : key);
    assert.equal(releaseErrorText('TAG_EXISTS', 'dup', t), 'Tag already exists');
    assert.equal(releaseErrorText('UNKNOWN_CODE', 'oops', t), 'UNKNOWN_CODE: oops');
  });

  it('index.html has no <style>, no /api/release, no fetch(, and links /gui/styles.css', () => {
    const html = fs.readFileSync(path.join(ROOT, 'src', 'gui', 'index.html'), 'utf8');
    assert.ok(!html.includes('<style>'), 'index.html must not contain <style>');
    assert.ok(!html.includes("'/api/release'"), "index.html must not contain '/api/release'");
    assert.ok(!html.includes('fetch('), 'index.html must not contain fetch(');
    assert.ok(html.includes('<link rel="stylesheet" href="/gui/styles.css" />'), 'index.html must link /gui/styles.css');
  });
});
