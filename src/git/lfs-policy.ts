import path from 'node:path';
import { EXIT_CODE, VideoFlowError } from '../errors.js';
import { isSecretPath } from './lfs.js';

export const PRESET_EXTENSIONS: ReadonlySet<string> = new Set([
  // Video
  'mp4', 'mov', 'webm', 'mkv', 'avi', 'mxf', 'm4v', 'mts', 'm2ts',
  // Audio
  'wav', 'mp3', 'm4a', 'ogg', 'flac', 'aac', 'opus', 'aiff', 'aif',
  // Images and graphics
  'png', 'jpg', 'jpeg', 'webp', 'gif', 'svg', 'tif', 'tiff', 'bmp', 'exr', 'hdr', 'psd', 'ai',
  // 3D and effects
  'blend', 'fbx', 'obj', 'glb', 'gltf', 'usd', 'usda', 'usdc', 'usdz', 'abc', 'c4d', 'aep', 'prproj', 'drp',
  // Data and models
  'npz', 'npy', 'pt', 'pth', 'ckpt', 'safetensors', 'onnx', 'bin', 'h5', 'hdf5', 'parquet', 'pkl',
  // Fonts and archives
  'ttf', 'otf', 'woff', 'woff2', 'zip', 'tar', 'gz', 'zst', '7z',
]);

export const TEXT_EXEMPT_EXTENSIONS: ReadonlySet<string> = new Set([
  'md', 'txt', 'json', 'srt', 'vtt', 'ass', 'csv', 'toml', 'yaml', 'yml',
]);

export const TEXT_EXEMPT_BASENAMES: ReadonlySet<string> = new Set([
  '.gitignore', '.gitattributes',
]);

export const DEFAULT_LFS_THRESHOLD = 262144;
export const SAMPLE_BYTES = 8192;

export type CandidateReason = 'extension' | 'binary' | 'size';

export interface LfsPolicy {
  threshold: number;
  extensions: ReadonlySet<string>;
}

export function asciiLower(s: string): string {
  return s.replace(/[A-Z]/g, (c) => c.toLowerCase());
}

export function compareRepoPaths(a: string, b: string): number {
  return Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
}

export function parseLfsThreshold(raw: string): number {
  if (!/^[1-9]\d*$/.test(raw)) {
    throw new VideoFlowError(`Invalid --lfs-threshold value: ${raw}`, EXIT_CODE.VALIDATION, 'INVALID_LFS_THRESHOLD');
  }
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n <= 0) {
    throw new VideoFlowError(`Invalid --lfs-threshold value: ${raw}`, EXIT_CODE.VALIDATION, 'INVALID_LFS_THRESHOLD');
  }
  return n;
}

export function normalizeLfsExt(raw: string): string {
  const stripped = raw.startsWith('.') ? raw.slice(1) : raw;
  if (!/^[A-Za-z0-9]+$/.test(stripped)) {
    throw new VideoFlowError(`Invalid --lfs-ext value: ${raw}`, EXIT_CODE.VALIDATION, 'INVALID_LFS_EXT');
  }
  return asciiLower(stripped);
}

export function makeLfsPolicy(opts?: { threshold?: number; extensions?: string[] }): LfsPolicy {
  const threshold = opts?.threshold ?? DEFAULT_LFS_THRESHOLD;
  if (!Number.isSafeInteger(threshold) || threshold <= 0) {
    throw new VideoFlowError(`Invalid --lfs-threshold value: ${String(threshold)}`, EXIT_CODE.VALIDATION, 'INVALID_LFS_THRESHOLD');
  }
  const extensions = new Set<string>(PRESET_EXTENSIONS);
  if (opts?.extensions) {
    for (const raw of opts.extensions) {
      extensions.add(normalizeLfsExt(raw));
    }
  }
  return { threshold, extensions };
}

export function isPolicySecret(rel: string): boolean {
  const normalized = rel.replace(/\\/g, '/').replace(/^\/+/, '');
  const parts = normalized.split('/');
  if (parts.includes('.ssh')) {
    return true;
  }
  const base = parts[parts.length - 1] ?? '';
  if (isSecretPath(normalized)) {
    return true;
  }
  return base.endsWith('.key') || base === 'credentials.json';
}

export function isPolicyExcluded(rel: string): boolean {
  const normalized = rel.replace(/\\/g, '/').replace(/^\/+/, '');
  const parts = normalized.split('/');
  if (parts.includes('.git') || parts.includes('.videoflow')) {
    return true;
  }
  return isPolicySecret(normalized);
}

/** Extract the extension of basename (ASCII-lowercased), or '' for extensionless files and dotfiles like '.gitignore'. */
export function repoExtension(rel: string): string {
  const base = path.posix.basename(rel);
  const dot = base.lastIndexOf('.');
  if (dot <= 0 || dot === base.length - 1) {
    return '';
  }
  return asciiLower(base.slice(dot + 1));
}

export function isTextExempt(rel: string): boolean {
  const base = path.posix.basename(rel);
  if (TEXT_EXEMPT_BASENAMES.has(base)) {
    return true;
  }
  const ext = repoExtension(rel);
  return ext !== '' && TEXT_EXEMPT_EXTENSIONS.has(ext);
}

export function isBinarySample(sample: Uint8Array, atEof: boolean): boolean {
  for (let i = 0; i < sample.length; i++) {
    if (sample[i] === 0) {
      return true;
    }
  }
  try {
    const decoder = new TextDecoder('utf-8', { fatal: true });
    decoder.decode(sample, { stream: !atEof });
    return false;
  } catch {
    return true;
  }
}

export function classifyCandidate(
  rel: string,
  size: number,
  sample: Uint8Array,
  atEof: boolean,
  policy: LfsPolicy,
): CandidateReason | null {
  const ext = repoExtension(rel);
  if (ext !== '' && policy.extensions.has(ext)) {
    return 'extension';
  }
  if (isBinarySample(sample, atEof)) {
    return 'binary';
  }
  if (isTextExempt(rel)) {
    return null;
  }
  if (size > policy.threshold) {
    return 'size';
  }
  return null;
}
