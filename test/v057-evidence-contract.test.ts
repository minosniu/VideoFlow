import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  PICK_RECORD_FORMAT,
  PRODUCED_RECORD_FORMAT,
  REQUEST_RECORD_FORMAT,
  validatePickRecord,
  validateProducedRecord,
  validateRequestRecord,
} from '../src/contract/evidence.js';

describe('v0.5.7 P2: evidence contract validators', () => {
  it('accepts valid PickRecord and rejects invalid ones', () => {
    const valid = validatePickRecord({
      format: PICK_RECORD_FORMAT,
      opId: 'op-1',
      source: { sha: 'a'.repeat(40), path: 'assets/shot1.mp4', tag: 'V1' },
      target: {
        path: 'assets/imports/shot1.mp4',
        contentId: 'b'.repeat(64),
        uses: [{ file: 'edit_decisions.json', pointer: '/cuts/0' }],
      },
      mode: 'import',
      adoptCut: true,
    });
    assert.equal(valid.opId, 'op-1');
    assert.equal(valid.source.tag, 'V1');
    assert.equal(valid.target.uses.length, 1);

    assert.throws(() => validatePickRecord({ format: 'wrong' }));
    assert.throws(() =>
      validatePickRecord({
        format: PICK_RECORD_FORMAT,
        opId: 'op-2',
        source: { sha: 'not-a-sha', path: 'assets/a.mp4' },
        target: { path: 'assets/b.mp4', contentId: 'b'.repeat(64), uses: [] },
        mode: 'replace',
        adoptCut: false,
      }),
    );
  });

  it('accepts valid ProducedRecord and rejects empty outputs', () => {
    const valid = validateProducedRecord({
      format: PRODUCED_RECORD_FORMAT,
      opId: 'op-p1',
      runRef: 'videoflow/receipts/run-1.json',
      outputs: [{ path: 'assets/cand1.mp4', contentId: 'c'.repeat(64) }],
      candidateGroup: 'cg-1',
    });
    assert.equal(valid.outputs.length, 1);
    assert.equal(valid.candidateGroup, 'cg-1');

    assert.throws(() =>
      validateProducedRecord({
        format: PRODUCED_RECORD_FORMAT,
        opId: 'op-p2',
        runRef: 'run-2',
        outputs: [],
      }),
    );
  });

  it('accepts valid RequestRecord and rejects missing summary', () => {
    const valid = validateRequestRecord({
      format: REQUEST_RECORD_FORMAT,
      id: 'req-1',
      summary: 'Replace shot 2 with take 1',
      author: 'director',
    });
    assert.equal(valid.id, 'req-1');
    assert.throws(() => validateRequestRecord({ format: REQUEST_RECORD_FORMAT, id: 'req-2' }));
  });
});
