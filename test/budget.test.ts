import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  budgetPolicyPath,
  costLedgerPath,
  createReservationAttempt,
  loadCostLedger,
  markAttemptDispatching,
  MILLIONTHS_PER_UNIT,
  parseCurrencyAmountToMillionths,
  recoverLedgerAttempts,
  saveCostLedger,
  settleAttempt,
  type CostProviderAdapter,
} from '../src/budget.js';
import { runCli } from '../src/cli.js';
import { createEngine } from '../src/engine.js';
import {
  BudgetExceededError,
  LedgerCorruptError,
  PriceUnknownError,
  ReconciliationRequiredError,
  StalePlanError,
} from '../src/errors.js';
import {
  ASSET_MANIFEST_REL,
  SUBTITLES_SRT_REL,
  type LocalExplainerDeps,
} from '../src/local-explainer.js';
import { FINAL_MP4_REL } from '../src/local-media.js';
import {
  DEPENDENCY_INDEX_JSON_REL,
  SCRIPT_JSON_REL,
} from '../src/local-script.js';
import { createSnapshot, loadProjectMetadata, writeProjectMetadata } from '../src/snapshot.js';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function initWorkflowRepo(repoDir: string): void {
  fs.mkdirSync(path.join(repoDir, 'workflows'), { recursive: true });
  fs.writeFileSync(
    path.join(repoDir, 'workflows', 'demo.wf.md'),
    [
      '---',
      'id: demo',
      'name: Demo Workflow',
      'description: Test workflow',
      'defaults:',
      '  snapshot: true',
      '  budget_hint_usd: 999',
      '---',
      '',
      '## Stage: script',
      '```yaml contract',
      'outputs:',
      '  - "metadata/script.json"',
      'gate: auto',
      'snapshot: true',
      '```',
      '### Instructions',
      'Write script.',
      '',
      '## Stage: render',
      '```yaml contract',
      'outputs:',
      '  - "renders/final.mp4"',
      'gate: auto',
      'snapshot: true',
      '```',
      '### Instructions',
      'Render final video.',
      '',
    ].join('\n'),
    'utf8',
  );
  const gitEnv = {
    ...process.env,
    GIT_AUTHOR_NAME: 'Test',
    GIT_AUTHOR_EMAIL: 'test@example.com',
    GIT_COMMITTER_NAME: 'Test',
    GIT_COMMITTER_EMAIL: 'test@example.com',
  };
  const gitBin = process.platform === 'darwin' ? 'arch' : 'git';
  const gitPrefix = process.platform === 'darwin' ? ['-arm64', 'git'] : [];
  execFileSync(gitBin, [...gitPrefix, 'init'], { cwd: repoDir, env: gitEnv, stdio: 'ignore' });
  execFileSync(gitBin, [...gitPrefix, 'add', '.'], { cwd: repoDir, env: gitEnv, stdio: 'ignore' });
  execFileSync(gitBin, [...gitPrefix, 'commit', '-m', 'init'], {
    cwd: repoDir,
    env: gitEnv,
    stdio: 'ignore',
  });
}

function writeTestWav(outPath: string, durationMs = 1000, sampleRate = 16000): void {
  const numSamples = Math.floor((sampleRate * durationMs) / 1000);
  const dataSize = numSamples * 2;
  const buf = Buffer.alloc(44 + dataSize);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(dataSize, 40);
  for (let i = 0; i < numSamples; i += 1) {
    const sample = Math.round(Math.sin((2 * Math.PI * 440 * i) / sampleRate) * 12000);
    buf.writeInt16LE(sample, 44 + i * 2);
  }
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, buf);
}

function makeFakeDeps(hooks?: {
  onVoice?: (text: string, outPath: string) => void;
}): LocalExplainerDeps {
  return {
    which: (bin: string) => `/fake/bin/${bin}`,
    encoders: () => ' V..... libx264\n A..... aac\n',
    filters: () => ' ... subtitles ... \n',
    synthesizeSpeech: ({ text, outWavPath }) => {
      hooks?.onVoice?.(text, outWavPath);
      writeTestWav(outWavPath, 1000, 16000);
    },
    runCommand: (cmd: string, args: string[]) => {
      if (cmd.endsWith('ffprobe')) {
        return {
          status: 0,
          stdout: JSON.stringify({
            format: { duration: '3.0', size: '4096' },
            streams: [
              { codec_type: 'video', codec_name: 'h264', width: 1280, height: 720 },
              { codec_type: 'audio', codec_name: 'aac' },
            ],
          }),
          stderr: '',
        };
      }
      // Fake ffmpeg: write non-empty bytes to the last argument (output path)
      const outPath = args[args.length - 1];
      if (outPath && !outPath.startsWith('-')) {
        fs.mkdirSync(path.dirname(outPath), { recursive: true });
        fs.writeFileSync(outPath, Buffer.from(`fake-mp4:${args.join('|')}`));
      }
      return { status: 0, stdout: '', stderr: '' };
    },
  };
}

function seedThreeShotProject(projectDir: string): void {
  const script = {
    topic: 'Budget Test Video',
    scenes: [
      { id: 'scene_01', asset_id: 'still_sky', narration: 'First shot narration', visual: 'sunrise', duration_ms: 2000 },
      { id: 'scene_02', asset_id: 'still_sun', narration: 'Second shot narration', visual: 'forest', duration_ms: 2000 },
      { id: 'scene_03', asset_id: 'still_earth', narration: 'Third shot narration', visual: 'ocean', duration_ms: 2000 },
    ],
  };
  fs.mkdirSync(path.dirname(path.join(projectDir, SCRIPT_JSON_REL)), { recursive: true });
  fs.writeFileSync(
    path.join(projectDir, SCRIPT_JSON_REL),
    `${JSON.stringify(script, null, 2)}\n`,
    'utf8',
  );
  // Seed dummy files so project is initialized
  fs.mkdirSync(path.join(projectDir, 'renders'), { recursive: true });
  fs.mkdirSync(path.dirname(path.join(projectDir, SUBTITLES_SRT_REL)), { recursive: true });
  fs.mkdirSync(path.dirname(path.join(projectDir, ASSET_MANIFEST_REL)), { recursive: true });
  fs.writeFileSync(path.join(projectDir, FINAL_MP4_REL), 'initial-mp4');
  fs.writeFileSync(path.join(projectDir, SUBTITLES_SRT_REL), '1\n00:00:00,000 --> 00:00:01,000\nhi\n');
  fs.writeFileSync(path.join(projectDir, ASSET_MANIFEST_REL), '{}');
}

function seedSpent(projectDir: string, projectId: string, amountCny: number): void {
  const ledger = loadCostLedger(projectDir);
  const att = createReservationAttempt({
    projectId,
    operation: 'incremental:voice',
    nodeId: 'voice:prior',
    inputHash: `sha256:${'a'.repeat(64)}`,
    quote: {
      provider: 'mock-tts',
      model: 'tts-v1',
      currency: 'CNY',
      usage: { unit: 'call', quantity: 1 },
      unitRate: amountCny * MILLIONTHS_PER_UNIT,
      estimate: amountCny * MILLIONTHS_PER_UNIT,
    },
  });
  ledger.attempts.push(att);
  saveCostLedger(projectDir, ledger);
  markAttemptDispatching(projectDir, ledger, att.attemptId);
  settleAttempt(projectDir, ledger, att.attemptId, {
    actualAmount: amountCny * MILLIONTHS_PER_UNIT,
    pricingStatus: 'actual',
  });
}

describe('T12: Cost ledger, budget guard, crash recovery, and CLI', () => {
  it('blocks 3 CNY estimate (zero calls) and admits 2 CNY estimate when cap=10 CNY and spent=8 CNY', async () => {
    const tmp = makeTempDir('vf-t12-cap-');
    const repoDir = path.join(tmp, 'repo');
    const homeDir = path.join(tmp, 'home');
    initWorkflowRepo(repoDir);

    const voiceCostPerCall = (priceCny: number): CostProviderAdapter => ({
      quote(input) {
        if (input.operation === 'incremental:voice') {
          return {
            provider: 'mock-tts',
            model: 'tts-v1',
            currency: 'CNY',
            usage: { unit: 'call', quantity: 1 },
            unitRate: priceCny * MILLIONTHS_PER_UNIT,
            estimate: priceCny * MILLIONTHS_PER_UNIT,
            deduplicatable: false,
          };
        }
        return {
          provider: 'local-builtin',
          model: input.operation,
          currency: 'CNY',
          usage: { unit: 'call', quantity: 1 },
          unitRate: 0,
          estimate: 0,
        };
      },
    });

    const engine = createEngine({ homeDir, repoDir });
    await engine.initProject('proj1', 'demo');
    const projectDir = engine.projectDir('proj1');
    seedThreeShotProject(projectDir);

    // Cap = 10 CNY, spent = 8 CNY => available = 2 CNY
    engine.setBudgetPolicy('proj1', {
      limit: parseCurrencyAmountToMillionths('10'),
      currency: 'CNY',
    });
    seedSpent(projectDir, 'proj1', 8);

    // 3 voice calls * 1 CNY = 3 CNY > 2 CNY available => blocked, 0 calls
    let voiceCalls = 0;
    const preview3 = await engine.previewIncremental(
      'proj1',
      {},
      { costAdapter: voiceCostPerCall(1) },
    );
    assert.equal(preview3.budget.limit, 10 * MILLIONTHS_PER_UNIT);
    assert.equal(preview3.budget.spent, 8 * MILLIONTHS_PER_UNIT);
    assert.equal(preview3.budget.available, 2 * MILLIONTHS_PER_UNIT);
    assert.equal(preview3.budget.estimate, 3 * MILLIONTHS_PER_UNIT);
    assert.equal(preview3.budget.allowed, false);
    assert.equal(preview3.budget.code, 'BUDGET_EXCEEDED');

    await assert.rejects(
      () =>
        engine.executeIncremental('proj1', {}, preview3.digest, {
          deps: makeFakeDeps({
            onVoice: () => {
              voiceCalls += 1;
            },
          }),
          costAdapter: voiceCostPerCall(1),
        }),
      (err: unknown) => {
        assert.ok(err instanceof BudgetExceededError);
        assert.equal(err.code, 'BUDGET_EXCEEDED');
        assert.equal(err.budget.estimate, 3 * MILLIONTHS_PER_UNIT);
        return true;
      },
    );
    assert.equal(voiceCalls, 0, 'Zero paid calls must occur when budget is exceeded');

    // Now price so 3 voice calls total 2 CNY (e.g. 0.666666 each -> rounded up 2 CNY total, or 2/3 -> use 2 voices + 1 free)
    const twoCnyAdapter: CostProviderAdapter = {
      quote(input) {
        if (input.nodeId === 'voice:scene_01' || input.nodeId === 'voice:scene_02') {
          return {
            provider: 'mock-tts',
            model: 'tts-v1',
            currency: 'CNY',
            usage: { unit: 'call', quantity: 1 },
            unitRate: 1 * MILLIONTHS_PER_UNIT,
            estimate: 1 * MILLIONTHS_PER_UNIT,
          };
        }
        return {
          provider: 'local-builtin',
          model: input.operation,
          currency: 'CNY',
          usage: { unit: 'call', quantity: 1 },
          unitRate: 0,
          estimate: 0,
        };
      },
    };

    const preview2 = await engine.previewIncremental(
      'proj1',
      {},
      { costAdapter: twoCnyAdapter },
    );
    assert.equal(preview2.budget.estimate, 2 * MILLIONTHS_PER_UNIT);
    assert.equal(preview2.budget.allowed, true);
    assert.equal(preview2.budget.code, null);

    await engine.executeIncremental('proj1', {}, preview2.digest, {
      deps: makeFakeDeps({
        onVoice: () => {
          voiceCalls += 1;
        },
      }),
      costAdapter: twoCnyAdapter,
    });
    assert.equal(voiceCalls, 3);

    const summary = engine.getProjectCosts('proj1');
    assert.equal(summary.totalsByCurrency.CNY?.spent, 10 * MILLIONTHS_PER_UNIT);
    assert.equal(summary.totalsByCurrency.CNY?.reserved, 0);

    // Cache hit (no-op edit): 0 estimate, 0 calls, no extra charge
    const prevCalls = voiceCalls;
    const previewReuse = await engine.previewIncremental(
      'proj1',
      {},
      { costAdapter: twoCnyAdapter },
    );
    assert.equal(previewReuse.budget.estimate, 0);
    assert.equal(previewReuse.budget.allowed, true);
    await engine.executeIncremental('proj1', {}, previewReuse.digest, {
      deps: makeFakeDeps({
        onVoice: () => {
          voiceCalls += 1;
        },
      }),
      costAdapter: twoCnyAdapter,
    });
    assert.equal(voiceCalls, prevCalls);
    assert.equal(engine.getProjectCosts('proj1').totalsByCurrency.CNY?.spent, 10 * MILLIONTHS_PER_UNIT);
  });

  it('rejects stale confirmation digest and unknown prices under cap, records unknown uncapped', async () => {
    const tmp = makeTempDir('vf-t12-unknown-');
    const repoDir = path.join(tmp, 'repo');
    const homeDir = path.join(tmp, 'home');
    initWorkflowRepo(repoDir);

    const unknownAdapter: CostProviderAdapter = {
      quote(input) {
        if (input.operation === 'incremental:voice') {
          return {
            provider: 'opaque-tts',
            model: 'unknown-v1',
            currency: 'CNY',
            usage: null,
            unitRate: null,
            estimate: null,
          };
        }
        return {
          provider: 'local-builtin',
          model: input.operation,
          currency: 'CNY',
          usage: { unit: 'call', quantity: 1 },
          unitRate: 0,
          estimate: 0,
        };
      },
    };

    const engine = createEngine({ homeDir, repoDir, costAdapter: unknownAdapter });
    await engine.initProject('proj1', 'demo');
    const projectDir = engine.projectDir('proj1');
    seedThreeShotProject(projectDir);

    // Under cap => PRICE_UNKNOWN blocks before call
    engine.setBudgetPolicy('proj1', { limit: 10 * MILLIONTHS_PER_UNIT, currency: 'CNY' });
    const preview = await engine.previewIncremental('proj1', {});
    assert.equal(preview.budget.allowed, false);
    assert.equal(preview.budget.code, 'PRICE_UNKNOWN');
    assert.equal(preview.budget.estimate, null);

    // Stale digest => STALE_PLAN
    await assert.rejects(
      () =>
        engine.executeIncremental('proj1', {}, `sha256:${'0'.repeat(64)}`, {
          deps: makeFakeDeps(),
        }),
      (err: unknown) => err instanceof StalePlanError && err.code === 'STALE_PLAN',
    );

    let calls = 0;
    await assert.rejects(
      () =>
        engine.executeIncremental('proj1', {}, preview.digest, {
          deps: makeFakeDeps({
            onVoice: () => {
              calls += 1;
            },
          }),
        }),
      (err: unknown) => err instanceof PriceUnknownError && err.code === 'PRICE_UNKNOWN',
    );
    assert.equal(calls, 0);

    // Uncapped => allowed, recorded as unknown (not free)
    engine.setBudgetPolicy('proj1', { limit: null, currency: 'CNY' });
    // Old preview digest is now stale because policy changed
    await assert.rejects(
      () => engine.executeIncremental('proj1', {}, preview.digest, { deps: makeFakeDeps() }),
      (err: unknown) => err instanceof StalePlanError,
    );

    const uncappedPreview = await engine.previewIncremental('proj1', {});
    assert.equal(uncappedPreview.budget.allowed, true);
    assert.equal(uncappedPreview.budget.estimate, null);

    await engine.executeIncremental('proj1', {}, uncappedPreview.digest, {
      deps: makeFakeDeps({
        onVoice: () => {
          calls += 1;
        },
      }),
    });
    assert.equal(calls, 3);
    const costs = engine.getProjectCosts('proj1');
    assert.equal(costs.totalsByCurrency.CNY?.spent, 0);
    assert.equal(costs.totalsByCurrency.CNY?.unknownCount, 3);
  });

  it('handles crash before send, crash after acceptance, lookup recovery, and audited reconciliation', async () => {
    const tmp = makeTempDir('vf-t12-crash-');
    const repoDir = path.join(tmp, 'repo');
    const homeDir = path.join(tmp, 'home');
    initWorkflowRepo(repoDir);

    const paidAdapter: CostProviderAdapter = {
      quote(input) {
        if (input.operation === 'incremental:voice') {
          return {
            provider: 'mock-tts',
            model: 'tts-v1',
            currency: 'CNY',
            usage: { unit: 'call', quantity: 1 },
            unitRate: 1 * MILLIONTHS_PER_UNIT,
            estimate: 1 * MILLIONTHS_PER_UNIT,
            deduplicatable: false,
          };
        }
        return {
          provider: 'local-builtin',
          model: input.operation,
          currency: 'CNY',
          usage: { unit: 'call', quantity: 1 },
          unitRate: 0,
          estimate: 0,
        };
      },
    };

    const engine = createEngine({ homeDir, repoDir, costAdapter: paidAdapter });
    await engine.initProject('proj1', 'demo');
    const projectDir = engine.projectDir('proj1');
    seedThreeShotProject(projectDir);
    engine.setBudgetPolicy('proj1', { limit: 10 * MILLIONTHS_PER_UNIT, currency: 'CNY' });

    // 1. Crash before send: leftover `reserved` attempt is released on recovery
    const ledgerBefore = loadCostLedger(projectDir);
    const unsent = createReservationAttempt({
      projectId: 'proj1',
      operation: 'incremental:voice',
      nodeId: 'voice:scene_01',
      inputHash: `sha256:${'b'.repeat(64)}`,
      quote: {
        provider: 'mock-tts',
        model: 'tts-v1',
        currency: 'CNY',
        usage: { unit: 'call', quantity: 1 },
        unitRate: 2 * MILLIONTHS_PER_UNIT,
        estimate: 2 * MILLIONTHS_PER_UNIT,
      },
    });
    ledgerBefore.attempts.push(unsent);
    saveCostLedger(projectDir, ledgerBefore);

    const rec1 = await recoverLedgerAttempts(projectDir, paidAdapter);
    assert.deepEqual(rec1.releasedIds, [unsent.attemptId]);
    assert.equal(engine.getProjectCosts('proj1').totalsByCurrency.CNY?.reserved, 0);

    // 2. Crash after provider acceptance (simulated by throwing ambiguous error inside synthesizeSpeech)
    const preview = await engine.previewIncremental('proj1', {});
    let acceptedCount = 0;
    await assert.rejects(
      () =>
        engine.executeIncremental('proj1', {}, preview.digest, {
          deps: makeFakeDeps({
            onVoice: () => {
              acceptedCount += 1;
              const err = new Error('connection reset after provider accepted') as Error & {
                code: string;
              };
              err.code = 'ECONNRESET'; // transient errno, but must NOT blindly retry!
              throw err;
            },
          }),
        }),
      (err: unknown) => err instanceof ReconciliationRequiredError && err.code === 'RECONCILIATION_REQUIRED',
    );
    assert.equal(acceptedCount, 1, 'Must NOT retry ambiguously dispatched non-deduplicatable call');

    // Hold for shot_1 (1 CNY) is retained; shot_2 & shot_3 unsent holds were released
    const afterCrash = engine.getProjectCosts('proj1');
    assert.equal(afterCrash.totalsByCurrency.CNY?.reserved, 1 * MILLIONTHS_PER_UNIT);
    assert.equal(afterCrash.totalsByCurrency.CNY?.reconciliationRequiredCount, 1);

    // Resubmission is blocked pending reconciliation
    const blockedPreview = await engine.previewIncremental('proj1', {});
    assert.equal(blockedPreview.budget.allowed, false);
    assert.equal(blockedPreview.budget.code, 'RECONCILIATION_REQUIRED');

    // 3. Reconcile via CLI (charged = 1.50 CNY) and verify idempotency on repeat
    const pendingAttempt = afterCrash.attempts.find(
      (a) => a.status === 'reconciliation_required',
    )!;
    const cliRec = await runCli(
      [
        'costs',
        'proj1',
        '--reconcile',
        pendingAttempt.attemptId,
        '--resolution',
        'charged',
        '--amount',
        '1.50',
        '--reason',
        'verified on provider dashboard',
      ],
      { homeDir, repoDir },
    );
    assert.equal(cliRec.exitCode, 0);
    assert.match(cliRec.stdout, /status=settled/);
    assert.match(cliRec.stdout, /1\.50 CNY/);

    // Repeat reconciliation is idempotent
    const cliRec2 = await runCli(
      [
        'costs',
        'proj1',
        '--reconcile',
        pendingAttempt.attemptId,
        '--resolution',
        'charged',
      ],
      { homeDir, repoDir },
    );
    assert.equal(cliRec2.exitCode, 0);

    const afterReconcile = engine.getProjectCosts('proj1');
    assert.equal(afterReconcile.totalsByCurrency.CNY?.spent, 1_500_000);
    assert.equal(afterReconcile.totalsByCurrency.CNY?.reserved, 0);
    assert.equal(afterReconcile.totalsByCurrency.CNY?.reconciliationRequiredCount, 0);
  });

  it('enforces cross-process budget reservation so two processes competing for 2 CNY admit only one', async () => {
    const tmp = makeTempDir('vf-t12-multiproc-');
    const repoDir = path.join(tmp, 'repo');
    const homeDir = path.join(tmp, 'home');
    initWorkflowRepo(repoDir);

    const engine = createEngine({ homeDir, repoDir });
    await engine.initProject('proj1', 'demo');
    const projectDir = engine.projectDir('proj1');
    seedThreeShotProject(projectDir);

    // Cap = 10 CNY, spent = 8 CNY => 2 CNY available
    engine.setBudgetPolicy('proj1', { limit: 10 * MILLIONTHS_PER_UNIT, currency: 'CNY' });
    seedSpent(projectDir, 'proj1', 8);

    // Worker script that previews & executes a 2-CNY incremental build in a separate Node process
    const workerScript = path.join(tmp, 'worker.mjs');
    const distEngineUrl = new URL('../src/engine.js', import.meta.url).href;
    fs.writeFileSync(
      workerScript,
      `
import fs from 'node:fs';
import path from 'node:path';
import { createEngine } from ${JSON.stringify(distEngineUrl)};

function writeTestWav(outPath, durationMs = 1000, sampleRate = 16000) {
  const numSamples = Math.floor((sampleRate * durationMs) / 1000);
  const dataSize = numSamples * 2;
  const buf = Buffer.alloc(44 + dataSize);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(dataSize, 40);
  for (let i = 0; i < numSamples; i += 1) {
    const sample = Math.round(Math.sin((2 * Math.PI * 440 * i) / sampleRate) * 12000);
    buf.writeInt16LE(sample, 44 + i * 2);
  }
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, buf);
}

const [homeDir, repoDir, projectId] = process.argv.slice(2);
const adapter = {
  quote(input) {
    if (input.nodeId === 'voice:scene_01' || input.nodeId === 'voice:scene_02') {
      return {
        provider: 'mock-tts',
        model: 'tts-v1',
        currency: 'CNY',
        usage: { unit: 'call', quantity: 1 },
        unitRate: 1_000_000,
        estimate: 1_000_000,
      };
    }
    return {
      provider: 'local-builtin',
      model: input.operation,
      currency: 'CNY',
      usage: { unit: 'call', quantity: 1 },
      unitRate: 0,
      estimate: 0,
    };
  },
};
const deps = {
  which: (b) => '/fake/' + b,
  encoders: () => ' V..... libx264\\n A..... aac\\n',
  filters: () => ' ... subtitles ... \\n',
  synthesizeSpeech: ({ outWavPath }) => {
    writeTestWav(outWavPath, 1000, 16000);
  },
  runCommand: (cmd, args) => {
    if (cmd.endsWith('ffprobe')) {
      return {
        status: 0,
        stdout: JSON.stringify({
          format: { duration: '3.0', size: '4096' },
          streams: [
            { codec_type: 'video', codec_name: 'h264', width: 1280, height: 720 },
            { codec_type: 'audio', codec_name: 'aac' },
          ],
        }),
        stderr: '',
      };
    }
    const outPath = args[args.length - 1];
    if (outPath && !outPath.startsWith('-')) {
      fs.mkdirSync(path.dirname(outPath), { recursive: true });
      fs.writeFileSync(outPath, Buffer.from('fake-mp4'));
    }
    return { status: 0, stdout: '', stderr: '' };
  },
};
const engine = createEngine({ homeDir, repoDir, costAdapter: adapter });
try {
  const preview = await engine.previewIncremental(projectId, {});
  await engine.executeIncremental(projectId, {}, preview.digest, { deps });
  console.log(JSON.stringify({ ok: true }));
} catch (err) {
  console.log(JSON.stringify({ ok: false, code: err?.code ?? 'UNKNOWN', message: err?.message ?? String(err) }));
}
`,
      'utf8',
    );

    const runWorker = (): Promise<{ ok: boolean; code?: string }> =>
      new Promise((resolve, reject) => {
        const child = spawn(process.execPath, [workerScript, homeDir, repoDir, 'proj1'], {
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        let out = '';
        let errOut = '';
        child.stdout.on('data', (d) => {
          out += String(d);
        });
        child.stderr.on('data', (d) => {
          errOut += String(d);
        });
        child.on('error', reject);
        child.on('close', (code) => {
          if (code !== 0) {
            reject(new Error(`worker exited ${code}: ${errOut}`));
            return;
          }
          resolve(JSON.parse(out.trim()) as { ok: boolean; code?: string });
        });
      });

    const [r1, r2] = await Promise.all([runWorker(), runWorker()]);
    const succeeded = [r1, r2].filter((r) => r.ok);
    const rejected = [r1, r2].filter((r) => !r.ok);
    assert.equal(succeeded.length, 1, `Exactly one process must succeed; got ${JSON.stringify([r1, r2])}`);
    assert.equal(rejected.length, 1);
    assert.ok(
      ['CONCURRENT_RUN', 'BUDGET_EXCEEDED', 'STALE_PLAN'].includes(rejected[0]!.code ?? ''),
      `Expected CONCURRENT_RUN/BUDGET_EXCEEDED/STALE_PLAN, got ${rejected[0]!.code}`,
    );

    const finalCosts = engine.getProjectCosts('proj1');
    assert.equal(finalCosts.totalsByCurrency.CNY?.spent, 10 * MILLIONTHS_PER_UNIT);
    assert.equal(finalCosts.totalsByCurrency.CNY?.reserved, 0);
  });

  it('preserves ledger and policy across checkout (L7) and matches CLI budget/costs totals', async () => {
    const tmp = makeTempDir('vf-t12-cli-');
    const repoDir = path.join(tmp, 'repo');
    const homeDir = path.join(tmp, 'home');
    initWorkflowRepo(repoDir);

    const engine = createEngine({ homeDir, repoDir });
    await engine.initProject('proj1', 'demo');
    const projectDir = engine.projectDir('proj1');
    seedThreeShotProject(projectDir);

    // Create a snapshot before setting budget
    const snap = await createSnapshot(projectDir, engine.cas, 'manual:v0.2');
    const meta = loadProjectMetadata(projectDir);
    writeProjectMetadata(projectDir, { ...meta, headSnapshotId: snap.id });

    // Set budget via CLI
    const setRes = await runCli(
      ['budget', 'proj1', '--set', '10', '--currency', 'CNY'],
      { homeDir, repoDir },
    );
    assert.equal(setRes.exitCode, 0);
    assert.match(setRes.stdout, /10\.00 CNY/);

    seedSpent(projectDir, 'proj1', 4);

    // Checkout earlier snapshot: .vf/budget-policy.json and .vf/cost-ledger.json MUST survive
    await engine.applyCheckout('proj1', snap.id, {}, { force: true });
    assert.ok(fs.existsSync(budgetPolicyPath(projectDir)));
    assert.ok(fs.existsSync(costLedgerPath(projectDir)));
    assert.equal(fs.existsSync(path.join(projectDir, DEPENDENCY_INDEX_JSON_REL)), false);

    // CLI budget & costs --details
    const budgetRes = await runCli(['budget', 'proj1'], { homeDir, repoDir });
    assert.equal(budgetRes.exitCode, 0);
    assert.match(budgetRes.stdout, /Limit: 10\.00 CNY/);
    assert.match(budgetRes.stdout, /Spent: 4\.00 CNY/);
    assert.match(budgetRes.stdout, /Available: 6\.00 CNY/);

    const costsRes = await runCli(['costs', 'proj1', '--details'], { homeDir, repoDir });
    assert.equal(costsRes.exitCode, 0);
    assert.match(costsRes.stdout, /\[CNY\] spent=4\.00 CNY/);
    assert.match(costsRes.stdout, /Details:/);
    assert.match(costsRes.stdout, /mock-tts\/tts-v1/);

    // Fail closed on corrupt ledger
    fs.writeFileSync(costLedgerPath(projectDir), '{corrupt-json', 'utf8');
    assert.throws(() => engine.getProjectCosts('proj1'), LedgerCorruptError);
  });
});
