import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DEFAULT_LFS_THRESHOLD,
  PRESET_EXTENSIONS,
  classifyCandidate,
  compareRepoPaths,
  isPolicyExcluded,
  isPolicySecret,
  makeLfsPolicy,
  normalizeLfsExt,
  parseLfsThreshold,
} from '../src/git/lfs-policy.js';

const utf8 = (s: string) => Buffer.from(s, 'utf8');

test('preset extensions match case-insensitively and include all v0.5.32 types', () => {
  const policy = makeLfsPolicy();
  assert.ok(PRESET_EXTENSIONS.has('mp4'));
  assert.ok(PRESET_EXTENSIONS.has('blend'));
  assert.ok(PRESET_EXTENSIONS.has('npz'));
  assert.ok(PRESET_EXTENSIONS.has('safetensors'));
  assert.ok(PRESET_EXTENSIONS.has('woff2'));
  assert.equal(classifyCandidate('assets/CLIP.MP4', 10, utf8('text'), true, policy), 'extension');
  assert.equal(classifyCandidate('scenes/rig.Blend', 10, utf8('text'), true, policy), 'extension');
  assert.equal(classifyCandidate('data/sim.NPZ', 10, utf8('text'), true, policy), 'extension');
});

test('binary detection handles NUL bytes, malformed UTF-8, and split UTF-8 at sample boundary', () => {
  const policy = makeLfsPolicy();
  assert.equal(classifyCandidate('custom/rawblob', 10, Buffer.from([0x61, 0x00, 0x62]), true, policy), 'binary');
  assert.equal(classifyCandidate('custom/badutf8', 10, Buffer.from([0xff, 0xfe]), true, policy), 'binary');

  // 3-byte UTF-8 character '中' = E4 B8 AD, split after E4 B8
  const split = Buffer.from([0x61, 0xe4, 0xb8]);
  assert.equal(classifyCandidate('custom/split.log', 10000, split, false, policy), null);
  assert.equal(classifyCandidate('custom/split.log', 3, split, true, policy), 'binary');
});

test('text exemptions skip size check while unknown extensions and extensionless files use strict > threshold', () => {
  const policy = makeLfsPolicy();
  const big = DEFAULT_LFS_THRESHOLD + 1;

  for (const exempt of [
    'docs/guide.md',
    'notes.txt',
    'artifacts/asset_manifest.json',
    'sub.srt',
    'sub.vtt',
    'sub.ass',
    'data.csv',
    'cfg.toml',
    'cfg.yaml',
    'cfg.yml',
    '.gitignore',
    '.gitattributes',
  ]) {
    assert.equal(classifyCandidate(exempt, big, utf8('hello'), true, policy), null, exempt);
  }

  assert.equal(classifyCandidate('logs/run.log', DEFAULT_LFS_THRESHOLD - 1, utf8('hello'), true, policy), null);
  assert.equal(classifyCandidate('logs/run.log', DEFAULT_LFS_THRESHOLD, utf8('hello'), true, policy), null);
  assert.equal(classifyCandidate('logs/run.log', DEFAULT_LFS_THRESHOLD + 1, utf8('hello'), true, policy), 'size');
  assert.equal(classifyCandidate('custom/rawtext', DEFAULT_LFS_THRESHOLD + 1, utf8('hello'), true, policy), 'size');
});

test('option parsing validates threshold and normalizes extensions', () => {
  assert.equal(parseLfsThreshold('1'), 1);
  assert.equal(parseLfsThreshold('262144'), 262144);
  assert.throws(() => parseLfsThreshold('0'));
  assert.throws(() => parseLfsThreshold('-5'));
  assert.throws(() => parseLfsThreshold('1.5'));
  assert.throws(() => parseLfsThreshold('abc'));
  assert.throws(() => parseLfsThreshold('999999999999999999999'));

  assert.equal(normalizeLfsExt('.XYZ'), 'xyz');
  assert.equal(normalizeLfsExt('dat2'), 'dat2');
  assert.throws(() => normalizeLfsExt('..foo'));
  assert.throws(() => normalizeLfsExt('a-b'));
  assert.throws(() => normalizeLfsExt(''));

  const custom = makeLfsPolicy({ threshold: 100, extensions: ['.DAT2', 'dat2'] });
  assert.equal(classifyCandidate('scenes/cache.dat2', 10, utf8('ok'), true, custom), 'extension');
  assert.equal(classifyCandidate('notes.log', 101, utf8('ok'), true, custom), 'size');
  assert.equal(classifyCandidate('notes.log', 100, utf8('ok'), true, custom), null);
});

test('policy secrets and exclusions cover section 2 names at any depth', () => {
  assert.equal(isPolicySecret('.env'), true);
  assert.equal(isPolicySecret('sub/.env.local'), true);
  assert.equal(isPolicySecret('keys/server.pem'), true);
  assert.equal(isPolicySecret('keys/private.key'), true);
  assert.equal(isPolicySecret('sub/credentials.json'), true);
  assert.equal(isPolicySecret('.ssh/id_rsa'), true);
  assert.equal(isPolicySecret('nested/.ssh/config'), true);
  assert.equal(isPolicySecret('assets/clip.mp4'), false);

  assert.equal(isPolicyExcluded('.git/config'), true);
  assert.equal(isPolicyExcluded('.videoflow/state.json'), true);
  assert.equal(isPolicyExcluded('sub/.env'), true);
  assert.equal(isPolicyExcluded('assets/clip.mp4'), false);

  assert.ok(compareRepoPaths('a/b', 'a/c') < 0);
  assert.ok(compareRepoPaths('B', 'a') < 0);
});
