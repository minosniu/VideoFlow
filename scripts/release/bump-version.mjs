import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const VERSION_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-rc\.([1-9]\d*))?$/;

const TITLE_RE = /<title>VideoFlow v([^<]*)<\/title>/g;
const STRONG_RE = /<strong>VideoFlow v([^<]*)<\/strong>/g;

export class UsageError extends Error {
  constructor(message) {
    super(message);
    this.name = 'UsageError';
  }
}

export function parseVersion(s) {
  if (typeof s !== 'string') {
    throw new UsageError(`Invalid version (expected string): ${String(s)}`);
  }
  const m = VERSION_RE.exec(s);
  if (!m) {
    throw new UsageError(
      `Invalid version "${s}". Expected X.Y.Z or X.Y.Z-rc.N (no "v" prefix, no leading zeros, N >= 1).`,
    );
  }
  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
    rc: m[4] === undefined ? null : Number(m[4]),
  };
}

export function compareVersions(a, b) {
  const va = typeof a === 'string' ? parseVersion(a) : a;
  const vb = typeof b === 'string' ? parseVersion(b) : b;
  if (va.major !== vb.major) return va.major - vb.major;
  if (va.minor !== vb.minor) return va.minor - vb.minor;
  if (va.patch !== vb.patch) return va.patch - vb.patch;
  if (va.rc === vb.rc) return 0;
  if (va.rc === null) return 1;
  if (vb.rc === null) return -1;
  return va.rc - vb.rc;
}

function findSingleMatch(html, regex, label) {
  const matches = [...html.matchAll(regex)];
  if (matches.length !== 1) {
    throw new Error(`Expected exactly 1 ${label} in src/gui/index.html, found ${matches.length}.`);
  }
  return matches[0];
}

export function bumpVersion({ cwd = process.cwd(), version } = {}) {
  parseVersion(version);

  const pkgPath = path.join(cwd, 'package.json');
  const lockPath = path.join(cwd, 'package-lock.json');
  const htmlPath = path.join(cwd, 'src', 'gui', 'index.html');
  const desktopDir = path.join(cwd, 'desktop');
  const desktopPkgPath = path.join(desktopDir, 'package.json');
  const desktopLockPath = path.join(desktopDir, 'package-lock.json');

  if (!fs.existsSync(desktopDir) || !fs.existsSync(desktopPkgPath) || !fs.existsSync(desktopLockPath)) {
    throw new Error(
      'Missing desktop/package.json or desktop/package-lock.json; cannot bump version consistently.',
    );
  }

  const pkgOrig = fs.readFileSync(pkgPath, 'utf8');
  const lockOrig = fs.readFileSync(lockPath, 'utf8');
  const htmlOrig = fs.readFileSync(htmlPath, 'utf8');
  const desktopPkgOrig = fs.readFileSync(desktopPkgPath, 'utf8');
  const desktopLockOrig = fs.readFileSync(desktopLockPath, 'utf8');

  const pkg = JSON.parse(pkgOrig);
  if (JSON.stringify(pkg, null, 2) + '\n' !== pkgOrig) {
    throw new Error('package.json does not round-trip cleanly with JSON.stringify(obj, null, 2) + "\\n".');
  }

  const lock = JSON.parse(lockOrig);
  if (JSON.stringify(lock, null, 2) + '\n' !== lockOrig) {
    throw new Error('package-lock.json does not round-trip cleanly with JSON.stringify(obj, null, 2) + "\\n".');
  }

  const desktopPkg = JSON.parse(desktopPkgOrig);
  if (JSON.stringify(desktopPkg, null, 2) + '\n' !== desktopPkgOrig) {
    throw new Error('desktop/package.json does not round-trip cleanly with JSON.stringify(obj, null, 2) + "\\n".');
  }

  const desktopLock = JSON.parse(desktopLockOrig);
  if (JSON.stringify(desktopLock, null, 2) + '\n' !== desktopLockOrig) {
    throw new Error('desktop/package-lock.json does not round-trip cleanly with JSON.stringify(obj, null, 2) + "\\n".');
  }

  const titleMatch = findSingleMatch(htmlOrig, TITLE_RE, '<title>VideoFlow v...</title>');
  const strongMatch = findSingleMatch(htmlOrig, STRONG_RE, '<strong>VideoFlow v...</strong>');

  const currentValues = [
    ['package.json version', pkg.version],
    ['package-lock.json version', lock.version],
    ['package-lock.json packages[""].version', lock.packages?.['']?.version],
    ['desktop/package.json version', desktopPkg.version],
    ['desktop/package-lock.json version', desktopLock.version],
    ['desktop/package-lock.json packages[""].version', desktopLock.packages?.['']?.version],
    ['src/gui/index.html <title>', titleMatch[1]],
    ['src/gui/index.html <strong>', strongMatch[1]],
  ];

  for (const [name, val] of currentValues) {
    if (typeof val !== 'string' || !VERSION_RE.test(val)) {
      throw new Error(`Current ${name} ("${String(val)}") does not match ${VERSION_RE}.`);
    }
  }

  const current = currentValues[0][1];
  for (const [name, val] of currentValues.slice(1)) {
    if (val !== current) {
      throw new Error(`Inconsistent current version: ${name} is "${val}", expected "${current}".`);
    }
  }

  if (current === version) {
    return { changed: false, from: current, to: version };
  }

  pkg.version = version;
  lock.version = version;
  lock.packages[''].version = version;
  desktopPkg.version = version;
  desktopLock.version = version;
  desktopLock.packages[''].version = version;

  const pkgNext = JSON.stringify(pkg, null, 2) + '\n';
  const lockNext = JSON.stringify(lock, null, 2) + '\n';
  const desktopPkgNext = JSON.stringify(desktopPkg, null, 2) + '\n';
  const desktopLockNext = JSON.stringify(desktopLock, null, 2) + '\n';

  const titleFull = titleMatch[0];
  const titleNew = `<title>VideoFlow v${version}</title>`;
  const strongFull = strongMatch[0];
  const strongNew = `<strong>VideoFlow v${version}</strong>`;
  const htmlNext = htmlOrig.replace(titleFull, titleNew).replace(strongFull, strongNew);

  const targets = [
    { path: pkgPath, orig: pkgOrig, next: pkgNext, tmp: `${pkgPath}.tmp-${process.pid}` },
    { path: lockPath, orig: lockOrig, next: lockNext, tmp: `${lockPath}.tmp-${process.pid}` },
    { path: desktopPkgPath, orig: desktopPkgOrig, next: desktopPkgNext, tmp: `${desktopPkgPath}.tmp-${process.pid}` },
    { path: desktopLockPath, orig: desktopLockOrig, next: desktopLockNext, tmp: `${desktopLockPath}.tmp-${process.pid}` },
    { path: htmlPath, orig: htmlOrig, next: htmlNext, tmp: `${htmlPath}.tmp-${process.pid}` },
  ];

  const renamed = [];
  try {
    for (const t of targets) {
      fs.writeFileSync(t.tmp, t.next, 'utf8');
    }
    for (const t of targets) {
      fs.renameSync(t.tmp, t.path);
      renamed.push(t);
    }
  } catch (err) {
    for (const t of targets) {
      try {
        if (fs.existsSync(t.tmp)) fs.unlinkSync(t.tmp);
      } catch {
        // best-effort cleanup
      }
    }
    for (const t of renamed) {
      try {
        fs.writeFileSync(t.path, t.orig, 'utf8');
      } catch {
        // best-effort rollback
      }
    }
    throw err;
  }

  return { changed: true, from: current, to: version };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  if (args.length !== 1) {
    process.stderr.write('Usage: node scripts/release/bump-version.mjs <new-version>\n');
    process.exit(2);
  }
  try {
    const result = bumpVersion({ cwd: process.cwd(), version: args[0] });
    if (!result.changed) {
      process.stdout.write(`Already at ${result.to}\n`);
    } else {
      process.stdout.write(`Bumped version ${result.from} -> ${result.to}\n`);
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    process.stderr.write(`${message}\n`);
    process.exit(err instanceof UsageError ? 2 : 1);
  }
}
