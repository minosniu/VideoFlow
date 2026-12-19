import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export function sha256Hex(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex');
}

export function digestPaths(repoDir: string, relPaths: string[]): string {
  const hash = createHash('sha256');
  for (const rel of [...relPaths].sort()) {
    hash.update(rel);
    hash.update('\0');
    const abs = path.join(repoDir, rel);
    if (fs.existsSync(abs) && fs.statSync(abs).isFile()) {
      hash.update(fs.readFileSync(abs));
    } else {
      hash.update('MISSING');
    }
    hash.update('\0');
  }
  return hash.digest('hex');
}

export function digestDirectory(rootDir: string): string {
  const hash = createHash('sha256');
  const walk = (current: string): void => {
    if (!fs.existsSync(current)) {
      return;
    }
    for (const entry of fs.readdirSync(current, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    )) {
      const abs = path.join(current, entry.name);
      if (entry.isDirectory()) {
        walk(abs);
      } else if (entry.isFile()) {
        hash.update(path.relative(rootDir, abs).split(path.sep).join('/'));
        hash.update(fs.readFileSync(abs));
      }
    }
  };
  walk(rootDir);
  return hash.digest('hex');
}
