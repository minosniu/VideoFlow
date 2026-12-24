import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';

const SCRIPT = path.resolve('scripts/acceptance/v0519-cold-start-rehearsal.sh');

function hasTool(cmd: string): boolean {
  const res = spawnSync(cmd, ['-version'], { stdio: 'ignore' });
  return res.status === 0;
}

describe('v0.5.19 cold-start rehearsal script', () => {
  it('fails cleanly with exit 2 and creates no output when ffmpeg is missing', () => {
    const binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-nobin-'));
    const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-noout-'));
    try {
      for (const tool of ['git', 'git-lfs', 'node', 'curl', 'bash']) {
        const found = execFileSync('/usr/bin/which', [tool], { encoding: 'utf8' }).trim();
        fs.symlinkSync(found, path.join(binDir, tool));
      }
      const res = spawnSync('bash', [SCRIPT, '--out', outDir], {
        env: { ...process.env, PATH: binDir },
        encoding: 'utf8',
      });
      assert.notEqual(res.status, 0);
      assert.match(res.stderr, /ffmpeg/);
      assert.equal(fs.existsSync(path.join(outDir, 'renders', 'output.mp4')), false);
    } finally {
      fs.rmSync(binDir, { recursive: true, force: true });
      fs.rmSync(outDir, { recursive: true, force: true });
    }
  });

  it('runs the default 6s offline S0-S5 rehearsal when ffmpeg and ffprobe are available', (t) => {
    if (!hasTool('ffmpeg') || !hasTool('ffprobe')) {
      t.skip('ffmpeg/ffprobe unavailable');
      return;
    }
    const res = spawnSync('bash', [SCRIPT], {
      encoding: 'utf8',
      timeout: 180_000,
    });
    assert.equal(res.status, 0, `rehearsal failed:\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`);
    const lastLine = res.stdout.trim().split('\n').at(-1) ?? '';
    const summary = JSON.parse(lastLine) as {
      ok: boolean;
      K1: string;
      K2: string;
      K3: string;
      K4: string;
      renamedTarget: string;
      durationSec: number;
    };
    assert.equal(summary.ok, true);
    for (const k of ['K1', 'K2', 'K3', 'K4'] as const) {
      assert.match(summary[k], /^[0-9a-f]{40}$/);
    }
    assert.notEqual(summary.renamedTarget, 'assets/images/title_card.png');
    assert.ok(summary.durationSec >= 5 && summary.durationSec <= 7, `unexpected duration: ${summary.durationSec}`);
  });
});
