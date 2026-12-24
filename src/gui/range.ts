import path from 'node:path';

export type ByteRangeResult =
  | { kind: 'full' }
  | { kind: 'partial'; start: number; end: number }
  | { kind: 'unsatisfiable' }
  | { kind: 'invalid' };

const MIME_BY_EXT: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.m4a': 'audio/mp4',
  '.flac': 'audio/flac',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
};

export function mimeFromPath(filePath: string): string {
  return MIME_BY_EXT[path.extname(filePath).toLowerCase()] ?? 'application/octet-stream';
}

export function assetKindFromPath(filePath: string): 'image' | 'video' | 'audio' | 'other' {
  const mime = mimeFromPath(filePath);
  if (mime.startsWith('image/')) return 'image';
  if (mime.startsWith('video/')) return 'video';
  if (mime.startsWith('audio/')) return 'audio';
  return 'other';
}

export function parseByteRange(header: string | undefined, size: number): ByteRangeResult {
  if (header === undefined || header.trim() === '') return { kind: 'full' };
  const match = /^bytes\s*=\s*(.+)$/i.exec(header.trim());
  if (!match || !match[1]) return { kind: 'invalid' };
  const spec = match[1].trim();
  if (spec.includes(',')) return { kind: 'invalid' };
  if (size <= 0) return spec.length > 0 ? { kind: 'unsatisfiable' } : { kind: 'full' };

  if (spec.startsWith('-')) {
    const suffix = Number(spec.slice(1));
    if (!Number.isInteger(suffix) || suffix <= 0) return { kind: 'invalid' };
    const length = Math.min(suffix, size);
    return { kind: 'partial', start: size - length, end: size - 1 };
  }
  const dash = spec.indexOf('-');
  if (dash === -1) return { kind: 'invalid' };
  const startRaw = spec.slice(0, dash);
  const endRaw = spec.slice(dash + 1);
  if (!/^\d+$/.test(startRaw)) return { kind: 'invalid' };
  const start = Number(startRaw);
  if (start >= size) return { kind: 'unsatisfiable' };
  if (endRaw === '') return { kind: 'partial', start, end: size - 1 };
  if (!/^\d+$/.test(endRaw)) return { kind: 'invalid' };
  const end = Math.min(Number(endRaw), size - 1);
  if (end < start) return { kind: 'unsatisfiable' };
  return { kind: 'partial', start, end };
}
