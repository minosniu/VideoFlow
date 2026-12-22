import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(TEST_DIR, '../..');

describe('v0.5.7 retained invariants (migrated from legacy archive-dependent tests)', () => {
  it('SKILL.md uses v0.5.7 commands and never claims to launch agents', () => {
    const skill = fs.readFileSync(path.join(REPO_ROOT, 'skills/videoflow/SKILL.md'), 'utf8');
    assert.match(skill, /vf save/);
    assert.match(skill, /vf show/);
    assert.match(skill, /vf publish/);
    assert.match(skill, /vf clone/);
    assert.doesNotMatch(skill, /\b(launches agents|launch an agent)\b/i);
  });

  it('repository contains no fake local schemas/ directory (native $OPENMONTAGE_DIR/schemas/ only)', () => {
    assert.equal(fs.existsSync(path.join(REPO_ROOT, 'schemas')), false);
  });
});
