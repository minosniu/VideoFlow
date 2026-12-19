import { InvalidPathError } from '../errors.js';

export function encodePointerSegment(segment: string): string {
  return segment.replaceAll('~', '~0').replaceAll('/', '~1');
}

export function decodePointerSegment(segment: string): string {
  return segment.replaceAll('~1', '/').replaceAll('~0', '~');
}

export function parseJsonPointer(pointer: string): string[] {
  if (pointer === '') {
    return [];
  }
  if (!pointer.startsWith('/')) {
    throw new InvalidPathError(`JSON Pointer must be empty or start with "/": ${pointer}`);
  }
  return pointer
    .slice(1)
    .split('/')
    .map((segment) => decodePointerSegment(segment));
}

export function getByPointer(value: unknown, pointer: string): unknown {
  const segments = parseJsonPointer(pointer);
  let current: unknown = value;
  for (const segment of segments) {
    if (Array.isArray(current)) {
      if (!/^(0|[1-9][0-9]*)$/.test(segment)) {
        throw new InvalidPathError(`JSON Pointer array index is invalid: ${pointer}`);
      }
      const index = Number(segment);
      if (index >= current.length) {
        throw new InvalidPathError(`JSON Pointer is out of range: ${pointer}`);
      }
      current = current[index];
      continue;
    }
    if (typeof current === 'object' && current !== null && !Array.isArray(current)) {
      const record = current as Record<string, unknown>;
      if (!Object.hasOwn(record, segment)) {
        throw new InvalidPathError(`JSON Pointer does not resolve: ${pointer}`);
      }
      current = record[segment];
      continue;
    }
    throw new InvalidPathError(`JSON Pointer cannot walk into a scalar: ${pointer}`);
  }
  return current;
}

export function formatEvidenceRef(relPath: string, pointer: string): string {
  return pointer.length === 0 ? relPath : `${relPath}#${pointer}`;
}
