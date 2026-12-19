import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { InvalidIdError, LedgerCorruptError } from './errors.js';

export const DEFAULT_BUDGET_CURRENCY = 'CNY';
export const MILLIONTHS_PER_UNIT = 1_000_000;
export const CURRENCY_CODE_PATTERN = /^[A-Z]{3,6}$/;

function assertSafeNonNegativeMillionths(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new InvalidIdError(`${label} must be a non-negative safe integer of millionths.`);
  }
  return value;
}

/**
 * Parse a decimal currency string or number (e.g. "10", "2.5", 0.01) into
 * safe integer millionths, rounding up (Math.ceil) for conservative holds.
 */
export function parseCurrencyAmountToMillionths(input: string | number): number {
  const raw = typeof input === 'number' ? String(input) : input.trim();
  if (!/^\d+(?:\.\d{1,6})?$/.test(raw)) {
    if (!/^\d+(?:\.\d+)?$/.test(raw)) {
      throw new InvalidIdError(
        `Invalid currency amount "${raw}". Expected a non-negative decimal number.`,
      );
    }
    const parsed = Number(raw);
    if (!Number.isFinite(parsed) || parsed < 0) {
      throw new InvalidIdError(`Invalid currency amount "${raw}".`);
    }
    const scaled = Math.ceil(parsed * MILLIONTHS_PER_UNIT);
    return assertSafeNonNegativeMillionths(scaled, 'currency amount');
  }
  const [wholeStr, fracStr = ''] = raw.split('.');
  const paddedFrac = fracStr.padEnd(6, '0');
  const whole = Number(wholeStr);
  const frac = Number(paddedFrac);
  const total = whole * MILLIONTHS_PER_UNIT + frac;
  return assertSafeNonNegativeMillionths(total, 'currency amount');
}

export function formatMillionths(amount: number, currency?: string): string {
  const negative = amount < 0;
  const abs = Math.abs(Math.trunc(amount));
  const whole = Math.floor(abs / MILLIONTHS_PER_UNIT);
  const frac = abs % MILLIONTHS_PER_UNIT;
  let formatted: string;
  if (frac === 0) {
    formatted = `${whole}.00`;
  } else {
    const fracStr = String(frac).padStart(6, '0').replace(/0+$/, '');
    formatted = `${whole}.${fracStr.length < 2 ? fracStr.padEnd(2, '0') : fracStr}`;
  }
  const signed = negative ? `-${formatted}` : formatted;
  return currency ? `${signed} ${currency}` : signed;
}

function fsyncDirBestEffort(dirPath: string): void {
  let fd: number | undefined;
  try {
    fd = fs.openSync(dirPath, 'r');
    fs.fsyncSync(fd);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code !== 'EINVAL' && code !== 'EBADF' && code !== 'EPERM' && code !== 'EACCES') {
      throw err;
    }
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore close error
      }
    }
  }
}

export function writeJsonDurable(filePath: string, data: unknown): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const content = `${JSON.stringify(data, null, 2)}\n`;
  const tmpPath = `${filePath}.tmp-${process.pid}-${randomUUID()}`;
  let fd: number | undefined;
  try {
    fd = fs.openSync(tmpPath, 'w', 0o600);
    fs.writeFileSync(fd, content, 'utf8');
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    fs.renameSync(tmpPath, filePath);
    fsyncDirBestEffort(dir);
  } catch (err) {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore
      }
    }
    try {
      if (fs.existsSync(tmpPath)) {
        fs.unlinkSync(tmpPath);
      }
    } catch {
      // ignore
    }
    throw new LedgerCorruptError(
      filePath,
      `Failed to durably write ${filePath}: ${err instanceof Error ? err.message : String(err)}`,
      { cause: err },
    );
  }
}
