import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const ALLOWED_EXACT = new Set(['package.json', 'README.md', 'LICENSE']);

function isAllowedPackPath(filePath) {
  const normalized = filePath.replace(/\\/g, '/');
  if (/\.test\./.test(normalized)) return false;
  if (ALLOWED_EXACT.has(normalized)) return true;
  if (normalized.startsWith('dist/')) {
    if (normalized.endsWith('.map') || normalized.endsWith('.d.ts')) return false;
    if (normalized.startsWith('dist/gui/')) {
      return normalized.endsWith('.js') || normalized.endsWith('.css') || normalized.endsWith('.html');
    }
    if (normalized.endsWith('.js')) return true;
    return false;
  }
  if (normalized.startsWith('skills/videoflow/')) return true;
  return false;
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

  const paths = pkgInfo.files.map((f) => String(f.path).replace(/\\/g, '/'));
  const unexpected = paths.filter((p) => !isAllowedPackPath(p));
  if (unexpected.length > 0) {
    throw new Error(`Unexpected files in npm pack:\n  - ${unexpected.join('\n  - ')}`);
  }

  if (!paths.includes('dist/cli.js')) {
    throw new Error('Missing required dist/cli.js in npm pack.');
  }
  if (!paths.includes('dist/gui/index.html')) {
    throw new Error('Missing required dist/gui/index.html in npm pack.');
  }
  for (const required of [
    'dist/gui/features/grid/index.js',
    'dist/gui/features/grid/grid-state.js',
    'dist/gui/features/grid/grid-player.js',
  ]) {
    if (!paths.includes(required)) {
      throw new Error(`Missing required ${required} in npm pack.`);
    }
  }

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
