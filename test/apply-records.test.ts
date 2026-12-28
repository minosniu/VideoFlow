import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  appliedRecordKey,
  ensureAppliedRecordInstances,
  readAppliedRecords,
  removeAppliedRecordInstances,
  removeAppliedRecordsByTargets,
  upsertAppliedRecords,
  writeAppliedRecords,
} from '../src/apply-records.js';
import { applyCart, computeWorkspaceId, planCart } from '../src/features/cart/index.js';
import { readSnapshotAssets, resolveCommit } from '../src/git/snapshots.js';

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function makeTempRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-p2-'));
  git(dir, ['init', '-b', 'main']);
  git(dir, ['config', 'user.email', 'test@example.com']);
  git(dir, ['config', 'user.name', 'Test']);
  git(dir, ['lfs', 'install', '--local']);
  return dir;
}

describe('P2: apply records and pinned planning', () => {
  it('apply persists record, plan pins same target as reuse/applied, edited file raises APPLIED_FILE_CHANGED without rename', async () => {
    const repo = makeTempRepo();
    try {
      fs.writeFileSync(path.join(repo, '.gitattributes'), '*.bin filter=lfs diff=lfs merge=lfs -text\n');
      fs.writeFileSync(path.join(repo, 'clip.bin'), Buffer.from('v1-content'));
      git(repo, ['add', '.']);
      git(repo, ['commit', '-m', 's1']);
      const s1 = resolveCommit(repo, 'HEAD');
      const s1Assets = readSnapshotAssets(repo, s1).allAssets;
      const asset = s1Assets[0]!;

      // Remove from HEAD so apply creates it as untracked new file
      git(repo, ['rm', 'clip.bin']);
      git(repo, ['commit', '-m', 's2-remove']);
      const baseSha = resolveCommit(repo, 'HEAD');
      const workspaceId = computeWorkspaceId(repo);
      const item = { sourceSha: s1, sourcePath: 'clip.bin', oid: asset.oid };

      const applied = await applyCart(repo, { workspaceId, baseSha, items: [item] });
      assert.equal(applied.summary.applied, true);
      assert.equal(applied.items[0]!.target, 'clip.bin');
      assert.equal(applied.items[0]!.untracked, true);

      const records = readAppliedRecords(repo);
      assert.ok(records[appliedRecordKey(item)]);

      // Re-plan: pinned to clip.bin, reuse + applied: true
      const replan = await planCart(repo, baseSha, [item], { mode: 'save' });
      assert.equal(replan.items[0]!.target, 'clip.bin');
      assert.equal(replan.items[0]!.action, 'reuse');
      assert.equal(replan.items[0]!.applied, true);
      assert.equal(replan.items[0]!.renamed, false);
      assert.equal(replan.items[0]!.issue, undefined);

      // Edit the applied file -> APPLIED_FILE_CHANGED, NO rename to clip_2.bin, NOT stale
      fs.writeFileSync(path.join(repo, 'clip.bin'), Buffer.from('tampered-bytes'));
      const conflictPlan = await planCart(repo, baseSha, [item], { mode: 'save' });
      assert.equal(conflictPlan.items[0]!.target, 'clip.bin');
      assert.equal(conflictPlan.items[0]!.renamed, false);
      assert.equal(conflictPlan.items[0]!.issue, 'APPLIED_FILE_CHANGED');
      assert.ok(!conflictPlan.items[0]!.appliedStale);
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  it('v0.5.23: removeAppliedRecordsByTargets removes matching targets only and leaves others intact', () => {
    const repo = makeTempRepo();
    try {
      const k1 = appliedRecordKey({ sourceSha: 'a'.repeat(40), sourcePath: 'clips/a.mp4', oid: '1'.repeat(64) });
      const k2 = appliedRecordKey({ sourceSha: 'b'.repeat(40), sourcePath: 'clips/b.mp4', oid: '2'.repeat(64) });
      upsertAppliedRecords(repo, [
        { key: k1, record: { target: 'clips/a.mp4', oid: '1'.repeat(64), size: 10, appliedAt: '2026-01-01T00:00:00.000Z' } },
        { key: k2, record: { target: 'clips/b.mp4', oid: '2'.repeat(64), size: 20, appliedAt: '2026-01-01T00:00:00.000Z' } },
      ]);
      removeAppliedRecordsByTargets(repo, ['clips/a.mp4']);
      const records = readAppliedRecords(repo);
      assert.equal(records[k1], undefined);
      assert.ok(records[k2]);
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  it('v0.5.24: upsert assigns instanceId, removeAppliedRecordInstances respects instanceId, legacy record gets instanceId', () => {
    const repo = makeTempRepo();
    try {
      const k1 = appliedRecordKey({ sourceSha: 'a'.repeat(40), sourcePath: 'clips/a.mp4', oid: '1'.repeat(64) });
      const k2 = appliedRecordKey({ sourceSha: 'b'.repeat(40), sourcePath: 'clips/b.mp4', oid: '2'.repeat(64) });

      upsertAppliedRecords(repo, [
        { key: k1, record: { target: 'clips/a.mp4', oid: '1'.repeat(64), size: 10, appliedAt: '2026-01-01T00:00:00.000Z' } },
      ]);
      const firstId = readAppliedRecords(repo)[k1]?.instanceId;
      assert.ok(firstId && typeof firstId === 'string');

      // Re-upsert assigns a new instanceId
      upsertAppliedRecords(repo, [
        { key: k1, record: { target: 'clips/a.mp4', oid: '1'.repeat(64), size: 10, appliedAt: '2026-01-01T00:01:00.000Z' } },
      ]);
      const secondId = readAppliedRecords(repo)[k1]?.instanceId;
      assert.ok(secondId);
      assert.notEqual(secondId, firstId);

      // Removing old instanceId must NOT delete the new record
      removeAppliedRecordInstances(repo, [{ key: k1, instanceId: firstId }]);
      assert.ok(readAppliedRecords(repo)[k1]);

      // Removing matching instanceId DOES delete it
      removeAppliedRecordInstances(repo, [{ key: k1, instanceId: secondId }]);
      assert.equal(readAppliedRecords(repo)[k1], undefined);

      // Legacy record without instanceId gets one assigned by ensureAppliedRecordInstances
      writeAppliedRecords(repo, {
        [k2]: { target: 'clips/b.mp4', oid: '2'.repeat(64), size: 20, appliedAt: '2026-01-01T00:00:00.000Z' },
      });
      assert.equal(readAppliedRecords(repo)[k2]?.instanceId, undefined);
      const captured = ensureAppliedRecordInstances(repo, [], ['clips/b.mp4']);
      assert.equal(captured.length, 1);
      assert.equal(captured[0]!.key, k2);
      assert.ok(captured[0]!.instanceId);
      assert.equal(readAppliedRecords(repo)[k2]?.instanceId, captured[0]!.instanceId);
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });
});
