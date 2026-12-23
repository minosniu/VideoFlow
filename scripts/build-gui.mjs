import fs from 'node:fs';
import path from 'node:path';

const root = process.cwd();
const guiSrc = path.join(root, 'src', 'gui');
const guiOut = path.join(root, 'dist', 'gui');

fs.mkdirSync(guiOut, { recursive: true });
for (const entry of fs.readdirSync(guiSrc)) {
  if (entry.endsWith('.html') || entry.endsWith('.js') || entry.endsWith('.css')) {
    fs.copyFileSync(path.join(guiSrc, entry), path.join(guiOut, entry));
  }
}
