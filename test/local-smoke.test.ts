import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { EXIT_CODE } from '../src/errors.js';
import {
  LOCAL_MODEL,
  assertIsolationReady,
  buildAllowlistedEnv,
  digestsMatch,
  hasCloudDisabledLog,
  isolationBlockedReasons,
  LOOPBACK_NO_PROXY,
  parseListenPort,
  parseSystemProxyPorts,
  realUserHome,
  sanitizeAgentDiagnostic,
  unconfirmedEvidence,
  wrapWithSeatbelt,
  writeOllamaSeatbeltProfile,
  writeSeatbeltProfile,
  type IsolationEvidence,
} from '../src/local-isolation.js';
import { parseProbeSummary } from '../src/local-media.js';
import {
  ALLOWED_ASSET_IDS,
  MAX_SCENE_COUNT,
  MAX_SCENE_DURATION_MS,
  MAX_TEXT_CHARS,
  MIN_SCENE_COUNT,
  MIN_SCENE_DURATION_MS,
  parseSmokeScript,
  writeScriptArtifacts,
  deriveScenePlan,
} from '../src/local-script.js';
import {
  LOCAL_CODEX_MODEL,
  buildLocalCodexProfile,
  buildSmokePrompt,
  PROMPT_TEXT_TARGET_CHARS,
  runLocalSmoke,
  type LocalSmokeDeps,
} from '../src/local-smoke.js';
import { runSmokeCli } from '../src/smoke-local.js';
import type { RunAgentCliOptions, RunAgentCliResult } from '../src/runner.js';
import type { RunCommand } from '../src/local-media.js';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function validScriptJson(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    topic: 'Why does ice float on water?',
    scenes: [
      {
        id: 'scene_01',
        narration: 'Ice is less dense than liquid water.',
        visual: 'A cube of ice in a glass.',
        duration_ms: 800,
        asset_id: 'still_sky',
      },
      {
        id: 'scene_02',
        narration: 'Hydrogen bonds hold an open crystal.',
        visual: 'A lattice over water.',
        duration_ms: 900,
        asset_id: 'still_earth',
      },
    ],
    ...overrides,
  });
}

function confirmedIsolation(): IsolationEvidence {
  return {
    networkIsolation: {
      confirmed: true,
      detail: 'both process trees denied non-loopback; Codex allowlisted to 127.0.0.1:9',
    },
    listenerOwnership: {
      confirmed: true,
      pid: 4242,
      address: '127.0.0.1:9',
      detail: 'dedicated ollama pid 4242 listens on 127.0.0.1:9',
    },
    localWeights: {
      confirmed: true,
      model: 'qwen3.5:9b',
      digest: 'a'.repeat(64),
      detail: 'local manifest digest matches /api/tags',
    },
    cloudDisabled: {
      confirmed: true,
      detail: 'OLLAMA_NO_CLOUD=1 and no provider credentials in the child env',
    },
  };
}

function outputPathFromProfile(options: RunAgentCliOptions): string | undefined {
  const args = options.profile.args;
  const index = args.indexOf('-o');
  if (index < 0) {
    return undefined;
  }
  return args[index + 1];
}

function agentWriter(
  raw: string | null,
  result: Partial<RunAgentCliResult> = {},
): { calls: RunAgentCliOptions[]; runAgent: NonNullable<LocalSmokeDeps['runAgent']> } {
  const calls: RunAgentCliOptions[] = [];
  return {
    calls,
    runAgent: async (options) => {
      calls.push(options);
      const outputFile = outputPathFromProfile(options);
      if (raw !== null && outputFile) {
        fs.mkdirSync(path.dirname(outputFile), { recursive: true });
        fs.writeFileSync(outputFile, raw);
      }
      return {
        exitCode: 0,
        aborted: false,
        durationMs: 1,
        ...result,
      };
    },
  };
}

function fakeRunCommand(options: {
  probe?: { hasVideo: boolean; hasAudio: boolean; duration: string };
  failFfmpeg?: boolean;
  failFfprobe?: boolean;
  failDecode?: boolean;
  seen: string[][];
}): RunCommand {
  return (bin, args) => {
    options.seen.push([bin, ...args]);
    const last = args[args.length - 1];
    if (bin.endsWith('ffprobe') || args.includes('-show_streams')) {
      if (options.failFfprobe) {
        return { status: 1, stdout: '', stderr: 'ffprobe fail' };
      }
      const probe = options.probe ?? { hasVideo: true, hasAudio: true, duration: '1.700' };
      const streams = [];
      if (probe.hasVideo) {
        streams.push({ codec_type: 'video', codec_name: 'h264' });
      }
      if (probe.hasAudio) {
        streams.push({ codec_type: 'audio', codec_name: 'aac' });
      }
      return {
        status: 0,
        stdout: JSON.stringify({ streams, format: { duration: probe.duration } }),
        stderr: '',
      };
    }
    if (args.includes('-f') && args.includes('null')) {
      return {
        status: options.failDecode ? 1 : 0,
        stdout: '',
        stderr: options.failDecode ? 'decode error' : '',
      };
    }
    if (options.failFfmpeg) {
      return { status: 1, stdout: '', stderr: 'ffmpeg fail' };
    }
    if (typeof last === 'string' && last.endsWith('.mp4')) {
      fs.mkdirSync(path.dirname(last), { recursive: true });
      fs.writeFileSync(last, 'fake-mp4');
    }
    return { status: 0, stdout: '', stderr: '' };
  };
}

function smokeDirs(): { projectDir: string; fixtureDir: string; workDir: string } {
  const workDir = makeTempDir('vf-t7-');
  return {
    workDir,
    projectDir: path.join(workDir, 'project'),
    fixtureDir: path.join(workDir, 'fixtures'),
  };
}

const stubWhich: NonNullable<LocalSmokeDeps['which']> = (name) => `/stub/${name}`;

describe('T7 local script schema', () => {
  it('accepts two unique allowlisted scenes and derives timecodes', () => {
    const script = parseSmokeScript(validScriptJson());
    const plan = deriveScenePlan(script);
    assert.equal(plan.scenes.length, 2);
    assert.equal(plan.scenes[0]?.startMs, 0);
    assert.equal(plan.scenes[0]?.endMs, 800);
    assert.equal(plan.scenes[1]?.startMs, 800);
    assert.equal(plan.totalDurationMs, 1700);
  });

  it('extracts a JSON object from a fenced payload', () => {
    const script = parseSmokeScript(`Here you go\n\`\`\`json\n${validScriptJson()}\n\`\`\`\n`);
    assert.equal(script.scenes[0]?.assetId, 'still_sky');
  });

  it('rejects duplicate ids, unknown assets, and out-of-range duration', () => {
    assert.throws(
      () =>
        parseSmokeScript(
          validScriptJson({
            scenes: [
              {
                id: 'scene_01',
                narration: 'a',
                visual: 'b',
                duration_ms: 400,
                asset_id: 'still_sky',
              },
              {
                id: 'scene_01',
                narration: 'c',
                visual: 'd',
                duration_ms: 400,
                asset_id: 'still_sun',
              },
            ],
          }),
        ),
      /duplicate scene id/,
    );
    assert.throws(
      () =>
        parseSmokeScript(
          validScriptJson({
            scenes: [
              {
                id: 'scene_01',
                narration: 'a',
                visual: 'b',
                duration_ms: 400,
                asset_id: 'https://example.com/x.png',
              },
              {
                id: 'scene_02',
                narration: 'c',
                visual: 'd',
                duration_ms: 400,
                asset_id: 'still_sun',
              },
            ],
          }),
        ),
      /not allowlisted/,
    );
    assert.throws(
      () =>
        parseSmokeScript(
          validScriptJson({
            scenes: [
              {
                id: 'scene_01',
                narration: 'a',
                visual: 'b',
                duration_ms: 0,
                asset_id: 'still_sky',
              },
              {
                id: 'scene_02',
                narration: 'c',
                visual: 'd',
                duration_ms: 400,
                asset_id: 'still_sun',
              },
            ],
          }),
        ),
      /out of bounds/,
    );
  });
});

describe('T7 isolation gate', () => {
  it('refuses before launch when any isolation check is unconfirmed', () => {
    const evidence = unconfirmedEvidence('listener pid is not the dedicated Ollama');
    assert.deepEqual(isolationBlockedReasons(evidence).length, 4);
    try {
      assertIsolationReady(evidence);
      assert.fail('expected refusal');
    } catch (err) {
      assert.ok(err instanceof Error);
      assert.match(err.message, /refused to send a prompt/);
      assert.equal((err as { exitCode?: number }).exitCode, EXIT_CODE.SMOKE_PREFLIGHT);
    }
  });
});

describe('runLocalSmoke', () => {
  const dirs: string[] = [];
  after(() => {
    for (const dir of dirs) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  function track() {
    const created = smokeDirs();
    dirs.push(created.workDir);
    return created;
  }

  it('does not spawn the agent when isolation cannot be proven', async () => {
    const created = track();
    const agent = agentWriter(validScriptJson());
    await assert.rejects(
      () =>
        runLocalSmoke({
          ...created,
          pathEnv: '/stub',
          homeDir: created.workDir,
          deps: {
            which: stubWhich,
            encoders: () => 'libx264 aac',
            proveIsolation: () => unconfirmedEvidence('cloud-off not proven'),
            runAgent: agent.runAgent,
            runCommand: fakeRunCommand({ seen: [] }),
          },
        }),
      (err: Error & { exitCode?: number }) => {
        assert.equal(err.exitCode, EXIT_CODE.SMOKE_PREFLIGHT);
        assert.match(err.message, /cloud-off not proven|refused to send a prompt/);
        return true;
      },
    );
    assert.equal(agent.calls.length, 0);
  });

  it('returns nonzero with a tool-specific fix when ffmpeg is missing', async () => {
    const created = track();
    await assert.rejects(
      () =>
        runLocalSmoke({
          ...created,
          pathEnv: '/empty',
          homeDir: created.workDir,
          deps: {
            which: (name) => (name === 'ffmpeg' ? undefined : `/stub/${name}`),
            proveIsolation: () => confirmedIsolation(),
          },
        }),
      (err: Error & { exitCode?: number }) => {
        assert.equal(err.exitCode, EXIT_CODE.SMOKE_PREFLIGHT);
        assert.match(err.message, /missing tool\(s\): ffmpeg/);
        assert.match(err.message, /Install FFmpeg/);
        return true;
      },
    );
  });

  it('maps agent exit 7 to a nonzero agent-stage fix and does not compose', async () => {
    const created = track();
    const seen: string[][] = [];
    const agent = agentWriter(null, { exitCode: 7 });
    await assert.rejects(
      () =>
        runLocalSmoke({
          ...created,
          pathEnv: '/stub',
          homeDir: created.workDir,
          deps: {
            which: stubWhich,
            encoders: () => 'libx264 aac',
            proveIsolation: () => confirmedIsolation(),
            runAgent: agent.runAgent,
            runCommand: fakeRunCommand({ seen }),
          },
        }),
      (err: Error & { exitCode?: number; agentExitCode?: number | null }) => {
        assert.equal(err.exitCode, EXIT_CODE.SMOKE_AGENT);
        assert.equal(err.agentExitCode, 7);
        assert.match(err.message, /exited 7/);
        assert.match(err.message, /do not retry with a hosted model/);
        return true;
      },
    );
    assert.equal(seen.length, 0);
    assert.equal(fs.existsSync(path.join(created.projectDir, 'renders/final.mp4')), false);
  });

  it('returns a script-stage fix when the agent output is missing', async () => {
    const created = track();
    const agent = agentWriter(null);
    await assert.rejects(
      () =>
        runLocalSmoke({
          ...created,
          pathEnv: '/stub',
          homeDir: created.workDir,
          deps: {
            which: stubWhich,
            encoders: () => 'libx264 aac',
            proveIsolation: () => confirmedIsolation(),
            runAgent: agent.runAgent,
          },
        }),
      (err: Error & { exitCode?: number }) => {
        assert.equal(err.exitCode, EXIT_CODE.SMOKE_SCRIPT);
        assert.match(err.message, /missing agent output file/);
        return true;
      },
    );
  });

  it('returns a script-stage fix when the agent output is malformed', async () => {
    const created = track();
    const agent = agentWriter('not-json {{{');
    await assert.rejects(
      () =>
        runLocalSmoke({
          ...created,
          pathEnv: '/stub',
          homeDir: created.workDir,
          deps: {
            which: stubWhich,
            encoders: () => 'libx264 aac',
            proveIsolation: () => confirmedIsolation(),
            runAgent: agent.runAgent,
          },
        }),
      (err: Error & { exitCode?: number }) => {
        assert.equal(err.exitCode, EXIT_CODE.SMOKE_SCRIPT);
        assert.match(err.message, /not valid JSON|missing a JSON object/);
        return true;
      },
    );
  });

  it('returns a media-stage fix when the composed file has no audio', async () => {
    const created = track();
    const agent = agentWriter(validScriptJson());
    const seen: string[][] = [];
    await assert.rejects(
      () =>
        runLocalSmoke({
          ...created,
          pathEnv: '/stub',
          homeDir: created.workDir,
          deps: {
            which: stubWhich,
            encoders: () => 'libx264 aac',
            proveIsolation: () => confirmedIsolation(),
            runAgent: agent.runAgent,
            runCommand: fakeRunCommand({
              seen,
              probe: { hasVideo: true, hasAudio: false, duration: '1.0' },
            }),
          },
        }),
      (err: Error & { exitCode?: number }) => {
        assert.equal(err.exitCode, EXIT_CODE.SMOKE_MEDIA);
        assert.match(err.message, /not a playable MP4/);
        return true;
      },
    );
  });

  it('composes from allowlisted fixtures, ignoring model URLs, and records artifacts', async () => {
    const created = track();
    const payload = validScriptJson({
      scenes: [
        {
          id: 'scene_01',
          narration: 'Ice floats.',
          visual: 'https://evil.example/ice.png && rm -rf /',
          duration_ms: 400,
          asset_id: 'still_sky',
        },
        {
          id: 'scene_02',
          narration: 'Water is denser.',
          visual: 'A lake.',
          duration_ms: 500,
          asset_id: 'still_sun',
        },
      ],
    });
    const agent = agentWriter(payload);
    const seen: string[][] = [];
    const report = await runLocalSmoke({
      ...created,
      pathEnv: '/stub',
      homeDir: created.workDir,
      deps: {
        which: stubWhich,
        encoders: () => 'libx264 aac',
        proveIsolation: () => confirmedIsolation(),
        runAgent: agent.runAgent,
        runCommand: fakeRunCommand({ seen }),
      },
    });
    assert.equal(report.agentExitCode, 0);
    assert.equal(report.decodeOk, true);
    assert.equal(report.sceneCount, 2);
    assert.deepEqual(report.assetIds, ['still_sky', 'still_sun']);
    assert.equal(report.output, 'renders/final.mp4');
    const scriptRaw = fs.readFileSync(
      path.join(created.projectDir, 'metadata/script.json'),
      'utf8',
    );
    const planRaw = fs.readFileSync(
      path.join(created.projectDir, 'metadata/scene_plan.json'),
      'utf8',
    );
    assert.match(scriptRaw, /still_sky/);
    assert.match(planRaw, /"start_ms": 0/);
    const ffmpegArgs = seen.flat();
    assert.equal(ffmpegArgs.some((arg) => /^https?:\/\//i.test(arg)), false);
    assert.equal(
      ffmpegArgs.some((arg) => arg.includes('rm -rf')),
      false,
    );
    const profile = agent.calls[0]?.profile;
    assert.ok(profile);
    assert.deepEqual(profile.args.slice(0, 8), [
      'exec',
      '--oss',
      '--local-provider',
      'ollama',
      '-m',
      'qwen3.5:9b',
      '--ignore-user-config',
      '--ephemeral',
    ]);
    assert.ok(agent.calls[0]?.env);
    assert.equal(agent.calls[0]?.env?.OPENAI_API_KEY, undefined);
    assert.equal(agent.calls[0]?.env?.OLLAMA_NO_CLOUD, '1');
    assert.equal(agent.calls[0]?.env?.CODEX_OSS_PORT, '9');
    assert.equal(agent.calls[0]?.env?.CODEX_OSS_BASE_URL, 'http://127.0.0.1:9/v1');
    assert.equal(agent.calls[0]?.env?.OLLAMA_HOST, '127.0.0.1:9');
    assert.equal(agent.calls[0]?.env?.NO_PROXY, LOOPBACK_NO_PROXY);
    assert.equal(agent.calls[0]?.env?.no_proxy, LOOPBACK_NO_PROXY);
    assert.ok(!Object.hasOwn(agent.calls[0]?.env ?? {}, 'onChunk'));
  });
});

describe('allowlisted Codex env', () => {
  it('sets localhost OSS URL, CODEX_OSS_PORT, and explicit loopback NO_PROXY', () => {
    const env = buildAllowlistedEnv({
      path: '/bin',
      home: '/tmp/home',
      codexHome: '/tmp/codex',
      ollamaPort: 23456,
      ollamaModels: '/tmp/models',
      tmpDir: '/tmp/tmp',
    });
    assert.equal(env.CODEX_OSS_PORT, '23456');
    assert.equal(env.CODEX_OSS_BASE_URL, 'http://127.0.0.1:23456/v1');
    assert.equal(env.OLLAMA_HOST, '127.0.0.1:23456');
    assert.equal(env.NO_PROXY, '127.0.0.1,localhost,::1');
    assert.equal(env.HTTP_PROXY, undefined);
    assert.equal(parseListenPort('127.0.0.1:23456'), 23456);
    assert.equal(parseListenPort('localhost:9'), 9);
    assert.equal(parseListenPort(undefined), undefined);
    assert.match(sanitizeAgentDiagnostic('secret at /tmp/home/id_ed25519', '/tmp/home'), /\$HOME/);
    assert.ok(realUserHome().length > 1);
    assert.doesNotMatch(realUserHome(), /^\/tmp\/vf-/);
  });
});

describe('seatbelt wrap', () => {
  it('prefixes sandbox-exec and only names localhost in the profile', () => {
    const dir = makeTempDir('vf-sb-');
    try {
      const profilePath = path.join(dir, 'seatbelt.sb');
      writeSeatbeltProfile(profilePath, 12345);
      const text = fs.readFileSync(profilePath, 'utf8');
      assert.match(text, /localhost:12345/);
      assert.doesNotMatch(text, /127\.0\.0\.1/);
      assert.doesNotMatch(text, /localhost:\*/);
      const ollamaPath = path.join(dir, 'ollama.sb');
      writeOllamaSeatbeltProfile(ollamaPath, [11434, 7897]);
      const ollamaText = fs.readFileSync(ollamaPath, 'utf8');
      assert.match(ollamaText, /localhost:\*/);
      assert.match(ollamaText, /\(deny network-outbound/);
      assert.match(ollamaText, /localhost:11434/);
      assert.match(ollamaText, /localhost:7897/);
      assert.doesNotMatch(ollamaText, /1\.1\.1\.1/);
      const wrapped = wrapWithSeatbelt('/usr/bin/sandbox-exec', profilePath, {
        cmd: '/usr/local/bin/codex',
        args: ['exec', '{{prompt}}'],
      });
      assert.equal(wrapped.cmd, '/usr/bin/sandbox-exec');
      assert.deepEqual(wrapped.args.slice(0, 3), ['-f', profilePath, '/usr/local/bin/codex']);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('buildLocalCodexProfile', () => {
  it('uses the Planner argv including a fresh -o file', () => {
    const profile = buildLocalCodexProfile('/usr/local/bin/codex', '/tmp/out.json');
    assert.equal(profile.cmd, '/usr/local/bin/codex');
    assert.ok(profile.args.includes('--skip-git-repo-check'));
    assert.ok(profile.args.includes('--ignore-user-config'));
    assert.equal(profile.args.at(-2), '--');
    assert.equal(profile.args.at(-1), '{{prompt}}');
  });

  it('states every validator bound in buildSmokePrompt (B2 regression)', () => {
    const prompt = buildSmokePrompt();
    assert.match(prompt, new RegExp(`${MIN_SCENE_COUNT}.*${MAX_SCENE_COUNT}\\s+scenes`));
    assert.match(prompt, /scene_01,\s*scene_02,\s*scene_03/);
    assert.match(prompt, /\^scene_\[0-9\]\{2\}\$/);
    assert.match(
      prompt,
      new RegExp(`between\\s+${MIN_SCENE_DURATION_MS}\\s+and\\s+${MAX_SCENE_DURATION_MS}`),
    );
    assert.match(prompt, new RegExp(`<=\\s*${PROMPT_TEXT_TARGET_CHARS}\\s+characters`));
    assert.match(prompt, new RegExp(`${MAX_TEXT_CHARS}\\s+characters`));
    for (const assetId of ALLOWED_ASSET_IDS) {
      assert.ok(prompt.includes(assetId), `prompt must list asset_id ${assetId}`);
    }
  });
});

describe('isolation helpers (digest, proxy ports, cloud disabled)', () => {
  it('requires full non-empty 64-hex SHA-256 digest match', () => {
    const full = '17052f91a42e' + 'a'.repeat(52);
    assert.equal(digestsMatch(full, full), true);
    assert.equal(digestsMatch(full, `sha256:${full.toUpperCase()}`), true);
    assert.equal(digestsMatch(full, ''), false);
    assert.equal(digestsMatch(full, full.slice(0, 12)), false);
    assert.equal(digestsMatch(full, 'b'.repeat(64)), false);
    assert.equal(digestsMatch('', full), false);
  });

  it('parses HTTP/HTTPS/SOCKS proxy ports from scutil --proxy output', () => {
    const sample = [
      '  HTTPEnable : 1',
      '  HTTPPort : 7897',
      '  HTTPSPort : 7897',
      '  SOCKSPort : 7898',
    ].join('\n');
    assert.deepEqual(parseSystemProxyPorts(sample), [7897, 7898]);
    assert.deepEqual(parseSystemProxyPorts(''), []);
  });

  it('detects Ollama cloud-disabled confirmation in startup logs', () => {
    assert.equal(hasCloudDisabledLog('msg="Ollama cloud disabled: true"'), true);
    assert.equal(hasCloudDisabledLog('OLLAMA_NO_CLOUD:true'), true);
    assert.equal(hasCloudDisabledLog('msg="Ollama cloud disabled: false"'), false);
    assert.equal(hasCloudDisabledLog(''), false);
  });
});

describe('runSmokeCli', () => {
  it('exits 20 with a preflight fix when tools are missing', async () => {
    const result = await runSmokeCli([], { PATH: '/definitely-missing-vf-tools' });
    assert.equal(result.exitCode, EXIT_CODE.SMOKE_PREFLIGHT);
    assert.match(result.stderr, /missing tool/);
    assert.equal(result.stdout, '');
  });

  it('writes sanitized report file with versions, full digest, ffprobe raw JSON, and decodeExitCode (B1 regression)', async () => {
    const dir = makeTempDir('vf-report-');
    const reportPath = path.join(dir, 'evidence', 'smoke-report.json');
    const fullDigest = '17052f91a42e' + '0'.repeat(52);
    try {
      const agent = agentWriter(validScriptJson());
      const seen: string[][] = [];
      const result = await runSmokeCli(
        ['--report', reportPath],
        { PATH: '/stub', HOME: '/Users/tester' },
        {
          which: stubWhich,
          encoders: () => 'libx264 aac',
          toolVersions: () => ({
            codex: 'codex-cli 0.177.4',
            ollama: 'ollama version is 0.40.23',
            ffmpeg: 'ffmpeg version 9.0.1',
            ffprobe: 'ffprobe version 9.0.1',
          }),
          proveIsolation: () => ({
            ...confirmedIsolation(),
            localWeights: {
              confirmed: true,
              model: 'qwen3.5:9b',
              digest: fullDigest,
              detail: 'full digest matched',
            },
          }),
          runAgent: agent.runAgent,
          runCommand: fakeRunCommand({ seen }),
        },
      );
      assert.equal(result.exitCode, 0);
      assert.equal(fs.existsSync(reportPath), true);
      const saved = JSON.parse(fs.readFileSync(reportPath, 'utf8')) as Record<string, unknown>;
      assert.equal(saved.agentExitCode, 0);
      assert.equal(saved.decodeOk, true);
      assert.equal(saved.decodeExitCode, 0);
      const versions = saved.toolVersions as Record<string, string>;
      assert.equal(versions.codex, 'codex-cli 0.177.4');
      assert.equal(versions.ffmpeg, 'ffmpeg version 9.0.1');
      const iso = saved.isolation as { localWeights: { digest: string } };
      assert.equal(iso.localWeights.digest, fullDigest);
      const probe = saved.probe as { raw: { streams: unknown[]; format: { duration: string } } };
      assert.ok(Array.isArray(probe.raw.streams));
      assert.equal(typeof probe.raw.format.duration, 'string');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('writeScriptArtifacts', () => {
  let dir: string;
  before(() => {
    dir = makeTempDir('vf-script-art-');
  });
  after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });
  it('writes metadata/script.json and metadata/scene_plan.json', () => {
    const script = parseSmokeScript(validScriptJson());
    writeScriptArtifacts(dir, script, deriveScenePlan(script));
    assert.equal(fs.existsSync(path.join(dir, 'metadata/script.json')), true);
    assert.equal(fs.existsSync(path.join(dir, 'metadata/scene_plan.json')), true);
  });
});

describe('parseProbeSummary', () => {
  it('reads video, audio, and duration', () => {
    const probe = parseProbeSummary(
      JSON.stringify({
        streams: [
          { codec_type: 'video', codec_name: 'h264' },
          { codec_type: 'audio', codec_name: 'aac' },
        ],
        format: { duration: '1.25' },
      }),
      'final.mp4',
    );
    assert.equal(probe.hasVideo, true);
    assert.equal(probe.hasAudio, true);
    assert.equal(probe.durationSeconds, 1.25);
  });
});

describe('local model lock', () => {
  it('locks LOCAL_MODEL and LOCAL_CODEX_MODEL to qwen3.5:9b', () => {
    assert.equal(LOCAL_MODEL, 'qwen3.5:9b');
    assert.equal(LOCAL_CODEX_MODEL, LOCAL_MODEL);
  });
});
