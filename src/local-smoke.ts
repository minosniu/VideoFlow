import fs from 'node:fs';
import path from 'node:path';
import { SmokeAgentError, SmokePreflightError } from './errors.js';
import {
  LOCAL_MODEL,
  assertIsolationReady,
  assertNoSecretEnv,
  assertRequiredEncoders,
  buildAllowlistedEnv,
  defaultOllamaModelsDir,
  parseListenPort,
  readEncoderList,
  readToolVersions,
  realUserHome,
  resolveTools,
  sanitizeAgentDiagnostic,
  startDedicatedServing,
  wrapWithSeatbelt,
  type DedicatedServing,
  type IsolationEvidence,
  type IsolationProbeFns,
  type ToolPaths,
  type ToolVersions,
} from './local-isolation.js';
import {
  assertPlayableProbe,
  composeFromPlan,
  decodeMediaFile,
  probeMediaFile,
  type ProbeSummary,
  type RunCommand,
} from './local-media.js';
import {
  ALLOWED_ASSET_IDS,
  MAX_SCENE_COUNT,
  MAX_SCENE_DURATION_MS,
  MAX_TEXT_CHARS,
  MIN_SCENE_COUNT,
  MIN_SCENE_DURATION_MS,
  deriveScenePlan,
  loadAgentOutputFile,
  parseSmokeScript,
  writeScriptArtifacts,
} from './local-script.js';
import { runAgentCli, type RunAgentCliOptions, type RunAgentCliResult } from './runner.js';
import type { AgentProfile } from './types.js';

export const SMOKE_TOPIC = 'Why does ice float on water?';
export const DEFAULT_AGENT_TIMEOUT_MS = 600_000;
export const LOCAL_CODEX_MODEL = LOCAL_MODEL;

export type AgentRunner = (options: RunAgentCliOptions) => Promise<RunAgentCliResult>;

export interface LocalSmokeDeps {
  which?: IsolationProbeFns['which'];
  encoders?: IsolationProbeFns['encoders'];
  toolVersions?: (tools: ToolPaths) => ToolVersions;
  proveIsolation?: () => IsolationEvidence | Promise<IsolationEvidence>;
  runAgent?: AgentRunner;
  runCommand?: RunCommand;
}

export interface LocalSmokeReport {
  toolVersions: ToolVersions;
  isolation: IsolationEvidence;
  agentExitCode: number | null;
  aborted: boolean;
  stdoutBytes: number;
  stderrBytes: number;
  sceneCount: number;
  assetIds: string[];
  totalDurationMs: number;
  output: string;
  probe: {
    hasVideo: boolean;
    hasAudio: boolean;
    durationSeconds: number;
    videoCodec?: string;
    audioCodec?: string;
    raw?: unknown;
  };
  decodeOk: boolean;
  decodeExitCode: number;
}

export function buildLocalCodexProfile(codexBin: string, outputFile: string): AgentProfile {
  return {
    cmd: codexBin,
    args: [
      'exec',
      '--oss',
      '--local-provider',
      'ollama',
      '-m',
      LOCAL_CODEX_MODEL,
      '--ignore-user-config',
      '--ephemeral',
      '--skip-git-repo-check',
      '-s',
      'read-only',
      '-o',
      outputFile,
      '--',
      '{{prompt}}',
    ],
  };
}

export const PROMPT_TEXT_TARGET_CHARS = 160;

export function buildSmokePrompt(topic = SMOKE_TOPIC): string {
  return [
    'Return a single JSON object. No markdown, no tool calls, no URLs, no shell commands.',
    `Topic: ${topic}`,
    'Schema:',
    '{',
    '  "topic": string,',
    '  "scenes": [',
    '    {',
    '      "id": "scene_01",',
    '      "narration": string,',
    '      "visual": string,',
    '      "duration_ms": integer,',
    '      "asset_id": "still_sky" | "still_sun" | "still_earth"',
    '    }',
    '  ]',
    '}',
    'Rules:',
    `- Exactly ${MIN_SCENE_COUNT} or ${MAX_SCENE_COUNT} scenes.`,
    '- Each id unique and shaped scene_01, scene_02, scene_03 (matching ^scene_[0-9]{2}$).',
    `- duration_ms integer between ${MIN_SCENE_DURATION_MS} and ${MAX_SCENE_DURATION_MS}.`,
    `- Keep topic, narration, and visual each <= ${PROMPT_TEXT_TARGET_CHARS} characters (strict hard limit ${MAX_TEXT_CHARS} characters).`,
    `- asset_id must be one of ${ALLOWED_ASSET_IDS.join(', ')}.`,
    '- Do not invent file paths or http(s) URLs. Local compose maps asset_id onto fixtures.',
  ].join('\n');
}

function sanitizeProbeRaw(raw: unknown, outputRel: string): unknown {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return undefined;
  }
  const record = raw as Record<string, unknown>;
  const streams = Array.isArray(record.streams) ? record.streams : undefined;
  let format: unknown = record.format;
  if (typeof format === 'object' && format !== null && !Array.isArray(format)) {
    const fmtCopy = { ...(format as Record<string, unknown>) };
    if (typeof fmtCopy.filename === 'string') {
      fmtCopy.filename = outputRel;
    }
    format = fmtCopy;
  }
  return { streams, format };
}

function sanitizeProbe(probe: ProbeSummary, outputRel: string): LocalSmokeReport['probe'] {
  return {
    hasVideo: probe.hasVideo,
    hasAudio: probe.hasAudio,
    durationSeconds: probe.durationSeconds,
    videoCodec: probe.videoCodec,
    audioCodec: probe.audioCodec,
    raw: sanitizeProbeRaw(probe.raw, outputRel),
  };
}

export async function runLocalSmoke(options: {
  projectDir: string;
  fixtureDir: string;
  workDir: string;
  pathEnv: string;
  homeDir: string;
  prompt?: string;
  timeoutMs?: number;
  deps?: LocalSmokeDeps;
}): Promise<LocalSmokeReport> {
  void options.homeDir;
  const pathEnv = options.pathEnv;
  const tools: ToolPaths = resolveTools(pathEnv, options.deps?.which);
  const toolVersions = options.deps?.toolVersions
    ? options.deps.toolVersions(tools)
    : readToolVersions(tools);
  const encoderListing = options.deps?.encoders
    ? options.deps.encoders(tools.ffmpeg)
    : readEncoderList(tools.ffmpeg);
  assertRequiredEncoders(encoderListing);

  fs.mkdirSync(options.projectDir, { recursive: true });
  fs.mkdirSync(options.fixtureDir, { recursive: true });
  fs.mkdirSync(options.workDir, { recursive: true });

  let serving: DedicatedServing | undefined;
  const isolation = await (options.deps?.proveIsolation
    ? options.deps.proveIsolation()
    : (serving = await startDedicatedServing({
        tools,
        workDir: options.workDir,
        modelsDir: defaultOllamaModelsDir(realUserHome()),
      })).evidence);
  try {
    assertIsolationReady(isolation);

    const outputFile = path.join(options.workDir, 'agent-output.json');
    if (fs.existsSync(outputFile)) {
      fs.rmSync(outputFile);
    }
    const codexHome = path.join(options.workDir, 'codex-home');
    const childHome = path.join(options.workDir, 'home');
    const tmpDir = path.join(options.workDir, 'tmp');
    fs.mkdirSync(codexHome, { recursive: true });
    fs.mkdirSync(childHome, { recursive: true });
    fs.mkdirSync(tmpDir, { recursive: true });
    const ollamaPort = serving?.port ?? parseListenPort(isolation.listenerOwnership.address);
    if (ollamaPort === undefined) {
      throw new SmokePreflightError(
        [
          'Stage preflight: dedicated listener port is missing from isolation evidence.',
          'Fix: prove a 127.0.0.1 listen address owned by the sandboxed Ollama before sending a prompt.',
        ].join('\n'),
      );
    }
    const env = buildAllowlistedEnv({
      path: pathEnv,
      home: childHome,
      codexHome,
      ollamaPort,
      ollamaModels: serving?.modelsDir ?? path.join(options.workDir, 'ollama-models'),
      tmpDir,
    });
    assertNoSecretEnv(env);

    let profile = buildLocalCodexProfile(tools.codex, outputFile);
    if (serving) {
      profile = wrapWithSeatbelt(serving.sandboxExec, serving.seatbeltPath, profile);
    }
    const prompt = options.prompt ?? buildSmokePrompt();
    let stdoutBytes = 0;
    let stderrBytes = 0;
    const stderrParts: string[] = [];
    const runAgent = options.deps?.runAgent ?? runAgentCli;
    const agent = await runAgent({
      profile,
      projectDir: options.projectDir,
      prompt,
      env,
      timeoutMs: options.timeoutMs ?? DEFAULT_AGENT_TIMEOUT_MS,
      onChunk: (chunk) => {
        if (chunk.stream === 'stdout') {
          stdoutBytes += chunk.text.length;
        } else {
          stderrBytes += chunk.text.length;
          stderrParts.push(chunk.text);
        }
      },
    });

  if (agent.aborted || agent.exitCode !== 0) {
    const code = agent.exitCode;
    const diagnostic = sanitizeAgentDiagnostic(stderrParts.join(''), childHome);
    throw new SmokeAgentError(
      [
        `Stage agent: local Codex exited ${code ?? 'null'}${agent.aborted ? ' (aborted/timeout)' : ''}.`,
        diagnostic.length > 0 ? `agent-stderr: ${diagnostic}` : 'agent-stderr: (empty)',
        `Fix: confirm the dedicated loopback Ollama still owns the port, ${LOCAL_MODEL} is local, CODEX_OSS_BASE_URL/CODEX_OSS_PORT point at that port, NO_PROXY lists 127.0.0.1,localhost,::1 so Codex does not send the probe through a system HTTP proxy, and the child has no default provider or credentials. Exit 7 usually means the CLI refused the request; do not retry with a hosted model.`,
      ].join('\n'),
      code,
    );
  }

  const raw = loadAgentOutputFile(outputFile);
  const script = parseSmokeScript(raw);
  const plan = deriveScenePlan(script);
  writeScriptArtifacts(options.projectDir, script, plan);

  const output = composeFromPlan({
    ffmpeg: tools.ffmpeg,
    projectDir: options.projectDir,
    fixtureDir: options.fixtureDir,
    plan,
    runCommand: options.deps?.runCommand,
  });
  const mp4 = path.join(options.projectDir, output);
  const probe = probeMediaFile(tools.ffprobe, mp4, options.deps?.runCommand);
  assertPlayableProbe(probe, output);
  decodeMediaFile(tools.ffmpeg, mp4, options.deps?.runCommand);

  return {
    toolVersions,
    isolation,
    agentExitCode: agent.exitCode,
    aborted: agent.aborted,
    stdoutBytes,
    stderrBytes,
    sceneCount: script.scenes.length,
    assetIds: script.scenes.map((scene) => scene.assetId),
    totalDurationMs: plan.totalDurationMs,
    output,
    probe: sanitizeProbe(probe, output),
    decodeOk: true,
    decodeExitCode: 0,
  };
  } finally {
    serving?.stop();
  }
}
