import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import http, {
  type IncomingMessage,
  type ServerResponse,
} from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { VideoFlowEngineImpl } from '../engine.js';
import {
  ConcurrentRunError,
  InvalidPathError,
  ProjectNotFoundError,
  SnapshotNotFoundError,
  VideoFlowError,
} from '../errors.js';
import { loadEffectiveScriptReadOnly } from '../incremental.js';
import {
  assertCasDigest,
  assertPosixRelativePath,
  assertProjectId,
  resolvePathInsideDir,
  resolveThroughExistingAncestor,
} from '../paths.js';
import {
  SNAPSHOT_ID_PATTERN,
  classifyWorkspacePath,
  walkWorkspaceFiles,
} from '../snapshot.js';
import type {
  AssetDiffEntry,
  CasDigest,
  IncrementalBudgetPreview,
  IncrementalEditRequest,
  IncrementalExecuteResult,
  IncrementalIndexStatus,
  IncrementalPlannedStep,
  IncrementalPreview,
  ProjectStateView,
  RunStageResult,
  Snapshot,
} from '../types.js';
import {
  parseNaturalLanguageShotEdit,
  type ParsedShotVisualEdit,
} from './edit-parser.js';
import { loadConfig, resolveStageTimeoutMs } from '../config.js';
import { mimeFromPath, streamFileRange } from './range.js';

export const DEFAULT_GUI_HOST = '127.0.0.1';
export const DEFAULT_GUI_PORT = 3456;
const JSON_BODY_LIMIT = 1_048_576;
const PREVIEW_TTL_MS = 10 * 60 * 1000;
const PREVIEW_PREFIXES = ['metadata/', 'assets/', 'renders/', 'artifacts/'] as const;

export interface GuiBudgetEvaluatorContext {
  projectId: string;
  edit: IncrementalEditRequest;
  preview: IncrementalPreview;
  phase: 'preview' | 'confirm';
}

export type GuiBudgetEvaluator = (
  ctx: GuiBudgetEvaluatorContext,
) => IncrementalBudgetPreview | Promise<IncrementalBudgetPreview>;

export interface GuiServerOptions {
  engine: VideoFlowEngineImpl;
  host?: string;
  port?: number;
  publicDir?: string;
  selectedProjectId?: string;
  evaluateBudget?: GuiBudgetEvaluator;
}

export interface GuiServerHandle {
  server: http.Server;
  host: string;
  port: number;
  close: () => Promise<void>;
}

export interface StructuredErrorPayload {
  error: string;
  message: string;
  code?: string;
  budget?: IncrementalBudgetPreview;
  nodeId?: string;
  step?: string;
  shotId?: string;
}

interface RunSession {
  runId: string;
  projectId: string;
  kind: 'agent' | 'incremental';
  abort: AbortController;
  chunks: Array<{ stream: 'stdout' | 'stderr'; text: string }>;
  clients: Set<ServerResponse>;
  done:
    | { event: 'done'; data: RunStageResult | { kind: 'incremental'; result: IncrementalExecuteResult } }
    | { event: 'error'; data: StructuredErrorPayload }
    | null;
}

interface EditRiskSummary {
  indexStatus: IncrementalIndexStatus;
  affectedSteps: number;
  affectedShots: string[];
  voiceSteps: Array<{ nodeId: string; shotId?: string; action: string }>;
  voiceCount: number;
  l7Risk: boolean;
}

interface EditPreviewRecord {
  previewId: string;
  projectId: string;
  instruction: string;
  parsed: ParsedShotVisualEdit;
  headSnapshotId: string | null;
  digest: CasDigest;
  indexStatus: IncrementalIndexStatus;
  steps: IncrementalPlannedStep[];
  warnings: string[];
  riskSummary: EditRiskSummary;
  budget?: IncrementalBudgetPreview;
  createdAt: number;
  expiresAt: number;
  state: 'pending' | 'claiming' | 'claimed' | 'revoked';
  runId?: string;
  claimPromise?: Promise<{ runId: string; deduplicated: boolean }>;
}

interface StoryboardShotView {
  index: number;
  id: string;
  narration: string;
  visual: string;
  durationMs: number;
  startMs: number;
  endMs: number;
  thumbnailUrl: string | null;
  thumbnailMime: string | null;
  clipUrl: string | null;
  audioUrl: string | null;
}

interface DiffEntryView extends AssetDiffEntry {
  currentPreviewUrl?: string;
  targetPreviewUrl?: string;
}

function defaultPublicDir(): string {
  return path.join(path.dirname(fileURLToPath(import.meta.url)), 'public');
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = `${JSON.stringify(body)}\n`;
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Content-Length', Buffer.byteLength(payload));
  res.end(payload);
}

function sendText(res: ServerResponse, status: number, body: string, mime: string): void {
  res.statusCode = status;
  res.setHeader('Content-Type', mime);
  res.setHeader('Content-Length', Buffer.byteLength(body));
  res.end(body);
}

function errorStatus(err: unknown): number {
  if (err instanceof ProjectNotFoundError || err instanceof SnapshotNotFoundError) {
    return 404;
  }
  if (err instanceof ConcurrentRunError) {
    return 409;
  }
  if (err instanceof InvalidPathError) {
    return 400;
  }
  if (err instanceof VideoFlowError) {
    if (
      err.code === 'DIRTY_WORKSPACE' ||
      err.code === 'PROJECT_COMPLETED' ||
      err.code === 'STALE_PLAN' ||
      err.code === 'BUDGET_EXCEEDED' ||
      err.code === 'PRICE_UNKNOWN' ||
      err.code === 'RECONCILIATION_REQUIRED' ||
      err.code === 'PREVIEW_REVOKED' ||
      err.code === 'CONCURRENT_RUN'
    ) {
      return 409;
    }
    if (err.code === 'MISSING_OUTPUTS' || err.code === 'VALIDATION' || err.code === 'INVALID_ID') {
      return 400;
    }
    return 400;
  }
  return 500;
}

function errorMessage(err: unknown): string {
  if (err instanceof VideoFlowError) {
    return err.message;
  }
  if (err instanceof Error) {
    return err.message;
  }
  return String(err);
}

function buildErrorPayload(err: unknown): StructuredErrorPayload {
  const message = errorMessage(err);
  const payload: StructuredErrorPayload = {
    error: message,
    message,
  };
  if (err instanceof VideoFlowError) {
    payload.code = err.code;
  }
  if (typeof err === 'object' && err !== null) {
    const rec = err as Record<string, unknown>;
    if (typeof rec.code === 'string' && payload.code === undefined) {
      payload.code = rec.code;
    }
    if (isRecord(rec.budget)) {
      payload.budget = rec.budget as unknown as IncrementalBudgetPreview;
    }
    if (typeof rec.nodeId === 'string') {
      payload.nodeId = rec.nodeId;
    }
    if (typeof rec.step === 'string') {
      payload.step = rec.step;
    }
    if (typeof rec.shotId === 'string') {
      payload.shotId = rec.shotId;
    }
  }
  return payload;
}

function selectBudgetRefusalNode(
  code: string,
  budget: IncrementalBudgetPreview,
  steps: IncrementalPlannedStep[],
): { nodeId: string; step?: IncrementalPlannedStep } | undefined {
  if (code !== 'BUDGET_EXCEEDED' && code !== 'PRICE_UNKNOWN') {
    return undefined;
  }
  const stepsByNode = new Map(steps.map((s) => [s.nodeId, s]));
  const matching = budget.items.filter((item) => {
    const step = stepsByNode.get(item.nodeId);
    if (step && step.action === 'reuse') {
      return false;
    }
    if (code === 'PRICE_UNKNOWN') {
      return item.estimate === null;
    }
    return typeof item.estimate === 'number' && item.estimate > 0;
  });
  if (matching.length !== 1) {
    return undefined;
  }
  const unique = matching[0]!;
  return {
    nodeId: unique.nodeId,
    step: stepsByNode.get(unique.nodeId),
  };
}

function createBudgetRefusalError(
  budget: IncrementalBudgetPreview,
  steps: IncrementalPlannedStep[],
): VideoFlowError {
  const code = budget.code ?? (budget.estimate === null ? 'PRICE_UNKNOWN' : 'BUDGET_EXCEEDED');
  const attributed = selectBudgetRefusalNode(code, budget, steps);
  const matchedStep = attributed?.step;
  const message =
    code === 'PRICE_UNKNOWN'
      ? 'Estimate unavailable under an active budget. Paid work is blocked.'
      : code === 'RECONCILIATION_REQUIRED'
        ? 'Pending reconciliation is required before starting paid work.'
        : 'Estimated cost exceeds the remaining project budget.';
  const err = new VideoFlowError(message, 4, code) as VideoFlowError & {
    budget?: IncrementalBudgetPreview;
    nodeId?: string;
    step?: string;
    shotId?: string;
  };
  err.budget = budget;
  if (matchedStep) {
    err.nodeId = matchedStep.nodeId;
    err.step = matchedStep.step;
    if (matchedStep.shotId !== undefined) {
      err.shotId = matchedStep.shotId;
    }
  } else if (attributed) {
    err.nodeId = attributed.nodeId;
  }
  return err;
}

function sendError(res: ServerResponse, err: unknown): void {
  if (res.headersSent) {
    res.end();
    return;
  }
  sendJson(res, errorStatus(err), buildErrorPayload(err));
}

function requestPath(req: IncomingMessage): { pathname: string; search: string } {
  const raw = req.url ?? '/';
  const q = raw.indexOf('?');
  const pathname = q === -1 ? raw : raw.slice(0, q);
  const search = q === -1 ? '' : raw.slice(q);
  return { pathname, search };
}

function decodePath(pathname: string): string | null {
  try {
    return decodeURIComponent(pathname);
  } catch {
    return null;
  }
}

function headerValue(value: string | string[] | undefined): string | undefined {
  if (typeof value === 'string') {
    return value;
  }
  return undefined;
}

function jsonContentType(req: IncomingMessage): boolean {
  const raw = headerValue(req.headers['content-type']);
  if (raw === undefined) {
    return false;
  }
  const media = raw.split(';')[0]?.trim().toLowerCase();
  return media === 'application/json';
}

function posixRelFromRoot(root: string, abs: string): string {
  return path.relative(root, abs).split(path.sep).join('/');
}

function queryParam(search: string, name: string): string | null {
  const params = new URLSearchParams(search.startsWith('?') ? search.slice(1) : search);
  const value = params.get(name);
  return value;
}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > JSON_BODY_LIMIT) {
      throw new VideoFlowError('Request body is too large.', 4, 'VALIDATION');
    }
    chunks.push(buf);
  }
  if (chunks.length === 0) {
    return {};
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (raw.length === 0) {
    return {};
  }
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    throw new VideoFlowError('Request body must be JSON.', 4, 'VALIDATION');
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function requireString(record: Record<string, unknown>, key: string): string {
  const value = record[key];
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new VideoFlowError(`Field "${key}" must be a non-empty string.`, 4, 'VALIDATION');
  }
  return value;
}

function parseTargetAssets(value: unknown): Record<string, CasDigest> {
  if (!isRecord(value)) {
    throw new VideoFlowError('Field "targetAssets" must be an object.', 4, 'VALIDATION');
  }
  const out: Record<string, CasDigest> = {};
  for (const [rawPath, digest] of Object.entries(value)) {
    if (typeof digest !== 'string') {
      throw new VideoFlowError(
        `targetAssets["${rawPath}"] must be a CasDigest string.`,
        4,
        'VALIDATION',
      );
    }
    const rel = assertPosixRelativePath(rawPath);
    assertCasDigest(digest);
    out[rel] = digest;
  }
  return out;
}

function isPreviewListPath(rel: string): boolean {
  if (rel === 'brief.txt') {
    return true;
  }
  return PREVIEW_PREFIXES.some((prefix) => rel.startsWith(prefix));
}

function assertSafeWorkspaceRel(relPath: string): string {
  const normalized = assertPosixRelativePath(relPath);
  if (classifyWorkspacePath(normalized) === 'ignore') {
    throw new InvalidPathError(`Refusing to serve ignored path: ${normalized}`);
  }
  return normalized;
}

function writeSse(
  res: ServerResponse,
  event: string,
  data: unknown,
): void {
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

export class GuiApp {
  readonly engine: VideoFlowEngineImpl;
  readonly publicDir: string;
  readonly selectedProjectId: string | null;
  readonly evaluateBudget: GuiBudgetEvaluator | undefined;
  host: string;
  port: number;
  private readonly runs = new Map<string, RunSession>();
  private readonly runsByProject = new Map<string, string>();
  private readonly editPreviews = new Map<string, EditPreviewRecord>();

  constructor(options: GuiServerOptions) {
    this.engine = options.engine;
    this.publicDir = options.publicDir ?? defaultPublicDir();
    this.selectedProjectId = options.selectedProjectId ?? null;
    this.evaluateBudget = options.evaluateBudget;
    this.host = options.host ?? DEFAULT_GUI_HOST;
    this.port = options.port ?? DEFAULT_GUI_PORT;
  }

  private allowedHosts(): Set<string> {
    const port = String(this.port);
    const boundHost = this.host.includes(':') && !this.host.startsWith('[')
      ? `[${this.host}]`
      : this.host;
    return new Set([
      `${boundHost.toLowerCase()}:${port}`,
      `localhost:${port}`,
      `[::1]:${port}`,
    ]);
  }

  private isAllowedHost(hostHeader: string): boolean {
    return this.allowedHosts().has(hostHeader.trim().toLowerCase());
  }

  private allowHostAndOrigin(req: IncomingMessage, res: ServerResponse): boolean {
    const host = headerValue(req.headers.host);
    if (host === undefined || !this.isAllowedHost(host)) {
      sendJson(res, 403, { error: 'Forbidden host.' });
      return false;
    }
    const origin = headerValue(req.headers.origin);
    if (origin !== undefined && origin !== `http://${host}`) {
      sendJson(res, 403, { error: 'Forbidden origin.' });
      return false;
    }
    return true;
  }

  async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!this.allowHostAndOrigin(req, res)) {
      req.resume();
      return;
    }

    const method = req.method ?? 'GET';
    const { pathname: rawPath, search } = requestPath(req);
    const pathname = decodePath(rawPath);
    if (pathname === null) {
      sendJson(res, 400, { error: 'Invalid URL encoding.' });
      return;
    }

    try {
      if (method === 'GET' || method === 'HEAD') {
        if (pathname === '/' || pathname === '/index.html') {
          this.serveStatic(res, 'index.html', 'text/html; charset=utf-8');
          return;
        }
        if (pathname === '/app.js') {
          this.serveStatic(res, 'app.js', 'text/javascript; charset=utf-8');
          return;
        }
        if (pathname === '/styles.css') {
          this.serveStatic(res, 'styles.css', 'text/css; charset=utf-8');
          return;
        }
        if (pathname === '/api/config') {
          this.handleConfig(res);
          return;
        }
        if (pathname === '/api/workflows') {
          sendJson(res, 200, { workflows: this.engine.listWorkflows() });
          return;
        }
        if (pathname === '/api/projects') {
          sendJson(res, 200, { projects: this.engine.listProjects() });
          return;
        }
        const projectMatch = /^\/api\/projects\/([^/]+)(?:\/(.*))?$/.exec(pathname);
        if (projectMatch) {
          await this.handleProjectGet(method, projectMatch[1] ?? '', projectMatch[2] ?? '', search, req, res);
          return;
        }
        sendJson(res, 404, { error: 'Not found.' });
        return;
      }

      if (method === 'POST') {
        if (!jsonContentType(req)) {
          sendJson(res, 415, { error: 'Content-Type must be application/json.' });
          req.resume();
          return;
        }
        const projectMatch = /^\/api\/projects\/([^/]+)\/(.+)$/.exec(pathname);
        if (!projectMatch) {
          sendJson(res, 404, { error: 'Not found.' });
          return;
        }
        await this.handleProjectPost(projectMatch[1] ?? '', projectMatch[2] ?? '', req, res);
        return;
      }

      sendJson(res, 405, { error: `Method ${method} is not allowed.` });
    } catch (err) {
      sendError(res, err);
    }
  }

  private serveStatic(res: ServerResponse, name: string, mime: string): void {
    const abs = path.join(this.publicDir, name);
    let body: string;
    try {
      body = fs.readFileSync(abs, 'utf8');
    } catch {
      sendJson(res, 404, { error: `Missing static file ${name}.` });
      return;
    }
    sendText(res, 200, body, mime);
  }

  private handleConfig(res: ServerResponse): void {
    const config = this.engine.loadConfig();
    sendJson(res, 200, {
      defaultAgent: config.defaultAgent,
      agents: Object.keys(config.agents).sort(),
      selectedProjectId: this.selectedProjectId,
    });
  }

  private async handleProjectGet(
    method: string,
    projectIdRaw: string,
    rest: string,
    search: string,
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    const projectId = projectIdRaw;
    assertProjectId(projectId);

    if (rest === '') {
      const state = await this.engine.getProjectState(projectId);
      sendJson(res, 200, this.serializeProjectState(state));
      return;
    }

    if (rest === 'snapshots') {
      const state = await this.engine.getProjectState(projectId);
      const snapshots = this.engine.listSnapshots(projectId);
      sendJson(res, 200, {
        headSnapshotId: state.metadata.headSnapshotId,
        snapshots,
      });
      return;
    }

    const snapDiff = /^snapshots\/([^/]+)\/diff$/.exec(rest);
    if (snapDiff) {
      const snapId = snapDiff[1] ?? '';
      this.assertSnapshotId(snapId);
      const plan = await this.engine.planCheckout(projectId, snapId);
      sendJson(res, 200, {
        dirty: plan.dirty,
        target: plan.target,
        diffs: plan.diffs.map((diff) => this.withPreviewUrls(projectId, snapId, diff)),
      });
      return;
    }

    const snapAsset = /^snapshots\/([^/]+)\/asset$/.exec(rest);
    if (snapAsset) {
      const snapId = snapAsset[1] ?? '';
      this.assertSnapshotId(snapId);
      const relRaw = queryParam(search, 'path');
      if (relRaw === null || relRaw.trim() === '') {
        sendJson(res, 400, { error: 'Query parameter "path" is required.' });
        return;
      }
      this.streamSnapshotAsset(projectId, snapId, relRaw, req, res);
      return;
    }

    if (rest === 'storyboard') {
      const storyboard = await this.buildStoryboard(projectId);
      sendJson(res, 200, storyboard);
      return;
    }

    if (rest === 'files') {
      sendJson(res, 200, { files: this.listPreviewFiles(projectId) });
      return;
    }

    if (rest.startsWith('files/')) {
      const rel = rest.slice('files/'.length);
      this.streamWorkspaceFile(projectId, rel, req, res);
      return;
    }

    const runEvents = /^runs\/([^/]+)\/events$/.exec(rest);
    if (runEvents) {
      if (method === 'HEAD') {
        res.statusCode = 200;
        res.setHeader('Content-Type', 'text/event-stream');
        res.end();
        return;
      }
      this.handleSse(projectId, runEvents[1] ?? '', req, res);
      return;
    }

    sendJson(res, 404, { error: 'Not found.' });
  }

  private async handleProjectPost(
    projectIdRaw: string,
    rest: string,
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    const projectId = projectIdRaw;
    assertProjectId(projectId);
    const body = await readJsonBody(req);

    if (
      (rest === 'next' || rest === 'snap' || rest === 'checkout') &&
      this.runsByProject.has(projectId)
    ) {
      sendJson(res, 409, {
        error: `Project "${projectId}" already has a running Agent CLI process.`,
      });
      return;
    }

    if (rest === 'next') {
      const result = await this.engine.advanceStage(projectId);
      sendJson(res, 200, result);
      return;
    }

    if (rest === 'snap') {
      if (!isRecord(body)) {
        throw new VideoFlowError('JSON object body is required.', 4, 'VALIDATION');
      }
      const snap = await this.engine.createSnapshot(projectId, requireString(body, 'label'));
      sendJson(res, 201, snap);
      return;
    }

    if (rest === 'checkout') {
      if (!isRecord(body)) {
        throw new VideoFlowError('JSON object body is required.', 4, 'VALIDATION');
      }
      const targetSnapId = requireString(body, 'targetSnapId');
      this.assertSnapshotId(targetSnapId);
      const targetAssets = parseTargetAssets(body.targetAssets);
      const force = body.force === true;
      const result = await this.engine.applyCheckout(projectId, targetSnapId, targetAssets, {
        force,
      });
      sendJson(res, 200, result);
      return;
    }

    if (rest === 'edits/preview') {
      if (!isRecord(body)) {
        throw new VideoFlowError('JSON object body is required.', 4, 'VALIDATION');
      }
      const instruction = requireString(body, 'instruction');
      const selectedShotId =
        typeof body.selectedShotId === 'string' && body.selectedShotId.trim().length > 0
          ? body.selectedShotId.trim()
          : undefined;
      const response = await this.handleEditPreview(projectId, instruction, selectedShotId);
      sendJson(res, 200, response);
      return;
    }

    const cancelEditMatch = /^edits\/([^/]+)\/cancel$/.exec(rest);
    if (cancelEditMatch) {
      const previewId = cancelEditMatch[1] ?? '';
      const record = this.editPreviews.get(previewId);
      if (!record || record.projectId !== projectId) {
        sendJson(res, 404, { error: `Preview "${previewId}" was not found.`, message: `Preview "${previewId}" was not found.` });
        return;
      }
      if (record.state === 'pending') {
        record.state = 'revoked';
      }
      sendJson(res, 200, { ok: true, previewId, revoked: record.state === 'revoked' });
      return;
    }

    if (rest === 'edits/confirm') {
      if (!isRecord(body)) {
        throw new VideoFlowError('JSON object body is required.', 4, 'VALIDATION');
      }
      const previewId = requireString(body, 'previewId');
      const response = await this.handleEditConfirm(projectId, previewId);
      sendJson(res, 202, response);
      return;
    }

    if (rest === 'runs') {
      if (!isRecord(body)) {
        throw new VideoFlowError('JSON object body is required.', 4, 'VALIDATION');
      }
      const instruction = requireString(body, 'instruction');
      const agent = typeof body.agent === 'string' && body.agent.trim().length > 0
        ? body.agent.trim()
        : undefined;
      if (this.runsByProject.has(projectId)) {
        sendJson(res, 409, {
          error: `Project "${projectId}" already has a running Agent CLI process.`,
          message: `Project "${projectId}" already has a running Agent CLI process.`,
          code: 'CONCURRENT_RUN',
        });
        return;
      }
      const runId = `run-${randomUUID()}`;
      const session: RunSession = {
        runId,
        projectId,
        kind: 'agent',
        abort: new AbortController(),
        chunks: [],
        clients: new Set(),
        done: null,
      };
      this.runs.set(runId, session);
      this.runsByProject.set(projectId, runId);
      sendJson(res, 202, { runId });
      void this.executeRun(session, instruction, agent);
      return;
    }

    const abortMatch = /^runs\/([^/]+)\/abort$/.exec(rest);
    if (abortMatch) {
      const runId = abortMatch[1] ?? '';
      const session = this.runs.get(runId);
      if (!session || session.projectId !== projectId) {
        sendJson(res, 404, { error: `Run "${runId}" was not found.` });
        return;
      }
      session.abort.abort();
      sendJson(res, 200, { ok: true, runId });
      return;
    }

    sendJson(res, 404, { error: 'Not found.' });
  }

  private async executeRun(
    session: RunSession,
    instruction: string,
    agent: string | undefined,
  ): Promise<void> {
    try {
      const cfg = loadConfig(this.engine.homeDir);
      const profile = cfg.agents[agent ?? cfg.defaultAgent];
      const timeoutMs = resolveStageTimeoutMs({ profile });
      const result = await this.engine.runStage(session.projectId, instruction, {
        agent,
        timeoutMs,
        signal: session.abort.signal,
        onChunk: (chunk) => {
          session.chunks.push(chunk);
          for (const client of session.clients) {
            writeSse(client, 'chunk', chunk);
          }
        },
      });
      this.finishRun(session, { event: 'done', data: result });
    } catch (err) {
      this.finishRun(session, { event: 'error', data: buildErrorPayload(err) });
    }
  }

  private async executeIncrementalRun(
    session: RunSession,
    record: EditPreviewRecord,
  ): Promise<void> {
    try {
      const result = await this.engine.executeIncremental(
        session.projectId,
        record.parsed.edit,
        record.digest,
        {
          hooks: {
            onNodeExecute: (nodeId, step, shotId) => {
              const chunk = {
                stream: 'stdout' as const,
                text: `[incremental] ${nodeId} (${step}${shotId ? `, shot ${shotId}` : ''})\n`,
              };
              session.chunks.push(chunk);
              for (const client of session.clients) {
                writeSse(client, 'chunk', chunk);
              }
            },
          },
        },
      );
      this.finishRun(session, {
        event: 'done',
        data: { kind: 'incremental', result },
      });
    } catch (err) {
      this.finishRun(session, {
        event: 'error',
        data: buildErrorPayload(err),
      });
    }
  }

  private pruneExpiredPreviews(): void {
    const now = Date.now();
    for (const [id, rec] of this.editPreviews.entries()) {
      if (rec.expiresAt <= now && rec.state !== 'claimed' && rec.state !== 'claiming') {
        this.editPreviews.delete(id);
      }
    }
  }

  private resolveMediaUrl(
    projectId: string,
    projectDir: string,
    headSnap: Snapshot | null,
    rel: string,
  ): string | null {
    if (headSnap && (headSnap.assets[rel] || headSnap.stateFiles[rel])) {
      return `/api/projects/${encodeURIComponent(projectId)}/snapshots/${encodeURIComponent(headSnap.id)}/asset?path=${encodeURIComponent(rel)}`;
    }
    const abs = path.join(projectDir, ...rel.split('/'));
    if (fs.existsSync(abs)) {
      return `/api/projects/${encodeURIComponent(projectId)}/files/${rel
        .split('/')
        .map((seg) => encodeURIComponent(seg))
        .join('/')}`;
    }
    return null;
  }

  private readManifestTimings(
    projectDir: string,
  ): Map<string, { startMs: number; endMs: number; durationMs: number }> {
    const map = new Map<string, { startMs: number; endMs: number; durationMs: number }>();
    const manifestPath = path.join(projectDir, 'renders', 'manifest.json');
    if (!fs.existsSync(manifestPath)) {
      return map;
    }
    try {
      const raw = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as unknown;
      if (!isRecord(raw) || !Array.isArray(raw.scenes)) {
        return map;
      }
      let cursorMs = 0;
      for (const entry of raw.scenes) {
        if (!isRecord(entry) || typeof entry.id !== 'string') {
          continue;
        }
        const durationMs =
          typeof entry.durationMs === 'number' && Number.isFinite(entry.durationMs) && entry.durationMs > 0
            ? entry.durationMs
            : 0;
        const startMs =
          typeof entry.startMs === 'number' && Number.isFinite(entry.startMs)
            ? entry.startMs
            : cursorMs;
        const endMs =
          typeof entry.endMs === 'number' && Number.isFinite(entry.endMs)
            ? entry.endMs
            : startMs + durationMs;
        map.set(entry.id, { startMs, endMs, durationMs });
        cursorMs = endMs;
      }
    } catch {
      // Ignore unreadable manifest; fall back to script durations.
    }
    return map;
  }

  private listOpenMontageArtifacts(
    projectId: string,
    dir: string,
    headSnap: Snapshot | null,
  ): Array<{ path: string; url: string }> {
    const found = new Set<string>();
    const artifactsDir = path.join(dir, 'artifacts');
    if (fs.existsSync(artifactsDir)) {
      try {
        for (const ent of fs.readdirSync(artifactsDir, { withFileTypes: true })) {
          if (ent.isFile()) {
            found.add(`artifacts/${ent.name}`);
          }
        }
      } catch {
        // ignore
      }
    }
    if (headSnap) {
      for (const rel of Object.keys(headSnap.stateFiles)) {
        if (rel.startsWith('artifacts/')) {
          found.add(rel);
        }
      }
    }
    const items: Array<{ path: string; url: string }> = [];
    for (const rel of Array.from(found).sort()) {
      const url = this.resolveMediaUrl(projectId, dir, headSnap, rel);
      if (url) {
        items.push({ path: rel, url });
      }
    }
    return items;
  }

  private async buildStoryboard(projectId: string): Promise<{
    projectId: string;
    title: string;
    headSnapshotId: string | null;
    dirty: boolean;
    finalVideoUrl: string | null;
    shots: StoryboardShotView[];
    artifacts?: Array<{ path: string; url: string }>;
  }> {
    const state = await this.engine.getProjectState(projectId);
    const dir = this.engine.projectDir(projectId);
    const headSnap = state.head;
    const isOpenMontage = state.workflow.runtime === 'openmontage';
    const finalRel = isOpenMontage ? 'renders/output.mp4' : 'renders/final.mp4';
    const finalVideoUrl = this.resolveMediaUrl(projectId, dir, headSnap, finalRel);
    const artifacts = isOpenMontage
      ? this.listOpenMontageArtifacts(projectId, dir, headSnap)
      : undefined;

    let shots: StoryboardShotView[] = [];
    try {
      const { script } = await loadEffectiveScriptReadOnly(dir);
      const manifestTimings = this.readManifestTimings(dir);

      let cursorMs = 0;
      shots = script.scenes.map((scene, idx) => {
        const timing = manifestTimings.get(scene.id);
        const durationMs = timing && timing.durationMs > 0 ? timing.durationMs : scene.durationMs;
        const startMs = timing ? timing.startMs : cursorMs;
        const endMs = timing ? timing.endMs : startMs + durationMs;
        cursorMs = endMs;

        const imageCandidates = [
          `assets/generated/${scene.id}_${scene.assetId}.ppm`,
          `assets/images/${scene.id}.ppm`,
          `assets/images/${scene.id}.png`,
          `assets/images/${scene.id}.jpg`,
          `assets/images/${scene.id}.jpeg`,
          `assets/images/${scene.id}.webp`,
        ];
        let thumbnailUrl: string | null = null;
        let thumbnailMime: string | null = null;
        for (const candidate of imageCandidates) {
          const url = this.resolveMediaUrl(projectId, dir, headSnap, candidate);
          if (url) {
            thumbnailUrl = url;
            thumbnailMime = mimeFromPath(candidate);
            break;
          }
        }

        const clipUrl =
          this.resolveMediaUrl(projectId, dir, headSnap, `renders/clips/${scene.id}.mp4`) ??
          this.resolveMediaUrl(projectId, dir, headSnap, `assets/clips/${scene.id}.mp4`);
        const audioUrl = this.resolveMediaUrl(projectId, dir, headSnap, `assets/audio/${scene.id}.wav`);

        return {
          index: idx + 1,
          id: scene.id,
          narration: scene.narration,
          visual: scene.visual,
          durationMs,
          startMs,
          endMs,
          thumbnailUrl,
          thumbnailMime,
          clipUrl,
          audioUrl,
        };
      });
    } catch (err) {
      if (!isOpenMontage) {
        throw err;
      }
      shots = [];
    }

    return {
      projectId,
      title: state.workflow.name,
      headSnapshotId: state.metadata.headSnapshotId,
      dirty: state.dirty,
      finalVideoUrl,
      shots,
      ...(artifacts !== undefined ? { artifacts } : {}),
    };
  }

  private summarizeRisks(preview: IncrementalPreview): EditRiskSummary {
    const affected = preview.steps.filter((s) => s.action !== 'reuse');
    const affectedShots = Array.from(
      new Set(affected.map((s) => s.shotId).filter((id): id is string => typeof id === 'string')),
    );
    const voiceSteps = affected
      .filter((s) => s.step === 'voice')
      .map((s) => ({
        nodeId: s.nodeId,
        ...(s.shotId !== undefined ? { shotId: s.shotId } : {}),
        action: s.action,
      }));
    return {
      indexStatus: preview.indexStatus,
      affectedSteps: affected.length,
      affectedShots,
      voiceSteps,
      voiceCount: voiceSteps.length,
      l7Risk: preview.indexStatus !== 'valid' || voiceSteps.length > 0,
    };
  }

  private async handleEditPreview(
    projectId: string,
    instruction: string,
    selectedShotId: string | undefined,
  ): Promise<Record<string, unknown>> {
    this.pruneExpiredPreviews();
    const storyboard = await this.buildStoryboard(projectId);
    const parsed = parseNaturalLanguageShotEdit({
      instruction,
      ...(selectedShotId !== undefined ? { selectedShotId } : {}),
      shots: storyboard.shots.map((s) => ({
        index: s.index,
        id: s.id,
        visual: s.visual,
        narration: s.narration,
      })),
    });

    const preview = await this.engine.previewIncremental(projectId, parsed.edit);
    let budget = preview.budget;
    if (this.evaluateBudget) {
      budget = await this.evaluateBudget({
        projectId,
        edit: parsed.edit,
        preview,
        phase: 'preview',
      });
    }
    const riskSummary = this.summarizeRisks(preview);
    const now = Date.now();
    const previewId = `prev-${randomUUID()}`;
    const record: EditPreviewRecord = {
      previewId,
      projectId,
      instruction,
      parsed,
      headSnapshotId: preview.baseSnapshotId,
      digest: preview.digest,
      indexStatus: preview.indexStatus,
      steps: preview.steps,
      warnings: preview.warnings,
      riskSummary,
      ...(budget !== undefined ? { budget } : {}),
      createdAt: now,
      expiresAt: now + PREVIEW_TTL_MS,
      state: 'pending',
    };
    this.editPreviews.set(previewId, record);

    return {
      previewId,
      expiresAt: new Date(record.expiresAt).toISOString(),
      projectId,
      headSnapshotId: preview.baseSnapshotId,
      digest: preview.digest,
      indexStatus: preview.indexStatus,
      diff: {
        shotId: parsed.shotId,
        shotIndex: parsed.shotIndex,
        field: parsed.field,
        before: parsed.before,
        after: parsed.after,
      },
      steps: preview.steps,
      warnings: preview.warnings,
      riskSummary,
      ...(budget !== undefined ? { budget } : {}),
    };
  }

  private budgetQuoteChanged(
    prev: IncrementalBudgetPreview | undefined,
    next: IncrementalBudgetPreview | undefined,
  ): boolean {
    if (!prev || !next) {
      return Boolean(prev) !== Boolean(next);
    }
    if (
      prev.currency !== next.currency ||
      prev.estimate !== next.estimate ||
      prev.limit !== next.limit
    ) {
      return true;
    }
    if (prev.items.length !== next.items.length) {
      return true;
    }
    for (let i = 0; i < prev.items.length; i += 1) {
      const a = prev.items[i];
      const b = next.items[i];
      if (!a || !b || a.nodeId !== b.nodeId || a.estimate !== b.estimate) {
        return true;
      }
    }
    return false;
  }

  private async handleEditConfirm(
    projectId: string,
    previewId: string,
  ): Promise<{ runId: string; deduplicated: boolean }> {
    this.pruneExpiredPreviews();
    const record = this.editPreviews.get(previewId);
    if (!record || record.projectId !== projectId) {
      throw new VideoFlowError(
        `Preview "${previewId}" was not found or has expired. Preview again before confirming.`,
        4,
        'STALE_PLAN',
      );
    }
    if (record.state === 'revoked') {
      throw new VideoFlowError(
        `Preview "${previewId}" was cancelled. Preview again before confirming.`,
        4,
        'PREVIEW_REVOKED',
      );
    }
    if (record.state === 'claimed' && record.runId) {
      return { runId: record.runId, deduplicated: true };
    }
    if (record.state === 'claiming' && record.claimPromise) {
      const result = await record.claimPromise;
      return { runId: result.runId, deduplicated: true };
    }
    if (record.expiresAt <= Date.now()) {
      this.editPreviews.delete(previewId);
      throw new VideoFlowError(
        `Preview "${previewId}" has expired. Preview again before confirming.`,
        4,
        'STALE_PLAN',
      );
    }
    if (this.runsByProject.has(projectId)) {
      throw new VideoFlowError(
        `Project "${projectId}" already has an active run.`,
        4,
        'CONCURRENT_RUN',
      );
    }

    // Atomically claim the preview and reserve the project run slot BEFORE any await.
    const runId = `run-${randomUUID()}`;
    record.state = 'claiming';
    this.runsByProject.set(projectId, runId);

    const claimWork = (async (): Promise<{ runId: string; deduplicated: boolean }> => {
      try {
        let budget = record.budget;
        if (this.evaluateBudget) {
          const nextBudget = await this.evaluateBudget({
            projectId,
            edit: record.parsed.edit,
            preview: {
              digest: record.digest,
              baseSnapshotId: record.headSnapshotId,
              indexStatus: record.indexStatus,
              steps: record.steps,
              warnings: record.warnings,
              budget: record.budget ?? {
                currency: 'CNY',
                limit: null,
                spent: 0,
                reserved: 0,
                available: null,
                estimate: 0,
                allowed: true,
                code: null,
                items: [],
              },
            },
            phase: 'confirm',
          });
          if (!nextBudget.allowed) {
            throw createBudgetRefusalError(nextBudget, record.steps);
          }
          if (this.budgetQuoteChanged(record.budget, nextBudget)) {
            const err = new VideoFlowError(
              'Budget quote or paid scope changed since preview. Preview again to confirm.',
              4,
              'STALE_PLAN',
            ) as VideoFlowError & { budget?: IncrementalBudgetPreview };
            err.budget = nextBudget;
            throw err;
          }
          budget = nextBudget;
        }
        if (budget && !budget.allowed) {
          throw createBudgetRefusalError(budget, record.steps);
        }

        record.state = 'claimed';
        record.runId = runId;
        record.claimPromise = undefined;
        const session: RunSession = {
          runId,
          projectId,
          kind: 'incremental',
          abort: new AbortController(),
          chunks: [],
          clients: new Set(),
          done: null,
        };
        this.runs.set(runId, session);
        void this.executeIncrementalRun(session, record);
        return { runId, deduplicated: false };
      } catch (err) {
        if (this.runsByProject.get(projectId) === runId) {
          this.runsByProject.delete(projectId);
        }
        const terminalRefusal =
          err instanceof VideoFlowError &&
          (err.code === 'STALE_PLAN' ||
            err.code === 'BUDGET_EXCEEDED' ||
            err.code === 'PRICE_UNKNOWN' ||
            err.code === 'RECONCILIATION_REQUIRED');
        record.state = terminalRefusal ? 'revoked' : 'pending';
        record.claimPromise = undefined;
        throw err;
      }
    })();

    if (record.state === 'claiming') {
      record.claimPromise = claimWork;
    }
    return await claimWork;
  }

  private finishRun(
    session: RunSession,
    done: NonNullable<RunSession['done']>,
  ): void {
    session.done = done;
    for (const client of session.clients) {
      writeSse(client, done.event, done.data);
      client.end();
    }
    session.clients.clear();
    this.runsByProject.delete(session.projectId);
    setTimeout(() => {
      this.runs.delete(session.runId);
    }, 30_000).unref();
  }

  private handleSse(
    projectId: string,
    runId: string,
    req: IncomingMessage,
    res: ServerResponse,
  ): void {
    const session = this.runs.get(runId);
    if (!session || session.projectId !== projectId) {
      sendJson(res, 404, { error: `Run "${runId}" was not found.` });
      return;
    }

    res.statusCode = 200;
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();
    res.write(': connected\n\n');

    for (const chunk of session.chunks) {
      writeSse(res, 'chunk', chunk);
    }
    if (session.done) {
      writeSse(res, session.done.event, session.done.data);
      res.end();
      return;
    }

    session.clients.add(res);
    const onClose = (): void => {
      session.clients.delete(res);
    };
    req.on('close', onClose);
    res.on('close', onClose);
  }

  private listPreviewFiles(projectId: string): Array<{ path: string; size: number; mime: string }> {
    const dir = this.engine.projectDir(projectId);
    if (!fs.existsSync(path.join(dir, '.vf', 'project.json'))) {
      throw new ProjectNotFoundError(projectId);
    }
    const files: Array<{ path: string; size: number; mime: string }> = [];
    walkWorkspaceFiles(dir, (rel, abs) => {
      if (!isPreviewListPath(rel)) {
        return;
      }
      try {
        const stat = fs.statSync(abs);
        if (!stat.isFile()) {
          return;
        }
        files.push({ path: rel, size: stat.size, mime: mimeFromPath(rel) });
      } catch {
        // Skip files that disappear during the walk.
      }
    });
    files.sort((a, b) => a.path.localeCompare(b.path));
    return files;
  }

  private streamWorkspaceFile(
    projectId: string,
    relRaw: string,
    req: IncomingMessage,
    res: ServerResponse,
  ): void {
    let rel: string;
    try {
      rel = assertSafeWorkspaceRel(relRaw);
    } catch (err) {
      sendError(res, err);
      return;
    }

    const dir = this.engine.projectDir(projectId);
    if (!fs.existsSync(path.join(dir, '.vf', 'project.json'))) {
      throw new ProjectNotFoundError(projectId);
    }

    let abs: string;
    try {
      abs = resolvePathInsideDir(dir, rel);
      const realRoot = resolveThroughExistingAncestor(dir);
      const resolvedRel = posixRelFromRoot(realRoot, abs);
      if (classifyWorkspacePath(resolvedRel) === 'ignore') {
        throw new InvalidPathError(
          `Refusing to serve ignored path: ${rel} -> ${resolvedRel}`,
        );
      }
    } catch (err) {
      sendError(res, err);
      return;
    }
    streamFileRange(req, res, abs, { mime: mimeFromPath(rel) });
  }

  private streamSnapshotAsset(
    projectId: string,
    snapId: string,
    relRaw: string,
    req: IncomingMessage,
    res: ServerResponse,
  ): void {
    const rel = assertSafeWorkspaceRel(relRaw);
    const snaps = this.engine.listSnapshots(projectId);
    const snap = snaps.find((item) => item.id === snapId);
    if (!snap) {
      throw new SnapshotNotFoundError(snapId);
    }
    const digest = snap.assets[rel] ?? snap.stateFiles[rel];
    if (!digest) {
      sendJson(res, 404, {
        error: `Path "${rel}" is not in snapshot ${snapId}.`,
      });
      return;
    }
    if (!this.engine.cas.exists(digest)) {
      sendJson(res, 404, { error: `CAS object ${digest} is missing.` });
      return;
    }
    streamFileRange(req, res, this.engine.cas.objectPath(digest), {
      mime: mimeFromPath(rel),
    });
  }

  private withPreviewUrls(
    projectId: string,
    snapId: string,
    diff: AssetDiffEntry,
  ): DiffEntryView {
    const encoded = encodeURIComponent(diff.path);
    const view: DiffEntryView = { ...diff };
    if (diff.currentDigest) {
      view.currentPreviewUrl = `/api/projects/${encodeURIComponent(projectId)}/files/${diff.path
        .split('/')
        .map((seg) => encodeURIComponent(seg))
        .join('/')}`;
    }
    if (diff.targetDigest) {
      view.targetPreviewUrl = `/api/projects/${encodeURIComponent(projectId)}/snapshots/${encodeURIComponent(snapId)}/asset?path=${encoded}`;
    }
    return view;
  }

  private serializeProjectState(state: ProjectStateView): unknown {
    return {
      metadata: state.metadata,
      workflow: {
        id: state.workflow.id,
        name: state.workflow.name,
        description: state.workflow.description,
        overview: state.workflow.overview,
        stages: state.workflow.stages.map((stage) => ({
          id: stage.id,
          contract: stage.contract,
        })),
      },
      currentStage: {
        id: state.currentStage.id,
        contract: state.currentStage.contract,
      },
      head: state.head,
      outputs: state.outputs,
      dirty: state.dirty,
    };
  }

  private assertSnapshotId(id: string): void {
    if (!SNAPSHOT_ID_PATTERN.test(id)) {
      throw new VideoFlowError(
        `Invalid snapshot id "${id}".`,
        4,
        'VALIDATION',
      );
    }
  }

  abortAll(): void {
    for (const session of this.runs.values()) {
      session.abort.abort();
      for (const client of session.clients) {
        client.end();
      }
      session.clients.clear();
    }
    this.runsByProject.clear();
  }
}

export async function startGuiServer(
  options: GuiServerOptions,
): Promise<GuiServerHandle> {
  const host = options.host ?? DEFAULT_GUI_HOST;
  const port = options.port ?? DEFAULT_GUI_PORT;
  const app = new GuiApp(options);
  const server = http.createServer((req, res) => {
    void app.handle(req, res).catch((err: unknown) => {
      sendError(res, err);
    });
  });

  await new Promise<void>((resolve, reject) => {
    const onError = (err: Error): void => {
      reject(err);
    };
    server.once('error', onError);
    server.listen(port, host, () => {
      server.off('error', onError);
      resolve();
    });
  });

  const address = server.address();
  const boundPort =
    address && typeof address === 'object' ? address.port : port;
  app.host = host;
  app.port = boundPort;

  return {
    server,
    host,
    port: boundPort,
    close: async () => {
      app.abortAll();
      if (typeof server.closeAllConnections === 'function') {
        server.closeAllConnections();
      }
      await new Promise<void>((resolve, reject) => {
        server.close((err) => {
          if (err) {
            reject(err);
            return;
          }
          resolve();
        });
      });
    },
  };
}
