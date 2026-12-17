import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  BudgetExceededError,
  InvalidIdError,
  LedgerCorruptError,
  PriceUnknownError,
  ReconciliationRequiredError,
} from './errors.js';
import type {
  CasDigest,
  IncrementalBudgetItem,
  IncrementalBudgetSummary,
} from './types.js';

export const BUDGET_POLICY_REL = '.vf/budget-policy.json';
export const COST_LEDGER_REL = '.vf/cost-ledger.json';
export const DEFAULT_BUDGET_CURRENCY = 'CNY';
export const MILLIONTHS_PER_UNIT = 1_000_000;

export const CURRENCY_CODE_PATTERN = /^[A-Z]{3,6}$/;

export type AttemptStatus =
  | 'reserved'
  | 'dispatching'
  | 'settled'
  | 'released'
  | 'reconciliation_required';

export type CostPricingStatus = 'estimated' | 'actual' | 'unknown';

export interface CostUsage {
  unit: string;
  quantity: number;
}

export interface BudgetPolicy {
  version: 1;
  currency: string;
  limit: number | null; // safe integer millionths; null = uncapped
  updatedAt: string;
}

export interface CostAttemptRecord {
  attemptId: string;
  idempotencyKey: string;
  projectId: string;
  operation: string;
  stage?: string;
  nodeId?: string;
  shotId?: string;
  inputHash: CasDigest;
  provider: string;
  model: string;
  usage: CostUsage | null;
  unitRate: number | null; // safe integer millionths per unit
  currency: string;
  estimatedAmount: number | null; // safe integer millionths
  actualAmount: number | null; // safe integer millionths
  amount: number | null; // effective amount (actual ?? estimated)
  pricingStatus: CostPricingStatus;
  status: AttemptStatus;
  deduplicatable?: boolean;
  createdAt: string;
  updatedAt: string;
  settledAt?: string;
  releasedAt?: string;
  reconciledAt?: string;
  reconcileReason?: string;
  errorCode?: string;
}

export interface CostLedger {
  version: 1;
  updatedAt: string;
  attempts: CostAttemptRecord[];
}

export interface CostQuoteInput {
  projectId: string;
  operation: string;
  stage?: string;
  nodeId?: string;
  shotId?: string;
  inputHash: CasDigest;
  metadata?: Record<string, unknown>;
}

export interface CostQuote {
  provider: string;
  model: string;
  currency: string;
  usage: CostUsage | null;
  unitRate: number | null; // millionths per unit
  estimate: number | null; // millionths, null = unknown
  deduplicatable?: boolean;
}

export interface ProviderLookupResult {
  state: 'settled' | 'not_found' | 'pending' | 'unknown';
  actualAmount?: number | null;
  usage?: CostUsage | null;
  unitRate?: number | null;
  currency?: string;
  pricingStatus?: CostPricingStatus;
  result?: unknown;
}

export interface CostProviderAdapter {
  quote(input: CostQuoteInput): CostQuote;
  lookup?(
    idempotencyKey: string,
    attempt: CostAttemptRecord,
  ): Promise<ProviderLookupResult> | ProviderLookupResult;
}

export interface CurrencyCostTotals {
  currency: string;
  spent: number;
  reserved: number;
  unknownCount: number;
  settledCount: number;
  releasedCount: number;
  reconciliationRequiredCount: number;
  totalAttempts: number;
}

export interface ProjectCostSummary {
  policy: BudgetPolicy;
  totalsByCurrency: Record<string, CurrencyCostTotals>;
  attempts: CostAttemptRecord[];
}

export interface ReconcileAttemptInput {
  attemptId: string;
  resolution: 'charged' | 'not-charged';
  actualAmount?: number; // millionths; defaults to estimatedAmount when charged
  reason?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function assertSafeNonNegativeMillionths(value: number, label = 'amount'): number {
  if (
    typeof value !== 'number' ||
    !Number.isSafeInteger(value) ||
    value < 0
  ) {
    throw new InvalidIdError(
      `Invalid ${label}: expected non-negative safe integer millionths, got ${String(value)}.`,
    );
  }
  return value;
}

export function normalizeCurrency(currency: string): string {
  const upper = currency.trim().toUpperCase();
  if (!CURRENCY_CODE_PATTERN.test(upper)) {
    throw new InvalidIdError(
      `Invalid currency "${currency}". Use 3-6 uppercase letters (e.g. CNY, USD).`,
    );
  }
  return upper;
}

/**
 * Parse a decimal currency string or number (e.g. "10", "2.5", 0.01) into
 * safe integer millionths, rounding up (Math.ceil) for conservative holds.
 */
export function parseCurrencyAmountToMillionths(input: string | number): number {
  const raw = typeof input === 'number' ? String(input) : input.trim();
  if (!/^\d+(?:\.\d{1,6})?$/.test(raw)) {
    // Allow > 6 decimals by rounding up if strictly positive numeric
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

export function budgetPolicyPath(projectDir: string): string {
  return path.join(projectDir, BUDGET_POLICY_REL);
}

export function costLedgerPath(projectDir: string): string {
  return path.join(projectDir, COST_LEDGER_REL);
}

export function defaultBudgetPolicy(): BudgetPolicy {
  return {
    version: 1,
    currency: DEFAULT_BUDGET_CURRENCY,
    limit: null,
    updatedAt: new Date(0).toISOString(),
  };
}

export function loadBudgetPolicy(projectDir: string): BudgetPolicy {
  const filePath = budgetPolicyPath(projectDir);
  if (!fs.existsSync(filePath)) {
    return defaultBudgetPolicy();
  }
  let raw: string;
  try {
    raw = fs.readFileSync(filePath, 'utf8');
  } catch (err) {
    throw new LedgerCorruptError(filePath, undefined, { cause: err });
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new LedgerCorruptError(filePath, `Budget policy JSON is corrupt: ${filePath}`, {
      cause: err,
    });
  }
  if (!isRecord(parsed) || parsed.version !== 1) {
    throw new LedgerCorruptError(filePath, `Budget policy schema is invalid: ${filePath}`);
  }
  if (typeof parsed.currency !== 'string' || !CURRENCY_CODE_PATTERN.test(parsed.currency)) {
    throw new LedgerCorruptError(filePath, `Budget policy currency is invalid: ${filePath}`);
  }
  if (
    parsed.limit !== null &&
    (typeof parsed.limit !== 'number' || !Number.isSafeInteger(parsed.limit) || parsed.limit < 0)
  ) {
    throw new LedgerCorruptError(filePath, `Budget policy limit is invalid: ${filePath}`);
  }
  if (typeof parsed.updatedAt !== 'string') {
    throw new LedgerCorruptError(filePath, `Budget policy updatedAt is invalid: ${filePath}`);
  }
  return {
    version: 1,
    currency: parsed.currency,
    limit: parsed.limit,
    updatedAt: parsed.updatedAt,
  };
}

export function saveBudgetPolicy(projectDir: string, policy: BudgetPolicy): BudgetPolicy {
  const normalized: BudgetPolicy = {
    version: 1,
    currency: normalizeCurrency(policy.currency),
    limit:
      policy.limit === null
        ? null
        : assertSafeNonNegativeMillionths(policy.limit, 'budget limit'),
    updatedAt: policy.updatedAt || new Date().toISOString(),
  };
  writeJsonDurable(budgetPolicyPath(projectDir), normalized);
  return normalized;
}

const VALID_ATTEMPT_STATUSES = new Set<AttemptStatus>([
  'reserved',
  'dispatching',
  'settled',
  'released',
  'reconciliation_required',
]);

const VALID_PRICING_STATUSES = new Set<CostPricingStatus>([
  'estimated',
  'actual',
  'unknown',
]);

function validateAttemptRecord(value: unknown, source: string): CostAttemptRecord {
  if (!isRecord(value)) {
    throw new LedgerCorruptError(source, `Cost ledger attempt entry is not an object: ${source}`);
  }
  if (
    typeof value.attemptId !== 'string' ||
    typeof value.idempotencyKey !== 'string' ||
    typeof value.projectId !== 'string' ||
    typeof value.operation !== 'string' ||
    typeof value.inputHash !== 'string' ||
    typeof value.provider !== 'string' ||
    typeof value.model !== 'string' ||
    typeof value.currency !== 'string' ||
    !CURRENCY_CODE_PATTERN.test(value.currency) ||
    typeof value.createdAt !== 'string' ||
    typeof value.updatedAt !== 'string'
  ) {
    throw new LedgerCorruptError(source, `Cost ledger attempt has invalid string fields: ${source}`);
  }
  if (!VALID_ATTEMPT_STATUSES.has(value.status as AttemptStatus)) {
    throw new LedgerCorruptError(source, `Cost ledger attempt has invalid status: ${source}`);
  }
  if (!VALID_PRICING_STATUSES.has(value.pricingStatus as CostPricingStatus)) {
    throw new LedgerCorruptError(source, `Cost ledger attempt has invalid pricingStatus: ${source}`);
  }
  for (const numField of ['estimatedAmount', 'actualAmount', 'amount', 'unitRate'] as const) {
    const v = value[numField];
    if (v !== null && (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 0)) {
      throw new LedgerCorruptError(
        source,
        `Cost ledger attempt has invalid ${numField}: ${source}`,
      );
    }
  }
  return value as unknown as CostAttemptRecord;
}

export function loadCostLedger(projectDir: string): CostLedger {
  const filePath = costLedgerPath(projectDir);
  if (!fs.existsSync(filePath)) {
    return {
      version: 1,
      updatedAt: new Date(0).toISOString(),
      attempts: [],
    };
  }
  let raw: string;
  try {
    raw = fs.readFileSync(filePath, 'utf8');
  } catch (err) {
    throw new LedgerCorruptError(filePath, undefined, { cause: err });
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new LedgerCorruptError(filePath, `Cost ledger JSON is corrupt: ${filePath}`, {
      cause: err,
    });
  }
  if (!isRecord(parsed) || parsed.version !== 1 || !Array.isArray(parsed.attempts)) {
    throw new LedgerCorruptError(filePath, `Cost ledger schema is invalid: ${filePath}`);
  }
  const attempts = parsed.attempts.map((item) => validateAttemptRecord(item, filePath));
  return {
    version: 1,
    updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : new Date(0).toISOString(),
    attempts,
  };
}

export function saveCostLedger(projectDir: string, ledger: CostLedger): CostLedger {
  const next: CostLedger = {
    version: 1,
    updatedAt: new Date().toISOString(),
    attempts: ledger.attempts,
  };
  writeJsonDurable(costLedgerPath(projectDir), next);
  return next;
}

export function isOutstandingHold(status: AttemptStatus): boolean {
  return status === 'reserved' || status === 'dispatching' || status === 'reconciliation_required';
}

export function summarizeLedgerByCurrency(ledger: CostLedger): Record<string, CurrencyCostTotals> {
  const byCurrency: Record<string, CurrencyCostTotals> = {};
  for (const attempt of ledger.attempts) {
    let bucket = byCurrency[attempt.currency];
    if (!bucket) {
      bucket = {
        currency: attempt.currency,
        spent: 0,
        reserved: 0,
        unknownCount: 0,
        settledCount: 0,
        releasedCount: 0,
        reconciliationRequiredCount: 0,
        totalAttempts: 0,
      };
      byCurrency[attempt.currency] = bucket;
    }
    bucket.totalAttempts += 1;
    if (attempt.status === 'settled') {
      bucket.settledCount += 1;
      if (attempt.pricingStatus === 'unknown' || attempt.amount === null) {
        bucket.unknownCount += 1;
      } else {
        bucket.spent += attempt.amount;
      }
    } else if (isOutstandingHold(attempt.status)) {
      if (attempt.status === 'reconciliation_required') {
        bucket.reconciliationRequiredCount += 1;
      }
      if (attempt.pricingStatus === 'unknown' || attempt.estimatedAmount === null) {
        bucket.unknownCount += 1;
      } else {
        bucket.reserved += attempt.estimatedAmount;
      }
    } else if (attempt.status === 'released') {
      bucket.releasedCount += 1;
    }
  }
  return byCurrency;
}

export function getProjectCostSummary(projectDir: string): ProjectCostSummary {
  const policy = loadBudgetPolicy(projectDir);
  const ledger = loadCostLedger(projectDir);
  return {
    policy,
    totalsByCurrency: summarizeLedgerByCurrency(ledger),
    attempts: ledger.attempts,
  };
}

export function evaluateBudgetSummary(params: {
  policy: BudgetPolicy;
  ledger: CostLedger;
  items: Array<{
    nodeId: string;
    quote: CostQuote | null; // null = reused / no call
  }>;
  blockingReconciliation?: boolean;
}): IncrementalBudgetSummary {
  const { policy, ledger, items, blockingReconciliation } = params;
  const totals = summarizeLedgerByCurrency(ledger)[policy.currency];
  const spent = totals?.spent ?? 0;
  const reserved = totals?.reserved ?? 0;
  const available = policy.limit === null ? null : Math.max(0, policy.limit - spent - reserved);

  let estimateSum = 0;
  let hasUnknownEstimate = false;
  let hasCurrencyMismatch = false;
  const budgetItems: IncrementalBudgetItem[] = [];

  for (const entry of items) {
    if (entry.quote === null) {
      budgetItems.push({ nodeId: entry.nodeId, estimate: 0 });
      continue;
    }
    const q = entry.quote;
    if (q.estimate === null) {
      hasUnknownEstimate = true;
      budgetItems.push({ nodeId: entry.nodeId, estimate: null });
      continue;
    }
    const rounded = Math.ceil(q.estimate);
    if (q.currency !== policy.currency && rounded > 0) {
      hasCurrencyMismatch = true;
      budgetItems.push({ nodeId: entry.nodeId, estimate: null });
      continue;
    }
    budgetItems.push({ nodeId: entry.nodeId, estimate: rounded });
    estimateSum += rounded;
  }

  const estimate = hasUnknownEstimate || hasCurrencyMismatch ? null : estimateSum;

  const hasReconciliationBlock =
    blockingReconciliation === true ||
    ledger.attempts.some(
      (a) =>
        a.status === 'reconciliation_required' &&
        (policy.limit !== null || (a.estimatedAmount !== null && a.estimatedAmount > 0)),
    );

  let allowed = true;
  let code: string | null = null;

  if (hasReconciliationBlock) {
    allowed = false;
    code = 'RECONCILIATION_REQUIRED';
  } else if (policy.limit !== null) {
    if (estimate === null) {
      allowed = false;
      code = 'PRICE_UNKNOWN';
    } else if (spent + reserved + estimate > policy.limit) {
      allowed = false;
      code = 'BUDGET_EXCEEDED';
    }
  }

  return {
    currency: policy.currency,
    limit: policy.limit,
    spent,
    reserved,
    available,
    estimate,
    allowed,
    code,
    items: budgetItems,
  };
}

export function createDefaultCostProviderAdapter(defaultCurrency = DEFAULT_BUDGET_CURRENCY): CostProviderAdapter {
  return {
    quote(input: CostQuoteInput): CostQuote {
      if (input.operation.startsWith('agent:')) {
        const model =
          typeof input.metadata?.agentCmd === 'string' && input.metadata.agentCmd.length > 0
            ? input.metadata.agentCmd
            : 'agent-cli';
        return {
          provider: 'agent-cli',
          model,
          currency: defaultCurrency,
          usage: null,
          unitRate: null,
          estimate: null,
          deduplicatable: false,
        };
      }
      return {
        provider: 'local-builtin',
        model: input.operation,
        currency: defaultCurrency,
        usage: { unit: 'call', quantity: 1 },
        unitRate: 0,
        estimate: 0,
        deduplicatable: true,
      };
    },
  };
}

export function findPriorAttempts(
  ledger: CostLedger,
  key: {
    projectId: string;
    operation: string;
    nodeId?: string;
    inputHash: CasDigest;
  },
): CostAttemptRecord[] {
  return ledger.attempts.filter(
    (a) =>
      a.projectId === key.projectId &&
      a.operation === key.operation &&
      a.nodeId === key.nodeId &&
      a.inputHash === key.inputHash,
  );
}

/**
 * Recover interrupted attempts across restarts before planning or admitting new work.
 * - `reserved` (provably unsent) -> released
 * - `dispatching` -> query provider by idempotencyKey if supported; settle on settled,
 *   release on proven not_found, otherwise transition to `reconciliation_required`
 *   while retaining the hold.
 */
export async function recoverLedgerAttempts(
  projectDir: string,
  adapter?: CostProviderAdapter,
): Promise<{
  ledger: CostLedger;
  releasedIds: string[];
  settledIds: string[];
  reconciliationRequiredIds: string[];
}> {
  const ledger = loadCostLedger(projectDir);
  const releasedIds: string[] = [];
  const settledIds: string[] = [];
  const reconciliationRequiredIds: string[] = [];
  let mutated = false;
  const now = new Date().toISOString();

  for (const attempt of ledger.attempts) {
    if (attempt.status === 'reserved') {
      attempt.status = 'released';
      attempt.releasedAt = now;
      attempt.updatedAt = now;
      releasedIds.push(attempt.attemptId);
      mutated = true;
    } else if (attempt.status === 'dispatching') {
      if (adapter?.lookup) {
        const lookup = await adapter.lookup(attempt.idempotencyKey, attempt);
        if (lookup.state === 'settled') {
          const actual =
            lookup.actualAmount !== undefined ? lookup.actualAmount : attempt.estimatedAmount;
          attempt.status = 'settled';
          attempt.actualAmount = actual;
          attempt.amount = actual;
          if (lookup.usage !== undefined) attempt.usage = lookup.usage;
          if (lookup.unitRate !== undefined) attempt.unitRate = lookup.unitRate;
          if (lookup.currency !== undefined) attempt.currency = lookup.currency;
          attempt.pricingStatus =
            lookup.pricingStatus ?? (actual !== null ? 'actual' : 'unknown');
          attempt.settledAt = now;
          attempt.updatedAt = now;
          settledIds.push(attempt.attemptId);
          mutated = true;
          continue;
        }
        if (lookup.state === 'not_found') {
          attempt.status = 'released';
          attempt.releasedAt = now;
          attempt.updatedAt = now;
          releasedIds.push(attempt.attemptId);
          mutated = true;
          continue;
        }
      }
      attempt.status = 'reconciliation_required';
      attempt.updatedAt = now;
      reconciliationRequiredIds.push(attempt.attemptId);
      mutated = true;
    }
  }

  if (mutated) {
    saveCostLedger(projectDir, ledger);
  }

  return { ledger, releasedIds, settledIds, reconciliationRequiredIds };
}

export function createReservationAttempt(params: {
  projectId: string;
  operation: string;
  stage?: string;
  nodeId?: string;
  shotId?: string;
  inputHash: CasDigest;
  quote: CostQuote;
}): CostAttemptRecord {
  const now = new Date().toISOString();
  const attemptId = `att-${randomUUID()}`;
  const est = params.quote.estimate === null ? null : Math.ceil(params.quote.estimate);
  return {
    attemptId,
    idempotencyKey: attemptId,
    projectId: params.projectId,
    operation: params.operation,
    ...(params.stage !== undefined ? { stage: params.stage } : {}),
    ...(params.nodeId !== undefined ? { nodeId: params.nodeId } : {}),
    ...(params.shotId !== undefined ? { shotId: params.shotId } : {}),
    inputHash: params.inputHash,
    provider: params.quote.provider,
    model: params.quote.model,
    usage: params.quote.usage,
    unitRate: params.quote.unitRate,
    currency: normalizeCurrency(params.quote.currency),
    estimatedAmount: est,
    actualAmount: null,
    amount: est,
    pricingStatus: est === null ? 'unknown' : 'estimated',
    status: 'reserved',
    ...(params.quote.deduplicatable !== undefined
      ? { deduplicatable: params.quote.deduplicatable }
      : {}),
    createdAt: now,
    updatedAt: now,
  };
}

export function markAttemptDispatching(
  projectDir: string,
  ledger: CostLedger,
  attemptId: string,
): CostAttemptRecord {
  const attempt = ledger.attempts.find((a) => a.attemptId === attemptId);
  if (!attempt) {
    throw new LedgerCorruptError(
      costLedgerPath(projectDir),
      `Attempt "${attemptId}" not found in cost ledger.`,
    );
  }
  attempt.status = 'dispatching';
  attempt.updatedAt = new Date().toISOString();
  saveCostLedger(projectDir, ledger);
  return attempt;
}

export function settleAttempt(
  projectDir: string,
  ledger: CostLedger,
  attemptId: string,
  actual?: {
    actualAmount?: number | null;
    usage?: CostUsage | null;
    unitRate?: number | null;
    currency?: string;
    pricingStatus?: CostPricingStatus;
  },
): CostAttemptRecord {
  const attempt = ledger.attempts.find((a) => a.attemptId === attemptId);
  if (!attempt) {
    throw new LedgerCorruptError(
      costLedgerPath(projectDir),
      `Attempt "${attemptId}" not found in cost ledger.`,
    );
  }
  const now = new Date().toISOString();
  const resolvedActual =
    actual?.actualAmount !== undefined
      ? actual.actualAmount
      : attempt.estimatedAmount;
  attempt.status = 'settled';
  attempt.actualAmount = resolvedActual;
  attempt.amount = resolvedActual;
  if (actual?.usage !== undefined) attempt.usage = actual.usage;
  if (actual?.unitRate !== undefined) attempt.unitRate = actual.unitRate;
  if (actual?.currency !== undefined) attempt.currency = normalizeCurrency(actual.currency);
  attempt.pricingStatus =
    actual?.pricingStatus ??
    (actual?.actualAmount !== undefined && actual.actualAmount !== null
      ? 'actual'
      : resolvedActual === null
        ? 'unknown'
        : 'estimated');
  attempt.settledAt = now;
  attempt.updatedAt = now;
  saveCostLedger(projectDir, ledger);
  return attempt;
}

export function releaseAttempt(
  projectDir: string,
  ledger: CostLedger,
  attemptId: string,
  errorCode?: string,
): CostAttemptRecord {
  const attempt = ledger.attempts.find((a) => a.attemptId === attemptId);
  if (!attempt) {
    throw new LedgerCorruptError(
      costLedgerPath(projectDir),
      `Attempt "${attemptId}" not found in cost ledger.`,
    );
  }
  if (attempt.status === 'settled' || attempt.status === 'released') {
    return attempt;
  }
  const now = new Date().toISOString();
  attempt.status = 'released';
  attempt.releasedAt = now;
  attempt.updatedAt = now;
  if (errorCode !== undefined) attempt.errorCode = errorCode;
  saveCostLedger(projectDir, ledger);
  return attempt;
}

export function markAttemptReconciliationRequired(
  projectDir: string,
  ledger: CostLedger,
  attemptId: string,
  errorCode?: string,
): CostAttemptRecord {
  const attempt = ledger.attempts.find((a) => a.attemptId === attemptId);
  if (!attempt) {
    throw new LedgerCorruptError(
      costLedgerPath(projectDir),
      `Attempt "${attemptId}" not found in cost ledger.`,
    );
  }
  const now = new Date().toISOString();
  attempt.status = 'reconciliation_required';
  attempt.updatedAt = now;
  if (errorCode !== undefined) attempt.errorCode = errorCode;
  saveCostLedger(projectDir, ledger);
  return attempt;
}

export function reconcileAttemptRecord(
  projectDir: string,
  input: ReconcileAttemptInput,
): CostAttemptRecord {
  const ledger = loadCostLedger(projectDir);
  const attempt = ledger.attempts.find((a) => a.attemptId === input.attemptId);
  if (!attempt) {
    throw new InvalidIdError(`Attempt "${input.attemptId}" was not found in the cost ledger.`);
  }
  if (attempt.status === 'settled' || attempt.status === 'released') {
    // Idempotent repeated reconciliation if resolution matches
    if (
      (input.resolution === 'charged' && attempt.status === 'settled') ||
      (input.resolution === 'not-charged' && attempt.status === 'released')
    ) {
      return attempt;
    }
    throw new InvalidIdError(
      `Attempt "${input.attemptId}" is already finalized with status "${attempt.status}".`,
    );
  }
  const now = new Date().toISOString();
  attempt.reconciledAt = now;
  attempt.reconcileReason = input.reason ?? `manual:${input.resolution}`;
  attempt.updatedAt = now;

  if (input.resolution === 'not-charged') {
    attempt.status = 'released';
    attempt.releasedAt = now;
  } else {
    const amount =
      input.actualAmount !== undefined
        ? assertSafeNonNegativeMillionths(input.actualAmount, 'actualAmount')
        : attempt.estimatedAmount;
    attempt.status = 'settled';
    attempt.actualAmount = amount;
    attempt.amount = amount;
    attempt.pricingStatus = amount !== null ? 'actual' : 'unknown';
    attempt.settledAt = now;
  }

  saveCostLedger(projectDir, ledger);
  return attempt;
}

export function throwBudgetBlockedError(
  summary: IncrementalBudgetSummary,
  context?: { nodeId?: string; step?: string; shotId?: string; attemptId?: string },
): never {
  const details = {
    budget: summary,
    ...(context?.nodeId !== undefined ? { nodeId: context.nodeId } : {}),
    ...(context?.step !== undefined ? { step: context.step } : {}),
    ...(context?.shotId !== undefined ? { shotId: context.shotId } : {}),
    ...(context?.attemptId !== undefined ? { attemptId: context.attemptId } : {}),
  };
  if (summary.code === 'RECONCILIATION_REQUIRED') {
    throw new ReconciliationRequiredError(
      `Execution blocked: prior attempt requires reconciliation before resubmission.`,
      details,
    );
  }
  if (summary.code === 'PRICE_UNKNOWN') {
    throw new PriceUnknownError(
      `Execution blocked: price is unknown or currency is incompatible while budget cap is active.`,
      details,
    );
  }
  throw new BudgetExceededError(
    `Execution blocked: estimated cost (${summary.estimate === null ? 'unknown' : formatMillionths(summary.estimate, summary.currency)}) exceeds available budget (${summary.available === null ? 'uncapped' : formatMillionths(summary.available, summary.currency)}).`,
    details,
  );
}
