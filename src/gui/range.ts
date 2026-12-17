import fs from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import path from 'node:path';

export type ByteRangeResult =
  | { kind: 'full' }
  | { kind: 'partial'; start: number; end: number }
  | { kind: 'unsatisfiable' }
  | { kind: 'invalid' };

const MIME_BY_EXT: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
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
  const ext = path.extname(filePath).toLowerCase();
  return MIME_BY_EXT[ext] ?? 'application/octet-stream';
}

/**
 * Parse a single RFC 7233 `bytes=` Range header against a known file size.
 * `start`/`end` are inclusive byte indexes.
 */
export function parseByteRange(
  header: string | undefined,
  size: number,
): ByteRangeResult {
  if (header === undefined || header.trim() === '') {
    return { kind: 'full' };
  }

  const trimmed = header.trim();
  const match = /^bytes\s*=\s*(.+)$/i.exec(trimmed);
  if (!match || match[1] === undefined) {
    return { kind: 'invalid' };
  }

  const spec = match[1].trim();
  if (spec.includes(',')) {
    return { kind: 'invalid' };
  }

  if (size <= 0) {
    return spec.length > 0 ? { kind: 'unsatisfiable' } : { kind: 'full' };
  }

  if (spec.startsWith('-')) {
    const suffix = Number(spec.slice(1));
    if (!Number.isInteger(suffix) || suffix <= 0) {
      return { kind: 'invalid' };
    }
    const length = Math.min(suffix, size);
    return { kind: 'partial', start: size - length, end: size - 1 };
  }

  const dash = spec.indexOf('-');
  if (dash === -1) {
    return { kind: 'invalid' };
  }

  const startRaw = spec.slice(0, dash);
  const endRaw = spec.slice(dash + 1);
  if (!/^\d+$/.test(startRaw)) {
    return { kind: 'invalid' };
  }
  const start = Number(startRaw);
  if (start >= size) {
    return { kind: 'unsatisfiable' };
  }

  if (endRaw === '') {
    return { kind: 'partial', start, end: size - 1 };
  }
  if (!/^\d+$/.test(endRaw)) {
    return { kind: 'invalid' };
  }
  const end = Math.min(Number(endRaw), size - 1);
  if (end < start) {
    return { kind: 'unsatisfiable' };
  }
  return { kind: 'partial', start, end };
}

export function contentRange(start: number, end: number, size: number): string {
  return `bytes ${start}-${end}/${size}`;
}

export function unsatisfiableContentRange(size: number): string {
  return `bytes */${size}`;
}

export function sendUnsatisfiableRange(
  res: ServerResponse,
  size: number,
): void {
  res.statusCode = 416;
  res.setHeader('Content-Range', unsatisfiableContentRange(size));
  res.setHeader('Accept-Ranges', 'bytes');
  res.end();
}

export function streamFileRange(
  req: IncomingMessage,
  res: ServerResponse,
  filePath: string,
  options: { mime?: string } = {},
): void {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(filePath);
  } catch {
    res.statusCode = 404;
    res.end();
    return;
  }
  if (!stat.isFile()) {
    res.statusCode = 404;
    res.end();
    return;
  }

  const size = stat.size;
  const mime = options.mime ?? mimeFromPath(filePath);
  const rangeHeader = req.headers.range;
  const range =
    typeof rangeHeader === 'string'
      ? parseByteRange(rangeHeader, size)
      : { kind: 'full' as const };

  if (range.kind === 'invalid') {
    res.statusCode = 400;
    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.end('Invalid Range header.\n');
    return;
  }

  if (range.kind === 'unsatisfiable') {
    sendUnsatisfiableRange(res, size);
    return;
  }

  const start = range.kind === 'partial' ? range.start : 0;
  const end = range.kind === 'partial' ? range.end : Math.max(size - 1, 0);
  const length = size === 0 ? 0 : end - start + 1;

  res.setHeader('Accept-Ranges', 'bytes');
  res.setHeader('Content-Type', mime);
  res.setHeader('Content-Length', String(length));

  if (range.kind === 'partial') {
    res.statusCode = 206;
    res.setHeader('Content-Range', contentRange(start, end, size));
  } else {
    res.statusCode = 200;
  }

  if (req.method === 'HEAD' || length === 0) {
    res.end();
    return;
  }

  const stream = fs.createReadStream(filePath, { start, end });
  stream.on('error', () => {
    if (!res.headersSent) {
      res.statusCode = 500;
    }
    res.end();
  });
  stream.pipe(res);
}
