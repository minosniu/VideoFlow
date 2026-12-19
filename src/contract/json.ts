import fs from 'node:fs';
import { InvalidPathError, VideoFlowError } from '../errors.js';

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function readJsonFile(filePath: string): unknown {
  let raw: string;
  try {
    raw = fs.readFileSync(filePath, 'utf8');
  } catch (cause) {
    throw new InvalidPathError(
      `Cannot read JSON file ${filePath}: ${cause instanceof Error ? cause.message : String(cause)}`,
    );
  }
  try {
    return JSON.parse(raw) as unknown;
  } catch (cause) {
    throw new VideoFlowError(
      `Invalid JSON in ${filePath}: ${cause instanceof Error ? cause.message : String(cause)}`,
      4,
      'VALIDATION',
      { cause },
    );
  }
}

export function requireRecord(value: unknown, label: string): Record<string, unknown> {
  if (!isRecord(value)) {
    throw new VideoFlowError(`${label} must be a JSON object.`, 4, 'VALIDATION');
  }
  return value;
}

export function requireString(record: Record<string, unknown>, key: string, label: string): string {
  const value = record[key];
  if (typeof value !== 'string' || value.length === 0) {
    throw new VideoFlowError(`${label}.${key} must be a non-empty string.`, 4, 'VALIDATION');
  }
  return value;
}

export function optionalString(
  record: Record<string, unknown>,
  key: string,
  label: string,
): string | undefined {
  const value = record[key];
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== 'string' || value.length === 0) {
    throw new VideoFlowError(`${label}.${key} must be a non-empty string when present.`, 4, 'VALIDATION');
  }
  return value;
}

export function requireNumber(record: Record<string, unknown>, key: string, label: string): number {
  const value = record[key];
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new VideoFlowError(`${label}.${key} must be a finite number.`, 4, 'VALIDATION');
  }
  return value;
}

export function requireBoolean(record: Record<string, unknown>, key: string, label: string): boolean {
  const value = record[key];
  if (typeof value !== 'boolean') {
    throw new VideoFlowError(`${label}.${key} must be a boolean.`, 4, 'VALIDATION');
  }
  return value;
}

export function requireArray(record: Record<string, unknown>, key: string, label: string): unknown[] {
  const value = record[key];
  if (!Array.isArray(value)) {
    throw new VideoFlowError(`${label}.${key} must be an array.`, 4, 'VALIDATION');
  }
  return value;
}

export function requireStringArray(
  record: Record<string, unknown>,
  key: string,
  label: string,
): string[] {
  return requireArray(record, key, label).map((item, index) => {
    if (typeof item !== 'string' || item.length === 0) {
      throw new VideoFlowError(`${label}.${key}[${index}] must be a non-empty string.`, 4, 'VALIDATION');
    }
    return item;
  });
}
