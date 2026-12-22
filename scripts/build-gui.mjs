import fs from 'node:fs';
import path from 'node:path';

const root = process.cwd();
const guiOut = path.join(root, 'dist', 'gui');
const vendorOut = path.join(guiOut, 'vendor');

fs.mkdirSync(vendorOut, { recursive: true });
fs.copyFileSync(path.join(root, 'src', 'gui', 'index.html'), path.join(guiOut, 'index.html'));
fs.copyFileSync(
  path.join(root, 'node_modules', 'mermaid', 'dist', 'mermaid.min.js'),
  path.join(vendorOut, 'mermaid.min.js'),
);

const licenseCandidates = [
  path.join(root, 'node_modules', 'mermaid', 'LICENSE'),
  path.join(root, 'node_modules', 'mermaid', 'LICENSE.md'),
];
const licenseSrc = licenseCandidates.find((p) => fs.existsSync(p));
if (licenseSrc) {
  fs.copyFileSync(licenseSrc, path.join(vendorOut, 'mermaid.LICENSE'));
}
