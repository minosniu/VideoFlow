import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { pathToFileURL } from 'node:url';

const ROOT = process.cwd();

interface FileEntry {
  path: string; // repo-relative POSIX path
  content: string;
}

const IMPORT_SPEC_RE =
  /(?:\bfrom\s+|\bimport\s*\(\s*)['"]([^'"]+)['"]/g;

function extractImports(content: string): string[] {
  const specs: string[] = [];
  for (const m of content.matchAll(IMPORT_SPEC_RE)) {
    if (m[1]) specs.push(m[1]);
  }
  return specs;
}

function listFiles(dir: string, exts: string[]): FileEntry[] {
  if (!fs.existsSync(dir)) return [];
  const out: FileEntry[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...listFiles(full, exts));
    } else if (exts.some((ext) => entry.name.endsWith(ext))) {
      const rel = path.relative(ROOT, full).split(path.sep).join('/');
      out.push({ path: rel, content: fs.readFileSync(full, 'utf8') });
    }
  }
  return out;
}

function checkPublicEntryPoint(files: FileEntry[]): string[] {
  const violations: string[] = [];
  for (const f of files) {
    if (f.path === 'test/feature-boundaries.test.ts') continue;
    const callerFeature = f.path.match(/^src\/features\/([^/]+)\//)?.[1] ?? null;
    for (const spec of extractImports(f.content)) {
      const browserMatch = spec.match(/^\/gui\/features\/([^/]+)\/(.+)$/);
      if (browserMatch) {
        const [, targetFeature, targetFile] = browserMatch;
        if (callerFeature !== targetFeature && targetFile !== 'index.js') {
          violations.push(`${f.path}: imports internal browser module ${spec}`);
        }
        continue;
      }
      const fsMatch = spec.match(/(?:^|\/)src\/features\/([^/]+)\/(.+)$/);
      if (fsMatch) {
        const [, targetFeature, targetFile] = fsMatch;
        if (callerFeature !== targetFeature && !/^index\.(js|ts|mjs)$/.test(targetFile ?? '')) {
          violations.push(`${f.path}: imports internal feature file ${spec}`);
        }
      }
    }
  }
  return violations;
}

function checkBrowserIsolation(files: FileEntry[]): string[] {
  const violations: string[] = [];
  for (const f of files) {
    if (!f.path.startsWith('src/features/') || !f.path.endsWith('.js')) continue;
    if (f.path.includes('.test.')) continue;
    for (const spec of extractImports(f.content)) {
      if (spec.startsWith('node:')) {
        violations.push(`${f.path}: imports Node built-in ${spec}`);
      } else if (
        /(?:^|\/)(?:src\/)?(?:git|service)\//.test(spec) ||
        /(?:^|\/)save[^/]*\.(?:js|ts)$/.test(spec) ||
        /(?:^|\/)cart\.(?:js|ts)$/.test(spec)
      ) {
        violations.push(`${f.path}: imports server module ${spec}`);
      }
    }
  }
  return violations;
}

function checkNoReverseCoupling(files: FileEntry[]): string[] {
  const violations: string[] = [];
  for (const f of files) {
    if (!f.path.startsWith('src/features/') || !f.path.endsWith('.js')) continue;
    if (f.path.includes('.test.')) continue;
    for (const spec of extractImports(f.content)) {
      if (!spec.startsWith('./') || spec.slice(2).includes('/')) {
        violations.push(`${f.path}: non-local import ${spec} (only ./ sibling imports allowed)`);
      }
    }
  }
  return violations;
}

function parseAllowlistEntries(serverSrc: string): string[] {
  const match = serverSrc.match(/const GUI_JS_ALLOWLIST = new Set\(\[([\s\S]*?)\]\);/);
  assert.ok(match, 'GUI_JS_ALLOWLIST not found in src/service/server.ts');
  const entries: string[] = [];
  for (const m of (match[1] ?? '').matchAll(/['"]([^'"]+)['"]/g)) {
    if (m[1]) entries.push(m[1]);
  }
  return entries;
}

function checkAllowlist(serverSrc: string): string[] {
  const entries = new Set(parseAllowlistEntries(serverSrc));
  const violations: string[] = [];
  for (const req of [
    'features/grid/index.js',
    'features/grid/grid-state.js',
    'features/grid/grid-player.js',
  ]) {
    if (!entries.has(req)) violations.push(`missing allowlist entry: ${req}`);
  }
  for (const forbidden of ['grid-state.js', 'grid-player.js']) {
    if (entries.has(forbidden)) violations.push(`forbidden stale allowlist entry: ${forbidden}`);
  }
  return violations;
}

describe('v0.5.28 feature boundaries', () => {
  it('Rule 1: external callers import only feature public entry point (index.*)', () => {
    const repoFiles = [
      ...listFiles(path.join(ROOT, 'src'), ['.ts', '.js', '.html']),
      ...listFiles(path.join(ROOT, 'test'), ['.ts', '.js']),
    ];
    assert.deepEqual(checkPublicEntryPoint(repoFiles), []);

    // Positive synthetic fixture
    assert.deepEqual(
      checkPublicEntryPoint([
        { path: 'src/gui/index.html', content: "import { x } from '/gui/features/grid/index.js';" },
        { path: 'src/features/grid/grid-player.js', content: "import { y } from './grid-state.js';" },
      ]),
      [],
    );
    // Negative synthetic fixture
    assert.equal(
      checkPublicEntryPoint([
        { path: 'src/gui/index.html', content: "import { x } from '/gui/features/grid/grid-state.js';" },
      ]).length,
      1,
    );
    assert.equal(
      checkPublicEntryPoint([
        { path: 'test/other.test.ts', content: "import { x } from '../src/features/grid/grid-state.js';" },
      ]).length,
      1,
    );
  });

  it('Rule 2: feature browser modules do not import node:* or server modules', () => {
    const repoFiles = listFiles(path.join(ROOT, 'src', 'features'), ['.js']);
    assert.deepEqual(checkBrowserIsolation(repoFiles), []);

    // Positive synthetic fixture
    assert.deepEqual(
      checkBrowserIsolation([
        { path: 'src/features/grid/grid-player.js', content: "import { x } from './grid-state.js';" },
      ]),
      [],
    );
    // Negative synthetic fixture
    assert.equal(
      checkBrowserIsolation([
        { path: 'src/features/grid/grid-state.js', content: "import fs from 'node:fs';" },
      ]).length,
      1,
    );
    assert.equal(
      checkBrowserIsolation([
        { path: 'src/features/grid/grid-state.js', content: "import { s } from '../service/server.js';" },
      ]).length,
      1,
    );
  });

  it('Rule 3: feature browser modules use only ./ sibling relative imports', () => {
    const repoFiles = listFiles(path.join(ROOT, 'src', 'features'), ['.js']);
    assert.deepEqual(checkNoReverseCoupling(repoFiles), []);

    // Positive synthetic fixture
    assert.deepEqual(
      checkNoReverseCoupling([
        { path: 'src/features/grid/index.js', content: "export { a } from './grid-state.js';" },
      ]),
      [],
    );
    // Negative synthetic fixture
    assert.equal(
      checkNoReverseCoupling([
        { path: 'src/features/grid/grid-state.js', content: "import { x } from '../../gui/preview-state.js';" },
      ]).length,
      1,
    );
  });

  it('Rule 4: src/gui/ has no stray grid-state.js or grid-player.js', () => {
    assert.equal(fs.existsSync(path.join(ROOT, 'src', 'gui', 'grid-state.js')), false);
    assert.equal(fs.existsSync(path.join(ROOT, 'src', 'gui', 'grid-player.js')), false);
  });

  it('Rule 5: GUI_JS_ALLOWLIST has exact features/grid entries and no stale entries', () => {
    const serverSrc = fs.readFileSync(path.join(ROOT, 'src', 'service', 'server.ts'), 'utf8');
    assert.deepEqual(checkAllowlist(serverSrc), []);

    // Negative synthetic fixture
    const badSrc = `const GUI_JS_ALLOWLIST = new Set(['grid-state.js', 'features/grid/index.js']);`;
    assert.ok(checkAllowlist(badSrc).length >= 3);
  });

  it('Rule 6: missing allowlisted feature file returns 404 (not 500)', async () => {
    const tmpDist = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-dist-enoent-'));
    const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-repo-enoent-'));
    try {
      fs.cpSync(path.join(ROOT, 'dist'), tmpDist, { recursive: true });
      fs.rmSync(path.join(tmpDist, 'gui', 'features', 'grid', 'grid-player.js'));
      execFileSync('git', ['init', '-b', 'main'], { cwd: tmpRepo, stdio: 'ignore' });

      const { startServer } = (await import(
        pathToFileURL(path.join(tmpDist, 'service', 'server.js')).href
      )) as {
        startServer: (
          repo: string,
          opts: { port: number },
        ) => Promise<{ url: string; close: () => Promise<void> }>;
      };
      const srv = await startServer(tmpRepo, { port: 0 });
      try {
        const res = await fetch(`${srv.url}/gui/features/grid/grid-player.js`);
        assert.equal(res.status, 404, `expected 404 for missing allowlisted file, got ${res.status}`);
      } finally {
        await srv.close();
      }
    } finally {
      fs.rmSync(tmpDist, { recursive: true, force: true });
      fs.rmSync(tmpRepo, { recursive: true, force: true });
    }
  });

  it('Rule 7: dist/gui/ has no stale grid-state.js or grid-player.js', () => {
    assert.equal(fs.existsSync(path.join(ROOT, 'dist', 'gui', 'grid-state.js')), false);
    assert.equal(fs.existsSync(path.join(ROOT, 'dist', 'gui', 'grid-player.js')), false);
  });
});
