import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { hashFile } from './cas.js';
import {
  buildSafeFailureDiagnostic,
  type DiagnosticDetail,
  type SafeFailureDiagnostic,
  writeLastFailureDiagnostic,
} from './diagnostics.js';
import {
  SmokeAgentError,
  SmokeMediaError,
  SmokePreflightError,
  SmokeScriptError,
  VideoFlowError,
} from './errors.js';
import {
  assertIsolationReady,
  assertNoSecretEnv,
  assertRequiredEncoders,
  buildAllowlistedEnv,
  defaultOllamaModelsDir,
  parseListenPort,
  readEncoderList,
  realUserHome,
  resolveTools,
  sanitizeAgentDiagnostic,
  startDedicatedServing,
  wrapWithSeatbelt,
  type DedicatedServing,
  type IsolationEvidence,
  type IsolationProbeFns,
  type ToolPaths,
} from './local-isolation.js';
import {
  assertPlayableProbe,
  decodeMediaFile,
  defaultRunCommand,
  FINAL_MP4_REL,
  probeMediaFile,
  type ProbeSummary,
  type RunCommand,
} from './local-media.js';
import {
  ALLOWED_ASSET_IDS,
  deriveScenePlan,
  loadAgentOutputFile,
  MAX_SCENE_DURATION_MS,
  MAX_TEXT_CHARS,
  MIN_SCENE_DURATION_MS,
  parseSmokeScript,
  SCENE_PLAN_JSON_REL,
  SCRIPT_JSON_REL,
  writeScriptArtifacts,
  type AllowedAssetId,
  type ScenePlan,
} from './local-script.js';
import {
  buildLocalCodexProfile,
  DEFAULT_AGENT_TIMEOUT_MS,
  PROMPT_TEXT_TARGET_CHARS,
  type AgentRunner,
} from './local-smoke.js';
import { runAgentCli } from './runner.js';
import type { CasDigest, StageOutputRecord, WorkflowStage } from './types.js';
import { checkStageOutputs } from './workflow.js';

export const RESEARCH_JSON_REL = 'metadata/research.json';
export const PROPOSAL_JSON_REL = 'metadata/proposal.json';
export const ASSET_MANIFEST_REL = 'metadata/asset_manifest.json';
export const SUBTITLES_SRT_REL = 'assets/subtitles/captions.srt';
export const CLIPS_DIR_REL = 'renders/clips';
export const EXPLAINER_MIN_SCENES = 3;
export const EXPLAINER_MAX_SCENES = 3;
export const EXPLAINER_WIDTH = 640;
export const EXPLAINER_HEIGHT = 360;
export const DEFAULT_MUSIC_VOLUME = 0.2;

export function clipRelPath(shotId: string): string {
  return `${CLIPS_DIR_REL}/${shotId}.mp4`;
}

export interface SpeechSynthesizerInput {
  text: string;
  outWavPath: string;
  ffmpeg: string;
  runCommand: RunCommand;
  workDir: string;
}

export type SpeechSynthesizer = (input: SpeechSynthesizerInput) => void;

export interface LocalExplainerDeps {
  which?: IsolationProbeFns['which'];
  encoders?: IsolationProbeFns['encoders'];
  filters?: (ffmpeg: string) => string;
  proveIsolation?: () => IsolationEvidence | Promise<IsolationEvidence>;
  runAgent?: AgentRunner;
  runCommand?: RunCommand;
  synthesizeSpeech?: SpeechSynthesizer;
}

export interface AssetManifestShot {
  id: string;
  asset_id: AllowedAssetId;
  narration: string;
  visual: string;
  image: string;
  audio: string;
  audio_duration_ms: number;
  start_ms: number;
  end_ms: number;
  duration_ms: number;
}

export interface AssetManifest {
  topic: string;
  subtitles: string;
  total_duration_ms: number;
  shots: AssetManifestShot[];
}

export interface LocalExplainerResult {
  finalVideoRel: string;
  artifacts: string[];
  probe: {
    hasVideo: boolean;
    hasAudio: boolean;
    durationSeconds: number;
    videoCodec?: string;
    audioCodec?: string;
  };
  decodeExitCode: number;
}

export class LocalExplainerFailure extends Error {
  readonly diagnostic: SafeFailureDiagnostic;
  readonly exitCode: number;

  constructor(diagnostic: SafeFailureDiagnostic, exitCode: number, cause?: unknown) {
    super(diagnostic.fix, cause !== undefined ? { cause } : undefined);
    this.name = 'LocalExplainerFailure';
    this.diagnostic = diagnostic;
    this.exitCode = exitCode;
  }
}

export function buildExplainerPrompt(topic: string, proposalSummary: string): string {
  return [
    'Return a single JSON object. No markdown, no tool calls, no URLs, no shell commands.',
    `Topic: ${topic}`,
    `Proposal: ${proposalSummary}`,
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
    `- Exactly ${EXPLAINER_MIN_SCENES} distinct scenes (scene_01, scene_02, scene_03).`,
    '- Write narration and visual in the same language as the Topic (Chinese if the topic is Chinese).',
    '- Make each scene narration and visual distinct and educational.',
    `- duration_ms integer between ${MIN_SCENE_DURATION_MS} and ${MAX_SCENE_DURATION_MS}.`,
    `- Keep topic, narration, and visual each <= ${PROMPT_TEXT_TARGET_CHARS} characters (strict hard limit ${MAX_TEXT_CHARS} characters).`,
    `- asset_id must be one of ${ALLOWED_ASSET_IDS.join(', ')}; use distinct asset_id values across the 3 scenes.`,
    '- Do not invent file paths or http(s) URLs. Local compose maps asset_id onto local illustrations.',
  ].join('\n');
}

export function writeResearchArtifacts(projectDir: string): void {
  const briefPath = path.join(projectDir, 'brief.txt');
  const topic = fs.existsSync(briefPath) ? fs.readFileSync(briefPath, 'utf8').trim() : '';
  if (topic.length === 0) {
    throw new VideoFlowError('Stage research: brief.txt is empty.', 4, 'VALIDATION');
  }

  const research = {
    topic,
    mode: 'offline-local',
    sources: [
      {
        id: 'local-ref-01',
        title: 'Local Science Notes: Core Mechanism',
        ref: 'local://notes/core-mechanism',
        summary: `Explain the core scientific mechanism behind "${topic}" in plain language.`,
      },
      {
        id: 'local-ref-02',
        title: 'Local Science Notes: Everyday Observation',
        ref: 'local://notes/everyday-observation',
        summary: `Connect "${topic}" to a clear visual observation from daily life.`,
      },
      {
        id: 'local-ref-03',
        title: 'Local Science Notes: Key Takeaway',
        ref: 'local://notes/key-takeaway',
        summary: `Summarize the takeaway for "${topic}" in one memorable sentence.`,
      },
    ],
  };

  const proposal = {
    topic,
    target_shots: EXPLAINER_MIN_SCENES,
    summary: `Create a 3-shot Mandarin science explainer for "${topic}" covering observation, mechanism, and takeaway.`,
    source_ids: research.sources.map((s) => s.id),
  };

  const metadataDir = path.join(projectDir, 'metadata');
  fs.mkdirSync(metadataDir, { recursive: true });
  fs.writeFileSync(
    path.join(projectDir, RESEARCH_JSON_REL),
    `${JSON.stringify(research, null, 2)}\n`,
    'utf8',
  );
  fs.writeFileSync(
    path.join(projectDir, PROPOSAL_JSON_REL),
    `${JSON.stringify(proposal, null, 2)}\n`,
    'utf8',
  );
}

export function writeIllustrationPpm(
  filePath: string,
  assetId: AllowedAssetId,
  visual?: string,
  width = EXPLAINER_WIDTH,
  height = EXPLAINER_HEIGHT,
): void {
  const w = width;
  const h = height;
  const header = Buffer.from(`P6\n${w} ${h}\n255\n`);
  const pixels = Buffer.alloc(w * h * 3);

  let visualDigest: Buffer | null = null;
  if (visual !== undefined && visual.trim().length > 0) {
    visualDigest = createHash('sha256').update(visual.trim()).digest();
  }
  const dr = visualDigest ? (visualDigest[0]! % 41) - 20 : 0;
  const dg = visualDigest ? (visualDigest[1]! % 41) - 20 : 0;
  const db = visualDigest ? (visualDigest[2]! % 41) - 20 : 0;
  const bandX = visualDigest ? 16 + (visualDigest[3]! % Math.max(1, w - 64)) : -1;
  const bandY = visualDigest ? 16 + (visualDigest[4]! % Math.max(1, h - 48)) : -1;

  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      const idx = (y * w + x) * 3;
      let r = 40;
      let g = 120;
      let b = 210;

      if (assetId === 'still_sky') {
        // Blue sky gradient with white cloud band
        const t = y / h;
        r = Math.round(45 + t * 90);
        g = Math.round(125 + t * 85);
        b = Math.round(220 + t * 25);
        const dx = (x - w * 0.5) / 110;
        const dy = (y - h * 0.35) / 38;
        if (dx * dx + dy * dy < 1) {
          r = 245;
          g = 248;
          b = 255;
        }
      } else if (assetId === 'still_sun') {
        // Warm sky with bright sun disc
        const t = y / h;
        r = Math.round(55 + t * 60);
        g = Math.round(110 + t * 70);
        b = Math.round(195 + t * 30);
        const dx = x - w * 0.5;
        const dy = y - h * 0.38;
        const dist = Math.sqrt(dx * dx + dy * dy);
        if (dist < 62) {
          r = 255;
          g = 215;
          b = 65;
        } else if (dist < 90) {
          r = 250;
          g = 195;
          b = 110;
        }
      } else {
        // Space + Earth horizon arc
        r = 18;
        g = 32;
        b = 68;
        const dx = x - w * 0.5;
        const dy = y - h * 1.15;
        const dist = Math.sqrt(dx * dx + dy * dy);
        if (dist < h * 0.78) {
          r = 45;
          g = 155;
          b = 95;
        } else if (dist < h * 0.84) {
          r = 85;
          g = 185;
          b = 245;
        }
      }

      if (visualDigest) {
        r += dr;
        g += dg;
        b += db;
        if (x >= bandX && x < bandX + 32 && y >= bandY && y < bandY + 16) {
          r = visualDigest[5]!;
          g = visualDigest[6]!;
          b = visualDigest[7]!;
        }
      }

      pixels[idx] = Math.max(0, Math.min(255, r));
      pixels[idx + 1] = Math.max(0, Math.min(255, g));
      pixels[idx + 2] = Math.max(0, Math.min(255, b));
    }
  }

  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, Buffer.concat([header, pixels]));
}

export function inspectWavFile(filePath: string): {
  durationMs: number;
  peakAmplitude: number;
} {
  const buf = fs.readFileSync(filePath);
  if (buf.length < 44 || buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') {
    throw new SmokeMediaError(`Stage assets: invalid WAV header in ${path.basename(filePath)}.`);
  }
  let offset = 12;
  let sampleRate = 44_100;
  let numChannels = 1;
  let bitsPerSample = 16;
  let dataOffset = -1;
  let dataSize = 0;

  while (offset + 8 <= buf.length) {
    const chunkId = buf.toString('ascii', offset, offset + 4);
    const chunkSize = buf.readUInt32LE(offset + 4);
    const chunkDataStart = offset + 8;
    if (chunkId === 'fmt ' && chunkSize >= 16 && chunkDataStart + 16 <= buf.length) {
      numChannels = buf.readUInt16LE(chunkDataStart + 2);
      sampleRate = buf.readUInt32LE(chunkDataStart + 4);
      bitsPerSample = buf.readUInt16LE(chunkDataStart + 14);
    } else if (chunkId === 'data') {
      dataOffset = chunkDataStart;
      dataSize = Math.min(chunkSize, buf.length - chunkDataStart);
      break;
    }
    offset = chunkDataStart + chunkSize + (chunkSize % 2);
  }

  if (dataOffset < 0 || dataSize <= 0 || sampleRate <= 0 || numChannels <= 0 || bitsPerSample !== 16) {
    throw new SmokeMediaError(`Stage assets: unsupported or empty WAV data in ${path.basename(filePath)}.`);
  }

  let peak = 0;
  for (let i = dataOffset; i + 1 < dataOffset + dataSize; i += 2) {
    const sample = Math.abs(buf.readInt16LE(i));
    if (sample > peak) {
      peak = sample;
    }
  }
  const bytesPerSecond = sampleRate * numChannels * (bitsPerSample / 8);
  const durationMs = Math.round((dataSize / bytesPerSecond) * 1000);
  return { durationMs, peakAmplitude: peak };
}

export function defaultSynthesizeSpeech(input: SpeechSynthesizerInput): void {
  const aiffPath = path.join(input.workDir, `${path.basename(input.outWavPath, '.wav')}.aiff`);
  const sayResult = input.runCommand('say', ['-v', 'Tingting', '-o', aiffPath, input.text]);
  if (sayResult.status !== 0 || !fs.existsSync(aiffPath)) {
    throw new SmokeMediaError(
      'Stage assets: macOS `say -v Tingting` failed to synthesize Mandarin speech.',
      sayResult.error ? { cause: sayResult.error } : undefined,
    );
  }
  fs.mkdirSync(path.dirname(input.outWavPath), { recursive: true });
  const conv = input.runCommand(input.ffmpeg, [
    '-y',
    '-i',
    aiffPath,
    '-ar',
    '44100',
    '-ac',
    '1',
    '-c:a',
    'pcm_s16le',
    input.outWavPath,
  ]);
  if (conv.status !== 0 || !fs.existsSync(input.outWavPath)) {
    throw new SmokeMediaError(
      'Stage assets: FFmpeg failed converting synthesized speech to WAV.',
      conv.error ? { cause: conv.error } : undefined,
    );
  }
}

function formatSrtTimestamp(ms: number): string {
  const clamped = Math.max(0, Math.round(ms));
  const hours = Math.floor(clamped / 3_600_000);
  const minutes = Math.floor((clamped % 3_600_000) / 60_000);
  const seconds = Math.floor((clamped % 60_000) / 1_000);
  const millis = clamped % 1_000;
  return `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')},${String(millis).padStart(3, '0')}`;
}

export function buildSrtContent(shots: AssetManifestShot[]): string {
  return `${shots
    .map((shot, idx) => {
      const start = formatSrtTimestamp(shot.start_ms);
      const end = formatSrtTimestamp(shot.end_ms);
      return `${idx + 1}\n${start} --> ${end}\n${shot.narration}\n`;
    })
    .join('\n')}`;
}

export function assertSafeProjectRelPathReadOnly(
  projectDir: string,
  rel: string,
  stage: string,
): string {
  if (
    rel.trim().length === 0 ||
    /^https?:\/\//i.test(rel) ||
    path.isAbsolute(rel) ||
    rel.includes('..') ||
    rel.includes('\\')
  ) {
    throw new LocalExplainerFailure(
      buildSafeFailureDiagnostic(new SmokeMediaError('Invalid asset path'), {
        stage,
        reasonCategory: 'validation',
        fix: 'Use project-relative paths under assets/ with no URLs or path traversal.',
      }),
      23,
    );
  }
  const abs = path.join(projectDir, rel);
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(abs);
  } catch {
    throw new LocalExplainerFailure(
      buildSafeFailureDiagnostic(new SmokeMediaError(`Missing asset: ${rel}`), {
        stage,
        reasonCategory: 'missing_asset',
        path: rel,
        fix: `Ensure "${rel}" exists inside the project directory before advancing stage ${stage}.`,
      }),
      23,
    );
  }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new LocalExplainerFailure(
      buildSafeFailureDiagnostic(new SmokeMediaError(`Invalid asset file: ${rel}`), {
        stage,
        reasonCategory: 'validation',
        path: rel,
        fix: `Replace "${rel}" with a regular file inside the project directory (symlinks are rejected).`,
      }),
      23,
    );
  }
  const rootReal = fs.realpathSync(projectDir);
  const fileReal = fs.realpathSync(abs);
  const insideRel = path.relative(rootReal, fileReal);
  if (insideRel.startsWith('..') || path.isAbsolute(insideRel)) {
    throw new LocalExplainerFailure(
      buildSafeFailureDiagnostic(new SmokeMediaError('Asset escaped project dir'), {
        stage,
        reasonCategory: 'validation',
        path: rel,
        fix: 'Keep all asset files strictly inside the project workspace.',
      }),
      23,
    );
  }
  return abs;
}

export function validateAssetManifestReadOnly(
  projectDir: string,
  stage: string,
  minScenes = EXPLAINER_MIN_SCENES,
): AssetManifest {
  const manifestAbs = assertSafeProjectRelPathReadOnly(projectDir, ASSET_MANIFEST_REL, stage);
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(manifestAbs, 'utf8')) as unknown;
  } catch (cause) {
    throw new LocalExplainerFailure(
      buildSafeFailureDiagnostic(new SmokeMediaError('Invalid asset manifest JSON', { cause }), {
        stage,
        reasonCategory: 'media',
        path: ASSET_MANIFEST_REL,
        fix: 'Regenerate metadata/asset_manifest.json as valid JSON.',
      }),
      23,
      cause,
    );
  }
  const manifest = parsed as Partial<AssetManifest>;
  if (!manifest || !Array.isArray(manifest.shots) || manifest.shots.length < minScenes) {
    throw new LocalExplainerFailure(
      buildSafeFailureDiagnostic(new SmokeMediaError('Asset manifest missing shots'), {
        stage,
        reasonCategory: 'media',
        path: ASSET_MANIFEST_REL,
        field: 'shots',
        fix: `Ensure metadata/asset_manifest.json lists at least ${minScenes} shots.`,
      }),
      23,
    );
  }
  if (typeof manifest.subtitles !== 'string') {
    throw new LocalExplainerFailure(
      buildSafeFailureDiagnostic(new SmokeMediaError('Asset manifest missing subtitles'), {
        stage,
        reasonCategory: 'missing_asset',
        path: ASSET_MANIFEST_REL,
        field: 'subtitles',
        fix: 'Generate UTF-8 subtitles and record their relative path in metadata/asset_manifest.json.',
      }),
      23,
    );
  }

  const srtAbs = assertSafeProjectRelPathReadOnly(projectDir, manifest.subtitles, stage);
  const srtText = fs.readFileSync(srtAbs, 'utf8').trim();
  if (srtText.length === 0 || !srtText.includes('-->')) {
    throw new LocalExplainerFailure(
      buildSafeFailureDiagnostic(new SmokeMediaError('Subtitles file is empty or invalid'), {
        stage,
        reasonCategory: 'media',
        path: manifest.subtitles,
        fix: 'Write timed UTF-8 SRT cues for every shot before rendering.',
      }),
      23,
    );
  }

  for (const shot of manifest.shots) {
    assertSafeProjectRelPathReadOnly(projectDir, shot.image, stage);
    const audioAbs = assertSafeProjectRelPathReadOnly(projectDir, shot.audio, stage);
    const wavInfo = inspectWavFile(audioAbs);
    if (wavInfo.peakAmplitude < 100 || wavInfo.durationMs <= 0) {
      throw new LocalExplainerFailure(
        buildSafeFailureDiagnostic(new SmokeMediaError('Silent or empty narration audio'), {
          stage,
          reasonCategory: 'media',
          path: shot.audio,
          fix: 'Synthesize audible non-silent Mandarin speech for every shot (e.g. macOS `say -v Tingting`).',
        }),
        23,
      );
    }
  }

  return manifest as AssetManifest;
}

export function validateAssetManifest(projectDir: string, stage: string): AssetManifest {
  return validateAssetManifestReadOnly(projectDir, stage, EXPLAINER_MIN_SCENES);
}

export function resolveSubtitleFfmpeg(
  defaultFfmpeg: string,
  runCommand: RunCommand,
  filtersFn?: (ffmpeg: string) => string,
): string {
  const check = (bin: string): boolean => {
    const out = filtersFn
      ? filtersFn(bin)
      : runCommand(bin, ['-hide_banner', '-filters']).stdout;
    return /\bsubtitles\b/.test(out);
  };
  if (check(defaultFfmpeg)) {
    return defaultFfmpeg;
  }
  const brewFull = '/opt/homebrew/opt/ffmpeg-full/bin/ffmpeg';
  if (fs.existsSync(brewFull) && check(brewFull)) {
    return brewFull;
  }
  throw new SmokePreflightError(
    'Stage render: FFmpeg is missing the `subtitles` filter (libass). Install `ffmpeg-full` and put `/opt/homebrew/opt/ffmpeg-full/bin` first on PATH.',
  );
}

function escapeSubtitlesFilterPath(filePath: string): string {
  return filePath
    .replaceAll('\\', '\\\\')
    .replaceAll(':', '\\:')
    .replaceAll("'", "\\'")
    .replaceAll(',', '\\,');
}

export interface GenerateShotImageInput {
  outPath: string;
  assetId: AllowedAssetId;
  visual?: string;
  width?: number;
  height?: number;
}

export function generateShotImage(input: GenerateShotImageInput): void {
  writeIllustrationPpm(
    input.outPath,
    input.assetId,
    input.visual,
    input.width ?? EXPLAINER_WIDTH,
    input.height ?? EXPLAINER_HEIGHT,
  );
}

export interface GenerateShotVoiceInput {
  text: string;
  outWavPath: string;
  ffmpeg: string;
  runCommand: RunCommand;
  workDir: string;
  synthesizeSpeech?: SpeechSynthesizer;
}

export function generateShotVoice(input: GenerateShotVoiceInput): {
  durationMs: number;
  peakAmplitude: number;
} {
  const synth = input.synthesizeSpeech ?? defaultSynthesizeSpeech;
  synth({
    text: input.text,
    outWavPath: input.outWavPath,
    ffmpeg: input.ffmpeg,
    runCommand: input.runCommand,
    workDir: input.workDir,
  });
  return inspectWavFile(input.outWavPath);
}

export interface RenderShotClipInput {
  shotId: string;
  imageAbs: string;
  audioAbs: string;
  clipAbs: string;
  durationMs: number;
  ffmpegBin: string;
  runCommand: RunCommand;
  width?: number;
  height?: number;
}

export function renderShotClip(input: RenderShotClipInput): void {
  fs.mkdirSync(path.dirname(input.clipAbs), { recursive: true });
  const seconds = (input.durationMs / 1000).toFixed(3);
  const w = input.width ?? EXPLAINER_WIDTH;
  const h = input.height ?? EXPLAINER_HEIGHT;
  const res = input.runCommand(input.ffmpegBin, [
    '-y',
    '-loop',
    '1',
    '-i',
    input.imageAbs,
    '-i',
    input.audioAbs,
    '-t',
    seconds,
    '-vf',
    `scale=${w}:${h}`,
    '-af',
    'apad',
    '-c:v',
    'libx264',
    '-pix_fmt',
    'yuv420p',
    '-c:a',
    'aac',
    '-ar',
    '44100',
    '-ac',
    '1',
    '-movflags',
    '+faststart',
    input.clipAbs,
  ]);
  if (res.status !== 0) {
    throw new SmokeMediaError(
      `Stage render: FFmpeg failed composing ${input.shotId}.`,
      res.error ? { cause: res.error } : undefined,
    );
  }
}

export interface ComposeFinalVideoInput {
  clipPaths: string[];
  srtAbs: string;
  outAbs: string;
  workDir: string;
  ffmpegBin: string;
  ffprobeBin: string;
  runCommand: RunCommand;
  musicAbs?: string;
  musicVolume?: number;
}

export function composeFinalVideo(input: ComposeFinalVideoInput): ProbeSummary {
  const listFile = path.join(input.workDir, 'concat.txt');
  fs.writeFileSync(
    listFile,
    input.clipPaths.map((clip) => `file '${clip.replaceAll("'", "'\\''")}'`).join('\n'),
    'utf8',
  );
  const escapedSrt = escapeSubtitlesFilterPath(input.srtAbs);
  const subtitleFilter = `subtitles='${escapedSrt}':force_style='FontName=Hiragino Sans GB,FontSize=20,PrimaryColour=&H00FFFFFF,OutlineColour=&H00000000,Outline=2'`;

  const args: string[] = [
    '-y',
    '-f',
    'concat',
    '-safe',
    '0',
    '-i',
    listFile,
  ];

  if (input.musicAbs) {
    const vol = input.musicVolume ?? DEFAULT_MUSIC_VOLUME;
    args.push(
      '-stream_loop',
      '-1',
      '-i',
      input.musicAbs,
      '-filter_complex',
      `[0:a]volume=1.0[voice];[1:a]volume=${vol.toFixed(3)}[bgm];[voice][bgm]amix=inputs=2:duration=first:dropout_transition=0[aout]`,
      '-map',
      '0:v',
      '-map',
      '[aout]',
      '-vf',
      subtitleFilter,
    );
  } else {
    args.push('-vf', subtitleFilter);
  }

  args.push(
    '-c:v',
    'libx264',
    '-pix_fmt',
    'yuv420p',
    '-c:a',
    'aac',
    '-movflags',
    '+faststart',
    input.outAbs,
  );

  const concatRes = input.runCommand(input.ffmpegBin, args);
  if (concatRes.status !== 0) {
    throw new SmokeMediaError(
      'Stage render: FFmpeg subtitle burn-in/concat failed.',
      concatRes.error ? { cause: concatRes.error } : undefined,
    );
  }

  const probe: ProbeSummary = probeMediaFile(input.ffprobeBin, input.outAbs, input.runCommand);
  assertPlayableProbe(probe, FINAL_MP4_REL);
  decodeMediaFile(input.ffmpegBin, input.outAbs, input.runCommand);
  return probe;
}

export function createLocalExplainerExecutor(options: {
  pathEnv: string;
  deps?: LocalExplainerDeps;
  timeoutMs?: number;
  onResult?: (result: LocalExplainerResult) => void;
}): {
  runStage: (stageId: string, projectDir: string) => Promise<void>;
  validateStage: (stageId: string, projectDir: string) => void;
  computeStageInputDigest: (
    stageId: string,
    projectDir: string,
    context: { workflowId: string; workflowCommit: string; stage: WorkflowStage },
  ) => Promise<CasDigest>;
  collectStageOutputs: (
    stageId: string,
    projectDir: string,
    stage: WorkflowStage,
  ) => Promise<StageOutputRecord[]>;
} {
  const runCommand = options.deps?.runCommand ?? defaultRunCommand;
  let cachedTools: ToolPaths | undefined;

  const getTools = (): ToolPaths => {
    if (!cachedTools) {
      cachedTools = resolveTools(options.pathEnv, options.deps?.which);
      const encoderListing = options.deps?.encoders
        ? options.deps.encoders(cachedTools.ffmpeg)
        : readEncoderList(cachedTools.ffmpeg);
      assertRequiredEncoders(encoderListing);
    }
    return cachedTools;
  };

  const wrapFailure = (stageId: string, projectDir: string, err: unknown, detail: DiagnosticDetail = {}): never => {
    if (err instanceof LocalExplainerFailure) {
      writeLastFailureDiagnostic(projectDir, err.diagnostic);
      throw err;
    }
    const diagnostic = buildSafeFailureDiagnostic(err, { stage: stageId, ...detail });
    writeLastFailureDiagnostic(projectDir, diagnostic);
    const exitCode = err instanceof VideoFlowError ? err.exitCode : 1;
    throw new LocalExplainerFailure(diagnostic, exitCode, err);
  };

  return {
    async runStage(stageId: string, projectDir: string): Promise<void> {
      try {
        if (stageId === 'research') {
          writeResearchArtifacts(projectDir);
          return;
        }

        if (stageId === 'script') {
          const tools = getTools();
          const proposalPath = path.join(projectDir, PROPOSAL_JSON_REL);
          const proposalRaw = JSON.parse(fs.readFileSync(proposalPath, 'utf8')) as {
            topic: string;
            summary: string;
          };
          const workDir = fs.mkdtempSync(path.join(os.tmpdir(), `vf-create-script-${process.pid}-`));
          let serving: DedicatedServing | undefined;
          try {
            const isolation = await (options.deps?.proveIsolation
              ? options.deps.proveIsolation()
              : (serving = await startDedicatedServing({
                  tools,
                  workDir,
                  modelsDir: defaultOllamaModelsDir(realUserHome()),
                })).evidence);
            assertIsolationReady(isolation);

            const outputFile = path.join(workDir, 'agent-output.json');
            const codexHome = path.join(workDir, 'codex-home');
            const childHome = path.join(workDir, 'home');
            const tmpDir = path.join(workDir, 'tmp');
            fs.mkdirSync(codexHome, { recursive: true });
            fs.mkdirSync(childHome, { recursive: true });
            fs.mkdirSync(tmpDir, { recursive: true });

            const ollamaPort = serving?.port ?? parseListenPort(isolation.listenerOwnership.address);
            if (ollamaPort === undefined) {
              throw new SmokePreflightError(
                'Stage script: dedicated listener port is missing from isolation evidence.',
              );
            }
            const env = buildAllowlistedEnv({
              path: options.pathEnv,
              home: childHome,
              codexHome,
              ollamaPort,
              ollamaModels: serving?.modelsDir ?? path.join(workDir, 'ollama-models'),
              tmpDir,
            });
            assertNoSecretEnv(env);

            let profile = buildLocalCodexProfile(tools.codex, outputFile);
            if (serving) {
              profile = wrapWithSeatbelt(serving.sandboxExec, serving.seatbeltPath, profile);
            }
            const prompt = buildExplainerPrompt(proposalRaw.topic, proposalRaw.summary);
            const stderrParts: string[] = [];
            const runAgent = options.deps?.runAgent ?? runAgentCli;
            const agent = await runAgent({
              profile,
              projectDir,
              prompt,
              env,
              timeoutMs: options.timeoutMs ?? DEFAULT_AGENT_TIMEOUT_MS,
              onChunk: (chunk) => {
                if (chunk.stream === 'stderr') {
                  stderrParts.push(chunk.text);
                }
              },
            });

            if (agent.aborted || agent.exitCode !== 0) {
              const diag = sanitizeAgentDiagnostic(stderrParts.join(''), childHome);
              throw new SmokeAgentError(
                `Stage script: local Codex exited ${agent.exitCode ?? 'null'}. ${diag}`,
                agent.exitCode,
              );
            }

            const raw = loadAgentOutputFile(outputFile);
            const script = parseSmokeScript(raw, {
              minScenes: EXPLAINER_MIN_SCENES,
              maxScenes: EXPLAINER_MAX_SCENES,
            });
            const distinctNarrations = new Set(script.scenes.map((s) => s.narration));
            if (distinctNarrations.size < EXPLAINER_MIN_SCENES) {
              throw new SmokeScriptError(
                'Stage script: scenes must have distinct narration text for each shot.',
              );
            }
            const plan = deriveScenePlan(script);
            writeScriptArtifacts(projectDir, script, plan);
          } finally {
            serving?.stop();
            fs.rmSync(workDir, { recursive: true, force: true });
          }
          return;
        }

        if (stageId === 'assets') {
          const tools = getTools();
          const planPath = path.join(projectDir, SCENE_PLAN_JSON_REL);
          const planRaw = JSON.parse(fs.readFileSync(planPath, 'utf8')) as {
            topic: string;
            scenes: Array<{
              id: string;
              narration: string;
              visual: string;
              duration_ms: number;
              asset_id: AllowedAssetId;
            }>;
          };
          const workDir = fs.mkdtempSync(path.join(os.tmpdir(), `vf-create-assets-${process.pid}-`));
          const synth = options.deps?.synthesizeSpeech ?? defaultSynthesizeSpeech;
          try {
            const shots: AssetManifestShot[] = [];
            let cursorMs = 0;
            for (const scene of planRaw.scenes) {
              const imageRel = `assets/generated/${scene.id}_${scene.asset_id}.ppm`;
              const audioRel = `assets/audio/${scene.id}.wav`;
              generateShotImage({
                outPath: path.join(projectDir, imageRel),
                assetId: scene.asset_id,
                visual: scene.visual,
              });
              const wavInfo = generateShotVoice({
                text: scene.narration,
                outWavPath: path.join(projectDir, audioRel),
                ffmpeg: tools.ffmpeg,
                runCommand,
                workDir,
                synthesizeSpeech: synth,
              });
              const durationMs = Math.max(scene.duration_ms, wavInfo.durationMs + 300);
              const startMs = cursorMs;
              const endMs = startMs + durationMs;
              cursorMs = endMs;
              shots.push({
                id: scene.id,
                asset_id: scene.asset_id,
                narration: scene.narration,
                visual: scene.visual,
                image: imageRel,
                audio: audioRel,
                audio_duration_ms: wavInfo.durationMs,
                start_ms: startMs,
                end_ms: endMs,
                duration_ms: durationMs,
              });
            }

            const srtAbs = path.join(projectDir, SUBTITLES_SRT_REL);
            fs.mkdirSync(path.dirname(srtAbs), { recursive: true });
            fs.writeFileSync(srtAbs, buildSrtContent(shots), 'utf8');

            const manifest: AssetManifest = {
              topic: planRaw.topic,
              subtitles: SUBTITLES_SRT_REL,
              total_duration_ms: cursorMs,
              shots,
            };
            fs.writeFileSync(
              path.join(projectDir, ASSET_MANIFEST_REL),
              `${JSON.stringify(manifest, null, 2)}\n`,
              'utf8',
            );
          } finally {
            fs.rmSync(workDir, { recursive: true, force: true });
          }
          return;
        }

        if (stageId === 'render') {
          const tools = getTools();
          const manifest = validateAssetManifest(projectDir, 'render');
          const ffmpegBin = resolveSubtitleFfmpeg(tools.ffmpeg, runCommand, options.deps?.filters);
          const workDir = fs.mkdtempSync(path.join(os.tmpdir(), `vf-create-render-${process.pid}-`));
          const tmpFinalAbs = path.join(
            projectDir,
            'renders',
            `.final.${process.pid}.${randomUUID()}.tmp.mp4`,
          );
          const finalAbs = path.join(projectDir, FINAL_MP4_REL);
          fs.mkdirSync(path.dirname(finalAbs), { recursive: true });

          try {
            const clipPaths: string[] = [];
            for (const shot of manifest.shots) {
              const imageAbs = assertSafeProjectRelPathReadOnly(projectDir, shot.image, 'render');
              const audioAbs = assertSafeProjectRelPathReadOnly(projectDir, shot.audio, 'render');
              const clipAbs = path.join(projectDir, clipRelPath(shot.id));
              renderShotClip({
                shotId: shot.id,
                imageAbs,
                audioAbs,
                clipAbs,
                durationMs: shot.duration_ms,
                ffmpegBin,
                runCommand,
              });
              clipPaths.push(clipAbs);
            }

            const srtAbs = assertSafeProjectRelPathReadOnly(projectDir, manifest.subtitles, 'render');
            const probe = composeFinalVideo({
              clipPaths,
              srtAbs,
              outAbs: tmpFinalAbs,
              workDir,
              ffmpegBin,
              ffprobeBin: tools.ffprobe,
              runCommand,
            });
            fs.renameSync(tmpFinalAbs, finalAbs);

            options.onResult?.({
              finalVideoRel: FINAL_MP4_REL,
              artifacts: [
                'brief.txt',
                RESEARCH_JSON_REL,
                PROPOSAL_JSON_REL,
                SCRIPT_JSON_REL,
                SCENE_PLAN_JSON_REL,
                ASSET_MANIFEST_REL,
                manifest.subtitles,
                ...manifest.shots.flatMap((s) => [s.image, s.audio]),
                FINAL_MP4_REL,
              ],
              probe: {
                hasVideo: probe.hasVideo,
                hasAudio: probe.hasAudio,
                durationSeconds: probe.durationSeconds,
                videoCodec: probe.videoCodec,
                audioCodec: probe.audioCodec,
              },
              decodeExitCode: 0,
            });
          } finally {
            fs.rmSync(tmpFinalAbs, { force: true });
            fs.rmSync(workDir, { recursive: true, force: true });
          }
          return;
        }
      } catch (err) {
        wrapFailure(stageId, projectDir, err);
      }
    },

    validateStage(stageId: string, projectDir: string): void {
      try {
        if (stageId === 'research') {
          const researchAbs = assertSafeProjectRelPathReadOnly(projectDir, RESEARCH_JSON_REL, 'research');
          const proposalAbs = assertSafeProjectRelPathReadOnly(projectDir, PROPOSAL_JSON_REL, 'research');
          const research = JSON.parse(fs.readFileSync(researchAbs, 'utf8')) as { topic?: unknown };
          const proposal = JSON.parse(fs.readFileSync(proposalAbs, 'utf8')) as { topic?: unknown };
          if (typeof research.topic !== 'string' || research.topic.trim().length === 0) {
            throw new SmokeMediaError('Stage research: research.json missing topic.');
          }
          if (typeof proposal.topic !== 'string' || proposal.topic.trim().length === 0) {
            throw new SmokeMediaError('Stage research: proposal.json missing topic.');
          }
          return;
        }
        if (stageId === 'script') {
          const scriptAbs = assertSafeProjectRelPathReadOnly(projectDir, SCRIPT_JSON_REL, 'script');
          const planAbs = assertSafeProjectRelPathReadOnly(projectDir, SCENE_PLAN_JSON_REL, 'script');
          const script = JSON.parse(fs.readFileSync(scriptAbs, 'utf8')) as { scenes?: unknown };
          const plan = JSON.parse(fs.readFileSync(planAbs, 'utf8')) as { scenes?: unknown };
          if (!Array.isArray(script.scenes) || script.scenes.length < EXPLAINER_MIN_SCENES) {
            throw new SmokeScriptError('Stage script: script.json missing required scenes.');
          }
          if (!Array.isArray(plan.scenes) || plan.scenes.length < EXPLAINER_MIN_SCENES) {
            throw new SmokeScriptError('Stage script: scene_plan.json missing required scenes.');
          }
          return;
        }
        if (stageId === 'assets') {
          validateAssetManifest(projectDir, 'assets');
          return;
        }
        if (stageId === 'render') {
          const tools = getTools();
          const finalAbs = assertSafeProjectRelPathReadOnly(projectDir, FINAL_MP4_REL, 'render');
          const probe = probeMediaFile(tools.ffprobe, finalAbs, runCommand);
          assertPlayableProbe(probe, FINAL_MP4_REL);
          decodeMediaFile(tools.ffmpeg, finalAbs, runCommand);
          const manifest = validateAssetManifest(projectDir, 'render');
          options.onResult?.({
            finalVideoRel: FINAL_MP4_REL,
            artifacts: [
              'brief.txt',
              RESEARCH_JSON_REL,
              PROPOSAL_JSON_REL,
              SCRIPT_JSON_REL,
              SCENE_PLAN_JSON_REL,
              ASSET_MANIFEST_REL,
              manifest.subtitles,
              ...manifest.shots.flatMap((s) => [s.image, s.audio]),
              FINAL_MP4_REL,
            ],
            probe: {
              hasVideo: probe.hasVideo,
              hasAudio: probe.hasAudio,
              durationSeconds: probe.durationSeconds,
              videoCodec: probe.videoCodec,
              audioCodec: probe.audioCodec,
            },
            decodeExitCode: 0,
          });
        }
      } catch (err) {
        wrapFailure(stageId, projectDir, err);
      }
    },

    async computeStageInputDigest(
      stageId: string,
      projectDir: string,
      context: { workflowId: string; workflowCommit: string; stage: WorkflowStage },
    ): Promise<CasDigest> {
      const inputs: Array<{ path: string; sha256?: CasDigest; missing?: boolean }> = [];
      const hashInputRel = async (rel: string): Promise<void> => {
        const abs = path.join(projectDir, rel);
        if (!fs.existsSync(abs)) {
          inputs.push({ path: rel, missing: true });
          return;
        }
        const safeAbs = assertSafeProjectRelPathReadOnly(projectDir, rel, stageId);
        inputs.push({ path: rel, sha256: await hashFile(safeAbs) });
      };

      if (stageId === 'research') {
        await hashInputRel('brief.txt');
      } else if (stageId === 'script') {
        await hashInputRel(PROPOSAL_JSON_REL);
      } else if (stageId === 'assets') {
        await hashInputRel(SCENE_PLAN_JSON_REL);
      } else if (stageId === 'render') {
        await hashInputRel(ASSET_MANIFEST_REL);
        const manifestAbs = path.join(projectDir, ASSET_MANIFEST_REL);
        if (fs.existsSync(manifestAbs)) {
          const safeManifestAbs = assertSafeProjectRelPathReadOnly(projectDir, ASSET_MANIFEST_REL, 'render');
          try {
            const parsed = JSON.parse(fs.readFileSync(safeManifestAbs, 'utf8')) as Partial<AssetManifest>;
            const extraPaths = new Set<string>();
            if (typeof parsed.subtitles === 'string') {
              extraPaths.add(parsed.subtitles);
            }
            if (Array.isArray(parsed.shots)) {
              for (const shot of parsed.shots) {
                if (typeof shot?.image === 'string') {
                  extraPaths.add(shot.image);
                }
                if (typeof shot?.audio === 'string') {
                  extraPaths.add(shot.audio);
                }
              }
            }
            for (const rel of [...extraPaths].sort()) {
              await hashInputRel(rel);
            }
          } catch {
            // Invalid manifest JSON will be caught by validateStage/runStage.
          }
        }
      }

      const payload = JSON.stringify({
        version: 1,
        workflowId: context.workflowId,
        workflowCommit: context.workflowCommit,
        stageId,
        contract: context.stage.contract,
        settings: {
          minScenes: EXPLAINER_MIN_SCENES,
          maxScenes: EXPLAINER_MAX_SCENES,
          width: EXPLAINER_WIDTH,
          height: EXPLAINER_HEIGHT,
        },
        inputs,
      });
      const hex = createHash('sha256').update(payload).digest('hex');
      return `sha256:${hex}`;
    },

    async collectStageOutputs(
      stageId: string,
      projectDir: string,
      stage: WorkflowStage,
    ): Promise<StageOutputRecord[]> {
      const relSet = new Set<string>();
      const check = checkStageOutputs(projectDir, stage);
      for (const entry of check.checks) {
        for (const matched of entry.matched) {
          relSet.add(matched.replace(/\\/g, '/'));
        }
      }
      if (stageId === 'assets') {
        const manifest = validateAssetManifest(projectDir, 'assets');
        relSet.add(ASSET_MANIFEST_REL);
        relSet.add(manifest.subtitles);
        for (const shot of manifest.shots) {
          relSet.add(shot.image);
          relSet.add(shot.audio);
        }
      } else if (stageId === 'render') {
        relSet.add(FINAL_MP4_REL);
      }

      const sorted = [...relSet].sort();
      const records: StageOutputRecord[] = [];
      for (const rel of sorted) {
        const safeAbs = assertSafeProjectRelPathReadOnly(projectDir, rel, stageId);
        records.push({ path: rel, sha256: await hashFile(safeAbs) });
      }
      return records;
    },
  };
}
