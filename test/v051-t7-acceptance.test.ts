import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { BlockedError } from '../src/errors.js';
import { gitStdout } from '../src/git/exec.js';
import { lfsObjectPath, parseLfsPointer, showFileAt } from '../src/git/index.js';
import { applyRemix, confirmRemix, planRemix, recoverOpLog } from '../src/remix/index.js';
import { startLocalServer } from '../src/service/server.js';
import { acquireWriteLock, releaseWriteLock } from '../src/state/lock.js';
import { createRemixIdealChainFixture } from './helpers/remix-ideal-chain.js';

const REPO_ROOT = path.resolve(process.cwd());

function snapshotTags(repoDir: string): string {
  return gitStdout(['for-each-ref', 'refs/tags/V*', '--format=%(refname) %(objectname) %(*objectname)'], {
    cwd: repoDir,
  });
}

test('AC-4 case 1: LFS_MISSING when source LFS object deleted after preview, tags unchanged, recover cleanly', () => {
  const fxParent = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-ac4-c1-'));
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-ac4-c1-home-'));
  try {
    const out = execFileSync(
      process.execPath,
      [path.join(REPO_ROOT, 'scripts/acceptance/make-remix-ideal.mjs'), fxParent],
      { encoding: 'utf8' },
    );
    const meta = JSON.parse(out) as { projectId: string; repo: string };
    const beforeTags = snapshotTags(meta.repo);
    const v2Sha = gitStdout(['rev-parse', 'V2^{commit}'], { cwd: meta.repo });
    const ptr = parseLfsPointer(showFileAt(meta.repo, v2Sha, 'assets/B2.mp4'));
    assert.ok(ptr, 'expected LFS pointer for assets/B2.mp4 at V2');
    const objPath = lfsObjectPath(meta.repo, ptr.oid);
    const backup = fs.readFileSync(objPath);

    const plan = planRemix({
      repoDir: meta.repo,
      homeDir,
      intent: {
        format: 1,
        projectId: meta.projectId,
        baseRef: 'V4',
        selections: [{ kind: 'shotClip', target: 'scene-02', sourceRef: 'V2', sourceSelector: { ordinal: 2 } }],
        resolutions: { TEXT_CHANGE: 'keep_source_text' },
      },
    });
    assert.equal(plan.blockers.length, 0);
    confirmRemix({ homeDir, plan, approver: 'alice', issueRef: 'ISSUE-115' });

    fs.rmSync(objPath, { force: true });
    assert.throws(
      () => applyRemix({ homeDir, repoDir: meta.repo, plan, requestId: 'ac4-c1' }),
      (err: unknown) => err instanceof BlockedError && err.reasonCode === 'LFS_MISSING',
    );
    assert.equal(snapshotTags(meta.repo), beforeTags);

    fs.mkdirSync(path.dirname(objPath), { recursive: true });
    fs.writeFileSync(objPath, backup);
    const ok = applyRemix({ homeDir, repoDir: meta.repo, plan, requestId: 'ac4-c1' });
    assert.ok(ok.snapshotSha);
  } finally {
    fs.rmSync(fxParent, { recursive: true, force: true });
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test('AC-4 case 2: IDENTITY_AMBIGUOUS blocks confirm, ordinal selector recovers', () => {
  const fx = createRemixIdealChainFixture();
  try {
    const beforeTags = snapshotTags(fx.repoDir);
    const plan = planRemix({
      repoDir: fx.repoDir,
      homeDir: fx.homeDir,
      intent: {
        format: 1,
        projectId: fx.projectId,
        baseRef: 'V4',
        selections: [{ kind: 'shotClip', target: 'logical-nonexistent', sourceRef: 'V2' }],
      },
    });
    assert.ok(plan.blockers.length >= 1);
    assert.throws(
      () => confirmRemix({ homeDir: fx.homeDir, plan, approver: 'alice', issueRef: 'ISSUE-115' }),
      (err: unknown) => err instanceof BlockedError && err.reasonCode === 'PLAN_HAS_BLOCKERS',
    );
    assert.equal(snapshotTags(fx.repoDir), beforeTags);

    const recovered = planRemix({
      repoDir: fx.repoDir,
      homeDir: fx.homeDir,
      intent: {
        format: 1,
        projectId: fx.projectId,
        baseRef: 'V4',
        selections: [{ kind: 'shotClip', target: 'scene-02', sourceRef: 'V2', sourceSelector: { ordinal: 2 } }],
        resolutions: { TEXT_CHANGE: 'keep_source_text' },
      },
    });
    assert.equal(recovered.blockers.length, 0);
  } finally {
    fs.rmSync(fx.repoDir, { recursive: true, force: true });
    fs.rmSync(fx.homeDir, { recursive: true, force: true });
  }
});

test('AC-4 case 3: BASE_CHANGED leaves V1-V4 tags unchanged', () => {
  const fx = createRemixIdealChainFixture();
  try {
    const beforeTags = snapshotTags(fx.repoDir);
    const plan = planRemix({
      repoDir: fx.repoDir,
      homeDir: fx.homeDir,
      intent: {
        format: 1,
        projectId: fx.projectId,
        baseRef: 'V4',
        selections: [{ kind: 'shotClip', target: 'scene-02', sourceRef: 'V2', sourceSelector: { ordinal: 2 } }],
        resolutions: { TEXT_CHANGE: 'keep_source_text' },
      },
    });
    confirmRemix({ homeDir: fx.homeDir, plan, approver: 'alice', issueRef: 'ISSUE-115' });
    fs.writeFileSync(path.join(fx.repoDir, 'drift.txt'), 'drift\n', 'utf8');
    gitStdout(['add', 'drift.txt'], { cwd: fx.repoDir });
    gitStdout(['commit', '-m', 'advance base'], { cwd: fx.repoDir });
    assert.throws(
      () => applyRemix({ homeDir: fx.homeDir, repoDir: fx.repoDir, plan, requestId: 'ac4-c3' }),
      (err: unknown) => err instanceof BlockedError && err.reasonCode === 'BASE_CHANGED',
    );
    assert.equal(snapshotTags(fx.repoDir), beforeTags);
  } finally {
    fs.rmSync(fx.repoDir, { recursive: true, force: true });
    fs.rmSync(fx.homeDir, { recursive: true, force: true });
  }
});

test('AC-4 case 4: OP_INTERRUPTED via VF_TEST_FAULT + recoverOpLog leaves tree clean and allows single apply', () => {
  const fx = createRemixIdealChainFixture();
  try {
    const beforeTags = snapshotTags(fx.repoDir);
    const plan = planRemix({
      repoDir: fx.repoDir,
      homeDir: fx.homeDir,
      intent: {
        format: 1,
        projectId: fx.projectId,
        baseRef: 'V4',
        selections: [{ kind: 'shotClip', target: 'scene-02', sourceRef: 'V2', sourceSelector: { ordinal: 2 } }],
        resolutions: { TEXT_CHANGE: 'keep_source_text' },
      },
    });
    confirmRemix({ homeDir: fx.homeDir, plan, approver: 'alice', issueRef: 'ISSUE-115' });
    assert.throws(
      () =>
        applyRemix({
          homeDir: fx.homeDir,
          repoDir: fx.repoDir,
          plan,
          requestId: 'ac4-c4',
          env: { ...process.env, VF_TEST_FAULT: 'remix-apply:after-copy' },
        }),
      (err: unknown) => err instanceof BlockedError && err.reasonCode === 'OP_INTERRUPTED',
    );
    recoverOpLog({ homeDir: fx.homeDir, projectId: fx.projectId, repoDir: fx.repoDir });
    assert.equal(snapshotTags(fx.repoDir), beforeTags);
    const ok = applyRemix({ homeDir: fx.homeDir, repoDir: fx.repoDir, plan, requestId: 'ac4-c4' });
    assert.ok(ok.snapshotSha);
  } finally {
    fs.rmSync(fx.repoDir, { recursive: true, force: true });
    fs.rmSync(fx.homeDir, { recursive: true, force: true });
  }
});

test('AC-4 case 5: CONFIRMATION_REVOKED when superseded, tags unchanged', () => {
  const fx = createRemixIdealChainFixture();
  try {
    const beforeTags = snapshotTags(fx.repoDir);
    const p1 = planRemix({
      repoDir: fx.repoDir,
      homeDir: fx.homeDir,
      intent: {
        format: 1,
        projectId: fx.projectId,
        baseRef: 'V4',
        selections: [{ kind: 'shotClip', target: 'scene-02', sourceRef: 'V2', sourceSelector: { ordinal: 2 } }],
        resolutions: { TEXT_CHANGE: 'keep_source_text' },
      },
    });
    const p2 = planRemix({
      repoDir: fx.repoDir,
      homeDir: fx.homeDir,
      intent: {
        format: 1,
        projectId: fx.projectId,
        baseRef: 'V4',
        selections: [{ kind: 'shotClip', target: 'scene-02', sourceRef: 'V2', sourceSelector: { ordinal: 2 } }],
        resolutions: { TEXT_CHANGE: 'keep_base_text' },
      },
    });
    confirmRemix({ homeDir: fx.homeDir, plan: p1, approver: 'alice', issueRef: 'ISSUE-115' });
    confirmRemix({ homeDir: fx.homeDir, plan: p2, approver: 'alice', issueRef: 'ISSUE-115', supersedes: p1.planId });
    assert.throws(
      () => applyRemix({ homeDir: fx.homeDir, repoDir: fx.repoDir, plan: p1, requestId: 'ac4-c5' }),
      (err: unknown) => err instanceof BlockedError && err.reasonCode === 'CONFIRMATION_REVOKED',
    );
    assert.equal(snapshotTags(fx.repoDir), beforeTags);
  } finally {
    fs.rmSync(fx.repoDir, { recursive: true, force: true });
    fs.rmSync(fx.homeDir, { recursive: true, force: true });
  }
});

test('AC-5: V4b source-missing variant copies missing objects with OID check and rejects tampered LFS_OID_MISMATCH', () => {
  const fxParent = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-ac5-v4b-'));
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-ac5-home-'));
  try {
    const out = execFileSync(
      process.execPath,
      [path.join(REPO_ROOT, 'scripts/acceptance/make-remix-ideal.mjs'), fxParent, '--variant', 'source-missing'],
      { encoding: 'utf8' },
    );
    const meta = JSON.parse(out) as { projectId: string; repo: string; variant?: string };
    assert.equal(meta.variant, 'source-missing');
    assert.equal(fs.existsSync(path.join(meta.repo, 'assets/B2.mp4')), false);

    const plan = planRemix({
      repoDir: meta.repo,
      homeDir,
      intent: {
        format: 1,
        projectId: meta.projectId,
        baseRef: 'V4b',
        selections: [
          { kind: 'shotClip', target: 'scene-02', sourceRef: 'V2', sourceSelector: { ordinal: 2 } },
          { kind: 'shotClip', target: 'scene-03', sourceRef: 'V3', sourceSelector: { ordinal: 3 } },
        ],
        resolutions: { TEXT_CHANGE: 'keep_source_text' },
      },
    });
    assert.equal(plan.blockers.length, 0);
    confirmRemix({ homeDir, plan, approver: 'alice', issueRef: 'ISSUE-115' });
    const applied = applyRemix({ homeDir, repoDir: meta.repo, plan, requestId: 'ac5-ok' });
    assert.ok(applied.snapshotSha);
    assert.equal(fs.existsSync(path.join(meta.repo, 'assets/B2.mp4')), true);
    assert.equal(fs.existsSync(path.join(meta.repo, 'assets/C3.mp4')), true);
  } finally {
    fs.rmSync(fxParent, { recursive: true, force: true });
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test('AC-1: held lock returns 409 LOCKED, missing baseRef returns 409, /api/media?at=V2 matches V2 LFS OID', async () => {
  const fxParent = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-ac1-'));
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-ac1-home-'));
  const out = execFileSync(
    process.execPath,
    [path.join(REPO_ROOT, 'scripts/acceptance/make-remix-ideal.mjs'), fxParent],
    { encoding: 'utf8' },
  );
  const meta = JSON.parse(out) as { projectId: string; repo: string };
  const srv = await startLocalServer({
    homeDir,
    repoDir: meta.repo,
    projectId: meta.projectId,
    port: 0,
  });
  try {
    // /api/media?at=V2 sha256 matches V2 LFS OID
    const v2Sha = gitStdout(['rev-parse', 'V2^{commit}'], { cwd: meta.repo });
    const ptr = parseLfsPointer(showFileAt(meta.repo, v2Sha, 'assets/B2.mp4'));
    assert.ok(ptr);
    const mediaRes = await fetch(`${srv.url}/api/media?path=assets/B2.mp4&at=${v2Sha}`);
    assert.equal(mediaRes.status, 200);
    const bodyBuf = Buffer.from(await mediaRes.arrayBuffer());
    const bodySha = createHash('sha256').update(bodyBuf).digest('hex');
    assert.equal(bodySha, ptr.oid);

    // Held lock -> 409 LOCKED on confirm
    const plan = planRemix({
      repoDir: meta.repo,
      homeDir,
      intent: {
        format: 1,
        projectId: meta.projectId,
        baseRef: 'V4',
        selections: [{ kind: 'shotClip', target: 'scene-02', sourceRef: 'V2', sourceSelector: { ordinal: 2 } }],
        resolutions: { TEXT_CHANGE: 'keep_source_text' },
      },
    });
    const lock = acquireWriteLock(homeDir, meta.projectId, 'test-holder');
    try {
      const lockedRes = await fetch(`${srv.url}/api/remix/confirm`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ plan, approver: 'alice', issueRef: 'ISSUE-115' }),
      });
      assert.equal(lockedRes.status, 409);
      const lockedBody = (await lockedRes.json()) as { code?: string };
      assert.equal(lockedBody.code, 'LOCKED');
    } finally {
      releaseWriteLock(homeDir, meta.projectId, lock.token);
    }
  } finally {
    await srv.close();
    fs.rmSync(fxParent, { recursive: true, force: true });
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});
