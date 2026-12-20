import fs from 'node:fs';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BlockedError } from '../errors.js';
import { parseByteRange } from '../gui/range.js';
import { loadDerivedSnapshots } from '../index/store.js';
import { listAssets } from '../relations/query.js';
import { applyRemix, confirmRemix, planRemix, traceRemixSource, type RemixIntent, type RemixPlan } from '../remix/index.js';
import { startAttempt } from '../workspaces/attempt.js';
import { switchWorkspace } from '../workspaces/switch.js';

export interface LocalServerOptions {
  homeDir: string;
  repoDir: string;
  projectId: string;
  port?: number;
  env?: NodeJS.ProcessEnv;
}

export interface RunningLocalServer {
  host: '127.0.0.1';
  port: number;
  url: string;
  close(): Promise<void>;
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body, null, 2);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
  });
  res.end(payload);
}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const text = Buffer.concat(chunks).toString('utf8');
  return text.trim() ? JSON.parse(text) : {};
}

export function startLocalServer(options: LocalServerOptions): Promise<RunningLocalServer> {
  const { homeDir, repoDir, projectId, env } = options;
  const requestedPort = options.port ?? 0;
  const here = path.dirname(fileURLToPath(import.meta.url));
  const indexHtmlCandidates = [
    path.resolve(here, '..', 'gui', 'index.html'),
    path.resolve(here, '..', '..', 'src', 'gui', 'index.html'),
    path.resolve(here, '..', '..', '..', 'src', 'gui', 'index.html'),
  ];
  const indexHtmlPath = indexHtmlCandidates.find((p) => fs.existsSync(p)) ?? indexHtmlCandidates[0]!;

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (req.method === 'GET' && url.pathname === '/api/health') {
        sendJson(res, 200, { ok: true, projectId, host: '127.0.0.1' });
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/snapshots') {
        const graph = loadDerivedSnapshots({ homeDir, repoDir, projectId, env });
        sendJson(res, 200, graph);
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/assets') {
        const at = url.searchParams.get('at') ?? 'HEAD';
        sendJson(res, 200, listAssets({ repoDir, at, homeDir, projectId, env }));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/trace') {
        const source = url.searchParams.get('source') ?? '';
        const at = url.searchParams.get('at') ?? 'HEAD';
        const hits = traceRemixSource({ repoDir, sourceQuery: source, at, homeDir, projectId, includeUnknown: true, env });
        sendJson(res, 200, { format: 1, source, hits });
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/media') {
        const rel = url.searchParams.get('path') ?? '';
        const normalizedRel = rel.replace(/\\/g, '/');
        if (
          normalizedRel === '.git' ||
          normalizedRel.startsWith('.git/') ||
          normalizedRel.includes('/.git/') ||
          normalizedRel.endsWith('/.git')
        ) {
          sendJson(res, 403, { error: 'Access to .git is forbidden', path: rel });
          return;
        }
        const abs = path.resolve(repoDir, rel);
        if (!rel || !abs.startsWith(path.resolve(repoDir) + path.sep) || !fs.existsSync(abs)) {
          sendJson(res, 404, { error: 'Media not found', path: rel });
          return;
        }
        const stat = fs.statSync(abs);
        const range = parseByteRange(req.headers.range, stat.size);
        if (range.kind === 'unsatisfiable') {
          res.writeHead(416, { 'Content-Range': `bytes */${stat.size}` });
          res.end();
          return;
        }
        if (range.kind === 'partial') {
          res.writeHead(206, {
            'Content-Range': `bytes ${range.start}-${range.end}/${stat.size}`,
            'Accept-Ranges': 'bytes',
            'Content-Length': range.end - range.start + 1,
            'Content-Type': 'application/octet-stream',
          });
          fs.createReadStream(abs, { start: range.start, end: range.end }).pipe(res);
          return;
        }
        res.writeHead(200, {
          'Accept-Ranges': 'bytes',
          'Content-Length': stat.size,
          'Content-Type': 'application/octet-stream',
        });
        fs.createReadStream(abs).pipe(res);
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/switch') {
        const body = (await readJsonBody(req)) as { at: string; expectedGeneration?: number };
        sendJson(
          res,
          200,
          switchWorkspace({
            homeDir,
            repoDir,
            projectId,
            at: body.at,
            ...(body.expectedGeneration !== undefined ? { expectedGeneration: body.expectedGeneration } : {}),
            env,
          }),
        );
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/attempt') {
        const body = (await readJsonBody(req)) as { attemptId: string; from: string; taskId?: string };
        sendJson(
          res,
          200,
          startAttempt({
            homeDir,
            repoDir,
            projectId,
            attemptId: body.attemptId,
            from: body.from,
            taskId: body.taskId ?? body.attemptId,
            env,
          }),
        );
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/remix/plan') {
        const intent = (await readJsonBody(req)) as RemixIntent;
        sendJson(res, 200, planRemix({ repoDir, homeDir, intent, env }));
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/remix/confirm') {
        const body = (await readJsonBody(req)) as { plan: RemixPlan; approver: string; issueRef: string };
        sendJson(res, 200, confirmRemix({ homeDir, plan: body.plan, approver: body.approver, issueRef: body.issueRef }));
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/remix/apply') {
        const body = (await readJsonBody(req)) as { plan: RemixPlan; requestId: string };
        sendJson(res, 200, applyRemix({ homeDir, repoDir, plan: body.plan, requestId: body.requestId, env }));
        return;
      }
      if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
        const html = fs.existsSync(indexHtmlPath)
          ? fs.readFileSync(indexHtmlPath, 'utf8')
          : '<!doctype html><html><body><h1>VideoFlow</h1></body></html>';
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(html);
        return;
      }
      sendJson(res, 404, { error: 'Not found', path: url.pathname });
    } catch (err) {
      const status = err instanceof BlockedError ? 409 : 500;
      sendJson(res, status, { error: err instanceof Error ? err.message : String(err) });
    }
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(requestedPort, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        reject(new Error('Failed to bind local server'));
        return;
      }
      resolve({
        host: '127.0.0.1',
        port: addr.port,
        url: `http://127.0.0.1:${addr.port}`,
        close: () => new Promise<void>((done, fail) => server.close((e) => (e ? fail(e) : done()))),
      });
    });
  });
}
