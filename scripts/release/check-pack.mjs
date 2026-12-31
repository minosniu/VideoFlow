import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const SHEBANG = '#!/usr/bin/env node\n';

export function checkCliEntry(cwd = process.cwd()) {
  const cliPath = path.join(cwd, 'dist', 'cli.js');
  const stat = fs.lstatSync(cliPath);
  if (!stat.isFile()) {
    throw new Error(`CLI entry ${cliPath} must be a regular file.`);
  }

  const fd = fs.openSync(cliPath, 'r');
  let header;
  try {
    const buf = Buffer.alloc(SHEBANG.length);
    const bytesRead = fs.readSync(fd, buf, 0, buf.length, 0);
    header = buf.subarray(0, bytesRead).toString('utf8');
  } finally {
    fs.closeSync(fd);
  }

  if (header !== SHEBANG) {
    throw new Error(`CLI entry ${cliPath} must start with exact shebang ${JSON.stringify(SHEBANG)}.`);
  }

  if (process.platform !== 'win32') {
    const mode = stat.mode & 0o777;
    if (mode !== 0o755) {
      throw new Error(`CLI entry ${cliPath} must have mode 0755, got 0${mode.toString(8)}.`);
    }
  }
}

const ALLOWED_EXACT = new Set(['package.json', 'README.md', 'LICENSE']);

const REQUIRED_FEATURE_FILES = [
  // Node feature files (5)
  'dist/features/cart/index.js',
  'dist/features/cart/cart.js',
  'dist/features/graph/index.js',
  'dist/features/graph/relations.js',
  'dist/features/graph/draft-branch.js',
  // Browser feature files (11)
  'dist/gui/features/cart/index.js',
  'dist/gui/features/cart/cart-state.js',
  'dist/gui/features/compare/index.js',
  'dist/gui/features/compare/compare-state.js',
  'dist/gui/features/graph/index.js',
  'dist/gui/features/graph/graph-layout.js',
  'dist/gui/features/graph/graph-state.js',
  'dist/gui/features/graph/revision-sync.js',
  'dist/gui/features/grid/index.js',
  'dist/gui/features/grid/grid-state.js',
  'dist/gui/features/grid/grid-player.js',
];

const REQUIRED_FEATURE_SET = new Set(REQUIRED_FEATURE_FILES);

const FORBIDDEN_OLD_PATHS = [
  'dist/cart.js',
  'dist/git/relations.js',
  'dist/git/draft-branch.js',
  'dist/gui/cart-state.js',
  'dist/gui/compare-state.js',
  'dist/gui/graph-layout.js',
  'dist/gui/graph-state.js',
  'dist/gui/revision-sync.js',
];

function isAllowedPackPath(filePath) {
  const normalized = filePath.replace(/\\/g, '/');
  if (/\.test\./.test(normalized)) return false;
  if (ALLOWED_EXACT.has(normalized)) return true;
  if (normalized.startsWith('dist/')) {
    if (normalized.endsWith('.map') || normalized.endsWith('.d.ts')) return false;
    if (normalized.startsWith('dist/features/') || normalized.startsWith('dist/gui/features/')) {
      return REQUIRED_FEATURE_SET.has(normalized);
    }
    if (normalized.startsWith('dist/gui/')) {
      return normalized.endsWith('.js') || normalized.endsWith('.css') || normalized.endsWith('.html');
    }
    if (normalized.endsWith('.js')) return true;
    return false;
  }
  if (normalized.startsWith('skills/videoflow/')) return true;
  return false;
}

export function checkPackPaths(rawPaths) {
  const paths = rawPaths.map((p) => String(p).replace(/\\/g, '/'));
  const unexpected = paths.filter((p) => !isAllowedPackPath(p));
  if (unexpected.length > 0) {
    throw new Error(`Unexpected files in npm pack:\n  - ${unexpected.join('\n  - ')}`);
  }

  for (const oldPath of FORBIDDEN_OLD_PATHS) {
    if (paths.includes(oldPath)) {
      throw new Error(`Forbidden old path found in npm pack: ${oldPath}`);
    }
  }

  for (const required of [
    'dist/cli.js',
    'dist/gui/index.html',
    'dist/gui/range.js',
    'dist/gui/toast.js',
    'dist/gui/popover-content.js',
    'dist/save.js',
    'dist/save/types.js',
    'dist/save/errors.js',
    'dist/save/git-state.js',
    'dist/save/lfs-verify.js',
    'dist/save/journal.js',
    'dist/save/snapshot.js',
    'dist/save/apply-plan.js',
    ...REQUIRED_FEATURE_FILES,
  ]) {
    if (!paths.includes(required)) {
      throw new Error(`Missing required ${required} in npm pack.`);
    }
  }

  return paths;
}

export function checkPack(cwd = process.cwd()) {
  const stdout = execFileSync('npm', ['pack', '--dry-run', '--json'], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const parsed = JSON.parse(stdout);
  const pkgInfo = Array.isArray(parsed) ? parsed[0] : parsed;
  if (!pkgInfo || !Array.isArray(pkgInfo.files)) {
    throw new Error('Unexpected npm pack --dry-run --json output.');
  }

  const paths = checkPackPaths(pkgInfo.files.map((f) => f.path));
  checkCliEntry(cwd);

  return {
    name: pkgInfo.name,
    version: pkgInfo.version,
    fileCount: paths.length,
    size: pkgInfo.size,
    unpackedSize: pkgInfo.unpackedSize,
    files: paths,
  };
}

if (import.meta.url === `file://${path.resolve(process.argv[1] || '')}`) {
  const result = checkPack();
  process.stdout.write(
    `OK: ${result.name}@${result.version} (${result.fileCount} files, ${result.unpackedSize} B unpacked)\n`,
  );
}
