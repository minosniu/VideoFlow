import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BlockedError, ConflictError, LockedError } from '../errors.js';
import { isLfsPath, lfsObjectPath, parseLfsPointer, pathExistsAt, showFileAt } from '../git/index.js';
import { readCommitSummaries } from '../git/snapshots.js';
import { projectStateDir } from '../state/paths.js';
import { readGeneration } from '../state/store.js';
import { parseByteRange } from '../gui/range.js';
import { loadDerivedSnapshots } from '../index/store.js';
import { listAssets } from '../relations/query.js';
import { buildSnapshotGraph, showAssetHistory, showSnapshot } from '../relations/show.js';
import {
  buildReleaseGraph,
  formatReleaseGraphMermaid,
  resolveCurrentView,
} from '../relations/release-graph.js';
import { applyPickRemix, planPickRemix, type PickSelection } from '../remix/pick-plan.js';
import { applyRemix, confirmRemix, planRemix, traceRemixSource, type RemixIntent, type RemixPlan } from '../remix/index.js';
import { startAttempt } from '../workspaces/attempt.js';
import { readActiveWorkspace, SwitchCommittedLogError, switchToRelease, switchWorkspace } from '../workspaces/switch.js';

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

async function readJsonBodyBounded(req: IncomingMessage, maxBytes: number): Promise<unknown> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) {
      throw new SyntaxError('Request body too large');
    }
    chunks.push(buf);
  }
  const text = Buffer.concat(chunks).toString('utf8');
  return text.trim() ? JSON.parse(text) : {};
}

const RELEASE_SWITCH_ID_RE = /^V[1-9][0-9]*$/;
const RELEASE_SWITCH_SHA_RE = /^[0-9a-f]{40}([0-9a-f]{24})?$/;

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
      if (req.method === 'GET' && url.pathname === '/api/show') {
        const ref = url.searchParams.get('ref') ?? 'HEAD';
        sendJson(res, 200, showSnapshot(repoDir, ref, env));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/asset-history') {
        const asset = url.searchParams.get('asset') ?? '';
        sendJson(res, 200, showAssetHistory(repoDir, asset, env));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/graph') {
        sendJson(res, 200, buildSnapshotGraph(repoDir, env));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/snapshots') {
        const graph = loadDerivedSnapshots({ homeDir, repoDir, projectId, env });
        sendJson(res, 200, graph);
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/releases/graph') {
        const graph = buildReleaseGraph({ repoDir, projectId, env });
        const summaries = readCommitSummaries(
          repoDir,
          graph.nodes.map((n) => n.snapshotSha),
          env,
        );
        const nodes = graph.nodes.map((n) => {
          const sum = summaries.get(n.snapshotSha);
          return {
            releaseId: n.releaseId,
            snapshotSha: n.snapshotSha,
            attemptId: n.attemptId,
            subject: sum?.subject ?? '',
            committedAt: sum?.committedAt ?? '',
          };
        });
        const generation = readGeneration(homeDir, projectId);
        const active = readActiveWorkspace(homeDir, projectId);
        const current = resolveCurrentView(nodes, active, projectId);
        sendJson(res, 200, {
          format: 1,
          projectId,
          mermaid: formatReleaseGraphMermaid(graph),
          nodes,
          diagnostics: graph.diagnostics,
          generation,
          active,
          current,
        });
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
        const atParam = url.searchParams.get('at');
        if (atParam) {
          if (!rel || !pathExistsAt(repoDir, atParam, rel, env)) {
            sendJson(res, 404, { error: 'Media not found at snapshot', path: rel, at: atParam });
            return;
          }
          let filePath: string | null = null;
          let buf: Buffer | null = null;
          if (isLfsPath(rel)) {
            const ptr = parseLfsPointer(showFileAt(repoDir, atParam, rel, env));
            if (ptr) {
              const obj = lfsObjectPath(repoDir, ptr.oid);
              if (fs.existsSync(obj)) filePath = obj;
            }
          }
          if (!filePath) {
            buf = execFileSync('git', ['-C', repoDir, 'show', `${atParam}:${rel}`], {
              maxBuffer: 64 * 1024 * 1024,
              env: { ...process.env, ...env },
            });
          }
          const totalSize = filePath ? fs.statSync(filePath).size : buf!.length;
          const range = parseByteRange(req.headers.range, totalSize);
          if (range.kind === 'unsatisfiable') {
            res.writeHead(416, { 'Content-Range': `bytes */${totalSize}` });
            res.end();
            return;
          }
          if (range.kind === 'partial') {
            res.writeHead(206, {
              'Content-Range': `bytes ${range.start}-${range.end}/${totalSize}`,
              'Accept-Ranges': 'bytes',
              'Content-Length': range.end - range.start + 1,
              'Content-Type': 'application/octet-stream',
            });
            if (filePath) fs.createReadStream(filePath, { start: range.start, end: range.end }).pipe(res);
            else res.end(buf!.subarray(range.start, range.end + 1));
            return;
          }
          res.writeHead(200, {
            'Accept-Ranges': 'bytes',
            'Content-Length': totalSize,
            'Content-Type': 'application/octet-stream',
          });
          if (filePath) fs.createReadStream(filePath).pipe(res);
          else res.end(buf!);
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
      if (req.method === 'POST' && url.pathname === '/api/releases/switch') {
        const addr = server.address();
        const boundPort = addr && typeof addr !== 'string' ? addr.port : 0;
        const expectedHost = `127.0.0.1:${boundPort}`;
        const expectedOrigin = `http://${expectedHost}`;
        if (req.headers.origin !== expectedOrigin || req.headers.host !== expectedHost) {
          sendJson(res, 403, { error: 'Forbidden origin or host', code: 'FORBIDDEN_ORIGIN' });
          return;
        }
        const ct = req.headers['content-type'] ?? '';
        if (!ct.toLowerCase().startsWith('application/json')) {
          sendJson(res, 400, { error: 'Content-Type must be application/json', code: 'BAD_REQUEST' });
          return;
        }
        const raw = await readJsonBodyBounded(req, 4096);
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
          sendJson(res, 400, { error: 'Body must be a JSON object', code: 'BAD_REQUEST' });
          return;
        }
        const obj = raw as Record<string, unknown>;
        const keys = Object.keys(obj).sort();
        if (
          keys.length !== 3 ||
          keys[0] !== 'expectedGeneration' ||
          keys[1] !== 'expectedSnapshotSha' ||
          keys[2] !== 'releaseId'
        ) {
          sendJson(res, 400, {
            error: 'Body keys must be exactly releaseId, expectedSnapshotSha, expectedGeneration',
            code: 'BAD_REQUEST',
          });
          return;
        }
        const { releaseId, expectedSnapshotSha, expectedGeneration } = obj;
        if (
          typeof releaseId !== 'string' ||
          !RELEASE_SWITCH_ID_RE.test(releaseId) ||
          typeof expectedSnapshotSha !== 'string' ||
          !RELEASE_SWITCH_SHA_RE.test(expectedSnapshotSha) ||
          typeof expectedGeneration !== 'number' ||
          !Number.isSafeInteger(expectedGeneration)
        ) {
          sendJson(res, 400, { error: 'Invalid field values', code: 'BAD_REQUEST' });
          return;
        }
        sendJson(
          res,
          200,
          switchToRelease({
            homeDir,
            repoDir,
            projectId,
            releaseId,
            expectedSnapshotSha,
            expectedGeneration,
            env,
          }),
        );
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
        sendJson(res, 410, {
          error: 'GONE: /api/attempt was removed in v0.5.7; use /api/show, /api/asset-history, /api/graph.',
        });
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/remix/plan') {
        const body = (await readJsonBody(req)) as Record<string, unknown>;
        if (Array.isArray(body.selections) && body.format === undefined) {
          const baseRef = String(body.baseRef ?? 'HEAD');
          sendJson(res, 200, planPickRemix(repoDir, baseRef, body.selections as PickSelection[], env));
          return;
        }
        sendJson(res, 200, planRemix({ repoDir, homeDir, intent: body as unknown as RemixIntent, env }));
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/remix/confirm') {
        const body = (await readJsonBody(req)) as {
          plan: RemixPlan;
          approver: string;
          issueRef: string;
          supersedes?: string;
        };
        sendJson(
          res,
          200,
          confirmRemix({
            homeDir,
            plan: body.plan,
            approver: body.approver,
            issueRef: body.issueRef,
            ...(body.supersedes ? { supersedes: body.supersedes } : {}),
          }),
        );
        return;
      }
      if (req.method === 'GET' && url.pathname.startsWith('/api/remix/plan/') && url.pathname.endsWith('/status')) {
        const planId = url.pathname.slice('/api/remix/plan/'.length, -'/status'.length);
        const remixesDir = path.join(projectStateDir(homeDir, projectId), 'remixes');
        const confirmFile = path.join(remixesDir, `${planId}.confirm.json`);
        let confirmed = false;
        let revoked = false;
        if (fs.existsSync(confirmFile)) {
          confirmed = true;
          try {
            const conf = JSON.parse(fs.readFileSync(confirmFile, 'utf8')) as { revoked?: unknown };
            revoked = Boolean(conf.revoked);
          } catch {
            // ignore
          }
        }
        const applied = fs.existsSync(path.join(repoDir, 'videoflow', 'remixes', `${planId}.json`));
        sendJson(res, 200, { planId, confirmed, revoked, applied });
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/remix/apply') {
        const body = (await readJsonBody(req)) as Record<string, unknown>;
        if (Array.isArray(body.selections) && body.format === undefined) {
          const baseRef = String(body.baseRef ?? 'HEAD');
          const expectedPlanDigest =
            typeof body.expectedPlanDigest === 'string' ? body.expectedPlanDigest : undefined;
          sendJson(
            res,
            200,
            applyPickRemix(repoDir, baseRef, body.selections as PickSelection[], {
              ...(expectedPlanDigest ? { expectedPlanDigest } : {}),
              env,
            }),
          );
          return;
        }
        const legacy = body as unknown as { plan: RemixPlan; requestId: string };
        sendJson(res, 200, applyRemix({ homeDir, repoDir, plan: legacy.plan, requestId: legacy.requestId, env }));
        return;
      }
      if (req.method === 'GET' && (url.pathname === '/gui/release-popover.js' || url.pathname === '/gui/vendor/mermaid.min.js')) {
        const rel = url.pathname.slice('/gui/'.length);
        const candidates = [
          path.resolve(here, '..', 'gui', rel),
          path.resolve(here, '..', '..', 'dist', 'gui', rel),
          path.resolve(here, '..', '..', '..', 'dist', 'gui', rel),
        ];
        const filePath = candidates.find((p) => fs.existsSync(p));
        if (!filePath) {
          sendJson(res, 404, { error: 'Not found', path: url.pathname });
          return;
        }
        const buf = fs.readFileSync(filePath);
        res.writeHead(200, {
          'Content-Type': 'text/javascript; charset=utf-8',
          'Content-Length': buf.length,
        });
        res.end(buf);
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
      if (err instanceof SwitchCommittedLogError) {
        sendJson(res, 500, {
          committed: true,
          opId: err.opId,
          active: err.record,
          code: err.code,
          error: err.message,
          recovery: `vf recover --project ${projectId}`,
        });
        return;
      }
      if (err instanceof BlockedError) {
        sendJson(res, 409, { error: err.message, code: err.reasonCode, items: err.items });
        return;
      }
      if (err instanceof LockedError) {
        sendJson(res, 409, { error: err.message, code: 'LOCKED' });
        return;
      }
      if (err instanceof ConflictError) {
        const parsedCode = err.message.split(/\s+/)[1]?.replace(/:$/, '') || 'CONFLICT';
        sendJson(res, 409, { error: err.message, code: parsedCode });
        return;
      }
      if (err instanceof SyntaxError) {
        sendJson(res, 400, { error: err.message, code: 'BAD_REQUEST' });
        return;
      }
      sendJson(res, 500, { error: err instanceof Error ? err.message : String(err), code: 'INTERNAL' });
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
