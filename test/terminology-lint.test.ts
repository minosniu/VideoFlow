import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { renderHelp } from '../src/cli.js';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(TEST_DIR, '../..');

function productNameHits(text: string, source: string): string[] {
  const stripped = text
    .replaceAll('OM-Revision', '')
    .replaceAll('vf --version', '')
    .replaceAll('--version', '')
    .replaceAll('Git commit', '')
    .replaceAll('git commit', '');
  const hits: string[] = [];
  if (/\bCommit\b/.test(stripped)) hits.push(`${source}: Commit`);
  if (/\bRevision\b/.test(stripped)) hits.push(`${source}: Revision`);
  if (/\bVersion\b/.test(stripped)) hits.push(`${source}: Version`);
  return hits;
}

describe('terminology lint', () => {
  it('keeps product help on snapshot wording', () => {
    const help = renderHelp('0.4.1');
    assert.match(help, /snapshot/i);
    assert.deepEqual(productNameHits(help, 'vf --help'), []);
  });

  it('scans the operator README for reserved product names', () => {
    const readme = fs.readFileSync(path.join(REPO_ROOT, 'README.md'), 'utf8');
    assert.deepEqual(productNameHits(readme, 'README.md'), []);
  });
});
