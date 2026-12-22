import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { renderHelp } from '../src/cli.js';
import { COMMAND_REGISTRY, findCommandByLegacy, getCommandDefinition } from '../src/commands/registry.js';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(TEST_DIR, '../..');
const REMOVED = ['vf run', 'vf create', 'vf snap', 'vf checkout', 'vf gui', 'vf tui'];

function collectDocs(): string[] {
  const files = [
    path.join(REPO_ROOT, 'skills/videoflow/SKILL.md'),
    path.join(REPO_ROOT, 'integrations/multica/production.md'),
    path.join(REPO_ROOT, 'integrations/multica/engineering.md'),
    path.join(REPO_ROOT, 'integrations/multica/handoff.md'),
    path.join(REPO_ROOT, 'integrations/multica/workflow.md'),
  ];
  return files.map((file) => fs.readFileSync(file, 'utf8'));
}

function commandHeads(text: string): string[] {
  const heads = new Set<string>();
  for (const match of text.matchAll(/\bvf ([a-z]+(?: [a-z]+)?)/g)) {
    heads.add(match[1]!);
  }
  return [...heads];
}

describe('R15 skill and role briefs', () => {
  it('lists only implemented vf commands and never launches agents', () => {
    const help = renderHelp('0.4.2');
    const docs = collectDocs().join('\n');
    for (const removed of REMOVED) {
      assert.equal(new RegExp(`\\b${removed}\\b`).test(docs), false, removed);
    }
    assert.match(docs, /does not launch agents/i);
    const production = fs.readFileSync(path.join(REPO_ROOT, 'integrations/multica/production.md'), 'utf8');
    const handoff = fs.readFileSync(path.join(REPO_ROOT, 'integrations/multica/handoff.md'), 'utf8');
    assert.match(production, /vf receipt begin/);
    assert.match(production, /vf receipt end/);
    assert.match(handoff, /vf receipt begin/);
    assert.match(handoff, /vf receipt end/);
    assert.equal(/\b(launches agents|launch an agent|vf run)\b/i.test(docs), false);
    for (const head of commandHeads(docs)) {
      const [token, sub] = head.split(' ');
      const known =
        help.includes(token!) ||
        getCommandDefinition(token!) !== undefined ||
        findCommandByLegacy(token!, sub) !== undefined ||
        COMMAND_REGISTRY.some((d) => d.legacyEntries.includes(head) || d.legacyEntries.includes(token!));
      assert.equal(known, true, head);
    }
  });
});
