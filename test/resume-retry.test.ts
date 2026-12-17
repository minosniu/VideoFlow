import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { hashFile } from '../src/cas.js';
import { runCli } from '../src/cli.js';
import { createEngine, isTransientStageError, pidAlive } from '../src/engine.js';
import {
  SmokeMediaError,
  SmokePreflightError,
  SmokeScriptError,
} from '../src/errors.js';
import {
  ASSET_MANIFEST_REL,
  createLocalExplainerExecutor,
  PROPOSAL_JSON_REL,
  RESEARCH_JSON_REL,
  SUBTITLES_SRT_REL,
  type LocalExplainerDeps,
} from '../src/local-explainer.js';
import { FINAL_MP4_REL } from '../src/local-media.js';
import { SCENE_PLAN_JSON_REL, SCRIPT_JSON_REL } from '../src/local-script.js';
import { loadProjectMetadata } from '../src/snapshot.js';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeAudibleWav(filePath: string, durationMs = 600, freq = 440, sampleRate = 44_100): void {
  const frames = Math.max(1, Math.round((sampleRate * durationMs) / 1000));
  const dataSize = frames * 2;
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
  for (let i = 0; i < frames; i += 1) {
    const sample = Math.round(Math.sin((2 * Math.PI * freq * i) / sampleRate) * 12_000);
    buf.writeInt16LE(sample, 44 + i * 2);
  }
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, buf);
}

const VALID_3_SHOT_JSON = JSON.stringify({
  topic: '为什么天空是蓝色的',
  scenes: [
    {
      id: 'scene_01',
      narration: '晴天抬头看，天空总是呈现清澈的蓝色。',
      visual: '蓝天与白云的广角画面',
      duration_ms: 1000,
      asset_id: 'still_sky',
    },
    {
      id: 'scene_02',
      narration: '太阳光其实由多种颜色的光混合而成。',
      visual: '阳光穿过大气层的示意图',
      duration_ms: 1000,
      asset_id: 'still_sun',
    },
    {
      id: 'scene_03',
      narration: '蓝光波长更短，更容易被大气分子散射。',
      visual: '地球大气层散射蓝光示意图',
      duration_ms: 1000,
      asset_id: 'still_earth',
    },
  ],
});

function passingIsolation() {
  return {
    networkIsolation: { confirmed: true, detail: 'seatbelt loopback-only' },
    listenerOwnership: {
      confirmed: true,
      pid: process.pid,
      address: '127.0.0.1:11435',
      detail: 'owned by dedicated ollama',
    },
    localWeights: {
      confirmed: true,
      model: 'gpt-oss:20b',
      digest: 'sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
      detail: 'verified local digest',
    },
    cloudDisabled: { confirmed: true, detail: 'no cloud fallback' },
  };
}

function makeMockDeps(overrides: Partial<LocalExplainerDeps> = {}): LocalExplainerDeps {
  return {
    which: (bin) => `/usr/local/bin/${bin}`,
    encoders: () => ' V..... libx264\n A..... aac\n',
    filters: () => ' TSC subtitles V->V Render text subtitles\n',
    proveIsolation: () => passingIsolation(),
    runAgent: async ({ profile }) => {
      const outIdx = profile.args.indexOf('-o');
      const outFile = outIdx >= 0 ? profile.args[outIdx + 1] : undefined;
      if (outFile) {
        fs.writeFileSync(outFile, VALID_3_SHOT_JSON, 'utf8');
      }
      return { exitCode: 0, aborted: false, durationMs: 5, stdout: '', stderr: '' };
    },
    synthesizeSpeech: ({ outWavPath }) => {
      writeAudibleWav(outWavPath, 600);
    },
    runCommand: (bin, args) => {
      if (bin.endsWith('ffprobe')) {
        return {
          status: 0,
          stdout: JSON.stringify({
            streams: [
              { codec_type: 'video', codec_name: 'h264' },
              { codec_type: 'audio', codec_name: 'aac' },
            ],
            format: { duration: '3.900' },
          }),
          stderr: '',
        };
      }
      const outArg = args[args.length - 1];
      if (outArg && outArg !== '-' && outArg.endsWith('.mp4')) {
        fs.mkdirSync(path.dirname(outArg), { recursive: true });
        fs.writeFileSync(outArg, Buffer.from('mock-mp4-bytes'));
      }
      return { status: 0, stdout: '', stderr: '' };
    },
    ...overrides,
  };
}

async function waitForFile(filePath: string, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fs.existsSync(filePath)) {
      return;
    }
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`Timed out waiting for ${filePath}`);
}

function spawnChildRunner(envOverrides: Record<string, string>) {
  const scriptPath = path.resolve(process.cwd(), 'test/fixtures/t9-child-runner.mjs');
  const child = spawn(process.execPath, [scriptPath], {
    cwd: process.cwd(),
    env: { ...process.env, ...envOverrides },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => {
    stdout += String(chunk);
  });
  child.stderr.on('data', (chunk) => {
    stderr += String(chunk);
  });
  const done = new Promise<{ exitCode: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string }>(
    (resolve) => {
      child.on('exit', (exitCode, signal) => resolve({ exitCode, signal, stdout, stderr }));
    },
  );
  return { child, done };
}

function readEvents(logFile: string): Array<{ pid: number; mode: string; event: string }> {
  if (!fs.existsSync(logFile)) {
    return [];
  }
  return fs
    .readFileSync(logFile, 'utf8')
    .split('\n')
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as { pid: number; mode: string; event: string });
}

describe('T9 multi-process crash recovery, live lock rejection, and racing resumes', () => {
  it('rejects live contender with exit 16, recovers after SIGKILL with racing resumes, and reuses completed project with zero calls', async () => {
    const repoDir = path.resolve(process.cwd());
    const homeDir = makeTempDir('vf-t9-mp-home-');
    const tmpDir = makeTempDir('vf-t9-mp-sync-');
    const projectId = 't9-crash-recover';
    const logFile = path.join(tmpDir, 'events.jsonl');
    const readyA = path.join(tmpDir, 'ready-a');
    const readyWinner = path.join(tmpDir, 'ready-winner');
    const holdWinner = path.join(tmpDir, 'hold-winner');

    try {
      // 1. Start Child A (create), pausing after writing partial concat temp
      const childA = spawnChildRunner({
        T9_MODE: 'create',
        VIDEOFLOW_HOME: homeDir,
        T9_REPO_DIR: repoDir,
        T9_PROJECT_ID: projectId,
        T9_LOG_FILE: logFile,
        T9_READY_FILE: readyA,
        T9_PAUSE_ON_CONCAT: '1',
      });

      await waitForFile(readyA);
      const pidA = childA.child.pid!;
      assert.equal(pidAlive(pidA), true, 'Child A should be alive');

      const projectDir = path.join(homeDir, 'projects', projectId);
      const lockPath = path.join(projectDir, '.vf', 'run.lock');
      const lockBeforeB = fs.readFileSync(lockPath, 'utf8');
      const metaBeforeB = fs.readFileSync(path.join(projectDir, '.vf', 'project.json'), 'utf8');
      const snapsBeforeB = fs.readdirSync(path.join(projectDir, '.vf', 'snapshots')).sort();
      const eventsBeforeB = readEvents(logFile).length;

      // 2. While A is alive, Child B runs vf resume -> must exit 16 with zero calls and unchanged lock/state/snapshots
      const childB = spawnChildRunner({
        T9_MODE: 'resume',
        VIDEOFLOW_HOME: homeDir,
        T9_REPO_DIR: repoDir,
        T9_PROJECT_ID: projectId,
        T9_LOG_FILE: logFile,
      });
      const resB = await childB.done;
      assert.equal(resB.exitCode, 16, `Live contender B must exit 16, got ${resB.exitCode}: ${resB.stderr}`);
      assert.equal(readEvents(logFile).length, eventsBeforeB, 'Contender B must make zero calls');
      assert.equal(fs.readFileSync(lockPath, 'utf8'), lockBeforeB, 'Lock identity must remain unchanged');
      assert.equal(fs.readFileSync(path.join(projectDir, '.vf', 'project.json'), 'utf8'), metaBeforeB);
      assert.deepEqual(fs.readdirSync(path.join(projectDir, '.vf', 'snapshots')).sort(), snapsBeforeB);

      // 3. Send SIGKILL to A, await exit, assert dead PID, untouched lock, active render, no published final
      childA.child.kill('SIGKILL');
      const resA = await childA.done;
      assert.equal(resA.signal, 'SIGKILL');
      assert.equal(pidAlive(pidA), false, 'Child A must be dead after SIGKILL');
      assert.equal(fs.readFileSync(lockPath, 'utf8'), lockBeforeB, 'Lock must remain untouched after SIGKILL');
      const metaAfterKill = loadProjectMetadata(projectDir);
      assert.equal(metaAfterKill.status, 'active');
      assert.equal(metaAfterKill.currentStage, 'render');
      assert.equal(metaAfterKill.stageRecords?.render?.status, 'running');
      assert.equal(fs.existsSync(path.join(projectDir, FINAL_MP4_REL)), false, 'No final.mp4 should be published');

      // Record upstream hashes before resume
      const upstreamPaths = [
        RESEARCH_JSON_REL,
        PROPOSAL_JSON_REL,
        SCRIPT_JSON_REL,
        SCENE_PLAN_JSON_REL,
        ASSET_MANIFEST_REL,
        SUBTITLES_SRT_REL,
      ];
      const upstreamBefore = new Map<string, string>();
      for (const rel of upstreamPaths) {
        upstreamBefore.set(rel, await hashFile(path.join(projectDir, rel)));
      }

      // 4. Race two resumes (C1 & C2), holding the winner until loser exits 16
      fs.writeFileSync(holdWinner, 'hold\n', 'utf8');
      const eventsBeforeRace = readEvents(logFile);
      const c1 = spawnChildRunner({
        T9_MODE: 'resume',
        VIDEOFLOW_HOME: homeDir,
        T9_REPO_DIR: repoDir,
        T9_PROJECT_ID: projectId,
        T9_LOG_FILE: logFile,
        T9_READY_FILE: readyWinner,
        T9_HOLD_FILE: holdWinner,
        T9_HOLD_ON_CONCAT: '1',
      });
      const c2 = spawnChildRunner({
        T9_MODE: 'resume',
        VIDEOFLOW_HOME: homeDir,
        T9_REPO_DIR: repoDir,
        T9_PROJECT_ID: projectId,
        T9_LOG_FILE: logFile,
        T9_READY_FILE: readyWinner,
        T9_HOLD_FILE: holdWinner,
        T9_HOLD_ON_CONCAT: '1',
      });

      // Wait for winner to hold, and wait for loser to exit 16
      const firstDone = await Promise.race([
        c1.done.then((r) => ({ who: 'c1', r })),
        c2.done.then((r) => ({ who: 'c2', r })),
      ]);
      assert.equal(firstDone.r.exitCode, 16, `Loser must exit 16, got ${firstDone.r.exitCode}`);
      fs.rmSync(holdWinner, { force: true });

      const winnerRes = firstDone.who === 'c1' ? await c2.done : await c1.done;
      assert.equal(winnerRes.exitCode, 0, `Winner must exit 0, got ${winnerRes.exitCode}: ${winnerRes.stderr}`);

      // Verify delta: zero agent/speech calls, exactly 1 concat call
      const raceEvents = readEvents(logFile).slice(eventsBeforeRace.length);
      assert.equal(raceEvents.filter((e) => e.event === 'agent').length, 0);
      assert.equal(raceEvents.filter((e) => e.event === 'speech').length, 0);
      assert.equal(raceEvents.filter((e) => e.event === 'concat').length, 1);

      // Verify upstream hashes unchanged, lock & reclaim guard cleaned up
      for (const rel of upstreamPaths) {
        assert.equal(await hashFile(path.join(projectDir, rel)), upstreamBefore.get(rel));
      }
      assert.equal(fs.existsSync(lockPath), false, 'Lock must be cleaned up');
      assert.equal(fs.existsSync(`${lockPath}.reclaim`), false, 'Reclaim guard must be cleaned up');
      const metaAfterResume = loadProjectMetadata(projectDir);
      assert.equal(metaAfterResume.status, 'completed');
      const headAfterResume = metaAfterResume.headSnapshotId;
      const mp4HashAfterResume = await hashFile(path.join(projectDir, FINAL_MP4_REL));

      // 5. Repeat resume on completed project: zero generation calls, unchanged HEAD and MP4
      const eventsBeforeRepeat = readEvents(logFile).length;
      const repeat = spawnChildRunner({
        T9_MODE: 'resume',
        VIDEOFLOW_HOME: homeDir,
        T9_REPO_DIR: repoDir,
        T9_PROJECT_ID: projectId,
        T9_LOG_FILE: logFile,
      });
      const resRepeat = await repeat.done;
      assert.equal(resRepeat.exitCode, 0, `Repeat resume must exit 0: ${resRepeat.stderr}`);
      const repeatEvents = readEvents(logFile).slice(eventsBeforeRepeat);
      assert.equal(repeatEvents.filter((e) => e.event === 'agent').length, 0);
      assert.equal(repeatEvents.filter((e) => e.event === 'speech').length, 0);
      assert.equal(repeatEvents.filter((e) => e.event === 'concat').length, 0);
      assert.equal(loadProjectMetadata(projectDir).headSnapshotId, headAfterResume);
      assert.equal(await hashFile(path.join(projectDir, FINAL_MP4_REL)), mp4HashAfterResume);
    } finally {
      fs.rmSync(homeDir, { recursive: true, force: true });
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('T9 artifact repair, changed brief, metadata interruption, human gates, and bounded retries', () => {
  it('repairs deleted image ([0,0,1,0]), changed WAV ([0,0,1,1]), damaged MP4 ([0,0,0,1]), and changed brief ([1,1,1,1])', async () => {
    const repoDir = path.resolve(process.cwd());
    const homeDir = makeTempDir('vf-t9-repair-');
    const engine = createEngine({ homeDir, repoDir });
    const projectId = 'repair-demo';

    try {
      await engine.initProject(projectId, 'animated-explainer-local', {
        brief: '为什么天空是蓝色的\n',
      });
      const projectDir = engine.projectDir(projectId);

      let wavFreq = 440;
      const counts = { research: 0, script: 0, assets: 0, render: 0 };
      const makeCountedExecutor = () => {
        const base = createLocalExplainerExecutor({
          pathEnv: process.env.PATH ?? '',
          deps: makeMockDeps({
            runAgent: async ({ profile, prompt }) => {
              const outIdx = profile.args.indexOf('-o');
              const outFile = outIdx >= 0 ? profile.args[outIdx + 1] : undefined;
              if (outFile) {
                const json = prompt.includes('彩虹')
                  ? VALID_3_SHOT_JSON.replaceAll('为什么天空是蓝色的', '为什么彩虹有七种颜色').replace('晴天抬头看', '雨后抬头看')
                  : VALID_3_SHOT_JSON;
                fs.writeFileSync(outFile, json, 'utf8');
              }
              return { exitCode: 0, aborted: false, durationMs: 5, stdout: '', stderr: '' };
            },
            synthesizeSpeech: ({ outWavPath }) => {
              writeAudibleWav(outWavPath, 600, wavFreq);
            },
          }),
        });
        return {
          ...base,
          async runStage(stageId: string, dir: string) {
            counts[stageId as keyof typeof counts] += 1;
            await base.runStage(stageId, dir);
          },
        };
      };

      const snapshotCounts = () => [counts.research, counts.script, counts.assets, counts.render];
      const delta = (before: number[]) => {
        const after = snapshotCounts();
        return after.map((v, idx) => v - before[idx]!);
      };

      // Initial run: [1, 1, 1, 1]
      const b0 = snapshotCounts();
      const r0 = await engine.runLocalWorkflow(projectId, makeCountedExecutor());
      assert.equal(r0.completed, true);
      assert.deepEqual(delta(b0), [1, 1, 1, 1]);

      // 1. Delete one image, byte-identical repair -> [0, 0, 1, 0]
      fs.unlinkSync(path.join(projectDir, 'assets/generated/scene_01_still_sky.ppm'));
      const b1 = snapshotCounts();
      const r1 = await engine.runLocalWorkflow(projectId, makeCountedExecutor());
      assert.equal(r1.completed, true);
      assert.deepEqual(delta(b1), [0, 0, 1, 0]);

      // 2. Corrupt WAV and change synthesized audio bytes -> [0, 0, 1, 1]
      fs.writeFileSync(path.join(projectDir, 'assets/audio/scene_02.wav'), Buffer.from('corrupt-wav'));
      wavFreq = 520;
      const b2 = snapshotCounts();
      const r2 = await engine.runLocalWorkflow(projectId, makeCountedExecutor());
      assert.equal(r2.completed, true);
      assert.deepEqual(delta(b2), [0, 0, 1, 1]);

      // 3. Damage only MP4 -> [0, 0, 0, 1]
      fs.writeFileSync(path.join(projectDir, FINAL_MP4_REL), Buffer.from('corrupt-mp4'));
      const b3 = snapshotCounts();
      const r3 = await engine.runLocalWorkflow(projectId, makeCountedExecutor());
      assert.equal(r3.completed, true);
      assert.deepEqual(delta(b3), [0, 0, 0, 1]);

      // 4. Repeat resume with nothing changed -> [0, 0, 0, 0]
      const b4 = snapshotCounts();
      const r4 = await engine.runLocalWorkflow(projectId, makeCountedExecutor());
      assert.equal(r4.completed, true);
      assert.deepEqual(delta(b4), [0, 0, 0, 0]);

      // 5. Change brief.txt -> [1, 1, 1, 1]
      fs.writeFileSync(path.join(projectDir, 'brief.txt'), '为什么彩虹有七种颜色\n', 'utf8');
      const b5 = snapshotCounts();
      const r5 = await engine.runLocalWorkflow(projectId, makeCountedExecutor());
      assert.equal(r5.completed, true);
      assert.deepEqual(delta(b5), [1, 1, 1, 1]);
    } finally {
      fs.rmSync(homeDir, { recursive: true, force: true });
    }
  });

  it('recovers cleanly from interruption at metadata publication', async () => {
    const repoDir = path.resolve(process.cwd());
    const homeDir = makeTempDir('vf-t9-metapub-');
    const engine = createEngine({ homeDir, repoDir });
    const projectId = 'meta-pub-interrupt';

    try {
      await engine.initProject(projectId, 'animated-explainer-local', {
        brief: '为什么天空是蓝色的\n',
      });
      const base = createLocalExplainerExecutor({
        pathEnv: process.env.PATH ?? '',
        deps: makeMockDeps(),
      });
      let failOnce = true;
      await assert.rejects(
        () =>
          engine.runLocalWorkflow(projectId, {
            ...base,
            onBeforePublishMetadata: (stageId) => {
              if (stageId === 'assets' && failOnce) {
                failOnce = false;
                throw new Error('simulated crash before metadata publish');
              }
            },
          }),
        /simulated crash before metadata publish/,
      );

      const metaAfterCrash = loadProjectMetadata(engine.projectDir(projectId));
      assert.equal(metaAfterCrash.status, 'active');
      assert.equal(metaAfterCrash.currentStage, 'assets');

      const executed: string[] = [];
      const res = await engine.runLocalWorkflow(projectId, {
        ...base,
        async runStage(stageId, dir) {
          executed.push(stageId);
          await base.runStage(stageId, dir);
        },
      });
      assert.equal(res.completed, true);
      assert.deepEqual(executed, ['assets', 'render']);
    } finally {
      fs.rmSync(homeDir, { recursive: true, force: true });
    }
  });

  it('preserves human gates across repeated runs with zero downstream calls and rejects vf resume on manual workflows', async () => {
    const repoDir = path.resolve(process.cwd());
    const homeDir = makeTempDir('vf-t9-gate-');
    const engine = createEngine({ homeDir, repoDir });
    const projectId = 'manual-gate-demo';

    try {
      await engine.initProject(projectId, 'animated-explainer', {
        brief: '为什么天空是蓝色的\n',
      });

      // vf resume via CLI must reject manual workflow without switching it to auto
      const cliRes = await runCli(['resume', projectId], {
        repoDir,
        homeDir,
        explainerDeps: makeMockDeps(),
      });
      assert.equal(cliRes.exitCode, 4);
      assert.match(cliRes.stderr, /manual workflow/i);

      // Direct engine runLocalWorkflow stops at human gate (script) and stays there on repeat
      const base = createLocalExplainerExecutor({
        pathEnv: process.env.PATH ?? '',
        deps: makeMockDeps(),
      });
      const executed: string[] = [];
      const executor = {
        ...base,
        async runStage(stageId: string, dir: string) {
          executed.push(stageId);
          await base.runStage(stageId, dir);
        },
      };

      const first = await engine.runLocalWorkflow(projectId, executor);
      assert.equal(first.stoppedAtHumanGate, true);
      assert.equal(first.currentStage, 'script');
      assert.deepEqual(executed, ['research', 'script']);

      // Repeat before vf next: zero calls, still stopped at script
      const second = await engine.runLocalWorkflow(projectId, executor);
      assert.equal(second.stoppedAtHumanGate, true);
      assert.equal(second.currentStage, 'script');
      assert.deepEqual(executed, ['research', 'script']);

      // Explicit vf next advances past script
      const adv = await engine.advanceStage(projectId);
      assert.equal(adv.previousStage, 'script');
      assert.equal(adv.currentStage, 'assets');
    } finally {
      fs.rmSync(homeDir, { recursive: true, force: true });
    }
  });

  it('retries explicit transient EAGAIN up to 2 extra times (succeeds on attempt 3, exhausts at 3) and never retries config/script/unknown errors', async () => {
    const repoDir = path.resolve(process.cwd());
    const homeDir = makeTempDir('vf-t9-retry-');
    const engine = createEngine({ homeDir, repoDir });

    try {
      // Unit checks for isTransientStageError
      const eagain = Object.assign(new Error('spawn EAGAIN'), { code: 'EAGAIN' });
      assert.equal(isTransientStageError(new SmokeMediaError('wrapped', { cause: eagain })), true);
      assert.equal(isTransientStageError(new SmokePreflightError('missing ffmpeg')), false);
      assert.equal(isTransientStageError(new SmokeScriptError('bad json')), false);
      assert.equal(isTransientStageError(new Error('unknown boom')), false);

      // 1. Transient EAGAIN succeeds on attempt 3
      const p1 = 'retry-succeed-3';
      await engine.initProject(p1, 'animated-explainer-local', { brief: '为什么天空是蓝色的\n' });
      let renderAttempts1 = 0;
      const base1 = createLocalExplainerExecutor({
        pathEnv: process.env.PATH ?? '',
        deps: makeMockDeps({
          runCommand: (bin, args) => {
            if (bin.endsWith('ffprobe')) {
              return {
                status: 0,
                stdout: JSON.stringify({
                  streams: [
                    { codec_type: 'video', codec_name: 'h264' },
                    { codec_type: 'audio', codec_name: 'aac' },
                  ],
                  format: { duration: '3.900' },
                }),
                stderr: '',
              };
            }
            if (args.includes('concat')) {
              renderAttempts1 += 1;
              if (renderAttempts1 < 3) {
                return { status: null, stdout: '', stderr: '', error: eagain };
              }
            }
            const outArg = args[args.length - 1];
            if (outArg && outArg !== '-' && outArg.endsWith('.mp4')) {
              fs.mkdirSync(path.dirname(outArg), { recursive: true });
              fs.writeFileSync(outArg, Buffer.from('mock-mp4-bytes'));
            }
            return { status: 0, stdout: '', stderr: '' };
          },
        }),
      });
      const res1 = await engine.runLocalWorkflow(p1, base1);
      assert.equal(res1.completed, true);
      assert.equal(renderAttempts1, 3);
      assert.equal(loadProjectMetadata(engine.projectDir(p1)).stageRecords?.render?.attempt, 3);

      // 2. Transient EAGAIN exhausts at attempt 3 (does not run attempt 4)
      const p2 = 'retry-exhaust-3';
      await engine.initProject(p2, 'animated-explainer-local', { brief: '为什么天空是蓝色的\n' });
      let renderAttempts2 = 0;
      const base2 = createLocalExplainerExecutor({
        pathEnv: process.env.PATH ?? '',
        deps: makeMockDeps({
          runCommand: (bin, args) => {
            if (args.includes('concat')) {
              renderAttempts2 += 1;
              return { status: null, stdout: '', stderr: '', error: eagain };
            }
            const outArg = args[args.length - 1];
            if (outArg && outArg !== '-' && outArg.endsWith('.mp4')) {
              fs.mkdirSync(path.dirname(outArg), { recursive: true });
              fs.writeFileSync(outArg, Buffer.from('mock-mp4-bytes'));
            }
            return { status: 0, stdout: '', stderr: '' };
          },
        }),
      });
      await assert.rejects(() => engine.runLocalWorkflow(p2, base2));
      assert.equal(renderAttempts2, 3);
      assert.equal(loadProjectMetadata(engine.projectDir(p2)).stageRecords?.render?.status, 'failed');
      assert.equal(loadProjectMetadata(engine.projectDir(p2)).stageRecords?.render?.attempt, 3);

      // 3. Configuration error (SmokePreflightError) stops immediately on attempt 1
      const p3 = 'no-retry-config';
      await engine.initProject(p3, 'animated-explainer-local', { brief: '为什么天空是蓝色的\n' });
      let scriptAttempts3 = 0;
      const base3 = createLocalExplainerExecutor({
        pathEnv: process.env.PATH ?? '',
        deps: makeMockDeps({
          which: () => undefined,
        }),
      });
      await assert.rejects(() =>
        engine.runLocalWorkflow(p3, {
          ...base3,
          async runStage(stageId, dir) {
            if (stageId === 'script') {
              scriptAttempts3 += 1;
            }
            await base3.runStage(stageId, dir);
          },
        }),
      );
      assert.equal(scriptAttempts3, 1);
      assert.equal(loadProjectMetadata(engine.projectDir(p3)).stageRecords?.script?.attempt, 1);
    } finally {
      fs.rmSync(homeDir, { recursive: true, force: true });
    }
  });
});
