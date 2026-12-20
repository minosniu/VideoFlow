import fs from 'node:fs';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadDerivedSnapshots } from '../index/store.js';
import { listAssets } from '../relations/query.js';
import { applyRemix, confirmRemix, planRemix, traceRemixSource, type RemixIntent, type RemixPlan } from '../remix/index.js';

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
        sendJson(res, 200, listAssets({ repoDir, at, env }));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/trace') {
        const source = url.searchParams.get('source') ?? '';
        const at = url.searchParams.get('at') ?? 'HEAD';
        const hits = traceRemixSource({ repoDir, sourceQuery: source, at, includeUnknown: true, env });
        sendJson(res, 200, { format: 1, source, hits });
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
      sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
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
