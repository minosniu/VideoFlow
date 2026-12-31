import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { scanSource, scanTree } from './source-scan.js';
import { pathToFileURL } from 'node:url';

const ROOT = process.cwd();

interface FileEntry {
  path: string; // repo-relative POSIX path
  content: string;
}

const MIXED_FEATURES = new Set(['cart', 'graph']);
const BROWSER_ONLY_FEATURES = new Set(['grid', 'compare']);
const ALL_FEATURES = new Set([...MIXED_FEATURES, ...BROWSER_ONLY_FEATURES]);

const OLD_SOURCE_AND_TEST_PATHS = [
  'src/gui/grid-state.js',
  'src/gui/grid-player.js',
  'src/cart.ts',
  'src/gui/cart-state.js',
  'test/cart.test.ts',
  'test/v0524-gui.test.ts',
  'src/gui/compare-state.js',
  'test/v0526-compare.test.ts',
  'src/git/relations.ts',
  'src/git/draft-branch.ts',
  'src/gui/graph-layout.js',
  'src/gui/graph-state.js',
  'src/gui/revision-sync.js',
  'test/relations.test.ts',
  'test/draft-branch.test.ts',
  'test/graph-layout.test.ts',
];

const STALE_DIST_PATHS = [
  'dist/gui/grid-state.js',
  'dist/gui/grid-player.js',
  'dist/gui/cart-state.js',
  'dist/gui/compare-state.js',
  'dist/gui/graph-layout.js',
  'dist/gui/graph-state.js',
  'dist/gui/revision-sync.js',
  ...['cart', 'git/relations', 'git/draft-branch'].flatMap((stem) =>
    ['.js', '.js.map', '.d.ts', '.d.ts.map'].map((suffix) => `dist/${stem}${suffix}`),
  ),
];

const EXPECTED_FEATURE_ALLOWLIST = [
  'features/grid/index.js',
  'features/grid/grid-state.js',
  'features/grid/grid-player.js',
  'features/cart/index.js',
  'features/cart/cart-state.js',
  'features/compare/index.js',
  'features/compare/compare-state.js',
  'features/graph/index.js',
  'features/graph/graph-layout.js',
  'features/graph/graph-state.js',
  'features/graph/revision-sync.js',
];

const FORBIDDEN_FLAT_ALLOWLIST_KEYS = [
  'grid-state.js',
  'grid-player.js',
  'cart-state.js',
  'compare-state.js',
  'graph-layout.js',
  'graph-state.js',
  'revision-sync.js',
];

const IMPORT_SPEC_RE =
  /(?:\b(?:import|export)\s+(?:type\s+)?(?:[^;'"]*?\s+from\s+)?|\bimport\s*\(\s*)['"]([^'"]+)['"]/g;

function extractScriptBodies(html: string): string {
  const bodies: string[] = [];
  for (const m of html.matchAll(/<script\b[^>]*type=["']module["'][^>]*>([\s\S]*?)<\/script>/gi)) {
    if (m[1]) bodies.push(m[1]);
  }
  return bodies.join('\n');
}

function extractImports(file: FileEntry): string[] {
  const src = file.path.endsWith('.html') ? extractScriptBodies(file.content) : file.content;
  const specs: string[] = [];
  for (const m of src.matchAll(IMPORT_SPEC_RE)) {
    if (m[1]) specs.push(m[1]);
  }
  return specs;
}

function extractComputedFeaturePaths(content: string): string[] {
  const out: string[] = [];
  for (const m of content.matchAll(/path\.join\(\s*ROOT\s*,([^)]+)\)/g)) {
    const parts = [...(m[1] ?? '').matchAll(/['"]([^'"]+)['"]/g)].map((p) => p[1] ?? '');
    if (parts[0] === 'src' && parts[1] === 'features' && parts.length >= 3) {
      out.push(path.posix.normalize(parts.join('/')));
    }
  }
  for (const m of content.matchAll(/path\.resolve\(\s*['"](src\/features\/[^'"]+)['"]/g)) {
    if (m[1]) out.push(path.posix.normalize(m[1]));
  }
  return out;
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

function resolveImportTarget(importerPath: string, spec: string): string {
  if (spec.startsWith('node:') || spec.startsWith('/gui/')) return spec;
  if (spec.startsWith('.')) {
    const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(importerPath), spec));
    if (resolved.endsWith('.js')) {
      const tsCandidate = resolved.slice(0, -3) + '.ts';
      if (fs.existsSync(path.join(ROOT, tsCandidate))) return tsCandidate;
    }
    return resolved;
  }
  return spec;
}

function featureOfPath(p: string): string | null {
  return p.match(/^src\/features\/([^/]+)\//)?.[1] ?? null;
}

function isBrowserFeatureFile(p: string): boolean {
  if (!p.endsWith('.js') || p.includes('.test.')) return false;
  const m = p.match(/^src\/features\/([^/]+)\/(.+)$/);
  if (!m) return false;
  const [, feat, rest] = m;
  if (MIXED_FEATURES.has(feat!)) return rest!.startsWith('gui/');
  if (BROWSER_ONLY_FEATURES.has(feat!)) return !rest!.includes('/');
  return false;
}

function checkPublicEntryPoint(files: FileEntry[]): string[] {
  const violations: string[] = [];
  for (const f of files) {
    if (f.path === 'test/feature-boundaries.test.ts') continue;
    const callerFeature = featureOfPath(f.path);
    const isTest = f.path.includes('.test.');

    for (const spec of extractImports(f)) {
      if (spec.startsWith('/gui/features/')) {
        const normalized = path.posix.normalize(spec);
        const m = normalized.match(/^\/gui\/features\/([^/]+)\/(.+)$/);
        if (!m) {
          violations.push(`${f.path}: invalid browser feature URL ${spec}`);
          continue;
        }
        const [, targetFeature, targetFile] = m;
        if (targetFile!.startsWith('gui/')) {
          violations.push(`${f.path}: browser URL must omit gui/ segment: ${spec}`);
        } else if (callerFeature !== targetFeature && targetFile !== 'index.js') {
          violations.push(`${f.path}: imports internal browser module ${spec}`);
        }
        continue;
      }

      const target = resolveImportTarget(f.path, spec);
      const m = target.match(/^src\/features\/([^/]+)\/(.+)$/);
      if (!m) continue;
      const [, targetFeature, targetFile] = m;
      if (callerFeature === targetFeature) continue;

      if (targetFile === 'index.ts') continue;
      if (MIXED_FEATURES.has(targetFeature!) && targetFile === 'gui/index.js') continue;
      if (BROWSER_ONLY_FEATURES.has(targetFeature!) && targetFile === 'index.js') {
        if (!isTest) {
          violations.push(`${f.path}: non-test Node code imports browser-only entry ${spec}`);
        }
        continue;
      }
      violations.push(`${f.path}: imports internal feature file ${spec} (resolved: ${target})`);
    }

    for (const computed of extractComputedFeaturePaths(f.content)) {
      const m = computed.match(/^src\/features\/([^/]+)\/(.+)$/);
      if (!m) continue;
      const [, targetFeature, targetFile] = m;
      if (callerFeature === targetFeature) continue;
      if (MIXED_FEATURES.has(targetFeature!) && (targetFile === 'gui/index.js' || targetFile === 'index.ts')) continue;
      if (BROWSER_ONLY_FEATURES.has(targetFeature!) && targetFile === 'index.js') continue;
      violations.push(`${f.path}: computed path targets internal feature file ${computed}`);
    }
  }
  return violations;
}

function checkBrowserIsolation(files: FileEntry[]): string[] {
  const violations: string[] = [];
  for (const f of files) {
    if (!isBrowserFeatureFile(f.path)) continue;
    for (const spec of extractImports(f)) {
      if (spec.startsWith('node:')) {
        violations.push(`${f.path}: browser module imports Node built-in ${spec}`);
        continue;
      }
      const target = resolveImportTarget(f.path, spec);
      if (target.startsWith('src/git/') || target.startsWith('src/service/')) {
        violations.push(`${f.path}: browser module imports server module ${spec}`);
      } else if (target.endsWith('.ts')) {
        violations.push(`${f.path}: browser module imports TypeScript module ${spec}`);
      }
    }
  }
  return violations;
}

function checkNodeToGuiIsolation(files: FileEntry[]): string[] {
  const violations: string[] = [];
  for (const f of files) {
    if (!f.path.startsWith('src/features/') || !f.path.endsWith('.ts') || f.path.includes('.test.')) {
      continue;
    }
    for (const spec of extractImports(f)) {
      const target = resolveImportTarget(f.path, spec);
      if (target.includes('/gui/') || isBrowserFeatureFile(target)) {
        violations.push(`${f.path}: Node feature module imports browser file ${spec} (resolved: ${target})`);
      }
    }
  }
  return violations;
}

function checkNoCrossFeatureInternals(files: FileEntry[]): string[] {
  const violations: string[] = [];
  for (const f of files) {
    if (f.path.includes('.test.')) continue;
    if (isBrowserFeatureFile(f.path)) {
      const ownDir = path.posix.dirname(f.path);
      for (const spec of extractImports(f)) {
        const target = resolveImportTarget(f.path, spec);
        if (path.posix.dirname(target) !== ownDir) {
          violations.push(`${f.path}: browser module escapes its folder via ${spec} (resolved: ${target})`);
        }
      }
      continue;
    }
    if (f.path.startsWith('src/features/') && f.path.endsWith('.ts')) {
      const ownFeature = featureOfPath(f.path);
      for (const spec of extractImports(f)) {
        const target = resolveImportTarget(f.path, spec);
        const m = target.match(/^src\/features\/([^/]+)\/(.+)$/);
        if (!m) continue;
        const [, targetFeature, targetFile] = m;
        if (targetFeature !== ownFeature && targetFile !== 'index.ts') {
          violations.push(`${f.path}: Node feature module imports cross-feature internal ${spec}`);
        }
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
  const entries = parseAllowlistEntries(serverSrc);
  const entrySet = new Set(entries);
  const violations: string[] = [];
  const featureEntries = entries.filter((e) => e.startsWith('features/')).sort();
  const expectedSorted = [...EXPECTED_FEATURE_ALLOWLIST].sort();
  if (JSON.stringify(featureEntries) !== JSON.stringify(expectedSorted)) {
    violations.push(`features/* allowlist mismatch: got ${featureEntries.join(', ')}`);
  }
  for (const forbidden of FORBIDDEN_FLAT_ALLOWLIST_KEYS) {
    if (entrySet.has(forbidden)) violations.push(`forbidden stale allowlist entry: ${forbidden}`);
  }
  return violations;
}

describe('v0.5.29 feature boundaries (grid, cart, compare, graph)', () => {
  it('Rule 1: external callers use only public feature entry points', () => {
    const repoFiles = [
      ...listFiles(path.join(ROOT, 'src'), ['.ts', '.js', '.html']),
      ...listFiles(path.join(ROOT, 'test'), ['.ts', '.js']),
    ];
    assert.deepEqual(checkPublicEntryPoint(repoFiles), []);

    // Positive fixtures
    assert.deepEqual(
      checkPublicEntryPoint([
        { path: 'src/gui/index.html', content: "<script type=\"module\">import { x } from '/gui/features/cart/index.js';</script>" },
        { path: 'src/features/graph/relations.test.ts', content: "import { c } from '../cart/index.js';" },
        { path: 'test/other.test.ts', content: "const p = path.join(ROOT, 'src', 'features', 'cart', 'gui', 'index.js');" },
        { path: 'test/other.test.ts', content: "const p = path.resolve('src/features/compare/index.js');" },
      ]),
      [],
    );
    // Negative fixtures
    assert.equal(
      checkPublicEntryPoint([
        { path: 'src/gui/index.html', content: "<script type=\"module\">import { x } from '/gui/features/graph/gui/index.js';</script>" },
      ]).length,
      1,
    );
    assert.equal(
      checkPublicEntryPoint([
        { path: 'src/features/graph/relations.test.ts', content: "import { c } from '../cart/cart.js';" },
      ]).length,
      1,
    );
    assert.equal(
      checkPublicEntryPoint([
        { path: 'src/cli.ts', content: "import { x } from './features/compare/index.js';" },
      ]).length,
      1,
    );
    assert.equal(
      checkPublicEntryPoint([
        { path: 'src/cli.ts', content: "export const a = 1;\nimport './features/cart/cart.js';" },
      ]).length,
      1,
    );
    assert.equal(
      checkPublicEntryPoint([
        { path: 'test/other.test.ts', content: "const p = path.join(ROOT, 'src', 'features', 'cart', 'gui', 'cart-state.js');" },
      ]).length,
      1,
    );
  });

  it('Rule 2: browser feature modules do not import node:*, src/git/*, src/service/*, or .ts', () => {
    const repoFiles = listFiles(path.join(ROOT, 'src', 'features'), ['.js']);
    assert.deepEqual(checkBrowserIsolation(repoFiles), []);

    assert.deepEqual(
      checkBrowserIsolation([
        { path: 'src/features/graph/gui/index.js', content: "export { a } from './graph-layout.js';" },
      ]),
      [],
    );
    assert.equal(
      checkBrowserIsolation([
        { path: 'src/features/compare/compare-state.js', content: "import fs from 'node:fs';" },
      ]).length,
      1,
    );
    assert.equal(
      checkBrowserIsolation([
        { path: 'src/features/cart/gui/cart-state.js', content: "import { x } from '../../../git/lfs.js';" },
      ]).length,
      1,
    );
    assert.equal(
      checkBrowserIsolation([
        { path: 'src/features/cart/gui/cart-state.js', content: "import { x } from '../cart.ts';" },
      ]).length,
      1,
    );
  });

  it('Rule 3: Node feature modules do not import gui/ folders or browser .js files', () => {
    const repoFiles = listFiles(path.join(ROOT, 'src', 'features'), ['.ts']);
    assert.deepEqual(checkNodeToGuiIsolation(repoFiles), []);

    assert.deepEqual(
      checkNodeToGuiIsolation([
        { path: 'src/features/cart/cart.ts', content: "import { x } from '../../git/exec.js';" },
      ]),
      [],
    );
    assert.equal(
      checkNodeToGuiIsolation([
        { path: 'src/features/cart/cart.ts', content: "import { x } from './gui/cart-state.js';" },
      ]).length,
      1,
    );
    assert.equal(
      checkNodeToGuiIsolation([
        { path: 'src/features/graph/relations.ts', content: "import { x } from '../compare/index.js';" },
      ]).length,
      1,
    );
  });

  it('Rule 4: no cross-feature internal imports (including ./../ escapes)', () => {
    const repoFiles = listFiles(path.join(ROOT, 'src', 'features'), ['.js', '.ts']);
    assert.deepEqual(checkNoCrossFeatureInternals(repoFiles), []);

    assert.deepEqual(
      checkNoCrossFeatureInternals([
        { path: 'src/features/grid/index.js', content: "export { a } from './grid-state.js';" },
      ]),
      [],
    );
    assert.equal(
      checkNoCrossFeatureInternals([
        { path: 'src/features/grid/grid-state.js', content: "import { x } from './../compare/compare-state.js';" },
      ]).length,
      1,
    );
    assert.equal(
      checkNoCrossFeatureInternals([
        { path: 'src/features/graph/relations.ts', content: "import { x } from '../cart/cart.js';" },
      ]).length,
      1,
    );
  });

  it('Rule 5: old paths removed and GUI_JS_ALLOWLIST matches the 11 feature paths', () => {
    for (const oldPath of OLD_SOURCE_AND_TEST_PATHS) {
      assert.equal(fs.existsSync(path.join(ROOT, oldPath)), false, `old path still exists: ${oldPath}`);
    }
    for (const stale of STALE_DIST_PATHS) {
      assert.equal(fs.existsSync(path.join(ROOT, stale)), false, `stale dist path still exists: ${stale}`);
    }
    assert.equal(ALL_FEATURES.size, 4);

    const serverSrc = fs.readFileSync(path.join(ROOT, 'src', 'service', 'server.ts'), 'utf8');
    assert.deepEqual(checkAllowlist(serverSrc), []);

    const badSrc = `const GUI_JS_ALLOWLIST = new Set(['cart-state.js', 'features/grid/index.js']);`;
    assert.ok(checkAllowlist(badSrc).length >= 2);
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
});

describe('v0.5.35 source boundaries', () => {
  it('real src/ tree passes all v0.5.35 source rules', () => {
    const violations = scanTree(ROOT);
    assert.deepEqual(
      violations,
      [],
      `Source violations:\n${violations.map((v) => `${v.rule} ${v.file}:${v.line}`).join('\n')}`,
    );
  });

  it('scanner catches violations and ignores safe patterns', () => {
    // no-eval
    assert.deepEqual(scanSource('src/a.ts', 'eval("1")'), [{ rule: 'no-eval', file: 'src/a.ts', line: 1 }]);
    assert.deepEqual(scanSource('src/a.ts', 'new Function("return 1")'), [{ rule: 'no-eval', file: 'src/a.ts', line: 1 }]);
    assert.deepEqual(scanSource('src/a.ts', '// eval("1")\nconst s = "new Function()";'), []);

    // no-inner-html
    assert.deepEqual(scanSource('src/gui/x.js', 'el.innerHTML = "";'), [{ rule: 'no-inner-html', file: 'src/gui/x.js', line: 1 }]);
    assert.deepEqual(scanSource('src/gui/x.js', "el['innerHTML'] = '';"), [{ rule: 'no-inner-html', file: 'src/gui/x.js', line: 1 }]);
    assert.deepEqual(scanSource('src/features/a/x.test.ts', 'el.innerHTML = "a";'), [{ rule: 'no-inner-html', file: 'src/features/a/x.test.ts', line: 1 }]);
    assert.deepEqual(scanSource('src/gui/x.js', 'el.replaceChildren();'), []);

    // fetch-outside-api-client
    assert.deepEqual(scanSource('src/gui/x.js', 'fetch(\n  "/api"\n);'), [{ rule: 'fetch-outside-api-client', file: 'src/gui/x.js', line: 1 }]);
    assert.deepEqual(scanSource('src/features/x/api-client.js', 'fetch("/api");'), [{ rule: 'fetch-outside-api-client', file: 'src/features/x/api-client.js', line: 1 }]);
    assert.deepEqual(scanSource('src/gui/api-client.js', 'fetch("/api");'), []);
    assert.deepEqual(scanSource('src/features/x/a.test.ts', 'fetch("/api");'), []);
    assert.deepEqual(scanSource('src/gui/x.js', 'prefetch("/api"); // fetch("x")\nconst s = "fetch(1)";'), []);

    // HTML executable vs non-executable scripts
    assert.deepEqual(
      scanSource('src/gui/p.html', '<script>\nfetch("/a");\n</script>'),
      [{ rule: 'fetch-outside-api-client', file: 'src/gui/p.html', line: 2 }],
    );
    assert.deepEqual(
      scanSource('src/gui/p.html', '<script type="module">\nfetch("/a");\n</script>'),
      [{ rule: 'fetch-outside-api-client', file: 'src/gui/p.html', line: 2 }],
    );
    assert.deepEqual(
      scanSource('src/gui/p.html', '<script type="application/json">{"x":"fetch("}</script>'),
      [],
    );

    // child-process-outside-allowlist
    assert.deepEqual(
      scanSource('src/gui/sub/exec.ts', "import { spawn } from 'child_process';"),
      [{ rule: 'child-process-outside-allowlist', file: 'src/gui/sub/exec.ts', line: 1 }],
    );
    assert.deepEqual(
      scanSource('src/a.ts', "export * from 'node:child_process';"),
      [{ rule: 'child-process-outside-allowlist', file: 'src/a.ts', line: 1 }],
    );
    assert.deepEqual(
      scanSource('src/a.ts', "await import('child_process');"),
      [{ rule: 'child-process-outside-allowlist', file: 'src/a.ts', line: 1 }],
    );
    assert.deepEqual(
      scanSource('src/a.ts', "require('node:child_process');"),
      [{ rule: 'child-process-outside-allowlist', file: 'src/a.ts', line: 1 }],
    );
    assert.deepEqual(scanSource('src/git/exec.ts', "import { execFileSync } from 'node:child_process';"), []);
  });

  it('src/save/ modules do not import save.js and src/save/index.ts does not exist', () => {
    const saveDir = path.join(ROOT, 'src', 'save');
    assert.equal(fs.existsSync(path.join(saveDir, 'index.ts')), false);
    for (const file of fs.readdirSync(saveDir)) {
      if (!file.endsWith('.ts')) continue;
      const content = fs.readFileSync(path.join(saveDir, file), 'utf8');
      assert.equal(content.includes('../save.js'), false, `src/save/${file} must not import ../save.js`);
    }
  });
});
