import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';

const ROOT = process.cwd();

describe('package publish readiness', () => {
  it('has required metadata, bin.vf, files allowlist, and prepack script', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')) as {
      name: string;
      version: string;
      bin?: Record<string, string>;
      files?: string[];
      scripts?: Record<string, string>;
      repository?: { type?: string; url?: string };
      publishConfig?: { access?: string; provenance?: boolean };
    };

    assert.equal(pkg.name, 'videoflow');
    assert.equal(pkg.bin?.vf, './dist/cli.js');
    assert.ok(Array.isArray(pkg.files), 'files must be an array');
    assert.ok(pkg.files.includes('dist'), 'files must include dist');
    assert.ok(pkg.files.includes('skills'), 'files must include literal "skills"');
    assert.ok(pkg.files.includes('!dist/**/*.map'), 'files must exclude source maps');
    assert.ok(pkg.files.includes('!dist/**/*.d.ts'), 'files must exclude .d.ts files');
    assert.equal(pkg.repository?.type, 'git');
    assert.equal(pkg.repository?.url, 'git+https://github.com/minosniu/VideoFlow.git');
    assert.equal(pkg.publishConfig?.access, 'public');
    assert.equal(pkg.publishConfig?.provenance, true);
    assert.ok(pkg.scripts?.prepack?.includes('npm run build'), 'prepack must run clean build');
    assert.ok(pkg.scripts?.['pack:skill'], 'pack:skill script must exist');
  });
});
