import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { saveSnapshot } from '../src/archive/save.js';
import { renderHelp } from '../src/cli.js';
import { showSnapshot } from '../src/relations/show.js';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(TEST_DIR, '../..');

function initTempGitRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-v057-ret-'));
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: dir });
  fs.writeFileSync(path.join(dir, 'README.md'), 'init\n', 'utf8');
  execFileSync('git', ['add', 'README.md'], { cwd: dir });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir });
  return dir;
}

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

describe('v0.5.7 retained invariants (migrated onto saveSnapshot / showSnapshot)', () => {
  it('terminology lint: SKILL.md, README.md, vf --help, and --json keys avoid reserved Commit/Revision/Version names', () => {
    const skill = fs.readFileSync(path.join(REPO_ROOT, 'skills/videoflow/SKILL.md'), 'utf8');
    const readme = fs.readFileSync(path.join(REPO_ROOT, 'README.md'), 'utf8');
    const help = renderHelp('0.5.7');
    for (const cmd of ['vf save', 'vf show', 'vf publish', 'vf clone']) {
      assert.ok(skill.includes(cmd), `SKILL.md missing ${cmd}`);
      assert.ok(readme.includes(cmd), `README.md missing ${cmd}`);
      assert.ok(help.includes(cmd), `help missing ${cmd}`);
    }
    const workflow = fs.readFileSync(path.join(REPO_ROOT, 'integrations/multica/workflow.md'), 'utf8');
    assert.deepEqual(productNameHits(help, 'help'), []);
    assert.deepEqual(productNameHits(skill, 'SKILL.md'), []);
    assert.doesNotMatch(skill, /\b(launches agents|launch an agent)\b/i);
    const retiredList = [
      'vf archive',
      'vf pipeline',
      'vf attempt',
      'vf attempts',
      'vf change',
      'vf rework',
      'vf index',
      'vf impact',
      'vf remix evidence-import',
      'vf remix task-init',
      'vf remix handoff',
      'vf remix reopen',
    ];
    for (const [docName, text] of [
      ['SKILL.md', skill],
      ['README.md', readme],
      ['workflow.md', workflow],
    ] as const) {
      for (const retired of retiredList) {
        assert.equal(text.includes(retired), false, `${docName} must not reference retired command: ${retired}`);
      }
    }

    const repoDir = initTempGitRepo();
    try {
      fs.writeFileSync(path.join(repoDir, 'a.txt'), 'a\n', 'utf8');
      const saved = saveSnapshot({ repoDir, paths: ['a.txt'], message: 'S1' });
      const view = showSnapshot(repoDir, saved.sha);
      assert.deepEqual(reservedKeyHits(collectKeys(view), 'showSnapshot'), []);
    } finally {
      fs.rmSync(repoDir, { recursive: true, force: true });
    }
  });

  it('narration segments & relations: tracks segments/0 and segments/1 independently with exact direct source', () => {
    const repoDir = initTempGitRepo();
    try {
      fs.mkdirSync(path.join(repoDir, 'assets/narration/segments'), { recursive: true });
      fs.writeFileSync(path.join(repoDir, 'assets/narration/segments/0.wav'), 'seg-0', 'utf8');
      fs.writeFileSync(path.join(repoDir, 'assets/narration/segments/1.wav'), 'seg-1-v1', 'utf8');
      const s1 = saveSnapshot({
        repoDir,
        paths: ['assets/narration/segments/0.wav', 'assets/narration/segments/1.wav'],
        message: 'S1 narration segments',
      });

      fs.writeFileSync(path.join(repoDir, 'assets/narration/segments/1.wav'), 'seg-1-v2', 'utf8');
      const s2 = saveSnapshot({
        repoDir,
        paths: ['assets/narration/segments/1.wav'],
        message: 'S2 update segment 1 only',
      });

      const v2 = showSnapshot(repoDir, s2.sha);
      assert.equal(v2.directSources.find((d) => d.path === 'assets/narration/segments/0.wav')?.kind, 'continued');
      assert.equal(v2.directSources.find((d) => d.path === 'assets/narration/segments/0.wav')?.sourceSha, s1.sha);
      assert.ok(v2.changesVsParents[0]?.replaced.includes('assets/narration/segments/1.wav'));
      assert.ok(!v2.changesVsParents[0]?.replaced.includes('assets/narration/segments/0.wav'));
    } finally {
      fs.rmSync(repoDir, { recursive: true, force: true });
    }
  });

  it('repository contains no fake local schemas/ directory (native $OPENMONTAGE_DIR/schemas/ only)', () => {
    assert.equal(fs.existsSync(path.join(REPO_ROOT, 'schemas')), false);
  });
});
