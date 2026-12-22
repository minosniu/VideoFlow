import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { describe, it } from 'node:test';
import { EXIT_CODE } from '../src/errors.js';

const CLI_BIN = path.resolve(process.cwd(), 'dist/cli.js');
const RETIRED = ['attempt', 'attempts', 'change', 'rework', 'archive', 'pipeline', 'index', 'impact'];

describe('v0.5.7 A8: retired legacy commands exit with VALIDATION and deleted files stay gone', () => {
  it('rejects every retired v0.5.6 command with VALIDATION exit code', () => {
    for (const cmd of RETIRED) {
      const res = spawnSync('node', [CLI_BIN, cmd], { encoding: 'utf8' });
      assert.equal(res.status, EXIT_CODE.VALIDATION, `expected VALIDATION for vf ${cmd}, got ${res.status}`);
      assert.match(res.stderr, /Unknown command/);
    }
    const ev = spawnSync('node', [CLI_BIN, 'remix', 'evidence-import'], { encoding: 'utf8' });
    assert.equal(ev.status, EXIT_CODE.VALIDATION, `expected VALIDATION for vf remix evidence-import, got ${ev.status}`);
    assert.match(ev.stderr, /Unknown command/);
  });

  it('confirms deleted legacy source files do not exist', () => {
    assert.equal(fs.existsSync(path.resolve(process.cwd(), 'src/diagnostics.ts')), false);
    assert.equal(fs.existsSync(path.resolve(process.cwd(), 'src/remix/evidence-import.ts')), false);
    assert.equal(fs.existsSync(path.resolve(process.cwd(), 'src/pipeline')), false);
    assert.equal(fs.existsSync(path.resolve(process.cwd(), 'src/workspaces/attempt.ts')), false);
    assert.equal(fs.existsSync(path.resolve(process.cwd(), 'src/index/store.ts')), false);
    assert.equal(fs.existsSync(path.resolve(process.cwd(), 'src/remix/candidate.ts')), false);
  });
});
