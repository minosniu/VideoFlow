import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { BlockedError, toErrorJson } from '../src/errors.js';
import { loadAndValidateHandoffSpec } from '../src/pipeline/spec.js';

test('toErrorJson emits structured JSON with next action', () => {
  const err = new BlockedError('RECEIPT_MISSING', ['edit/mix.wav'], 'BLOCKED RECEIPT_MISSING: edit/mix.wav');
  const json = toErrorJson(err, { step: 'prepare', stage: 'edit', runId: 'edit-1', completed: ['validate_spec'] });
  assert.equal(json.ok, false);
  assert.equal(json.step, 'prepare');
  assert.equal(json.code, 'RECEIPT_MISSING');
  assert.equal(json.exitCode, 28);
  assert.deepEqual(json.items, ['edit/mix.wav']);
  assert.equal(json.stage, 'edit');
  assert.equal(json.runId, 'edit-1');
  assert.deepEqual(json.completed, ['validate_spec']);
  assert.equal(json.next, 'fix_input');
});

test('toErrorJson suggests escalate for APPROVAL_ALREADY_CONSUMED', () => {
  const err = new BlockedError('APPROVAL_ALREADY_CONSUMED', ['C1'], 'BLOCKED APPROVAL_ALREADY_CONSUMED: C1');
  const json = toErrorJson(err, { step: 'release' });
  assert.equal(json.next, 'escalate');
});

test('loadAndValidateHandoffSpec rejects unsafe paths containing $ or ~', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-v054-spec-'));
  try {
    const specPath = path.join(dir, 'handoff.json');
    fs.writeFileSync(
      specPath,
      JSON.stringify({
        format: 1,
        projectId: 'proj-1',
        issue: 'ISSUE-118',
        taskId: 'task-1',
        attemptId: 'att-1',
        changeId: 'chg-1',
        authorizationId: 'auth-1',
        seq: 1,
        baseSha: 'a'.repeat(40),
        finalPath: 'exports/final.mp4',
        stages: [
          { stage: 'edit', runId: 'edit-1', files: [{ path: 'edit/$bad.wav', sha256: '' }] },
        ],
      }),
      'utf8',
    );
    assert.throws(
      () => loadAndValidateHandoffSpec({ specPath, repoDir: dir }),
      /UNSAFE_PATH/,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
