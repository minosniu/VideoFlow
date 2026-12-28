import fs from 'node:fs';
import path from 'node:path';

const root = process.cwd();
const guiSrc = path.join(root, 'src', 'gui');
const guiOut = path.join(root, 'dist', 'gui');
const featuresSrc = path.join(root, 'src', 'features');
const featuresOut = path.join(guiOut, 'features');

function shouldSkip(name) {
  return name.includes('.test.') || name.endsWith('.d.ts') || name.endsWith('.map');
}

fs.mkdirSync(guiOut, { recursive: true });

// Remove stale moved browser files without clearing dist/gui (preserve tsc output like range.js).
for (const stale of [
  'grid-state.js',
  'grid-player.js',
  'cart-state.js',
  'compare-state.js',
  'graph-layout.js',
  'graph-state.js',
  'revision-sync.js',
]) {
  fs.rmSync(path.join(guiOut, stale), { force: true });
}

// Remove stale moved Node outputs from dist/.
const distOut = path.join(root, 'dist');
for (const stem of ['cart', 'git/relations', 'git/draft-branch']) {
  for (const suffix of ['.js', '.js.map', '.d.ts', '.d.ts.map']) {
    fs.rmSync(path.join(distOut, `${stem}${suffix}`), { force: true });
  }
}

// Rebuild dist/gui/features from scratch.
fs.rmSync(featuresOut, { recursive: true, force: true });

for (const entry of fs.readdirSync(guiSrc, { withFileTypes: true })) {
  if (!entry.isFile() || shouldSkip(entry.name)) continue;
  if (entry.name.endsWith('.html') || entry.name.endsWith('.js') || entry.name.endsWith('.css')) {
    fs.copyFileSync(path.join(guiSrc, entry.name), path.join(guiOut, entry.name));
  }
}

if (fs.existsSync(featuresSrc)) {
  for (const feature of fs.readdirSync(featuresSrc, { withFileTypes: true })) {
    if (!feature.isDirectory()) continue;
    const guiSubdir = path.join(featuresSrc, feature.name, 'gui');
    const srcDir = fs.existsSync(guiSubdir) ? guiSubdir : path.join(featuresSrc, feature.name);
    const outDir = path.join(featuresOut, feature.name);
    const files = fs
      .readdirSync(srcDir, { withFileTypes: true })
      .filter((e) => e.isFile() && e.name.endsWith('.js') && !shouldSkip(e.name));
    if (files.length === 0) continue;
    fs.mkdirSync(outDir, { recursive: true });
    for (const file of files) {
      fs.copyFileSync(path.join(srcDir, file.name), path.join(outDir, file.name));
    }
  }
}
