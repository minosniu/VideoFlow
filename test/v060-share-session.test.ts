import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { describe, it } from 'node:test';
import { startShareSession } from '../src/service/share.js';
import type { ServerHandle } from '../src/service/server.js';

function createFakeServerHandle(port = 43210): {
  handle: ServerHandle;
  registeredOrigins: string[];
  getStopCount: () => number;
  getForceCloseCount: () => number;
  setRegistrar: (fn: (origin: string) => void) => void;
} {
  let stopCount = 0;
  let forceCloseCount = 0;
  const registeredOrigins: string[] = [];
  let registrar: ((origin: string) => void) | null = null;
  const handle: ServerHandle = {
    port,
    host: '127.0.0.1',
    url: `http://127.0.0.1:${port}`,
    stopAccepting: async () => {
      stopCount += 1;
    },
    forceCloseConnections: () => {
      forceCloseCount += 1;
    },
    close: async () => {
      stopCount += 1;
    },
  } as unknown as ServerHandle;
  return {
    handle,
    registeredOrigins,
    getStopCount: () => stopCount,
    getForceCloseCount: () => forceCloseCount,
    setRegistrar: (fn) => {
      registrar = fn;
      registrar(`https://placeholder.example`);
    },
  };
}

class FakeChild extends EventEmitter {
  stdout = new PassThrough();
  stderr = new PassThrough();
  exitCode: number | null = null;
  signals: string[] = [];
  kill(signal: string = 'SIGTERM') {
    this.signals.push(signal);
    if (this.exitCode === null && (signal === 'SIGTERM' || signal === 'SIGKILL')) {
      this.exitCode = 0;
      setImmediate(() => this.emit('exit', 0, signal));
    }
    return true;
  }
}

describe('v0.6.0 startShareSession', () => {
  const fakeSpawn = (c: FakeChild) =>
    (() => c) as unknown as typeof import('node:child_process').spawn;

  it('becomes ready only after URL AND Registered tunnel connection, and redacts token', async () => {
    const child = new FakeChild();
    const fakeServer = createFakeServerHandle(51234);
    const fixedToken = Buffer.alloc(32, 7).toString('base64url');
    const session = startShareSession(
      { repoDir: os.tmpdir(), readOnly: true, cloudflaredPath: '/fake/cloudflared' },
      {
        randomBytes: () => Buffer.alloc(32, 7),
        startServer: async (_dir, opts) => {
          opts?.onOriginRegistrar?.((origin) => {
            fakeServer.registeredOrigins.push(origin);
          });
          return fakeServer.handle;
        },
        spawn: fakeSpawn(child),
      },
    );

    let readyResolved = false;
    session.ready.then(() => {
      readyResolved = true;
    });

    await new Promise((r) => setTimeout(r, 20));
    child.stderr.write('Your quick Tunnel has been created: https://alpha-test.trycloudflare.com\n');
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(readyResolved, false, 'must not become ready on URL alone');

    child.stderr.write('Registered tunnel connection connIndex=0\n');
    const ready = await session.ready;
    assert.equal(ready.url, 'https://alpha-test.trycloudflare.com');
    assert.equal(ready.port, 51234);
    assert.equal(ready.readOnly, true);
    assert.equal(ready.token, fixedToken);
    assert.deepEqual(fakeServer.registeredOrigins, ['https://alpha-test.trycloudflare.com']);

    // Idempotent concurrent stop() calls share one cleanup
    await Promise.all([session.stop(), session.stop(), session.stop()]);
    const done = await session.done;
    assert.equal(done.reason, 'stopped');
    assert.equal(fakeServer.getStopCount(), 1);
    assert.equal(JSON.stringify(done).includes(fixedToken), false);
  });

  it('cancels during startup when stop() is called before ready', async () => {
    const child = new FakeChild();
    const fakeServer = createFakeServerHandle();
    const session = startShareSession(
      { repoDir: os.tmpdir(), readOnly: true, cloudflaredPath: '/fake/cloudflared' },
      {
        startServer: async (_dir, opts) => {
          opts?.onOriginRegistrar?.(() => {});
          return fakeServer.handle;
        },
        spawn: fakeSpawn(child),
      },
    );

    await new Promise((r) => setTimeout(r, 15));
    await session.stop();
    const done = await session.done;
    assert.equal(done.reason, 'cancelled');
    assert.equal(done.code, 'CANCELLED');
    await assert.rejects(session.ready);
  });

  it('reports TIMEOUT_URL and TIMEOUT_REGISTER cleanly', async () => {
    // Keep the event loop alive while awaiting the unref'd startupTimer with fake child processes.
    const keepAlive = setInterval(() => {}, 1_000);
    try {
      const child1 = new FakeChild();
      const s1 = startShareSession(
        { repoDir: os.tmpdir(), readOnly: true, cloudflaredPath: '/fake/cloudflared' },
        {
          timeoutMs: 40,
          graceMs: 40,
          startServer: async (_dir, opts) => {
            opts?.onOriginRegistrar?.(() => {});
            return createFakeServerHandle().handle;
          },
          spawn: fakeSpawn(child1),
        },
      );
      const done1 = await s1.done;
      assert.equal(done1.reason, 'failed');
      assert.equal(done1.code, 'TIMEOUT_URL');

      const child2 = new FakeChild();
      const s2 = startShareSession(
        { repoDir: os.tmpdir(), readOnly: true, cloudflaredPath: '/fake/cloudflared' },
        {
          timeoutMs: 60,
          graceMs: 40,
          startServer: async (_dir, opts) => {
            opts?.onOriginRegistrar?.(() => {});
            return createFakeServerHandle().handle;
          },
          spawn: fakeSpawn(child2),
        },
      );
      await new Promise((r) => setTimeout(r, 10));
      child2.stderr.write('https://wait-reg.trycloudflare.com\n');
      const done2 = await s2.done;
      assert.equal(done2.reason, 'failed');
      assert.equal(done2.code, 'TIMEOUT_REGISTER');
    } finally {
      clearInterval(keepAlive);
    }
  });

  it('handles early and late exit and redacts token in diagnostics', async () => {
    const token = Buffer.alloc(32, 9).toString('base64url');
    const childEarly = new FakeChild();
    const sEarly = startShareSession(
      { repoDir: os.tmpdir(), readOnly: true, cloudflaredPath: '/fake/cloudflared' },
      {
        randomBytes: () => Buffer.alloc(32, 9),
        startServer: async (_dir, opts) => {
          opts?.onOriginRegistrar?.(() => {});
          return createFakeServerHandle().handle;
        },
        spawn: fakeSpawn(childEarly),
      },
    );
    await new Promise((r) => setTimeout(r, 10));
    childEarly.stderr.write(`error: leaked token=${token}\n`);
    childEarly.exitCode = 1;
    childEarly.emit('exit', 1, null);
    const doneEarly = await sEarly.done;
    assert.equal(doneEarly.reason, 'failed');
    assert.equal(doneEarly.code, 'TUNNEL_EXITED_EARLY');
    assert.equal(JSON.stringify(doneEarly).includes(token), false);

    const childLate = new FakeChild();
    const sLate = startShareSession(
      { repoDir: os.tmpdir(), readOnly: true, cloudflaredPath: '/fake/cloudflared' },
      {
        randomBytes: () => Buffer.alloc(32, 9),
        startServer: async (_dir, opts) => {
          opts?.onOriginRegistrar?.(() => {});
          return createFakeServerHandle().handle;
        },
        spawn: fakeSpawn(childLate),
      },
    );
    await new Promise((r) => setTimeout(r, 10));
    childLate.stderr.write('https://late-exit.trycloudflare.com\nRegistered tunnel connection connIndex=0\n');
    await sLate.ready;
    childLate.exitCode = 2;
    childLate.emit('exit', 2, null);
    const doneLate = await sLate.done;
    assert.equal(doneLate.reason, 'failed');
    assert.equal(doneLate.code, 'TUNNEL_EXITED');
    assert.equal(JSON.stringify(doneLate).includes(token), false);
  });

  it('works with fake-cloudflared.sh integration fixture', async () => {
    const fixture = path.join(process.cwd(), 'test', 'fixtures', 'fake-cloudflared.sh');
    fs.chmodSync(fixture, 0o755);
    const fakeServer = createFakeServerHandle(52345);
    const session = startShareSession(
      { repoDir: os.tmpdir(), readOnly: true, cloudflaredPath: fixture },
      {
        env: { ...process.env, FAKE_CLOUDFLARED_MODE: 'ready' },
        startServer: async (_dir, opts) => {
          opts?.onOriginRegistrar?.((origin) => fakeServer.registeredOrigins.push(origin));
          return fakeServer.handle;
        },
      },
    );
    const ready = await session.ready;
    assert.equal(ready.url, 'https://demo-session.trycloudflare.com');
    await session.stop();
    const done = await session.done;
    assert.equal(done.reason, 'stopped');
  });
});
