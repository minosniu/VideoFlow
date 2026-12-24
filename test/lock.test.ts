import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { LockedError } from '../src/errors.js';
import { acquireLock, releaseLock } from '../src/git/lock.js';

describe('P3: lock race and ownership', () => {
  it('treats empty or legacy pid-only lock file as held and names the path', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-lock-'));
    const lockPath = path.join(dir, 'videoflow-write.lock');
    try {
      for (const content of ['', '12345\n']) {
        fs.writeFileSync(lockPath, content, 'utf8');
        assert.throws(
          () => acquireLock(lockPath),
          (err: unknown) => err instanceof LockedError && err.message.includes(lockPath),
        );
        assert.equal(fs.readFileSync(lockPath, 'utf8'), content);
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('blocks when leftover .reap exists and names both paths', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-lock-'));
    const lockPath = path.join(dir, 'videoflow-write.lock');
    const reapPath = `${lockPath}.reap`;
    try {
      fs.writeFileSync(lockPath, `999999\n${'a'.repeat(32)}\n`, 'utf8');
      fs.writeFileSync(reapPath, '1\n', 'utf8');
      assert.throws(
        () => acquireLock(lockPath),
        (err: unknown) =>
          err instanceof LockedError &&
          err.message.includes(lockPath) &&
          err.message.includes(reapPath),
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('keeps lock file when releaseLock ownerId does not match', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-lock-'));
    const lockPath = path.join(dir, 'videoflow-write.lock');
    try {
      const owner = acquireLock(lockPath);
      releaseLock(lockPath, 'b'.repeat(32));
      assert.equal(fs.existsSync(lockPath), true);
      releaseLock(lockPath, owner);
      assert.equal(fs.existsSync(lockPath), false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('prevents concurrent holders across 8 spawned processes', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-lock-race-'));
    const lockPath = path.join(dir, 'videoflow-write.lock');
    const markerPath = path.join(dir, 'inside.marker');
    const lockModUrl = new URL('../src/git/lock.js', import.meta.url).href;
    const startAt = Date.now() + 250;
    const script = `
      import fs from 'node:fs';
      import { acquireLock, releaseLock } from ${JSON.stringify(lockModUrl)};
      const wait = ${startAt} - Date.now();
      if (wait > 0) await new Promise((r) => setTimeout(r, wait));
      let owner;
      try {
        owner = acquireLock(${JSON.stringify(lockPath)});
      } catch (e) {
        if (e && e.code === 'LOCKED') process.exit(2);
        throw e;
      }
      try {
        fs.writeFileSync(${JSON.stringify(markerPath)}, String(process.pid), { flag: 'wx' });
        await new Promise((r) => setTimeout(r, 80));
        fs.unlinkSync(${JSON.stringify(markerPath)});
      } finally {
        releaseLock(${JSON.stringify(lockPath)}, owner);
      }
      process.exit(0);
    `;
    try {
      const codes = await Promise.all(
        Array.from({ length: 8 }, () =>
          new Promise<number | null>((resolve, reject) => {
            const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
              stdio: 'ignore',
            });
            child.on('error', reject);
            child.on('exit', (code) => resolve(code));
          }),
        ),
      );
      const winners = codes.filter((c) => c === 0).length;
      const locked = codes.filter((c) => c === 2).length;
      assert.equal(winners, 1);
      assert.equal(locked, 7);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
