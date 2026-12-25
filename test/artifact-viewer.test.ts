import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

const ROOT = path.resolve('.');

const loadArtifactViewer = async () =>
  import(pathToFileURL(path.join(ROOT, 'src/gui/artifact-viewer.js')).href);
const loadI18n = async () =>
  import(pathToFileURL(path.join(ROOT, 'src/gui/i18n.js')).href);

test('artifact viewer state drops stale responses and aborts on close/replace', async () => {
  const { createArtifactViewerState } = await loadArtifactViewer();
  const viewer = createArtifactViewerState();
  const r1 = viewer.open('sha1\0artifacts/a.md');
  assert.equal(viewer.isCurrent(r1.token), true);
  assert.equal(r1.signal?.aborted, false);

  const r2 = viewer.open('sha1\0artifacts/b.md');
  assert.equal(r1.signal?.aborted, true);
  assert.equal(viewer.isCurrent(r1.token), false);
  assert.equal(viewer.isCurrent(r2.token), true);
  assert.equal(r2.signal?.aborted, false);

  viewer.close();
  assert.equal(r2.signal?.aborted, true);
  assert.equal(viewer.isCurrent(r2.token), false);
});

test('formatArtifactContent pretty-prints JSON with 2 spaces and falls back on parse error', async () => {
  const { formatArtifactContent } = await loadArtifactViewer();
  const raw = '{"a":1,"b":[2,3]}';
  const pretty = formatArtifactContent(raw, '.json', { pretty: true });
  assert.equal(pretty.parseError, false);
  assert.equal(pretty.text, JSON.stringify({ a: 1, b: [2, 3] }, null, 2));

  const asRaw = formatArtifactContent(raw, '.json', { pretty: false });
  assert.equal(asRaw.parseError, false);
  assert.equal(asRaw.text, raw);

  const broken = formatArtifactContent('{bad json', '.json', { pretty: true });
  assert.equal(broken.parseError, true);
  assert.equal(broken.text, '{bad json');

  const md = formatArtifactContent('{"a":1}', '.md', { pretty: true });
  assert.equal(md.parseError, false);
  assert.equal(md.text, '{"a":1}');
});

test('artifactErrorMessage maps 415 / NOT_TEXT to read-only message', async () => {
  const { artifactErrorMessage } = await loadArtifactViewer();
  const { t } = await loadI18n();
  const zh = (key: string) => t(key, {}, 'zh-CN');
  const en = (key: string) => t(key, {}, 'en-US');

  assert.equal(artifactErrorMessage('NOT_TEXT', 415, zh), t('artifacts.notText', {}, 'zh-CN'));
  assert.equal(artifactErrorMessage(undefined, 415, en), t('artifacts.notText', {}, 'en-US'));
  assert.equal(
    artifactErrorMessage('NOT_FOUND', 404, en),
    `${t('artifacts.loadFailed', {}, 'en-US')} (NOT_FOUND)`,
  );
});

test('static checks: no innerHTML with artifact-content and allowlist includes artifact-viewer.js', () => {
  const html = fs.readFileSync(path.join(ROOT, 'src/gui/index.html'), 'utf8');
  for (const line of html.split(/\r?\n/)) {
    assert.equal(
      line.includes('artifact-content') && line.includes('innerHTML'),
      false,
      `Found innerHTML with artifact-content: ${line}`,
    );
  }
  assert.equal(html.includes('id="artifact-dialog"'), true);
  assert.equal(html.includes('artifactDlg.open'), true);

  const server = fs.readFileSync(path.join(ROOT, 'src/service/server.ts'), 'utf8');
  assert.equal(server.includes("'artifact-viewer.js'"), true);
});
