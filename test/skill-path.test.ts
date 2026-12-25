import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';

const ROOT = process.cwd();
const CLI = path.join(ROOT, 'dist', 'cli.js');

describe('vf skill path', () => {
  it('prints an existing directory containing SKILL.md', () => {
    const res = spawnSync(process.execPath, [CLI, 'skill', 'path'], { encoding: 'utf8' });
    assert.equal(res.status, 0, res.stderr);
    const skillDir = res.stdout.trim();
    assert.ok(path.isAbsolute(skillDir), 'path must be absolute');
    assert.ok(fs.existsSync(path.join(skillDir, 'SKILL.md')), 'SKILL.md must exist');
  });

  it('supports --json with path and version matching package.json', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')) as {
      version: string;
    };
    const res = spawnSync(process.execPath, [CLI, 'skill', 'path', '--json'], { encoding: 'utf8' });
    assert.equal(res.status, 0, res.stderr);
    const data = JSON.parse(res.stdout) as { path: string; version: string };
    assert.equal(data.version, pkg.version);
    assert.ok(path.isAbsolute(data.path), 'json path must be absolute');
    assert.ok(fs.existsSync(path.join(data.path, 'SKILL.md')), 'SKILL.md must exist');
  });
});
