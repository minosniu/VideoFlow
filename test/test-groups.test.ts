import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';

const ROOT = process.cwd();
const CORE_RE = /^(?:test\/[^/]+\.test\.ts|src\/features\/.+\.test\.ts)$/;
const INTEGRATION_RE = /^test\/integrations\/.+\.test\.ts$/;

function walkTests(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...walkTests(full));
    } else if (entry.name.endsWith('.test.ts')) {
      out.push(path.relative(ROOT, full).split(path.sep).join('/'));
    }
  }
  return out.sort();
}

describe('test groups separation', () => {
  it('every test file belongs to exactly one of core or integration', () => {
    const all = [
      ...walkTests(path.resolve(ROOT, 'test')),
      ...walkTests(path.resolve(ROOT, 'src', 'features')),
    ].sort();
    assert.ok(all.length > 0, 'expected test files under test/ or src/features/');

    const core: string[] = [];
    const integration: string[] = [];
    const orphan: string[] = [];
    const overlap: string[] = [];

    for (const rel of all) {
      const inCore = CORE_RE.test(rel);
      const inIntegration = INTEGRATION_RE.test(rel);
      if (inCore && inIntegration) {
        overlap.push(rel);
      } else if (inCore) {
        core.push(rel);
      } else if (inIntegration) {
        integration.push(rel);
      } else {
        orphan.push(rel);
      }
    }

    assert.deepEqual(overlap, [], `Test files matched both groups: ${overlap.join(', ')}`);
    assert.deepEqual(orphan, [], `Unexpected test files outside core or integrations: ${orphan.join(', ')}`);
    assert.ok(core.length > 0, 'expected core tests');
    assert.ok(integration.length > 0, 'expected integration tests');
    assert.equal(core.length + integration.length, all.length);
  });

  it('package.json defines disjoint core and integration globs whose union is full test', () => {
    const pkg = JSON.parse(fs.readFileSync('package.json', 'utf8')) as {
      scripts: Record<string, string>;
    };
    assert.equal(
      pkg.scripts['test:core'],
      "npm run test:prepare && node --test 'dist-test/test/*.test.js' 'dist-test/src/features/**/*.test.js'",
    );
    assert.equal(
      pkg.scripts['test:integration'],
      "npm run test:prepare && node --test 'dist-test/test/integrations/**/*.test.js'",
    );
    assert.equal(
      pkg.scripts['test'],
      "npm run test:prepare && node --test 'dist-test/test/*.test.js' 'dist-test/test/integrations/**/*.test.js' 'dist-test/src/features/**/*.test.js'",
    );
  });
});
