import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { runCli } from '../src/cli.js';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(TEST_DIR, '../..');

function listFiles(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      listFiles(abs, out);
    } else {
      out.push(abs);
    }
  }
  return out;
}

describe('legacy runtime removal', () => {
  it('treats removed commands as unknown', async () => {
    for (const command of ['run', 'create', 'snap', 'checkout', 'gui', 'tui']) {
      const result = await runCli([command], {
        homeDir: path.join(REPO_ROOT, '..', '.videoflow-test-home'),
        repoDir: REPO_ROOT,
      });
      assert.equal(result.exitCode, 4, `${command}: ${result.stderr}`);
      assert.match(result.stderr, /Unknown command/);
    }
  });

  it('does not keep engine, CAS, GUI, TUI, or .vf runtime sources', () => {
    const srcFiles = listFiles(path.join(REPO_ROOT, 'src')).map((file) =>
      path.relative(REPO_ROOT, file).split(path.sep).join('/'),
    );
    const joined = srcFiles.join('\n');
    assert.equal(srcFiles.some((file) => file.includes('engine')), false);
    assert.equal(srcFiles.some((file) => file.includes('cas.')), false);
    assert.equal(srcFiles.some((file) => file.startsWith('src/gui/')), false);
    assert.equal(srcFiles.some((file) => file.startsWith('src/tui/')), false);
    assert.equal(fs.existsSync(path.join(REPO_ROOT, 'src/gui')), false);
    assert.equal(fs.existsSync(path.join(REPO_ROOT, 'src/tui')), false);
    assert.equal(fs.existsSync(path.join(REPO_ROOT, 'workflows')), false);

    const rg = spawnSync(
      'rg',
      ['-l', 'cas\\.js|engine\\.js|\\.vf/', path.join(REPO_ROOT, 'src')],
      { encoding: 'utf8' },
    );
    if (rg.error && (rg.error as NodeJS.ErrnoException).code === 'ENOENT') {
      assert.equal(joined.includes('cas.js'), false);
      assert.equal(joined.includes('engine.js'), false);
    } else {
      assert.equal(rg.status, 1, rg.stdout);
    }
  });
});
