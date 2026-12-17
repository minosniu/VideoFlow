import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  createReservationAttempt, evaluateBudgetSummary, loadCostLedger, recoverLedgerAttempts, markAttemptDispatching, MILLIONTHS_PER_UNIT as M,
  saveCostLedger, settleAttempt, type CostProviderAdapter,
} from '../src/budget.js';
import { createEngine } from '../src/engine.js';
import { ASSET_MANIFEST_REL, SUBTITLES_SRT_REL, type LocalExplainerDeps } from '../src/local-explainer.js';
import { FINAL_MP4_REL } from '../src/local-media.js';
import { SCRIPT_JSON_REL } from '../src/local-script.js';
import { createSnapshot, loadProjectMetadata, writeProjectMetadata } from '../src/snapshot.js';

const log = (...a: unknown[]) => console.log('[PROBE]', ...a);
function tmp(p: string) { return fs.mkdtempSync(path.join(os.tmpdir(), p)); }
function initRepo(repoDir: string) {
  fs.mkdirSync(path.join(repoDir, 'workflows'), { recursive: true });
  fs.writeFileSync(path.join(repoDir, 'workflows', 'demo.wf.md'), ['---','id: demo','name: Demo','description: t','defaults:','  snapshot: true','---','','## Stage: script','```yaml contract','outputs:','  - "metadata/script.json"','gate: auto','snapshot: true','```','### Instructions','Write.','','## Stage: render','```yaml contract','outputs:','  - "renders/final.mp4"','gate: auto','snapshot: true','```','### Instructions','Render.',''].join('\n'));
  const env = { ...process.env, GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't@e.x', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't@e.x' };
  for (const a of [['init'], ['add', '.'], ['commit', '-m', 'i']]) execFileSync('arch', ['-arm64', 'git', ...a], { cwd: repoDir, env, stdio: 'ignore' });
}
function wav(out: string) {
  const n = 16000, ds = n * 2, b = Buffer.alloc(44 + ds);
  b.write('RIFF', 0); b.writeUInt32LE(36 + ds, 4); b.write('WAVE', 8); b.write('fmt ', 12); b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22); b.writeUInt32LE(16000, 24); b.writeUInt32LE(32000, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34); b.write('data', 36); b.writeUInt32LE(ds, 40);
  for (let i = 0; i < n; i++) b.writeInt16LE(Math.round(Math.sin(i / 5) * 9000), 44 + i * 2);
  fs.mkdirSync(path.dirname(out), { recursive: true }); fs.writeFileSync(out, b);
}
function deps(h: { onVoice?: (t: string) => void; onCompose?: () => void } = {}): LocalExplainerDeps {
  return {
    which: (b: string) => `/fake/bin/${b}`, encoders: () => ' V..... libx264\n A..... aac\n', filters: () => ' subtitles \n',
    synthesizeSpeech: ({ text, outWavPath }) => { h.onVoice?.(text); wav(outWavPath); },
    runCommand: (cmd: string, args: string[]) => {
      if (cmd.endsWith('ffprobe')) return { status: 0, stdout: JSON.stringify({ format: { duration: '3.0', size: '4096' }, streams: [{ codec_type: 'video', codec_name: 'h264', width: 1280, height: 720 }, { codec_type: 'audio', codec_name: 'aac' }] }), stderr: '' };
      const out = args[args.length - 1];
      if (out && out.endsWith('final.mp4')) h.onCompose?.();
      if (out && !out.startsWith('-')) { fs.mkdirSync(path.dirname(out), { recursive: true }); fs.writeFileSync(out, `fake:${args.join('|')}`); }
      return { status: 0, stdout: '', stderr: '' };
    },
  } as LocalExplainerDeps;
}
function seed(dir: string) {
  const script = { topic: 'T', scenes: [1, 2, 3].map((i) => ({ id: `scene_0${i}`, asset_id: ['still_sky','still_sun','still_earth'][i-1], narration: `n${i}`, visual: `v${i}`, duration_ms: 2000 })) };
  for (const r of [SCRIPT_JSON_REL, FINAL_MP4_REL, SUBTITLES_SRT_REL, ASSET_MANIFEST_REL]) fs.mkdirSync(path.dirname(path.join(dir, r)), { recursive: true });
  fs.writeFileSync(path.join(dir, SCRIPT_JSON_REL), JSON.stringify(script));
  fs.writeFileSync(path.join(dir, FINAL_MP4_REL), 'x'); fs.writeFileSync(path.join(dir, SUBTITLES_SRT_REL), '1\n00:00:00,000 --> 00:00:01,000\nhi\n'); fs.writeFileSync(path.join(dir, ASSET_MANIFEST_REL), '{}');
}
function spend(dir: string, pid: string, cny: number) {
  const l = loadCostLedger(dir);
  const a = createReservationAttempt({ projectId: pid, operation: 'seed', inputHash: `sha256:${'a'.repeat(64)}`, quote: { provider: 'p', model: 'm', currency: 'CNY', usage: null, unitRate: null, estimate: cny * M } });
  l.attempts.push(a); saveCostLedger(dir, l); markAttemptDispatching(dir, l, a.attemptId); settleAttempt(dir, l, a.attemptId, { actualAmount: cny * M, pricingStatus: 'actual' });
}
const voiceAdapter = (price: number, dedup = false): CostProviderAdapter => ({
  quote(i) {
    if (i.operation === 'incremental:voice') return { provider: 'mock-tts', model: 'v1', currency: 'CNY', usage: { unit: 'call', quantity: 1 }, unitRate: price * M, estimate: price * M, deduplicatable: dedup };
    return { provider: 'local-builtin', model: i.operation, currency: 'CNY', usage: null, unitRate: 0, estimate: 0 };
  },
});
async function setup(pfx: string, adapter?: CostProviderAdapter) {
  const t = tmp(pfx), repoDir = path.join(t, 'repo'), homeDir = path.join(t, 'home'); initRepo(repoDir);
  const engine = createEngine({ homeDir, repoDir, ...(adapter ? { costAdapter: adapter } : {}) });
  await engine.initProject('p', 'demo'); const dir = engine.projectDir('p'); seed(dir);
  return { t, repoDir, homeDir, engine, dir };
}
const sum = (e: ReturnType<typeof createEngine>) => e.getProjectCosts('p').totalsByCurrency.CNY;

describe('AUDIT probes', () => {
  for (const capped of [true, false]) {
    it(`A: incremental retry after providerCharged=true transient failure (capped=${capped})`, async () => {
      const { engine } = await setup('vfa-', voiceAdapter(1));
      if (capped) engine.setBudgetPolicy('p', { limit: 10 * M, currency: 'CNY' });
      const pv = await engine.previewIncremental('p', {});
      let calls = 0; let first = true;
      let err: unknown;
      try {
        await engine.executeIncremental('p', {}, pv.digest, { deps: deps({ onVoice: () => { calls++; if (first) { first = false; throw Object.assign(new Error('timeout after accept'), { code: 'ETIMEDOUT', providerCharged: true }); } } }) });
      } catch (e) { err = e; }
      const s = sum(engine);
      assert.equal((err as any)?.code, 'STALE_PLAN');
      assert.equal(calls, 1);
      assert.equal(s?.spent, 1 * M);
      assert.equal(s?.reserved, 0);
    });
  }

  it('B: settled voices then compose failure; re-execute with the ORIGINAL confirmed digest', async () => {
    const { engine } = await setup('vfb-', voiceAdapter(1));
    engine.setBudgetPolicy('p', { limit: 10 * M, currency: 'CNY' });
    const pv = await engine.previewIncremental('p', {});
    let calls = 0;
    await assert.rejects(() => engine.executeIncremental('p', {}, pv.digest, { deps: deps({ onVoice: () => { calls++; }, onCompose: () => { throw new Error('compose crashed (non-transient)'); } }) }));
    const s1 = sum(engine);
    assert.equal(s1?.spent, 3 * M);
    assert.equal(s1?.reserved, 0);
    const pv2 = await engine.previewIncremental('p', {});
    assert.notEqual(pv2.digest, pv.digest, 'digest must change after prior voices settled');
    let err: unknown;
    try { await engine.executeIncremental('p', {}, pv.digest, { deps: deps({ onVoice: () => { calls++; } }) }); } catch (e) { err = e; }
    const s2 = sum(engine);
    assert.equal((err as any)?.code, 'STALE_PLAN');
    assert.equal(calls, 3);
    assert.equal(s2?.spent, 3 * M);
  });

  for (const killAt of ['compose', 'voice']) it(`C(${killAt}): real SIGKILL, then resume with old digest`, async () => {
    const { engine, homeDir, repoDir, t } = await setup('vfc-');
    engine.setBudgetPolicy('p', { limit: 10 * M, currency: 'CNY' });
    const worker = path.join(t, 'w.mjs');
    const engUrl = new URL('../src/engine.js', import.meta.url).href;
    fs.writeFileSync(worker, `
import fs from 'node:fs';
import { createEngine } from ${JSON.stringify(engUrl)};
const [homeDir, repoDir, counter] = process.argv.slice(2);
const M = 1_000_000;
const adapter = { quote(i) { return i.operation === 'incremental:voice' ? { provider: 'mock-tts', model: 'v1', currency: 'CNY', usage: { unit: 'call', quantity: 1 }, unitRate: M, estimate: M, deduplicatable: false } : { provider: 'local-builtin', model: i.operation, currency: 'CNY', usage: null, unitRate: 0, estimate: 0 }; } };
const e = createEngine({ homeDir, repoDir, costAdapter: adapter });
const pv = await e.previewIncremental('p', {});
fs.writeFileSync(counter + '.digest', pv.digest);
await e.executeIncremental('p', {}, pv.digest, { deps: globalThis.__probeDeps(counter) });
`);
    // worker needs deps; inject via a small preload module
    const pre = path.join(t, 'pre.mjs');
    fs.writeFileSync(pre, `
import fs from 'node:fs'; import path from 'node:path';
function wav(out){const n=16000,ds=n*2,b=Buffer.alloc(44+ds);b.write('RIFF',0);b.writeUInt32LE(36+ds,4);b.write('WAVE',8);b.write('fmt ',12);b.writeUInt32LE(16,16);b.writeUInt16LE(1,20);b.writeUInt16LE(1,22);b.writeUInt32LE(16000,24);b.writeUInt32LE(32000,28);b.writeUInt16LE(2,32);b.writeUInt16LE(16,34);b.write('data',36);b.writeUInt32LE(ds,40);for(let i=0;i<n;i++)b.writeInt16LE(Math.round(Math.sin(i/5)*9000),44+i*2);fs.mkdirSync(path.dirname(out),{recursive:true});fs.writeFileSync(out,b);}
globalThis.__probeDeps = (counter) => ({
  which: (b) => '/fake/bin/' + b, encoders: () => ' V..... libx264\\n A..... aac\\n', filters: () => ' subtitles \\n',
  synthesizeSpeech: ({ outWavPath }) => { fs.appendFileSync(counter, 'v'); if (process.env.KILL_AT === 'voice') process.kill(process.pid, 'SIGKILL'); wav(outWavPath); },
  runCommand: (cmd, args) => {
    if (cmd.endsWith('ffprobe')) return { status: 0, stdout: JSON.stringify({ format: { duration: '3.0', size: '4096' }, streams: [{ codec_type: 'video', codec_name: 'h264', width: 1280, height: 720 }, { codec_type: 'audio', codec_name: 'aac' }] }), stderr: '' };
    const out = args[args.length - 1];
    if (out && out.endsWith('final.mp4') && process.env.KILL_AT !== 'voice') process.kill(process.pid, 'SIGKILL');
    if (out && !out.startsWith('-')) { fs.mkdirSync(path.dirname(out), { recursive: true }); fs.writeFileSync(out, 'fake'); }
    return { status: 0, stdout: '', stderr: '' };
  },
});`);
    const counter = path.join(t, 'calls');
    const r = spawnSync(process.execPath, ['--import', pre, worker, homeDir, repoDir, counter], { encoding: 'utf8', timeout: 60000, env: { ...process.env, KILL_AT: killAt } });
    const oldDigest = fs.readFileSync(counter + '.digest', 'utf8');
    const killedCalls = fs.existsSync(counter) ? fs.readFileSync(counter, 'utf8').length : 0;
    const e2 = createEngine({ homeDir, repoDir, costAdapter: voiceAdapter(1) });
    const s1 = e2.getProjectCosts('p').totalsByCurrency.CNY;
    let calls = 0; let err: unknown;
    try { await e2.executeIncremental('p', {}, oldDigest as any, { deps: deps({ onVoice: () => { calls++; } }) }); } catch (e) { err = e; }
    const s2 = e2.getProjectCosts('p').totalsByCurrency.CNY;
    assert.equal(r.signal, 'SIGKILL');
    assert.equal(calls, 0);
    if (killAt === 'compose') {
      assert.equal(killedCalls, 3);
      assert.equal(s1?.spent, 3 * M);
      assert.equal(s1?.reserved, 0);
      assert.equal((err as any)?.code, 'STALE_PLAN');
      assert.equal(s2?.spent, 3 * M);
    } else {
      assert.equal(killedCalls, 1);
      assert.equal(s1?.spent, 0);
      assert.equal(s1?.reserved, 3 * M);
      assert.equal((err as any)?.code, 'RECONCILIATION_REQUIRED');
      assert.equal(s2?.spent, 0);
      assert.equal(s2?.reserved, 1 * M);
    }
  });

  it('D: legacy checkout full rebuild (incl. voices) is budget-checked, zero calls', async () => {
    const { engine, dir } = await setup('vfd-', voiceAdapter(1));
    const snap = await createSnapshot(dir, engine.cas, 'manual:v0.2');
    writeProjectMetadata(dir, { ...loadProjectMetadata(dir), headSnapshotId: snap.id });
    // first build to create trusted index
    const pv0 = await engine.previewIncremental('p', {});
    await engine.executeIncremental('p', {}, pv0.digest, { deps: deps() });
    const trusted = await engine.previewIncremental('p', {});
    await engine.applyCheckout('p', snap.id, {}, { force: true });
    engine.setBudgetPolicy('p', { limit: 10 * M, currency: 'CNY' });
    spend(dir, 'p', 8 - (sum(engine)?.spent ?? 0) / M);
    const pv = await engine.previewIncremental('p', {});
    let calls = 0; let err: unknown;
    try { await engine.executeIncremental('p', {}, pv.digest, { deps: deps({ onVoice: () => { calls++; } }) }); } catch (e) { err = e; }
    assert.equal(trusted.budget.estimate, 0);
    assert.equal(pv.indexStatus, 'untrusted');
    assert.equal(pv.steps.filter((s) => s.action !== 'reuse').length, 12);
    assert.equal(pv.budget.estimate, 3 * M);
    assert.equal(pv.budget.allowed, false);
    assert.equal(pv.budget.code, 'BUDGET_EXCEEDED');
    assert.equal((err as any)?.code, 'BUDGET_EXCEEDED');
    assert.equal(calls, 0);
  });

  for (const spent of [6, 7]) {
    it(`E: runLocalWorkflow dedup transient retry reuses hold without phantom reserve (spent=${spent})`, async () => {
      const adapter: CostProviderAdapter = { quote(i) { return i.operation === 'stage:script' ? { provider: 'mock-llm', model: 'm', currency: 'CNY', usage: null, unitRate: 2 * M, estimate: 2 * M, deduplicatable: true } : { provider: 'local-builtin', model: i.operation, currency: 'CNY', usage: null, unitRate: 0, estimate: 0 }; } };
      const { engine, dir } = await setup('vfe-', adapter);
      engine.setBudgetPolicy('p', { limit: 10 * M, currency: 'CNY' });
      spend(dir, 'p', spent);
      let n = 0;
      const ex = { runStage: async (id: string, d: string) => { n++; if (id === 'script' && n === 1) throw Object.assign(new Error('rate limited'), { code: 'EAGAIN' }); const o = id === 'script' ? 'metadata/script.json' : 'renders/final.mp4'; fs.mkdirSync(path.dirname(path.join(d, o)), { recursive: true }); fs.writeFileSync(path.join(d, o), `${id}-${n}`); } };
      await engine.runLocalWorkflow('p', ex);
      const l = loadCostLedger(dir).attempts.filter((a) => a.operation === 'stage:script').map((a) => a.status);
      const s = sum(engine);
      const rec = await recoverLedgerAttempts(dir, adapter);
      const blocked = evaluateBudgetSummary({ policy: engine.getBudgetPolicy('p'), ledger: loadCostLedger(dir), items: [] });
      assert.deepEqual(l, ['settled']);
      assert.equal(s?.spent, (spent + 2) * M);
      assert.equal(s?.reserved, 0);
      assert.equal(rec.reconciliationRequiredIds.length, 0);
      assert.equal(blocked.allowed, true);
      assert.equal(blocked.code, null);
    });
  }

  it('F: agent runStage under cap blocks before spawn; uncapped records unknown', async () => {
    const { engine, homeDir, t } = await setup('vff-');
    const counter = path.join(t, 'agent-calls');
    const agentJs = path.join(t, 'agent.cjs');
    fs.writeFileSync(agentJs, `require('fs').appendFileSync(${JSON.stringify(counter)}, 'a');`);
    fs.writeFileSync(path.join(homeDir, 'config.json'), JSON.stringify({ defaultAgent: 'mock', agents: { mock: { cmd: process.execPath, args: [agentJs] } } }));
    engine.setBudgetPolicy('p', { limit: 10 * M, currency: 'CNY' });
    let err: unknown; try { await engine.runStage('p', 'go'); } catch (e) { err = e; }
    const n1 = fs.existsSync(counter) ? fs.readFileSync(counter, 'utf8').length : 0;
    engine.setBudgetPolicy('p', { limit: null });
    await engine.runStage('p', 'go');
    const n2 = fs.existsSync(counter) ? fs.readFileSync(counter, 'utf8').length : 0;
    const s = sum(engine);
    assert.equal((err as any)?.code, 'PRICE_UNKNOWN');
    assert.equal(n1, 0);
    assert.equal(n2, 1);
    assert.equal(s?.unknownCount, 1);
    assert.equal(s?.spent, 0);
  });

  it('G: post-settlement exception does not turn a settled charge back into a hold', async () => {
    const adapter: CostProviderAdapter = {
      quote(i) {
        return i.operation === 'stage:script'
          ? { provider: 'mock-llm', model: 'm', currency: 'CNY', usage: { unit: 'call', quantity: 1 }, unitRate: 2 * M, estimate: 2 * M, deduplicatable: false }
          : { provider: 'local-builtin', model: i.operation, currency: 'CNY', usage: null, unitRate: 0, estimate: 0 };
      },
    };
    const { engine, dir } = await setup('vfg-', adapter);
    engine.setBudgetPolicy('p', { limit: 10 * M, currency: 'CNY' });
    fs.rmSync(path.join(dir, 'metadata/script.json'), { force: true });
    // Stage succeeds (so charge settles), then checkStageOutputs throws MissingOutputsError
    await assert.rejects(
      () => engine.runLocalWorkflow('p', { runStage: async () => { /* intentionally write no outputs */ } }),
      (err: any) => err?.code === 'MISSING_OUTPUTS',
    );
    const scriptAttempts = loadCostLedger(dir).attempts.filter((a) => a.operation === 'stage:script');
    assert.equal(scriptAttempts.length, 1);
    assert.equal(scriptAttempts[0]!.status, 'settled');
    const s = sum(engine);
    assert.equal(s?.spent, 2 * M);
    assert.equal(s?.reserved, 0);
    assert.equal(s?.reconciliationRequiredCount, 0);
  });
});
