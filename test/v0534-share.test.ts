import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { describe, it } from 'node:test';
import { parseQuickTunnelOrigin, runShare } from '../src/service/share.js';

function makeTempRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-share-test-'));
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, encoding: 'utf8' });
  return dir;
}

describe('v0.5.34 T3: vf share', () => {
  it('strictly parses trycloudflare.com quick tunnel origins', () => {
    assert.equal(
      parseQuickTunnelOrigin('INF |  https://cool-river-123.trycloudflare.com  |'),
      'https://cool-river-123.trycloudflare.com',
    );
    assert.equal(parseQuickTunnelOrigin('https://api.trycloudflare.com'), null);
    assert.equal(parseQuickTunnelOrigin('https://foo.trycloudflare.com/path'), null);
    assert.equal(parseQuickTunnelOrigin('https://user:pass@foo.trycloudflare.com'), null);
    assert.equal(parseQuickTunnelOrigin('https://foo.trycloudflare.com:8443'), null);
    assert.equal(parseQuickTunnelOrigin('http://foo.trycloudflare.com'), null);
  });

  it('refuses non-TTY stderr without starting server or tunnel', async () => {
    const dir = makeTempRepo();
    const errs: string[] = [];
    let spawned = false;
    try {
      const code = await runShare(
        { repo: dir },
        {
          stderr: { isTTY: false, write: (c) => errs.push(c) },
          stdout: { write: () => {} },
          spawn: (() => {
            spawned = true;
            throw new Error('should not spawn');
          }) as never,
        },
      );
      assert.equal(code, 4);
      assert.equal(spawned, false);
      assert.match(errs.join(''), /SHARE_REQUIRES_TTY/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
