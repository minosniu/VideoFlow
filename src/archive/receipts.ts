import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { writeJsonDurable } from '../budget.js';
import {
  collectSecretLeaks,
  redactValue,
  validateReceipt,
} from '../contract/index.js';
import type { ReceiptRecord } from '../contract/types.js';
import { BlockedError, ReconciliationRequiredError } from '../errors.js';
import {
  appendLedgerEntry,
  clearUnsettled,
  markUnsettled,
  readUnsettled,
} from '../state/store.js';

export function receiptPath(repoDir: string, runId: string, opId: string): string {
  return path.join(repoDir, 'videoflow', 'receipts', runId, `${opId}.json`);
}

export function writeReceipt(repoDir: string, receipt: unknown): ReceiptRecord {
  const redacted = redactValue(receipt);
  const leaks = collectSecretLeaks(redacted);
  if (leaks.length > 0) {
    throw new BlockedError('RECEIPT_SECRET', leaks, `BLOCKED RECEIPT_SECRET: ${leaks.join(', ')}`);
  }
  const validated = validateReceipt(redacted);
  const filePath = receiptPath(repoDir, validated.runId, validated.opId);
  writeJsonDurable(filePath, validated);
  return validated;
}

export function readReceipt(repoDir: string, runId: string, opId: string): ReceiptRecord | null {
  const filePath = receiptPath(repoDir, runId, opId);
  if (!fs.existsSync(filePath)) {
    return null;
  }
  return validateReceipt(JSON.parse(fs.readFileSync(filePath, 'utf8')));
}

export function listReceipts(repoDir: string, runId: string): ReceiptRecord[] {
  const dir = path.join(repoDir, 'videoflow', 'receipts', runId);
  if (!fs.existsSync(dir)) {
    return [];
  }
  return fs
    .readdirSync(dir)
    .filter((name) => name.endsWith('.json'))
    .map((name) =>
      validateReceipt(JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'))),
    );
}

export function recordReceiptSideEffects(
  homeDir: string,
  projectId: string,
  receipt: ReceiptRecord,
): void {
  const costStatus = receipt.cost?.status ?? 'unknown';
  const reused = receipt.inputs.some((item) => item.contentId !== undefined) &&
    receipt.cost?.amountMillionths === 0 &&
    receipt.status === 'succeeded';
  appendLedgerEntry(homeDir, projectId, {
    opId: receipt.opId,
    runId: receipt.runId,
    provider: receipt.provider,
    account: receipt.account,
    transactionId: receipt.cost?.transactionId,
    amountMillionths: receipt.cost?.amountMillionths,
    costStatus,
    reused,
    contentId: receipt.outputs[0]?.contentId,
  });
  if (receipt.status === 'timeout' || costStatus === 'unsettled' || costStatus === 'unknown') {
    if (receipt.provider && receipt.provider !== 'local' && receipt.provider !== 'local-ffmpeg') {
      markUnsettled(homeDir, projectId, receipt.runId, receipt.opId);
    }
  } else {
    clearUnsettled(homeDir, projectId, receipt.runId, receipt.opId);
  }
}

export function assertNoUnfinishedReceipts(repoDir: string, runId: string): void {
  const unfinished = listReceipts(repoDir, runId)
    .filter((receipt) => receipt.status === 'started')
    .map((receipt) => receipt.opId);
  if (unfinished.length > 0) {
    throw new BlockedError(
      'RECEIPT_UNFINISHED',
      unfinished,
      `BLOCKED RECEIPT_UNFINISHED: ${unfinished.join(', ')}`,
    );
  }
}

export function assertReceiptsCoverMedia(
  repoDir: string,
  runId: string,
  mediaPaths: string[],
): void {
  const receipts = listReceipts(repoDir, runId);
  assertNoUnfinishedReceipts(repoDir, runId);
  const covered = new Set(
    receipts
      .filter((receipt) => receipt.status !== 'started')
      .flatMap((receipt) => receipt.outputs.map((item) => item.path)),
  );
  const missing = mediaPaths.filter((rel) => !covered.has(rel));
  if (missing.length > 0) {
    throw new BlockedError(
      'RECEIPT_MISSING',
      missing,
      `BLOCKED RECEIPT_MISSING: ${missing.join(', ')}`,
    );
  }
  const mediaSet = new Set(mediaPaths);
  const digestMismatches: string[] = [];
  for (const receipt of receipts) {
    if (receipt.status === 'started') continue;
    for (const out of receipt.outputs) {
      if (!mediaSet.has(out.path)) continue;
      const rawDigest =
        (out as { sha256?: unknown }).sha256 ??
        (typeof out.contentId === 'string' && out.contentId.startsWith('sha256:')
          ? out.contentId.slice('sha256:'.length)
          : undefined);
      // Compare only valid 64-char hex SHA-256 digests; ignore placeholders like "sha256:pending"
      if (typeof rawDigest === 'string' && /^[0-9a-f]{64}$/i.test(rawDigest)) {
        const fullPath = path.join(repoDir, out.path);
        if (fs.existsSync(fullPath)) {
          const actualSha = crypto.createHash('sha256').update(fs.readFileSync(fullPath)).digest('hex');
          if (actualSha.toLowerCase() !== rawDigest.toLowerCase()) {
            digestMismatches.push(out.path);
          }
        }
      }
    }
  }
  if (digestMismatches.length > 0) {
    throw new BlockedError(
      'RECEIPT_DIGEST_MISMATCH',
      digestMismatches,
      `BLOCKED RECEIPT_DIGEST_MISMATCH: ${digestMismatches.join(', ')}`,
    );
  }
  for (const receipt of receipts) {
    const leaks = collectSecretLeaks(receipt);
    if (leaks.length > 0) {
      throw new BlockedError(
        'RECEIPT_SECRET',
        leaks,
        `BLOCKED RECEIPT_SECRET: ${leaks.join(', ')}`,
      );
    }
  }
}

export function assertNoUnsettledPaidCalls(homeDir: string, projectId: string): void {
  const unsettled = readUnsettled(homeDir, projectId);
  if (unsettled.length > 0) {
    throw new ReconciliationRequiredError(unsettled);
  }
}
