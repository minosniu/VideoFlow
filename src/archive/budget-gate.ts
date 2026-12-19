import { parseCurrencyAmountToMillionths } from '../budget.js';
import type { AuthorizationRecord, ReceiptRecord } from '../contract/types.js';
import { BlockedError, ReconciliationRequiredError } from '../errors.js';
import {
  readLedger,
  readReservations,
  readUnsettled,
  releaseReservation,
  reservationKey,
  upsertReservation,
} from '../state/store.js';
import { listAllWorktreeReceipts } from './providers.js';

const LOCAL_PROVIDERS = new Set(['local', 'local-ffmpeg']);

export function isLocalProvider(provider: string | undefined): boolean {
  return provider !== undefined && LOCAL_PROVIDERS.has(provider);
}

function assertNonNegativeEstimate(amount: number, opId: string): number {
  if (!Number.isSafeInteger(amount) || amount < 0) {
    throw new BlockedError(
      'COST_UNKNOWN',
      [opId, String(amount)],
      `BLOCKED COST_UNKNOWN: estimate for ${opId} must be a non-negative integer of millionths`,
    );
  }
  return amount;
}

export function estimateMillionths(receipt: ReceiptRecord): number | null {
  if (receipt.cost?.currency !== undefined && receipt.cost.currency !== 'USD') {
    throw new BlockedError(
      'BUDGET_CURRENCY',
      [receipt.opId, receipt.cost.currency],
      `BLOCKED BUDGET_CURRENCY: ${receipt.opId} estimate currency ${receipt.cost.currency} is not USD`,
    );
  }
  if (receipt.cost?.status === 'known' && receipt.cost.amountMillionths !== undefined) {
    return assertNonNegativeEstimate(receipt.cost.amountMillionths, receipt.opId);
  }
  if (isLocalProvider(receipt.provider) && (receipt.cost === undefined || receipt.cost.status === 'known')) {
    return assertNonNegativeEstimate(receipt.cost?.amountMillionths ?? 0, receipt.opId);
  }
  return null;
}

function reservedKeys(homeDir: string, projectId: string): Set<string> {
  return new Set(
    readReservations(homeDir, projectId).map((item) => reservationKey(item.runId, item.opId)),
  );
}

function addKnownSpend(latest: Map<string, number>, key: string, amount: number, opId: string): void {
  latest.set(key, assertNonNegativeEstimate(amount, opId));
}

export function spentMillionths(homeDir: string, projectId: string, repoDir: string): number {
  const reserved = reservedKeys(homeDir, projectId);
  const latest = new Map<string, number>();
  for (const entry of readLedger(homeDir, projectId).entries) {
    const key = reservationKey(entry.runId, entry.opId);
    if (reserved.has(key)) {
      continue;
    }
    if (entry.costStatus === 'known') {
      if (entry.amountMillionths === undefined) {
        throw new BlockedError(
          'COST_UNKNOWN',
          [entry.opId],
          `BLOCKED COST_UNKNOWN: settled call ${entry.opId} has no known amount`,
        );
      }
      addKnownSpend(latest, key, entry.amountMillionths, entry.opId);
    }
  }
  for (const receipt of listAllWorktreeReceipts(repoDir)) {
    const key = reservationKey(receipt.runId, receipt.opId);
    if (receipt.status === 'started' || reserved.has(key) || latest.has(key)) {
      continue;
    }
    if (receipt.cost?.currency !== undefined && receipt.cost.currency !== 'USD') {
      throw new BlockedError(
        'BUDGET_CURRENCY',
        [receipt.opId, receipt.cost.currency],
        `BLOCKED BUDGET_CURRENCY: ${receipt.opId} settlement currency ${receipt.cost.currency} is not USD`,
      );
    }
    if (receipt.cost?.status === 'known') {
      if (receipt.cost.amountMillionths === undefined) {
        throw new BlockedError(
          'COST_UNKNOWN',
          [receipt.opId],
          `BLOCKED COST_UNKNOWN: settled call ${receipt.opId} has no known amount`,
        );
      }
      addKnownSpend(latest, key, receipt.cost.amountMillionths, receipt.opId);
    }
  }
  let total = 0;
  for (const amount of latest.values()) {
    total += amount;
  }
  return total;
}

export function reservedMillionths(
  homeDir: string,
  projectId: string,
  repoDir: string,
  exceptKey?: string,
): number {
  const reservations = readReservations(homeDir, projectId);
  const seen = new Set(reservations.map((item) => reservationKey(item.runId, item.opId)));
  let total = 0;
  for (const item of reservations) {
    if (reservationKey(item.runId, item.opId) !== exceptKey) {
      total += item.amountMillionths;
    }
  }
  for (const receipt of listAllWorktreeReceipts(repoDir)) {
    const key = reservationKey(receipt.runId, receipt.opId);
    if (receipt.status !== 'started' || seen.has(key) || key === exceptKey) {
      continue;
    }
    const estimate = estimateMillionths(receipt);
    if (estimate === null) {
      throw new BlockedError(
        'COST_UNKNOWN',
        [receipt.opId, receipt.provider ?? ''],
        `BLOCKED COST_UNKNOWN: started call ${receipt.opId} has no known estimate`,
      );
    }
    total += estimate;
  }
  return total;
}

export function assertBeginBudget(
  homeDir: string,
  projectId: string,
  repoDir: string,
  receipt: ReceiptRecord,
  authorization: AuthorizationRecord,
): number {
  const unsettled = [
    ...readUnsettled(homeDir, projectId),
    ...listAllWorktreeReceipts(repoDir)
      .filter((item) => {
        if (isLocalProvider(item.provider)) {
          return false;
        }
        const costStatus = item.cost?.status ?? 'unknown';
        return item.status === 'timeout' || costStatus === 'unsettled' || costStatus === 'unknown';
      })
      .map((item) => reservationKey(item.runId, item.opId)),
  ];
  if (unsettled.length > 0) {
    throw new ReconciliationRequiredError([...new Set(unsettled)]);
  }

  const estimate = estimateMillionths(receipt);
  if (estimate === null) {
    throw new BlockedError(
      'COST_UNKNOWN',
      [receipt.opId, receipt.provider ?? ''],
      `BLOCKED COST_UNKNOWN: paid call ${receipt.opId} has no known estimate`,
    );
  }

  if (authorization.budgetUsd === null) {
    return estimate;
  }

  const cap = parseCurrencyAmountToMillionths(authorization.budgetUsd);
  const spent = spentMillionths(homeDir, projectId, repoDir);
  const reserved = reservedMillionths(
    homeDir,
    projectId,
    repoDir,
    reservationKey(receipt.runId, receipt.opId),
  );
  const projected = spent + reserved + estimate;
  if (projected > cap) {
    throw new BlockedError(
      'BUDGET_EXCEEDED',
      [String(projected), String(cap)],
      `BLOCKED BUDGET_EXCEEDED: spent ${spent} + reserved ${reserved} + estimate ${estimate} exceeds authorized ${cap}`,
    );
  }
  return estimate;
}

export function reserveBeginBudget(
  homeDir: string,
  projectId: string,
  receipt: ReceiptRecord,
  amountMillionths: number,
): void {
  upsertReservation(homeDir, projectId, {
    opId: receipt.opId,
    runId: receipt.runId,
    amountMillionths,
  });
}

export function settleBeginBudget(
  homeDir: string,
  projectId: string,
  runId: string,
  opId: string,
): void {
  releaseReservation(homeDir, projectId, runId, opId);
}
