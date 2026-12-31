import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { describe, it } from 'node:test';
import { PassThrough } from 'node:stream';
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

  it('waits for Registered tunnel connection before announcing URL', async () => {
    const dir = makeTempRepo();
    const out: string[] = [];
    const err: string[] = [];
    const signals = new EventEmitter();
    const fakeStdout = new PassThrough();
    const fakeStderr = new PassThrough();
    const fakeChild = Object.assign(new EventEmitter(), {
      stdout: fakeStdout,
      stderr: fakeStderr,
      exitCode: null as number | null,
      kill() {
        fakeChild.exitCode = 0;
        fakeChild.emit('exit', 0, null);
        return true;
      },
    });
    let registeredOrigin = '';
    try {
      const sharePromise = runShare(
        { repo: dir },
        {
          findExecutable: () => '/usr/local/bin/cloudflared',
          stderr: { isTTY: true, write: (c) => err.push(c) },
          stdout: { write: (c) => out.push(c) },
          signals: signals as never,
          startServer: (async (_repo: string, opts: { onOriginRegistrar?: (fn: (o: string) => void) => void }) => {
            opts.onOriginRegistrar?.((o) => { registeredOrigin = o; });
            return {
              url: 'http://127.0.0.1:41234',
              port: 41234,
              close: async () => {},
              stopAccepting: async () => {},
              forceCloseConnections: () => {},
            };
          }) as never,
          spawn: (() => fakeChild) as never,
          timeoutMs: 2000,
          graceMs: 200,
        },
      );

      // Emit URL only: must NOT announce yet.
      fakeStderr.write('INF |  https://demo-tunnel-abc.trycloudflare.com  |\n');
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(out.length, 0);
      assert.equal(registeredOrigin, '');

      // Now emit registration confirmation: must announce once.
      fakeStderr.write('INF Registered tunnel connection connIndex=0\n');
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(registeredOrigin, 'https://demo-tunnel-abc.trycloudflare.com');
      assert.equal(out.join(''), 'https://demo-tunnel-abc.trycloudflare.com\n');
      assert.match(err.join(''), /Access token/);

      signals.emit('SIGINT');
      const code = await sharePromise;
      assert.equal(code, 0);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
