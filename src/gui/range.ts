export type ByteRangeResult =
  | { kind: 'full' }
  | { kind: 'partial'; start: number; end: number }
  | { kind: 'unsatisfiable' }
  | { kind: 'invalid' };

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
