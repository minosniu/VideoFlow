import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const desktopDir = path.resolve(__dirname, '..');
const rootDir = path.resolve(desktopDir, '..');
const coreOut = path.join(desktopDir, 'build', 'core');

function main() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-stage-core-'));
  try {
    const out = execFileSync('npm', ['pack', '--pack-destination', tmpDir], {
      cwd: rootDir,
      encoding: 'utf8',
    }).trim();
    const lines = out.split(/\r?\n/).filter(Boolean);
    const tgzName = lines[lines.length - 1];
    if (!tgzName || !tgzName.endsWith('.tgz')) {
      throw new Error(`Unexpected npm pack output: ${out}`);
    }
    const tgzPath = path.join(tmpDir, tgzName);

    fs.rmSync(coreOut, { recursive: true, force: true });
    fs.mkdirSync(coreOut, { recursive: true });
    execFileSync('tar', ['-xzf', tgzPath, '--strip-components=1', '-C', coreOut]);

    const cliPath = path.join(coreOut, 'dist', 'cli.js');
    if (!fs.existsSync(cliPath)) {
      throw new Error(`Staged core missing dist/cli.js at ${cliPath}`);
    }
    process.stdout.write(`Staged VideoFlow core from ${tgzName} -> ${coreOut}\n`);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

main();
