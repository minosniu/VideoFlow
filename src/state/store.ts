import fs from 'node:fs';
import path from 'node:path';
import { writeJsonDurable } from '../budget.js';
import { BlockedError } from '../errors.js';
import {
  generationPath,
  ledgerPath,
  projectStateDir,
  reservationsPath,
  tasksDir,
  unsettledPath,
} from './paths.js';

export interface GenerationRecord {
  generation: number;
  updatedAt: string;
}

export interface TaskRecord {
  taskId: string;
  archiveTaskId: string;
  runId: string;
  digest: string;
  snapshotSha: string;
  retryCount: number;
  stage: string;
}

export interface LedgerEntry {
  opId: string;
  runId: string;
  provider?: string;
  account?: string;
  transactionId?: string;
  amountMillionths?: number;
  costStatus: 'known' | 'unknown' | 'unsettled';
  reused: boolean;
  contentId?: string;
}

export interface LedgerRecord {
  entries: LedgerEntry[];
}

export interface BudgetReservation {
  opId: string;
  runId: string;
  amountMillionths: number;
}

export interface ReservationRecord {
  reservations: BudgetReservation[];
}

function readJson<T>(filePath: string, fallback: T): T {
  if (!fs.existsSync(filePath)) {
    return fallback;
  }
  return JSON.parse(fs.readFileSync(filePath, 'utf8')) as T;
}

export function ensureProjectState(homeDir: string, projectId: string): void {
  fs.mkdirSync(projectStateDir(homeDir, projectId), { recursive: true });
  fs.mkdirSync(tasksDir(homeDir, projectId), { recursive: true });
}

export function readGeneration(homeDir: string, projectId: string): number {
  const record = readJson<GenerationRecord>(generationPath(homeDir, projectId), {
    generation: 1,
    updatedAt: new Date().toISOString(),
  });
  return record.generation;
}

export function writeGeneration(homeDir: string, projectId: string, generation: number): void {
  writeJsonDurable(generationPath(homeDir, projectId), {
    generation,
    updatedAt: new Date().toISOString(),
  } satisfies GenerationRecord);
}

export function assertGeneration(
  homeDir: string,
  projectId: string,
  expected: number | undefined,
): number {
  const current = readGeneration(homeDir, projectId);
  if (expected !== undefined && expected !== current) {
    throw new BlockedError(
      'GENERATION_DRIFT',
      [String(expected), String(current)],
      `BLOCKED GENERATION_DRIFT: expected ${expected}, current ${current}`,
    );
  }
  return current;
}

export function taskRecordPath(homeDir: string, projectId: string, taskId: string): string {
  return path.join(tasksDir(homeDir, projectId), `${taskId}.json`);
}

export function readTaskRecord(
  homeDir: string,
  projectId: string,
  taskId: string,
): TaskRecord | null {
  const filePath = taskRecordPath(homeDir, projectId, taskId);
  if (!fs.existsSync(filePath)) {
    return null;
  }
  return JSON.parse(fs.readFileSync(filePath, 'utf8')) as TaskRecord;
}

export function writeTaskRecord(
  homeDir: string,
  projectId: string,
  record: TaskRecord,
): void {
  writeJsonDurable(taskRecordPath(homeDir, projectId, record.taskId), record);
}

export function readLedger(homeDir: string, projectId: string): LedgerRecord {
  return readJson<LedgerRecord>(ledgerPath(homeDir, projectId), { entries: [] });
}

export function writeLedger(homeDir: string, projectId: string, ledger: LedgerRecord): void {
  writeJsonDurable(ledgerPath(homeDir, projectId), ledger);
}

export function appendLedgerEntry(
  homeDir: string,
  projectId: string,
  entry: LedgerEntry,
): void {
  const ledger = readLedger(homeDir, projectId);
  ledger.entries.push(entry);
  writeLedger(homeDir, projectId, ledger);
}

export function readUnsettled(homeDir: string, projectId: string): string[] {
  return readJson<{ opIds: string[] }>(unsettledPath(homeDir, projectId), { opIds: [] }).opIds;
}

export function writeUnsettled(homeDir: string, projectId: string, opIds: string[]): void {
  writeJsonDurable(unsettledPath(homeDir, projectId), { opIds });
}

export function markUnsettled(
  homeDir: string,
  projectId: string,
  runId: string,
  opId: string,
): void {
  const current = new Set(readUnsettled(homeDir, projectId));
  current.add(reservationKey(runId, opId));
  writeUnsettled(homeDir, projectId, [...current]);
}

export function clearUnsettled(
  homeDir: string,
  projectId: string,
  runId: string,
  opId: string,
): void {
  const key = reservationKey(runId, opId);
  writeUnsettled(
    homeDir,
    projectId,
    readUnsettled(homeDir, projectId).filter((item) => item !== key),
  );
}

export function reservationKey(runId: string, opId: string): string {
  return `${runId}/${opId}`;
}

export function readReservations(homeDir: string, projectId: string): BudgetReservation[] {
  return readJson<ReservationRecord>(reservationsPath(homeDir, projectId), { reservations: [] })
    .reservations;
}

export function writeReservations(
  homeDir: string,
  projectId: string,
  reservations: BudgetReservation[],
): void {
  writeJsonDurable(reservationsPath(homeDir, projectId), { reservations } satisfies ReservationRecord);
}

export function upsertReservation(
  homeDir: string,
  projectId: string,
  reservation: BudgetReservation,
): void {
  const key = reservationKey(reservation.runId, reservation.opId);
  const next = readReservations(homeDir, projectId).filter(
    (item) => reservationKey(item.runId, item.opId) !== key,
  );
  next.push(reservation);
  writeReservations(homeDir, projectId, next);
}

export function releaseReservation(
  homeDir: string,
  projectId: string,
  runId: string,
  opId: string,
): void {
  const key = reservationKey(runId, opId);
  writeReservations(
    homeDir,
    projectId,
    readReservations(homeDir, projectId).filter((item) => reservationKey(item.runId, item.opId) !== key),
  );
}
