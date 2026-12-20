import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { BlockedError } from '../src/errors.js';
import { gitStdout } from '../src/git/exec.js';
import { applyRemix, confirmRemix, planRemix, recoverOpLog } from '../src/remix/index.js';
import { startLocalServer } from '../src/service/server.js';
import { createRemixIdealChainFixture } from './helpers/remix-ideal-chain.js';

test('v0.5.1 T6 C10: server 400 BAD_REQUEST, 409 structured codes, plan status, and /api/media?at= Range 206', async () => {
  const fx = createRemixIdealChainFixture();
  const srv = await startLocalServer({
    homeDir: fx.homeDir,
    repoDir: fx.repoDir,
    projectId: fx.projectId,
    port: 0,
  });
  try {
    // 400 BAD_REQUEST on invalid JSON
    const badRes = await fetch(`${srv.url}/api/remix/plan`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{invalid-json',
    });
    assert.equal(badRes.status, 400);
    const badBody = (await badRes.json()) as { code?: string };
    assert.equal(badBody.code, 'BAD_REQUEST');

    // /api/assets?at=HEAD returns 200 (C12)
    const assetsRes = await fetch(`${srv.url}/api/assets?at=HEAD`);
    assert.equal(assetsRes.status, 200);

    // /api/media?at=<V2>&path=assets/B2.mp4 with Range 206
    const v2Sha = gitStdout(['rev-parse', 'V2^{commit}'], { cwd: fx.repoDir });
    const mediaRes = await fetch(`${srv.url}/api/media?path=assets/B2.mp4&at=${v2Sha}`, {
      headers: { Range: 'bytes=0-3' },
    });
    assert.equal(mediaRes.status, 206);
    assert.ok(mediaRes.headers.get('content-range')?.startsWith('bytes 0-3/'));
    const bytes = new Uint8Array(await mediaRes.arrayBuffer());
    assert.equal(bytes.length, 4);

    // /api/remix/plan with unresolved decisions -> confirm returns 409 PLAN_HAS_BLOCKERS
    const planRes = await fetch(`${srv.url}/api/remix/plan`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        format: 1,
        projectId: fx.projectId,
        baseRef: 'V4',
        selections: [
          { kind: 'shotClip', target: 'scene-02', sourceRef: 'V2', sourceSelector: { ordinal: 2 } },
          { kind: 'shotClip', target: 'scene-03', sourceRef: 'V3', sourceSelector: { ordinal: 3 } },
          { kind: 'fullNarration', target: 'narration', sourceRef: 'V1' },
        ],
      }),
    });
    assert.equal(planRes.status, 200);
    const unresolvedPlan = (await planRes.json()) as { planId: string };

    const confirmFail = await fetch(`${srv.url}/api/remix/confirm`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ plan: unresolvedPlan, approver: 'alice', issueRef: 'ISSUE-115' }),
    });
    assert.equal(confirmFail.status, 409);
    const confirmFailBody = (await confirmFail.json()) as { code?: string };
    assert.equal(confirmFailBody.code, 'PLAN_HAS_BLOCKERS');

    // Plan status before confirm
    const st0 = (await (await fetch(`${srv.url}/api/remix/plan/${unresolvedPlan.planId}/status`)).json()) as {
      confirmed: boolean;
      revoked: boolean;
      applied: boolean;
    };
    assert.equal(st0.confirmed, false);
    assert.equal(st0.revoked, false);
    assert.equal(st0.applied, false);
  } finally {
    await srv.close();
    fs.rmSync(fx.repoDir, { recursive: true, force: true });
    fs.rmSync(fx.homeDir, { recursive: true, force: true });
  }
});

test('v0.5.1 T7 AC-F: BASE_CHANGED, OP_INTERRUPTED + recover, and CONFIRMATION_REVOKED', () => {
  const fx = createRemixIdealChainFixture();
  try {
    const baseSelections = [
      { kind: 'shotClip' as const, target: 'scene-02', sourceRef: 'V2', sourceSelector: { ordinal: 2 } },
      { kind: 'shotClip' as const, target: 'scene-03', sourceRef: 'V3', sourceSelector: { ordinal: 3 } },
      { kind: 'fullNarration' as const, target: 'narration', sourceRef: 'V1' },
    ];
    const p1 = planRemix({
      repoDir: fx.repoDir,
      homeDir: fx.homeDir,
      intent: {
        format: 1,
        projectId: fx.projectId,
        baseRef: 'V4',
        selections: baseSelections,
        resolutions: { 'AV_OVERRUN:scene-03': 'extend_still', TEXT_CHANGE: 'keep_source_text' },
      },
    });
    const p2 = planRemix({
      repoDir: fx.repoDir,
      homeDir: fx.homeDir,
      intent: {
        format: 1,
        projectId: fx.projectId,
        baseRef: 'V4',
        selections: baseSelections,
        resolutions: { 'AV_OVERRUN:scene-03': 'adjust_narration', TEXT_CHANGE: 'keep_source_text' },
      },
    });

    confirmRemix({ homeDir: fx.homeDir, plan: p1, approver: 'alice', issueRef: 'ISSUE-115' });
    confirmRemix({ homeDir: fx.homeDir, plan: p2, approver: 'alice', issueRef: 'ISSUE-115', supersedes: p1.planId });

    // CONFIRMATION_REVOKED
    assert.throws(
      () => applyRemix({ homeDir: fx.homeDir, repoDir: fx.repoDir, plan: p1, requestId: 'req-rev' }),
      (err: unknown) => err instanceof BlockedError && err.reasonCode === 'CONFIRMATION_REVOKED',
    );

    // OP_INTERRUPTED + recover
    assert.throws(
      () =>
        applyRemix({
          homeDir: fx.homeDir,
          repoDir: fx.repoDir,
          plan: p2,
          requestId: 'req-int',
          env: { ...process.env, VF_TEST_FAULT: 'remix-apply:after-refs' },
        }),
      (err: unknown) => err instanceof BlockedError && err.reasonCode === 'OP_INTERRUPTED',
    );
    recoverOpLog({ homeDir: fx.homeDir, projectId: fx.projectId, repoDir: fx.repoDir });

    // BASE_CHANGED after moving HEAD
    fs.writeFileSync(path.join(fx.repoDir, 'bump.txt'), 'move head\n', 'utf8');
    gitStdout(['add', 'bump.txt'], { cwd: fx.repoDir });
    gitStdout(['commit', '-m', 'move base head'], { cwd: fx.repoDir });
    assert.throws(
      () => applyRemix({ homeDir: fx.homeDir, repoDir: fx.repoDir, plan: p2, requestId: 'req-base' }),
      (err: unknown) => err instanceof BlockedError && err.reasonCode === 'BASE_CHANGED',
    );
  } finally {
    fs.rmSync(fx.repoDir, { recursive: true, force: true });
    fs.rmSync(fx.homeDir, { recursive: true, force: true });
  }
});
