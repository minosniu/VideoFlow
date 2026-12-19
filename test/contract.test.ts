import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  getByPointer,
  readContractFixtureDir,
  readContractTree,
  redactValue,
  validateQueryResult,
  validateReceipt,
  validateReleaseBody,
  validateStageRecord,
} from '../src/contract/index.js';
import os from 'node:os';
import { readJsonFile } from '../src/contract/json.js';
import { runCli } from '../src/cli.js';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE_ROOT = path.resolve(TEST_DIR, '../../test/fixtures');
const SKY_BLUE = path.join(FIXTURE_ROOT, 'sky-blue');
const CONTRACT = path.join(FIXTURE_ROOT, 'contract');

describe('contract freeze', () => {
  it('reads sky-blue format-1 records without the old engine', () => {
    const loaded = readContractTree(SKY_BLUE);
    const kinds = loaded.map((item) => item.kind).sort();
    assert.deepEqual(kinds, [
      'attempt',
      'authorization',
      'change',
      'identity',
      'receipt',
      'stage',
    ]);
    const stage = loaded.find((item) => item.kind === 'stage');
    assert.ok(stage);
    const record = validateStageRecord(stage.record);
    assert.equal(record.projectId, 'sky-blue');
    assert.equal(record.events[0]?.eventId, 'assets-01:voice-02');
    assert.equal(record.events[0]?.logicalSceneId, 'sky-scattering');
    assert.equal(Object.hasOwn(record, 'snapshotSha'), false);
  });

  it('validates release and query JSON golden samples', () => {
    const release = validateReleaseBody(readJsonFile(path.join(CONTRACT, 'release-v1.json')));
    assert.equal(release.releaseId, 'V1');
    const query = validateQueryResult(
      readJsonFile(path.join(CONTRACT, 'query-trace-voice-02.json')),
    );
    assert.equal(query.items[0]?.path, 'assets/audio/voice_02.wav');
    assert.equal(query.relations[0]?.evidencePointer, '/assets/1');
    assert.deepEqual(Object.keys(query).sort(), [
      'format',
      'issues',
      'items',
      'projectId',
      'relations',
      'snapshotSha',
    ]);
  });

  it('resolves JSON Pointers used by identity and references', () => {
    const scenePlan = {
      scenes: [{ id: 'scene_01' }, { id: 'scene_02', script_section_id: 'sec_02' }],
    };
    assert.deepEqual(getByPointer(scenePlan, '/scenes/1'), {
      id: 'scene_02',
      script_section_id: 'sec_02',
    });
  });

  it('rejects unredacted secrets in receipts', () => {
    assert.throws(
      () => validateReceipt(readJsonFile(path.join(CONTRACT, 'receipt-secret-leak.json'))),
      /unredacted secret-like/,
    );
    const redacted = redactValue({ api_key: 'sk-secretvalue123', tool: 'tts' }) as {
      api_key: string;
      tool: string;
    };
    assert.equal(redacted.api_key, '[redacted]');
    assert.equal(redacted.tool, 'tts');
  });

  it('CLI contract check reads the sky-blue fixture', async () => {
    const result = await runCli(['contract', 'check', '--repo', SKY_BLUE, '--json'], {
      homeDir: fs.mkdtempSync(path.join(os.tmpdir(), 'vf-home-')),
      repoDir: path.resolve(TEST_DIR, '../..'),
    });
    assert.equal(result.exitCode, 0, result.stderr);
    const payload = JSON.parse(result.stdout) as { ok: boolean; records: unknown[] };
    assert.equal(payload.ok, true);
    assert.equal(payload.records.length, 6);
  });

  it('loads standalone contract fixtures by kind', () => {
    const loaded = readContractFixtureDir(CONTRACT);
    assert.ok(loaded.some((item) => item.kind === 'release'));
    assert.ok(loaded.some((item) => item.kind === 'query'));
  });

  it('does not keep a local schemas directory', () => {
    const repoRoot = path.resolve(TEST_DIR, '../..');
    assert.equal(fs.existsSync(path.join(repoRoot, 'schemas')), false);
    assert.equal(fs.existsSync(path.join(SKY_BLUE, 'schemas')), false);
  });
});
