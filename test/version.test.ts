import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';

const ROOT = process.cwd();
const CLI = path.join(ROOT, 'dist', 'cli.js');

describe('version consistency', () => {
  it('package.json, vf --version, --help, and index.html match 0.5.22-rc.1', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')) as {
      version: string;
    };
    assert.equal(pkg.version, '0.5.22-rc.1');

    const verRes = spawnSync(process.execPath, [CLI, '--version'], { encoding: 'utf8' });
    assert.equal(verRes.status, 0, verRes.stderr);
    assert.equal(verRes.stdout.trim(), pkg.version);

    const helpRes = spawnSync(process.execPath, [CLI, '--help'], { encoding: 'utf8' });
    assert.equal(helpRes.status, 0, helpRes.stderr);
    const firstLine = helpRes.stdout.split(/\r?\n/, 1)[0];
    assert.equal(firstLine, `VideoFlow v${pkg.version}`);

    const html = fs.readFileSync(path.join(ROOT, 'src', 'gui', 'index.html'), 'utf8');
    assert.ok(
      html.includes(`<title>VideoFlow v${pkg.version}</title>`),
      'index.html <title> must match package.json version',
    );
    assert.ok(
      html.includes(`<strong>VideoFlow v${pkg.version}</strong>`),
      'index.html header <strong> must match package.json version',
    );
  });
});
