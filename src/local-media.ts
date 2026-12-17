import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { SmokeMediaError } from './errors.js';
import type { AllowedAssetId, ScenePlan } from './local-script.js';

export const FINAL_MP4_REL = 'renders/final.mp4';
export const VIDEO_WIDTH = 320;
export const VIDEO_HEIGHT = 240;

const ASSET_COLORS: Record<AllowedAssetId, [number, number, number]> = {
  still_sky: [80, 160, 220],
  still_sun: [240, 200, 40],
  still_earth: [40, 140, 70],
};

export interface ProbeSummary {
  hasVideo: boolean;
  hasAudio: boolean;
  durationSeconds: number;
  videoCodec?: string;
  audioCodec?: string;
  raw: unknown;
}

export interface CommandResult {
  status: number | null;
  stdout: string;
  stderr: string;
  error?: Error;
}

export type RunCommand = (bin: string, args: string[]) => CommandResult;

export function defaultRunCommand(bin: string, args: string[]): CommandResult {
  const result = spawnSync(bin, args, {
    encoding: 'utf8',
    timeout: 60_000,
    maxBuffer: 2 * 1024 * 1024,
  });
  return {
    status: result.status,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
    ...(result.error ? { error: result.error } : {}),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function writePpmStill(filePath: string, color: [number, number, number]): void {
  const header = Buffer.from(`P6\n${VIDEO_WIDTH} ${VIDEO_HEIGHT}\n255\n`);
  const pixels = Buffer.alloc(VIDEO_WIDTH * VIDEO_HEIGHT * 3);
  for (let i = 0; i < VIDEO_WIDTH * VIDEO_HEIGHT; i += 1) {
    const offset = i * 3;
    pixels[offset] = color[0];
    pixels[offset + 1] = color[1];
    pixels[offset + 2] = color[2];
  }
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, Buffer.concat([header, pixels]));
}

export function writeSilentWav(filePath: string, durationMs: number, sampleRate = 44_100): void {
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
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, buffer);
}

export function materializeLocalFixtures(fixtureDir: string, totalDurationMs: number): {
  stills: Record<AllowedAssetId, string>;
  audio: string;
} {
  const stillsDir = path.join(fixtureDir, 'stills');
  fs.mkdirSync(stillsDir, { recursive: true });
  const stills = {} as Record<AllowedAssetId, string>;
  for (const [assetId, color] of Object.entries(ASSET_COLORS) as Array<
    [AllowedAssetId, [number, number, number]]
  >) {
    const filePath = path.join(stillsDir, `${assetId}.ppm`);
    writePpmStill(filePath, color);
    stills[assetId] = filePath;
  }
  const audio = path.join(fixtureDir, 'audio', 'narration.wav');
  writeSilentWav(audio, Math.max(totalDurationMs, 1_000));
  return { stills, audio };
}

function assertInside(root: string, candidate: string): string {
  const rootReal = fs.realpathSync(root);
  const candidateReal = fs.realpathSync(candidate);
  const rel = path.relative(rootReal, candidateReal);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new SmokeMediaError(
      `Stage media: fixture path escaped fixture dir: ${path.basename(candidate)}`,
    );
  }
  return candidateReal;
}

export function parseProbeSummary(rawJson: string, source: string): ProbeSummary {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson) as unknown;
  } catch (cause) {
    throw new SmokeMediaError(
      [
        `Stage media: ffprobe JSON for ${source} is unreadable.`,
        'Fix: reinstall FFmpeg/ffprobe and decode the file with `ffmpeg -v error -xerror`.',
      ].join('\n'),
      { cause },
    );
  }
  if (!isRecord(parsed) || !Array.isArray(parsed.streams) || !isRecord(parsed.format)) {
    throw new SmokeMediaError(
      [
        `Stage media: ffprobe did not return streams/format for ${source}.`,
        'Fix: compose a real MP4 with one video and one audio stream; filename-only checks are not enough.',
      ].join('\n'),
    );
  }
  let hasVideo = false;
  let hasAudio = false;
  let videoCodec: string | undefined;
  let audioCodec: string | undefined;
  for (const stream of parsed.streams) {
    if (!isRecord(stream)) {
      continue;
    }
    if (stream.codec_type === 'video') {
      hasVideo = true;
      if (typeof stream.codec_name === 'string') {
        videoCodec = stream.codec_name;
      }
    }
    if (stream.codec_type === 'audio') {
      hasAudio = true;
      if (typeof stream.codec_name === 'string') {
        audioCodec = stream.codec_name;
      }
    }
  }
  const durationRaw = parsed.format.duration;
  const durationSeconds = typeof durationRaw === 'string' ? Number(durationRaw) : Number(durationRaw);
  return {
    hasVideo,
    hasAudio,
    durationSeconds,
    videoCodec,
    audioCodec,
    raw: parsed,
  };
}

export function assertPlayableProbe(probe: ProbeSummary, source: string): void {
  const finitePositive =
    Number.isFinite(probe.durationSeconds) && probe.durationSeconds > 0;
  if (!probe.hasVideo || !probe.hasAudio || !finitePositive) {
    throw new SmokeMediaError(
      [
        `Stage media: ${source} is not a playable MP4 (video=${probe.hasVideo} audio=${probe.hasAudio} duration=${probe.durationSeconds}).`,
        'Fix: compose from local still/audio fixtures with libx264 + aac, then ffprobe -show_streams -show_format and ffmpeg -v error -xerror decode. Do not accept empty or video-only files.',
      ].join('\n'),
    );
  }
}

export function probeMediaFile(
  ffprobe: string,
  filePath: string,
  runCommand: RunCommand = defaultRunCommand,
): ProbeSummary {
  const result = runCommand(ffprobe, [
    '-v',
    'error',
    '-show_streams',
    '-show_format',
    '-of',
    'json',
    filePath,
  ]);
  if (result.status !== 0) {
    throw new SmokeMediaError(
      [
        `Stage media: ffprobe failed for ${path.basename(filePath)} (exit ${result.status ?? 'null'}).`,
        'Fix: produce H.264/AAC MP4 from local fixtures. Raw agent URLs are ignored.',
        result.stderr.trim().length > 0 ? `ffstderr: ${result.stderr.trim()}` : '',
      ]
        .filter((line) => line.length > 0)
        .join('\n'),
    );
  }
  return parseProbeSummary(result.stdout, path.basename(filePath));
}

export function decodeMediaFile(
  ffmpeg: string,
  filePath: string,
  runCommand: RunCommand = defaultRunCommand,
): void {
  const result = runCommand(ffmpeg, [
    '-v',
    'error',
    '-xerror',
    '-i',
    filePath,
    '-map',
    '0:v:0',
    '-map',
    '0:a:0',
    '-f',
    'null',
    '-',
  ]);
  if (result.status !== 0) {
    throw new SmokeMediaError(
      [
        `Stage media: decode failed for ${path.basename(filePath)} (exit ${result.status ?? 'null'}).`,
        'Fix: re-compose so `ffmpeg -v error -xerror -i renders/final.mp4 -map 0:v:0 -map 0:a:0 -f null -` exits 0.',
        result.stderr.trim().length > 0 ? `ffstderr: ${result.stderr.trim()}` : '',
      ]
        .filter((line) => line.length > 0)
        .join('\n'),
    );
  }
}

export function composeFromPlan(
  options: {
    ffmpeg: string;
    projectDir: string;
    fixtureDir: string;
    plan: ScenePlan;
    runCommand?: RunCommand;
  },
): string {
  const runCommand = options.runCommand ?? defaultRunCommand;
  const fixtures = materializeLocalFixtures(options.fixtureDir, options.plan.totalDurationMs);
  const work = path.join(options.projectDir, 'renders', 'smoke-work');
  fs.mkdirSync(work, { recursive: true });
  const clipPaths: string[] = [];

  for (const scene of options.plan.scenes) {
    const still = assertInside(options.fixtureDir, fixtures.stills[scene.assetId]);
    const audio = assertInside(options.fixtureDir, fixtures.audio);
    const clip = path.join(work, `${scene.id}.mp4`);
    const seconds = (scene.durationMs / 1000).toFixed(3);
    const args = [
      '-y',
      '-loop',
      '1',
      '-i',
      still,
      '-i',
      audio,
      '-t',
      seconds,
      '-vf',
      `scale=${VIDEO_WIDTH}:${VIDEO_HEIGHT}`,
      '-c:v',
      'libx264',
      '-pix_fmt',
      'yuv420p',
      '-c:a',
      'aac',
      '-shortest',
      '-movflags',
      '+faststart',
      clip,
    ];
    if (args.some((arg) => /^https?:\/\//i.test(arg))) {
      throw new SmokeMediaError(
        'Stage media: refused to pass a URL to FFmpeg. Compose uses local fixtures only.',
      );
    }
    const result = runCommand(options.ffmpeg, args);
    if (result.status !== 0) {
      throw new SmokeMediaError(
        [
          `Stage media: FFmpeg failed composing ${scene.id} (exit ${result.status ?? 'null'}).`,
          'Fix: confirm libx264/aac work on a local still+wav pair. Model commands are not executed.',
          result.stderr.trim().length > 0 ? `ffstderr: ${result.stderr.trim()}` : '',
        ]
          .filter((line) => line.length > 0)
          .join('\n'),
      );
    }
    clipPaths.push(clip);
  }

  const listFile = path.join(work, 'concat.txt');
  fs.writeFileSync(listFile, clipPaths.map((clip) => `file '${clip.replaceAll("'", "'\\''")}'`).join('\n'));
  const finalAbs = path.join(options.projectDir, FINAL_MP4_REL);
  fs.mkdirSync(path.dirname(finalAbs), { recursive: true });
  const concat = runCommand(options.ffmpeg, [
    '-y',
    '-f',
    'concat',
    '-safe',
    '0',
    '-i',
    listFile,
    '-c:v',
    'libx264',
    '-pix_fmt',
    'yuv420p',
    '-c:a',
    'aac',
    finalAbs,
  ]);
  if (concat.status !== 0) {
    throw new SmokeMediaError(
      [
        `Stage media: FFmpeg concat failed (exit ${concat.status ?? 'null'}).`,
        'Fix: keep shot order and timing from metadata/scene_plan.json and local fixtures.',
        concat.stderr.trim().length > 0 ? `ffstderr: ${concat.stderr.trim()}` : '',
      ]
        .filter((line) => line.length > 0)
        .join('\n'),
    );
  }
  return FINAL_MP4_REL;
}
