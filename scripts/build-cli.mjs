import fs from 'node:fs';
import path from 'node:path';

const SHEBANG = '#!/usr/bin/env node\n';

export function buildCliEntry(cwd = process.cwd()) {
  const cliPath = path.join(cwd, 'dist', 'cli.js');
  const stat = fs.lstatSync(cliPath);
  if (!stat.isFile()) {
    throw new Error(`Expected ${cliPath} to be a regular file.`);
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
    throw new Error(`Expected ${cliPath} to start with exact shebang ${JSON.stringify(SHEBANG)}, got ${JSON.stringify(header)}.`);
  }

  if (process.platform !== 'win32') {
    fs.chmodSync(cliPath, 0o755);
    const afterStat = fs.lstatSync(cliPath);
    const mode = afterStat.mode & 0o777;
    if (mode !== 0o755) {
      throw new Error(`Expected ${cliPath} mode 0755, got 0${mode.toString(8)}.`);
    }
  }
}

if (import.meta.url === `file://${path.resolve(process.argv[1] || '')}`) {
  buildCliEntry();
}
