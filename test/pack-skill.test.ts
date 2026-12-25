import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';

const ROOT = process.cwd();

describe('pack-skill script', () => {
  it('builds a valid .skill zip archive with videoflow/SKILL.md at root', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-pack-skill-'));
    try {
      const mod = await import(path.join(ROOT, 'scripts', 'release', 'pack-skill.mjs')) as {
        packSkill: (opts?: { cwd?: string; ref?: string; outDir?: string }) => {
          archivePath: string;
          archiveName: string;
          fileCount: number;
          totalBytes: number;
        };
      };
      const result = mod.packSkill({ cwd: ROOT, ref: 'HEAD', outDir: tmpDir });
      assert.ok(fs.existsSync(result.archivePath), 'archive must exist');
      assert.ok(result.fileCount > 0 && result.fileCount <= 512);
      assert.ok(result.totalBytes > 0 && result.totalBytes <= 8 * 1024 * 1024);

      const unzipRes = spawnSync('unzip', ['-l', result.archivePath], { encoding: 'utf8' });
      assert.equal(unzipRes.status, 0, unzipRes.stderr);
      assert.ok(unzipRes.stdout.includes('videoflow/SKILL.md'), 'archive must contain videoflow/SKILL.md');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
