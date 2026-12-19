import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { renderHelp } from '../src/cli.js';
import { buildSkyBlueChain } from './helpers/sky-blue-chain.js';
import { vf } from './helpers/archive.js';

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

function collectKeys(value: unknown, keys: string[] = []): string[] {
  if (Array.isArray(value)) {
    for (const item of value) collectKeys(item, keys);
    return keys;
  }
  if (value !== null && typeof value === 'object') {
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      keys.push(key);
      collectKeys(child, keys);
    }
  }
  return keys;
}

function reservedKeyHits(keys: string[], source: string): string[] {
  return keys
    .filter((key) => /^(commit|revision|version)$/i.test(key))
    .map((key) => `${source}: ${key}`);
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

  it('scans SKILL.md and CLI JSON keys for reserved product names', async () => {
    const skill = fs.readFileSync(path.join(REPO_ROOT, 'skills/videoflow/SKILL.md'), 'utf8');
    assert.deepEqual(productNameHits(skill, 'SKILL.md'), []);

    const { project, shas } = await buildSkyBlueChain();
    const outputs = [
      await vf(project, ['project', 'init', '--repo', path.join(project.root, 'other'), '--project', 'other-sky', '--json']),
      await vf(project, ['status', '--repo', project.repoDir, '--project', project.projectId, '--task', 'task-publish-01', '--json']),
      await vf(project, ['trace', '--repo', project.repoDir, '--at', shas.publish!, '--path', 'assets/audio/voice_02.wav', '--json']),
      await vf(project, ['assets', '--repo', project.repoDir, '--at', shas.publish!, '--json']),
      await vf(project, ['assets', '--repo', project.repoDir, '--at', shas.publish!, '--coverage', '--json']),
    ];
    const hits: string[] = [];
    for (const [index, result] of outputs.entries()) {
      if (result.exitCode !== 0) continue;
      hits.push(...reservedKeyHits(collectKeys(JSON.parse(result.stdout)), `cli-json-${index}`));
      hits.push(...productNameHits(result.stdout, `cli-json-${index}`));
    }
    assert.deepEqual(hits, []);
  });
});
