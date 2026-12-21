import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { assertReceiptsCoverMedia } from '../src/archive/receipts.js';

test('assertReceiptsCoverMedia detects RECEIPT_DIGEST_MISMATCH when media changes after receipt', () => {
  const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-v054-receipts-'));
  try {
    const runId = 'edit-run-1';
    const mediaRel = 'exports/clip.mp4';
    const mediaPath = path.join(repoDir, mediaRel);
    fs.mkdirSync(path.dirname(mediaPath), { recursive: true });
    const origBytes = Buffer.from('original-bytes');
    const origSha = crypto.createHash('sha256').update(origBytes).digest('hex');
    fs.writeFileSync(mediaPath, origBytes);

    const recDir = path.join(repoDir, 'videoflow', 'receipts', runId);
    fs.mkdirSync(recDir, { recursive: true });
    fs.writeFileSync(
      path.join(recDir, 'r1.json'),
      JSON.stringify({
        format: 1,
        projectId: 'proj-1',
        runId,
        opId: 'op-1',
        tool: 'ffmpeg',
        status: 'succeeded',
        inputs: [],
        outputs: [{ path: mediaRel, contentId: `sha256:${origSha}` }],
      }),
      'utf8',
    );

    // Passes when bytes match
    assert.doesNotThrow(() => assertReceiptsCoverMedia(repoDir, runId, [mediaRel]));

    // Fails closed with RECEIPT_DIGEST_MISMATCH when bytes change
    fs.writeFileSync(mediaPath, Buffer.from('tampered-bytes'));
    assert.throws(
      () => assertReceiptsCoverMedia(repoDir, runId, [mediaRel]),
      /RECEIPT_DIGEST_MISMATCH/,
    );
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test('assertReceiptsCoverMedia ignores non-hex placeholder digests like sha256:pending', () => {
  const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-v054-receipts-pending-'));
  try {
    const runId = 'edit-run-pending';
    const mediaRel = 'exports/clip.mp4';
    const mediaPath = path.join(repoDir, mediaRel);
    fs.mkdirSync(path.dirname(mediaPath), { recursive: true });
    fs.writeFileSync(mediaPath, Buffer.from('some-bytes'));
    const recDir = path.join(repoDir, 'videoflow', 'receipts', runId);
    fs.mkdirSync(recDir, { recursive: true });
    fs.writeFileSync(
      path.join(recDir, 'r1.json'),
      JSON.stringify({
        format: 1,
        projectId: 'proj-1',
        runId,
        opId: 'op-1',
        tool: 'ffmpeg',
        status: 'succeeded',
        inputs: [],
        outputs: [{ path: mediaRel, contentId: 'sha256:pending' }],
      }),
      'utf8',
    );
    assert.doesNotThrow(() => assertReceiptsCoverMedia(repoDir, runId, [mediaRel]));
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});
