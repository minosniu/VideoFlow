import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { BlockedError, EXIT_CODE, VideoFlowError } from './errors.js';
import { assertProjectId } from './paths.js';

export interface SaveCheckOptions {
  projectId?: string;
  budgetCapMillionths?: number;
  homeDir?: string;
}

interface ReceiptRecord {
  status?: unknown;
  opId?: unknown;
  runId?: unknown;
  projectId?: unknown;
  provider?: unknown;
  cost?: {
    status?: unknown;
  };
}

function collectJsonFiles(dir: string, out: string[] = []): string[] {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return out;
    }
    throw err;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      collectJsonFiles(full, out);
    } else if (entry.isFile() && entry.name.endsWith('.json')) {
      out.push(full);
    }
  }
  return out;
}

function readJsonArray(filePath: string): Array<Record<string, unknown>> {
  let raw: string;
  try {
    raw = fs.readFileSync(filePath, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return [];
    }
    throw err;
  }
  const parsed = JSON.parse(raw) as unknown;
  if (Array.isArray(parsed)) {
    return parsed as Array<Record<string, unknown>>;
  }
  if (parsed && typeof parsed === 'object') {
    const obj = parsed as Record<string, unknown>;
    if (Array.isArray(obj.entries)) return obj.entries as Array<Record<string, unknown>>;
    if (Array.isArray(obj.items)) return obj.items as Array<Record<string, unknown>>;
    if (Array.isArray(obj.reservations)) return obj.reservations as Array<Record<string, unknown>>;
  }
  return [];
}

function entryKey(entry: Record<string, unknown>, fallbackIdx: number): string {
  const runId = typeof entry.runId === 'string' ? entry.runId : '';
  const opId = typeof entry.opId === 'string' ? entry.opId : '';
  if (runId || opId) {
    return `${runId}/${opId}`;
  }
  return `__idx_${fallbackIdx}`;
}

function entryAmountMillionths(entry: Record<string, unknown>): number {
  const v = entry.amountMillionths ?? entry.costMillionths ?? entry.reservedMillionths ?? 0;
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 0;
}

export function checkReceiptsAndBudget(repoDir: string, opts: SaveCheckOptions = {}): void {
  const hasProject = opts.projectId !== undefined;
  const hasCap = opts.budgetCapMillionths !== undefined;
  if (hasProject !== hasCap) {
    throw new VideoFlowError(
      'Both --project and --budget-cap-millionths must be provided together.',
      EXIT_CODE.VALIDATION,
      'VALIDATION',
    );
  }
  if (hasProject && hasCap) {
    assertProjectId(opts.projectId!);
    if (
      !Number.isSafeInteger(opts.budgetCapMillionths) ||
      opts.budgetCapMillionths! < 0
    ) {
      throw new VideoFlowError(
        '--budget-cap-millionths must be a non-negative safe integer.',
        EXIT_CODE.VALIDATION,
        'VALIDATION',
      );
    }
  }

  const receiptsDir = path.join(repoDir, 'videoflow', 'receipts');
  const files = collectJsonFiles(receiptsDir).sort();

  const corrupt: string[] = [];
  const unsettled: string[] = [];
  const costUnknown: string[] = [];

  for (const file of files) {
    const rel = path.relative(repoDir, file).split(path.sep).join('/');
    let parsed: ReceiptRecord;
    try {
      parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as ReceiptRecord;
    } catch {
      corrupt.push(rel);
      continue;
    }
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      typeof parsed.status !== 'string' ||
      typeof parsed.opId !== 'string' ||
      typeof parsed.runId !== 'string' ||
      !parsed.status ||
      !parsed.opId ||
      !parsed.runId
    ) {
      corrupt.push(rel);
      continue;
    }
    if (hasProject && parsed.projectId !== opts.projectId) {
      throw new VideoFlowError(
        `Receipt ${rel} has projectId "${String(parsed.projectId ?? '')}", expected "${opts.projectId}".`,
        EXIT_CODE.VALIDATION,
        'VALIDATION',
      );
    }
    if (parsed.status === 'started' || parsed.status === 'timeout') {
      unsettled.push(rel);
    }
    const provider = typeof parsed.provider === 'string' ? parsed.provider.toLowerCase() : '';
    const costStatus = typeof parsed.cost?.status === 'string' ? parsed.cost.status.toLowerCase() : '';
    if (provider !== 'local' && (costStatus === 'unknown' || costStatus === 'unsettled')) {
      costUnknown.push(rel);
    }
  }

  if (corrupt.length > 0) {
    throw new BlockedError('RECEIPT_CORRUPT', corrupt);
  }
  if (unsettled.length > 0) {
    throw new BlockedError('RECEIPT_UNSETTLED', unsettled);
  }
  if (costUnknown.length > 0) {
    throw new BlockedError('COST_UNKNOWN', costUnknown);
  }

  if (!hasProject || !hasCap) {
    return;
  }

  const homeDir = opts.homeDir ?? process.env.VIDEOFLOW_HOME ?? path.join(os.homedir(), '.videoflow');
  const projectDir = path.join(homeDir, 'projects', opts.projectId!);
  const ledger = readJsonArray(path.join(projectDir, 'ledger.json'));
  const reservations = readJsonArray(path.join(projectDir, 'reservations.json'));

  const spentByKey = new Map<string, number>();
  ledger.forEach((entry, i) => {
    const key = entryKey(entry, i);
    spentByKey.set(key, entryAmountMillionths(entry));
  });
  let spentMillionths = 0;
  for (const amt of spentByKey.values()) {
    spentMillionths += amt;
  }

  const reservedByKey = new Map<string, number>();
  reservations.forEach((entry, i) => {
    const key = entryKey(entry, i);
    if (spentByKey.has(key)) {
      return;
    }
    reservedByKey.set(key, entryAmountMillionths(entry));
  });
  let reservedMillionths = 0;
  for (const amt of reservedByKey.values()) {
    reservedMillionths += amt;
  }

  if (spentMillionths + reservedMillionths > opts.budgetCapMillionths!) {
    throw new BlockedError(
      'BUDGET_EXCEEDED',
      [opts.projectId!],
      `Budget exceeded for ${opts.projectId}: spent=${spentMillionths} reserved=${reservedMillionths} cap=${opts.budgetCapMillionths}`,
    );
  }
}
