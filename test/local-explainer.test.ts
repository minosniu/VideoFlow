import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { runCli } from '../src/cli.js';
import { LAST_FAILURE_REL } from '../src/diagnostics.js';
import { createEngine } from '../src/engine.js';
import {
  ASSET_MANIFEST_REL,
  createLocalExplainerExecutor,
  LocalExplainerFailure,
  SUBTITLES_SRT_REL,
  type LocalExplainerDeps,
} from '../src/local-explainer.js';
import {
  writeOllamaSeatbeltProfile,
  writeSeatbeltProfile,
  type IsolationEvidence,
} from '../src/local-isolation.js';
import { FINAL_MP4_REL, writeSilentWav } from '../src/local-media.js';
import { listWorkflows } from '../src/workflow.js';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeT8Repo(): string {
  const repoDir = makeTempDir('vf-repo-');
  const wfDir = path.join(repoDir, 'workflows');
  fs.mkdirSync(wfDir, { recursive: true });
  for (const name of ['animated-explainer.wf.md', 'animated-explainer-local.wf.md']) {
    fs.copyFileSync(path.resolve(process.cwd(), 'workflows', name), path.join(wfDir, name));
  }
  execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir });
  execFileSync('git', ['add', '.'], { cwd: repoDir });
  execFileSync(
    'git',
    ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-m', 'init workflows'],
    { cwd: repoDir },
  );
  return repoDir;
}

function writeAudibleWav(filePath: string, durationMs = 600, sampleRate = 44_100): void {
  const frames = Math.max(1, Math.round((sampleRate * durationMs) / 1000));
  const dataSize = frames * 2;
  const buffer = Buffer.alloc(44 + dataSize);
  buffer.write('RIFF', 0);
  buffer.writeUInt32LE(36 + dataSize, 4);
  buffer.write('WAVE', 8);
  buffer.write('fmt ', 12);
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20);
  buffer.writeUInt16LE(1, 22);
  buffer.writeUInt32LE(sampleRate, 24);
  buffer.writeUInt32LE(sampleRate * 2, 28);
  buffer.writeUInt16LE(2, 32);
  buffer.writeUInt16LE(16, 34);
  buffer.write('data', 36);
  buffer.writeUInt32LE(dataSize, 40);
  for (let i = 0; i < frames; i += 1) {
    const sample = Math.round(Math.sin((2 * Math.PI * 440 * i) / sampleRate) * 12000);
    buffer.writeInt16LE(sample, 44 + i * 2);
  }
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, buffer);
}

function passingIsolation(): IsolationEvidence {
  return {
    networkIsolation: { confirmed: true, detail: 'seatbelt loopback-only' },
    listenerOwnership: {
      confirmed: true,
      pid: 4242,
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

const VALID_3_SHOT_JSON = JSON.stringify({
  topic: '为什么天空是蓝色的',
  scenes: [
    {
      id: 'scene_01',
      narration: '白天抬头看天空，我们看到一片蔚蓝。',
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



describe('T8 animated-explainer-local workflow and vf create', () => {
  it('commits animated-explainer-local with 4 auto gates while preserving animated-explainer human gates', () => {
    const repoDir = path.resolve(process.cwd());
    const workflows = listWorkflows(repoDir);
    const localWf = workflows.find((w) => w.id === 'animated-explainer-local');
    const origWf = workflows.find((w) => w.id === 'animated-explainer');
    assert.ok(localWf, 'animated-explainer-local should exist');
    assert.ok(origWf, 'animated-explainer should exist');
    assert.deepEqual(
      localWf.stages.map((s) => s.contract.gate),
      ['auto', 'auto', 'auto', 'auto'],
    );
    assert.deepEqual(
      origWf.stages.map((s) => s.contract.gate),
      ['auto', 'human', 'human', 'human'],
    );
  });

  it('rejects blank topic or wrong workflow in vf create', async () => {
    const homeDir = makeTempDir('vf-home-');
    const repoDir = makeT8Repo();

    const blank = await runCli(['create', '   ', '--workflow', 'animated-explainer'], {
      homeDir,
      repoDir,
    });
    assert.equal(blank.exitCode, 4);

    const wrongWf = await runCli(['create', '为什么天空是蓝色的', '--workflow', 'other'], {
      homeDir,
      repoDir,
    });
    assert.equal(wrongWf.exitCode, 4);
  });

  it('rejects occupied project directories and symlinks without overwriting', async () => {
    const homeDir = makeTempDir('vf-home-');
    const repoDir = makeT8Repo();
    const engine = createEngine({ homeDir, repoDir });

    const occupiedDir = path.join(homeDir, 'projects', 'occupied-proj');
    fs.mkdirSync(occupiedDir, { recursive: true });
    fs.writeFileSync(path.join(occupiedDir, 'keep.txt'), 'do-not-touch');

    await assert.rejects(
      () => engine.initProject('occupied-proj', 'animated-explainer'),
      /already exists/i,
    );
    assert.equal(fs.readFileSync(path.join(occupiedDir, 'keep.txt'), 'utf8'), 'do-not-touch');

    const targetDir = makeTempDir('vf-sym-target-');
    fs.symlinkSync(targetDir, path.join(homeDir, 'projects', 'sym-proj'));
    await assert.rejects(
      () => engine.initProject('sym-proj', 'animated-explainer'),
      /already exists/i,
    );
  });

  it('runs vf create end-to-end offline with 3 shots, audible audio, subtitles, and final MP4', async () => {
    const homeDir = makeTempDir('vf-home-');
    const repoDir = makeT8Repo();

    const res = await runCli(
      ['create', '为什么天空是蓝色的', '--workflow', 'animated-explainer', '--project', 'sky-test'],
      {
        homeDir,
        repoDir,
        explainerDeps: makeMockDeps(),
      },
    );
    assert.equal(res.exitCode, 0, res.stderr);
    assert.match(res.stdout, /Project: sky-test/);
    assert.match(res.stdout, /workflow: animated-explainer-local/);
    assert.match(res.stdout, /final: renders\/final\.mp4/);
    assert.match(res.stdout, /decode_exit=0/);

    const projectDir = path.join(homeDir, 'projects', 'sky-test');
    assert.equal(fs.readFileSync(path.join(projectDir, 'brief.txt'), 'utf8').trim(), '为什么天空是蓝色的');
    assert.ok(fs.existsSync(path.join(projectDir, 'metadata/research.json')));
    assert.ok(fs.existsSync(path.join(projectDir, 'metadata/proposal.json')));
    assert.ok(fs.existsSync(path.join(projectDir, 'metadata/script.json')));
    assert.ok(fs.existsSync(path.join(projectDir, 'metadata/scene_plan.json')));
    assert.ok(fs.existsSync(path.join(projectDir, ASSET_MANIFEST_REL)));
    assert.ok(fs.existsSync(path.join(projectDir, SUBTITLES_SRT_REL)));
    assert.ok(fs.existsSync(path.join(projectDir, FINAL_MP4_REL)));
  });

  it('stops at human gate when runLocalWorkflow runs on animated-explainer', async () => {
    const homeDir = makeTempDir('vf-home-');
    const repoDir = makeT8Repo();
    const engine = createEngine({ homeDir, repoDir });
    await engine.initProject('human-gate-proj', 'animated-explainer', {
      brief: '为什么天空是蓝色的\n',
    });

    const result = await engine.runLocalWorkflow(
      'human-gate-proj',
      createLocalExplainerExecutor({
        pathEnv: process.env.PATH ?? '',
        deps: makeMockDeps(),
      }),
    );
    assert.equal(result.stoppedAtHumanGate, true);
    assert.equal(result.currentStage, 'script');
    assert.equal(result.completed, false);
  });

  it('fails with exit 22 on malformed JSON, makes only 1 agent call, and redacts sensitive details', async () => {
    const homeDir = makeTempDir('vf-home-');
    const repoDir = makeT8Repo();
    let calls = 0;
    const sentinel = 'SECRET_MODEL_SENTINEL_XYZ';

    const res = await runCli(
      ['create', '为什么天空是蓝色的', '--workflow', 'animated-explainer', '--project', 'bad-json'],
      {
        homeDir,
        repoDir,
        explainerDeps: makeMockDeps({
          runAgent: async ({ profile }) => {
            calls += 1;
            const outIdx = profile.args.indexOf('-o');
            const outFile = outIdx >= 0 ? profile.args[outIdx + 1] : undefined;
            if (outFile) {
              fs.writeFileSync(outFile, `{"broken": ${sentinel}`, 'utf8');
            }
            return { exitCode: 0, aborted: false, durationMs: 5, stdout: '', stderr: '' };
          },
        }),
      },
    );

    assert.equal(res.exitCode, 22);
    assert.equal(calls, 1, 'T8 must make only one attempt');
    assert.ok(!res.stderr.includes(sentinel), 'stderr must not leak model output');
    assert.ok(!res.stderr.includes(homeDir), 'stderr must not leak absolute paths');
    assert.match(res.stderr, /stage=script/);
    assert.match(res.stderr, /category=invalid_model_output/);

    const diagPath = path.join(homeDir, 'projects', 'bad-json', LAST_FAILURE_REL);
    const diag = JSON.parse(fs.readFileSync(diagPath, 'utf8')) as Record<string, unknown>;
    assert.equal(diag.stage, 'script');
    assert.equal(diag.reasonCategory, 'invalid_model_output');
    assert.ok(!JSON.stringify(diag).includes(sentinel));
  });

  it('fails with isolation category when isolation evidence is not confirmed', async () => {
    const homeDir = makeTempDir('vf-home-');
    const repoDir = makeT8Repo();
    const badIso = passingIsolation();
    badIso.cloudDisabled = { confirmed: false, detail: 'cloud enabled' };

    const res = await runCli(
      ['create', '为什么天空是蓝色的', '--workflow', 'animated-explainer', '--project', 'bad-iso'],
      {
        homeDir,
        repoDir,
        explainerDeps: makeMockDeps({
          proveIsolation: () => badIso,
        }),
      },
    );
    assert.equal(res.exitCode, 20);
    assert.match(res.stderr, /category=isolation/);
  });

  it('rejects silent speech in assets stage and does not mark completed', async () => {
    const homeDir = makeTempDir('vf-home-');
    const repoDir = makeT8Repo();

    const res = await runCli(
      ['create', '为什么天空是蓝色的', '--workflow', 'animated-explainer', '--project', 'silent-tts'],
      {
        homeDir,
        repoDir,
        explainerDeps: makeMockDeps({
          synthesizeSpeech: ({ outWavPath }) => {
            writeSilentWav(outWavPath, 500);
          },
        }),
      },
    );
    assert.equal(res.exitCode, 23);
    assert.match(res.stderr, /stage=assets/);
    assert.match(res.stderr, /assets\/audio\/scene_01\.wav/);
  });

  it('reports missing asset stage and path even when other files match globs', async () => {
    const homeDir = makeTempDir('vf-home-');
    const repoDir = makeT8Repo();
    const engine = createEngine({ homeDir, repoDir });
    await engine.initProject('missing-asset', 'animated-explainer-local', {
      brief: '为什么天空是蓝色的\n',
    });

    const base = createLocalExplainerExecutor({
      pathEnv: process.env.PATH ?? '',
      deps: makeMockDeps(),
    });
    const projectDir = path.join(homeDir, 'projects', 'missing-asset');
    await base.runStage('research', projectDir);
    await base.runStage('script', projectDir);
    await base.runStage('assets', projectDir);

    // Delete scene_02 image while scene_01 and scene_03 still satisfy assets/generated/*
    fs.rmSync(path.join(projectDir, 'assets/generated/scene_02_still_sun.ppm'));

    await assert.rejects(
      () => base.runStage('render', projectDir),
      (err: unknown) => {
        assert.ok(err instanceof LocalExplainerFailure);
        assert.equal(err.diagnostic.stage, 'render');
        assert.equal(err.diagnostic.reasonCategory, 'missing_asset');
        assert.equal(err.diagnostic.path, 'assets/generated/scene_02_still_sun.ppm');
        return true;
      },
    );
    assert.ok(!fs.existsSync(path.join(projectDir, FINAL_MP4_REL)));
  });

  it('adds iokit-open and iokit-get-properties only to the Ollama seatbelt profile', () => {
    const dir = makeTempDir('vf-sb-');
    const ollamaSb = path.join(dir, 'seatbelt-ollama.sb');
    const codexSb = path.join(dir, 'seatbelt-codex.sb');

    writeOllamaSeatbeltProfile(ollamaSb, [11434]);
    writeSeatbeltProfile(codexSb, 11435);

    const ollamaText = fs.readFileSync(ollamaSb, 'utf8');
    const codexText = fs.readFileSync(codexSb, 'utf8');

    assert.match(ollamaText, /^\(allow iokit-open\)$/m);
    assert.match(ollamaText, /^\(allow iokit-get-properties\)$/m);
    assert.match(ollamaText, /\(deny network\*\)/);

    assert.doesNotMatch(codexText, /iokit-open/);
    assert.doesNotMatch(codexText, /iokit-get-properties/);
    assert.match(codexText, /\(deny network\*\)/);
  });

  it('rejects failed decode and leaves renders/final.mp4 absent', async () => {
    const homeDir = makeTempDir('vf-home-');
    const repoDir = makeT8Repo();

    const res = await runCli(
      ['create', '为什么天空是蓝色的', '--workflow', 'animated-explainer', '--project', 'bad-decode'],
      {
        homeDir,
        repoDir,
        explainerDeps: makeMockDeps({
          runCommand: (bin, args) => {
            if (args.includes('-xerror')) {
              return { status: 1, stdout: '', stderr: 'decode error' };
            }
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
        }),
      },
    );

    assert.equal(res.exitCode, 23);
    assert.match(res.stderr, /stage=render/);
    assert.ok(!fs.existsSync(path.join(homeDir, 'projects', 'bad-decode', FINAL_MP4_REL)));
  });
});
