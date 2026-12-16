import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { FilesystemCasStore, hashFile } from '../src/cas.js';
import { CorruptSnapshotError, MissingCasObjectError } from '../src/errors.js';
import type { CasDigest } from '../src/types.js';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeFile(filePath: string, contents: string | Buffer): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, contents);
}

function modeOf(filePath: string): number {
  return fs.statSync(filePath).mode & 0o777;
}

function throwingCloneCopy(code: string): typeof fs.copyFileSync {
  return ((src, dest, mode) => {
    if (mode === fs.constants.COPYFILE_FICLONE_FORCE) {
      const err = new Error(code) as NodeJS.ErrnoException;
      err.code = code;
      throw err;
    }
    return fs.copyFileSync(src, dest);
  }) as typeof fs.copyFileSync;
}

describe('FilesystemCasStore', () => {
  let home: string;
  let cas: FilesystemCasStore;

  before(() => {
    home = makeTempDir('vf-cas-');
    cas = new FilesystemCasStore(home);
  });

  after(() => {
    fs.rmSync(home, { recursive: true, force: true });
  });

  it('deduplicates identical content and stores a 0o444 object', async () => {
    const a = path.join(home, 'src-a.bin');
    const b = path.join(home, 'src-b.bin');
    writeFile(a, 'same-bytes');
    writeFile(b, 'same-bytes');

    const digestA = await cas.put(a);
    const digestB = await cas.put(b);
    assert.equal(digestA, digestB);
    assert.equal(digestA, await hashFile(a));
    assert.equal(modeOf(cas.objectPath(digestA)), 0o444);
    assert.equal(fs.readFileSync(cas.objectPath(digestA), 'utf8'), 'same-bytes');
    assert.ok(cas.exists(digestA));
  });

  it('keeps the CAS object immutable after a materialized copy is mutated', async () => {
    const src = path.join(home, 'immutable-src.txt');
    writeFile(src, 'cas-original');
    const digest = await cas.put(src);
    const objectPath = cas.objectPath(digest);
    const before = fs.readFileSync(objectPath);
    const ino = fs.statSync(objectPath).ino;

    const dest = path.join(home, 'workspace', 'copy.txt');
    cas.materialize(digest, dest);
    assert.equal(modeOf(dest), 0o644);
    assert.notEqual(fs.statSync(dest).ino, ino);
    fs.writeFileSync(dest, 'mutated-in-workspace');

    assert.deepEqual(fs.readFileSync(objectPath), before);
    assert.equal(modeOf(objectPath), 0o444);
    assert.equal(fs.readFileSync(objectPath, 'utf8'), 'cas-original');
  });

  it('falls back from CoW clone on ENOTSUP and produces a writable 0o644 file', async () => {
    const fallbackHome = makeTempDir('vf-cas-enotsup-');
    const fallbackCas = new FilesystemCasStore(fallbackHome, {
      copyFileSync: throwingCloneCopy('ENOTSUP'),
    });
    const src = path.join(fallbackHome, 'src.txt');
    writeFile(src, 'clone-fallback');
    const digest = await fallbackCas.put(src);
    const dest = path.join(fallbackHome, 'out', 'file.txt');
    fallbackCas.materialize(digest, dest);
    assert.equal(fs.readFileSync(dest, 'utf8'), 'clone-fallback');
    assert.equal(modeOf(dest), 0o644);
    fs.writeFileSync(dest, 'writable');
    assert.equal(fs.readFileSync(dest, 'utf8'), 'writable');
    fs.rmSync(fallbackHome, { recursive: true, force: true });
  });

  it('throws MissingCasObjectError when materializing a missing digest', async () => {
    const missing = `sha256:${'f'.repeat(64)}` as CasDigest;
    assert.throws(
      () => cas.materialize(missing, path.join(home, 'nope.txt')),
      MissingCasObjectError,
    );
  });

  it('falls back from CoW clone on EXDEV', async () => {
    const fallbackHome = makeTempDir('vf-cas-exdev-');
    const fallbackCas = new FilesystemCasStore(fallbackHome, {
      copyFileSync: throwingCloneCopy('EXDEV'),
    });
    const src = path.join(fallbackHome, 'src.txt');
    writeFile(src, 'exdev-fallback');
    const digest = await fallbackCas.put(src);
    const dest = path.join(fallbackHome, 'out', 'file.txt');
    fallbackCas.materialize(digest, dest);
    assert.equal(fs.readFileSync(dest, 'utf8'), 'exdev-fallback');
    assert.equal(modeOf(dest), 0o644);
    fs.rmSync(fallbackHome, { recursive: true, force: true });
  });
});

describe('CAS gc', { concurrency: false }, () => {
  let home: string;
  let cas: FilesystemCasStore;
  let liveDigest: CasDigest;
  let orphanDigest: CasDigest;

  before(async () => {
    home = makeTempDir('vf-cas-gc-');
    cas = new FilesystemCasStore(home);
    const live = path.join(home, 'live.txt');
    const orphan = path.join(home, 'orphan.txt');
    writeFile(live, 'live-object');
    writeFile(orphan, 'orphan-object');
    liveDigest = await cas.put(live);
    orphanDigest = await cas.put(orphan);

    const snapDir = path.join(home, 'projects', 'demo', '.vf', 'snapshots');
    fs.mkdirSync(snapDir, { recursive: true });
    fs.writeFileSync(
      path.join(snapDir, 'snap-20260101-000000-aaaa.json'),
      JSON.stringify({
        id: 'snap-20260101-000000-aaaa',
        stateFiles: { 'brief.txt': liveDigest },
        assets: {},
      }),
    );
  });

  after(() => {
    fs.rmSync(home, { recursive: true, force: true });
  });

  it('reports unreferenced objects in dry-run without deleting them', () => {
    const result = cas.gc({ dryRun: true });
    assert.equal(result.dryRun, true);
    assert.deepEqual(result.orphans, [orphanDigest]);
    assert.deepEqual(result.deleted, []);
    assert.ok(cas.exists(orphanDigest));
    assert.ok(cas.exists(liveDigest));
  });

  it('deletes only unreferenced objects when dryRun is false', () => {
    const result = cas.gc({ dryRun: false });
    assert.deepEqual(result.orphans, [orphanDigest]);
    assert.deepEqual(result.deleted, [orphanDigest]);
    assert.equal(cas.exists(orphanDigest), false);
    assert.ok(cas.exists(liveDigest));
  });

  it('aborts and deletes nothing when a snapshot JSON is corrupt', async () => {
    const extra = path.join(home, 'extra.txt');
    writeFile(extra, 'another-orphan');
    const extraDigest = await cas.put(extra);
    const snapDir = path.join(home, 'projects', 'demo', '.vf', 'snapshots');
    fs.writeFileSync(path.join(snapDir, 'broken.json'), '{not-json');

    assert.throws(() => cas.gc({ dryRun: false }), CorruptSnapshotError);
    assert.ok(cas.exists(extraDigest));
    assert.ok(cas.exists(liveDigest));
  });
});

describe('CAS gc prefix guard', () => {
  it('ignores 64-hex objects stored in the wrong sha256 bucket', async () => {
    const home = makeTempDir('vf-cas-prefix-');
    const cas = new FilesystemCasStore(home);
    const src = path.join(home, 'live.txt');
    writeFile(src, 'prefix-live');
    const digest = await cas.put(src);
    const hex = digest.slice('sha256:'.length);
    const wrongBucket = path.join(cas.shaRoot(), hex.startsWith('00') ? 'ff' : '00');
    fs.mkdirSync(wrongBucket, { recursive: true });
    const misplaced = path.join(wrongBucket, hex);
    fs.copyFileSync(cas.objectPath(digest), misplaced);

    const snapDir = path.join(home, 'projects', 'demo', '.vf', 'snapshots');
    fs.mkdirSync(snapDir, { recursive: true });
    fs.writeFileSync(
      path.join(snapDir, 'snap-20260101-000000-bbbb.json'),
      JSON.stringify({
        id: 'snap-20260101-000000-bbbb',
        stateFiles: { 'brief.txt': digest },
        assets: {},
      }),
    );

    const result = cas.gc({ dryRun: false });
    assert.equal(result.orphans.includes(digest), false);
    assert.ok(fs.existsSync(misplaced));
    assert.ok(cas.exists(digest));
    fs.rmSync(home, { recursive: true, force: true });
  });
});
