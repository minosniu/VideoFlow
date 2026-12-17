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
  ProjectStateView,
  RunStageResult,
} from '../types.js';
import { mimeFromPath, streamFileRange } from './range.js';

export const DEFAULT_GUI_HOST = '127.0.0.1';
export const DEFAULT_GUI_PORT = 3456;
const JSON_BODY_LIMIT = 1_048_576;
const PREVIEW_PREFIXES = ['metadata/', 'assets/', 'renders/'] as const;

export interface GuiServerOptions {
  engine: VideoFlowEngineImpl;
  host?: string;
  port?: number;
  publicDir?: string;
  selectedProjectId?: string;
}

export interface GuiServerHandle {
  server: http.Server;
  host: string;
  port: number;
  close: () => Promise<void>;
}

interface RunSession {
  runId: string;
  projectId: string;
  abort: AbortController;
  chunks: Array<{ stream: 'stdout' | 'stderr'; text: string }>;
  clients: Set<ServerResponse>;
  done: { event: 'done'; data: RunStageResult } | { event: 'error'; data: { message: string } } | null;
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
    if (err.code === 'DIRTY_WORKSPACE') {
      return 409;
    }
    if (err.code === 'MISSING_OUTPUTS' || err.code === 'VALIDATION' || err.code === 'INVALID_ID') {
      return 400;
    }
    if (err.code === 'PROJECT_COMPLETED') {
      return 409;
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

function sendError(res: ServerResponse, err: unknown): void {
  if (res.headersSent) {
    res.end();
    return;
  }
  sendJson(res, errorStatus(err), { error: errorMessage(err) });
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
  host: string;
  port: number;
  private readonly runs = new Map<string, RunSession>();
  private readonly runsByProject = new Map<string, string>();

  constructor(options: GuiServerOptions) {
    this.engine = options.engine;
    this.publicDir = options.publicDir ?? defaultPublicDir();
    this.selectedProjectId = options.selectedProjectId ?? null;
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
        });
        return;
      }
      const runId = `run-${randomUUID()}`;
      const session: RunSession = {
        runId,
        projectId,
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
      const result = await this.engine.runStage(session.projectId, instruction, {
        agent,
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
      this.finishRun(session, { event: 'error', data: { message: errorMessage(err) } });
    }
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
