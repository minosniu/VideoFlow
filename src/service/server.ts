import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  applyCart,
  CartRollbackError,
  computeWorkspaceId,
  MAX_CART_BODY_BYTES,
  planCart,
  releaseStaleAppliedRecords,
  validateCartRequest,
} from '../features/cart/index.js';
import {
  checkoutCommit,
  MAX_CHECKOUT_BODY_BYTES,
  validateCheckoutRequest,
} from '../git/checkout.js';
import { BlockedError, CheckoutError, ReleaseError, SaveFailedError, VideoFlowError } from '../errors.js';
import { readTextArtifact } from '../git/artifacts.js';
import {
  createReleaseTag,
  MAX_RELEASE_BODY_BYTES,
  normalizeCommitSha,
  previewRelease,
  ReleasePreviewError,
  validateReleaseRequest,
} from '../git/release.js';
import { checkObject, lfsObjectPath, resolveGitCommonDir } from '../git/lfs.js';
import { buildReleaseGraph, buildSnapshotReuse } from '../features/graph/index.js';
import { runGit } from '../git/exec.js';
import { isExcludedRef } from '../git/ref-scope.js';
import {
  assertRefSyntax,
  headRef,
  listSnapshots,
  readSingleLfsAsset,
  readSnapshotAssets,
  readSnapshotPointers,
  resolveCommit,
  resolveCommitOrNull,
} from '../git/snapshots.js';
import { assetKindFromPath, mimeFromPath, parseByteRange } from '../gui/range.js';
import {
  cookieName,
  cookieValue,
  isAuthorized,
  LOGIN_BODY_LIMIT,
  LOGIN_HTML,
  parsePublicOrigin,
  tokenMatches,
} from './auth.js';
import { getHeadShaNullable, getSaveRequestStatus, PlanChangedError, saveCartPlan } from '../save.js';
import {
  buildSavePlan,
  MAX_SAVE_BODY_BYTES,
  validateSaveCommitRequest,
  validateSavePlanRequest,
} from '../save-plan.js';

export interface ServerHandle {
  url: string;
  port: number;
  close: () => Promise<void>;
  stopAccepting: () => Promise<void>;
  forceCloseConnections: () => void;
}

const GUI_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'gui');
const GUI_JS_ALLOWLIST = new Set([
  'preview-state.js',
  'i18n.js',
  'checkout-state.js',
  'api-client.js',
  'release-state.js',
  'release-modal.js',
  'deep-link.js',
  'readonly-view.js',
  'artifact-viewer.js',
  'toast.js',
  'popover-content.js',
  'features/grid/index.js',
  'features/grid/grid-state.js',
  'features/grid/grid-player.js',
  'features/cart/index.js',
  'features/cart/cart-state.js',
  'features/compare/index.js',
  'features/compare/compare-state.js',
  'features/graph/index.js',
  'features/graph/graph-layout.js',
  'features/graph/graph-state.js',
  'features/graph/revision-sync.js',
]);
const GUI_CSS_ALLOWLIST = new Set(['styles.css']);

function sendJson(
  res: http.ServerResponse,
  status: number,
  body: unknown,
  extraHeaders?: Record<string, string>,
): void {
  const payload = JSON.stringify(body);
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  if (extraHeaders) {
    for (const [k, v] of Object.entries(extraHeaders)) {
      res.setHeader(k, v);
    }
  }
  res.setHeader('Content-Length', String(Buffer.byteLength(payload)));
  res.end(payload);
}

export function errorToStatus(err: unknown): number {
  if (err instanceof VideoFlowError && 'httpStatus' in err && typeof err.httpStatus === 'number') {
    return err.httpStatus;
  }
  if (err instanceof VideoFlowError) {
    if (
      err.code === 'CONFLICT' ||
      err.code === 'BASE_CHANGED' ||
      err.code === 'LOCKED' ||
      err.code === 'APPLY_FAILED' ||
      err.code === 'OBJECT_CORRUPT' ||
      err.code === 'REUSE_CHANGED' ||
      err.code === 'TRACKING_MISMATCH' ||
      err.code === 'WORKSPACE_MISMATCH' ||
      err.code === 'BLOCKED' ||
      err.code === 'PLAN_CHANGED' ||
      err.code === 'DETACHED_HEAD' ||
      err.code === 'BRANCH_NAME_UNAVAILABLE' ||
      err.code === 'TARGET_IGNORED' ||
      err.code === 'TARGET_STAGED' ||
      err.code === 'APPLIED_FILE_CHANGED' ||
      err.code === 'TREE_VERIFY_FAILED' ||
      err.code === 'RESULT_UNKNOWN' ||
      err.code === 'REQUEST_ID_USED' ||
      err.code === 'REQUEST_MISMATCH' ||
      err.code === 'SAVE_FAILED' ||
      err.code === 'SOURCES_PATH_CONFLICT' ||
      err.code === 'DROP_NOT_IN_HEAD' ||
      err.code === 'DROP_NOT_LFS' ||
      err.code === 'DROP_OID_MISMATCH' ||
      err.code === 'DROP_WORKTREE_MODIFIED' ||
      err.code === 'DROP_ADD_SAME_OID' ||
      err.code === 'REPLACE_PAIR_INVALID'
    ) {
      return 409;
    }
    if (err.code === 'TOO_MANY_RELEASES') {
      return 422;
    }
    if (
      err.code === 'INVALID_REQUEST' ||
      err.code === 'INVALID_PATH' ||
      err.code === 'INVALID_ID' ||
      err.code === 'VALIDATION' ||
      err.code === 'NOT_LFS' ||
      err.code === 'POINTER_MISMATCH' ||
      err.code === 'BARE_REPO' ||
      err.code === 'SOURCES_MALFORMED'
    ) {
      return 400;
    }
    if (
      err.code === 'SOURCE_MISSING' ||
      err.code === 'OBJECT_MISSING' ||
      err.code === 'SOURCE_SHA_MISSING' ||
      err.code === 'COMMIT_NOT_FOUND'
    ) {
      return 404;
    }
  }
  return 500;
}

function checkSameOrigin(req: http.IncomingMessage, expectedOrigin: string): boolean {
  if (req.headers.origin !== expectedOrigin) return false;
  const ct = (req.headers['content-type'] ?? '').split(';')[0]?.trim().toLowerCase();
  if (ct !== 'application/json') return false;
  return true;
}

function checkReadOrigin(req: http.IncomingMessage, expectedOrigin: string): boolean {
  if (req.headers.origin !== undefined && req.headers.origin !== expectedOrigin) return false;
  const fetchSite = req.headers['sec-fetch-site'];
  if (fetchSite !== undefined && fetchSite !== 'same-origin' && fetchSite !== 'none') return false;
  return true;
}

function readJsonBody(req: http.IncomingMessage, limit: number): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let tooLarge = false;
    req.on('data', (chunk: Buffer) => {
      if (tooLarge) return;
      total += chunk.length;
      if (total > limit) {
        tooLarge = true;
        reject(Object.assign(new Error('Request body too large.'), { statusCode: 413, code: 'PAYLOAD_TOO_LARGE' }));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (tooLarge) return;
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(Object.assign(new Error('Invalid JSON body.'), { statusCode: 400, code: 'INVALID_JSON' }));
      }
    });
    req.on('error', (err) => {
      if (!tooLarge) reject(err);
    });
  });
}

export interface BoundedSet {
  has: (key: string) => boolean;
  add: (key: string) => void;
  readonly size: number;
}

export function createBoundedSet(max = 4096): BoundedSet {
  const map = new Map<string, true>();
  return {
    has(key: string): boolean {
      if (!map.has(key)) return false;
      map.delete(key);
      map.set(key, true);
      return true;
    },
    add(key: string): void {
      if (map.has(key)) {
        map.delete(key);
      } else if (map.size >= max) {
        const oldest = map.keys().next().value;
        if (oldest !== undefined) {
          map.delete(oldest);
        }
      }
      map.set(key, true);
    },
    get size(): number {
      return map.size;
    },
  };
}

export async function startServer(
  repoDir: string,
  options: {
    port?: number;
    env?: NodeJS.ProcessEnv;
    publicOrigins?: string[];
    accessToken?: string;
    readOnly?: boolean;
    onOriginRegistrar?: (register: (origin: string) => void) => void;
  } = {},
): Promise<ServerHandle> {
  const verifiedOids = createBoundedSet(4096);
  let cachedCommonDir: string | undefined;
  const getCommonDir = (): string => {
    if (cachedCommonDir === undefined) {
      cachedCommonDir = resolveGitCommonDir(repoDir, options.env);
    }
    return cachedCommonDir;
  };
  const allowed = new Map<string, string>();
  const publicOriginEntries = (options.publicOrigins ?? []).map((o) => parsePublicOrigin(o));
  for (const entry of publicOriginEntries) {
    allowed.set(entry.host, entry.origin);
  }
  const accessToken = options.accessToken;
  const readOnly = Boolean(options.readOnly);
  const cachedWorkspaceId = computeWorkspaceId(repoDir, options.env);
  let listenPort = options.port ?? 0;

  const server = http.createServer(async (req, res) => {
    try {
      const hostKey = req.headers.host?.toLowerCase();
      const expectedOrigin = hostKey ? allowed.get(hostKey) : undefined;
      if (!expectedOrigin) {
        sendJson(res, 403, { code: 'FORBIDDEN_HOST', error: 'Forbidden host.', items: [] });
        return;
      }

      const url = new URL(req.url ?? '/', expectedOrigin);
      const pathname = url.pathname;
      const method = req.method ?? 'GET';

      // Login route (handled before auth & read-only checks)
      if (method === 'POST' && pathname === '/api/auth/login') {
        if (!accessToken) {
          sendJson(res, 404, { code: 'NOT_FOUND', error: 'Not found.', items: [] });
          return;
        }
        if (!checkSameOrigin(req, expectedOrigin)) {
          sendJson(res, 403, { code: 'FORBIDDEN', error: 'Cross-origin or invalid request.', items: [] });
          return;
        }
        let body: unknown;
        try {
          body = await readJsonBody(req, LOGIN_BODY_LIMIT);
        } catch (err) {
          const e = err as { statusCode?: number; code?: string; message?: string };
          sendJson(res, e.statusCode ?? 400, { code: e.code ?? 'INVALID_REQUEST', error: e.message ?? 'Bad request', items: [] });
          return;
        }
        if (
          typeof body !== 'object' ||
          body === null ||
          Array.isArray(body) ||
          typeof (body as { token?: unknown }).token !== 'string'
        ) {
          sendJson(res, 400, { code: 'INVALID_REQUEST', error: 'Body must be { token: string }.', items: [] });
          return;
        }
        if (!tokenMatches((body as { token: string }).token, accessToken)) {
          sendJson(res, 401, { code: 'UNAUTHORIZED', error: 'Invalid token.', items: [] });
          return;
        }
        const secureAttr = expectedOrigin.startsWith('https:') ? '; Secure' : '';
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader(
          'Set-Cookie',
          `${cookieName(listenPort)}=${cookieValue(accessToken, listenPort)}; HttpOnly; SameSite=Lax; Path=/${secureAttr}`,
        );
        sendJson(res, 200, { ok: true });
        return;
      }

      // Auth check (when accessToken is configured)
      if (accessToken && !isAuthorized(req.headers, accessToken, listenPort)) {
        const accept = req.headers.accept ?? '';
        if (method === 'GET' && pathname === '/' && accept.includes('text/html')) {
          const html = Buffer.from(LOGIN_HTML, 'utf8');
          res.statusCode = 401;
          res.setHeader('Cache-Control', 'no-store');
          res.setHeader('Content-Type', 'text/html; charset=utf-8');
          res.setHeader('X-Content-Type-Options', 'nosniff');
          res.setHeader('Content-Length', String(html.length));
          res.end(html);
          return;
        }
        sendJson(res, 401, { code: 'UNAUTHORIZED', error: 'Authentication required.', items: [] });
        return;
      }

      // Read-only mode guard (after auth; login already handled above)
      if (readOnly && method !== 'GET') {
        const isAllowedReadPost =
          method === 'POST' && (pathname === '/api/cart/preview' || pathname === '/api/save/plan');
        if (!isAllowedReadPost) {
          sendJson(res, 403, { code: 'READ_ONLY_MODE', error: 'Server is running in read-only mode.', items: [] });
          return;
        }
      }

      if (method === 'GET' && pathname === '/') {
        const html = fs.readFileSync(path.join(GUI_DIR, 'index.html'));
        res.statusCode = 200;
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader('Content-Length', String(html.length));
        res.end(html);
        return;
      }

      if (method === 'GET' && pathname === '/favicon.ico') {
        res.statusCode = 204;
        res.end();
        return;
      }

      if (method === 'GET' && pathname.startsWith('/gui/')) {
        const file = pathname.slice('/gui/'.length);
        if (GUI_JS_ALLOWLIST.has(file)) {
          try {
            const js = fs.readFileSync(path.join(GUI_DIR, file));
            res.statusCode = 200;
            res.setHeader('Content-Type', 'text/javascript; charset=utf-8');
            res.setHeader('X-Content-Type-Options', 'nosniff');
            res.setHeader('Content-Length', String(js.length));
            res.end(js);
          } catch (err) {
            const code = (err as NodeJS.ErrnoException)?.code;
            if (code === 'ENOENT' || code === 'ENOTDIR') {
              sendJson(res, 404, { code: 'NOT_FOUND', error: `Not found: ${pathname}` });
            } else {
              throw err;
            }
          }
          return;
        }
        if (GUI_CSS_ALLOWLIST.has(file)) {
          try {
            const css = fs.readFileSync(path.join(GUI_DIR, file));
            res.statusCode = 200;
            res.setHeader('Content-Type', 'text/css; charset=utf-8');
            res.setHeader('X-Content-Type-Options', 'nosniff');
            res.setHeader('Content-Length', String(css.length));
            res.end(css);
          } catch (err) {
            const code = (err as NodeJS.ErrnoException)?.code;
            if (code === 'ENOENT' || code === 'ENOTDIR') {
              sendJson(res, 404, { code: 'NOT_FOUND', error: `Not found: ${pathname}` });
            } else {
              throw err;
            }
          }
          return;
        }
      }

      if (method === 'GET' && pathname.startsWith('/api/')) {
        if (!checkReadOrigin(req, expectedOrigin)) {
          sendJson(res, 403, { code: 'FORBIDDEN_ORIGIN', error: 'Forbidden origin.', items: [] });
          return;
        }
      }

      if (method === 'GET' && pathname === '/api/artifact') {
        const artifactHeaders = {
          'X-Content-Type-Options': 'nosniff',
          'Cache-Control': 'no-store',
        };
        const shaParam = url.searchParams.get('sha') ?? '';
        const relPath = url.searchParams.get('path') ?? '';
        try {
          const artifact = readTextArtifact(repoDir, shaParam, relPath, options.env);
          sendJson(res, 200, artifact, artifactHeaders);
        } catch (err) {
          const status = errorToStatus(err);
          const code = err instanceof VideoFlowError ? err.code : 'INTERNAL_ERROR';
          const error = err instanceof Error ? err.message : 'Unknown error';
          const items =
            err instanceof VideoFlowError && 'items' in err && Array.isArray(err.items)
              ? err.items
              : [];
          sendJson(res, status, { code, error, items }, artifactHeaders);
        }
        return;
      }

      if (method === 'GET' && pathname === '/api/release/preview') {
        const sha = normalizeCommitSha(url.searchParams.get('sha'));
        if (!sha) {
          sendJson(res, 400, { code: 'INVALID_COMMIT', error: 'Invalid commit SHA.', items: [] });
          return;
        }
        const preview = previewRelease(repoDir, sha, { env: options.env });
        sendJson(res, 200, preview);
        return;
      }

      if (method === 'GET' && pathname === '/api/graph/releases') {
        const graph = buildReleaseGraph(repoDir, options.env);
        const snapshotReuse = buildSnapshotReuse(repoDir, options.env);
        sendJson(res, 200, { ...graph, snapshotReuse });
        return;
      }

      if (method === 'GET' && pathname === '/api/revision') {
        const revHeadRes = runGit(['rev-parse', '--verify', 'HEAD'], {
          cwd: repoDir,
          env: options.env,
          allowFail: true,
        });
        const revHead = revHeadRes.status === 0 ? revHeadRes.stdout.trim() || null : null;
        const symRefRes = runGit(['symbolic-ref', '-q', 'HEAD'], {
          cwd: repoDir,
          env: options.env,
          allowFail: true,
        });
        const revHeadRef = symRefRes.status === 0 ? symRefRes.stdout.trim() || null : null;
        const refsRes = runGit(['for-each-ref', '--format=%(refname) %(objectname)'], {
          cwd: repoDir,
          env: options.env,
        });
        const refs: string[] = [];
        for (const line of refsRes.stdout.split(/\r?\n/)) {
          if (!line) continue;
          const sp = line.indexOf(' ');
          const refname = sp === -1 ? line : line.slice(0, sp);
          if (isExcludedRef(refname)) continue;
          refs.push(line);
        }
        const revision = crypto
          .createHash('sha256')
          .update(JSON.stringify({ headSha: revHead, headRef: revHeadRef, refs }))
          .digest('hex');
        sendJson(res, 200, {
          revision,
          headSha: revHead,
          headRef: revHeadRef,
          workspaceId: cachedWorkspaceId,
          readOnly,
        });
        return;
      }

      if (method === 'GET' && pathname === '/api/snapshots') {
        const graph = listSnapshots(repoDir, options.env);
        const workspaceId = cachedWorkspaceId;
        const sha = getHeadShaNullable(repoDir, options.env);
        const ref = headRef(repoDir, options.env);
        const repo = fs.realpathSync(repoDir);
        sendJson(res, 200, { workspaceId, baseSha: sha, headSha: sha, headRef: ref, repo, readOnly, ...graph });
        return;
      }

      if (method === 'GET' && pathname === '/api/show') {
        const shaParam = url.searchParams.get('sha') ?? '';
        if (!shaParam) {
          sendJson(res, 400, { code: 'INVALID_REQUEST', error: 'Missing sha parameter.', items: [] });
          return;
        }
        assertRefSyntax(shaParam);
        const sha = resolveCommitOrNull(repoDir, shaParam, options.env);
        if (!sha) {
          sendJson(res, 404, { code: 'COMMIT_NOT_FOUND', error: `Commit not found: ${shaParam}`, items: [] });
          return;
        }
        const compareToParam = url.searchParams.get('compareTo');
        let baseSha: string | null = null;
        if (compareToParam !== null) {
          if (compareToParam === '') {
            sendJson(res, 400, { code: 'INVALID_REQUEST', error: 'compareTo must not be empty.', items: [] });
            return;
          }
          assertRefSyntax(compareToParam);
          baseSha = resolveCommitOrNull(repoDir, compareToParam, options.env);
          if (!baseSha) {
            sendJson(res, 404, { code: 'COMMIT_NOT_FOUND', error: `Commit not found: ${compareToParam}`, items: [] });
            return;
          }
        }
        const commonDir = getCommonDir();
        const assets = readSnapshotAssets(repoDir, sha, options.env, { commonDir });
        if (baseSha === null) {
          sendJson(res, 200, assets);
          return;
        }
        if (baseSha === sha) {
          sendJson(res, 200, {
            ...assets,
            allAssets: assets.allAssets.map((a) => ({ ...a, diffStatus: 'same' as const })),
          });
          return;
        }
        const basePointers = readSnapshotPointers(repoDir, baseSha, options.env, { commonDir });
        const diffAssets = assets.allAssets.map((a) => {
          const base = basePointers.get(a.path);
          if (!base) {
            return { ...a, diffStatus: 'only_in_target' as const };
          }
          if (base.oid === a.oid) {
            return { ...a, diffStatus: 'same' as const };
          }
          return { ...a, diffStatus: 'modified' as const, baseOid: base.oid, baseSize: base.size };
        });
        sendJson(res, 200, { ...assets, allAssets: diffAssets });
        return;
      }

      if (method === 'GET' && pathname === '/api/media') {
        const shaParam = url.searchParams.get('sha') ?? '';
        const relPath = url.searchParams.get('path') ?? '';
        const oid = url.searchParams.get('oid') ?? '';
        if (!shaParam || !relPath || !/^[0-9a-f]{64}$/.test(oid)) {
          sendJson(res, 400, { code: 'INVALID_REQUEST', error: 'Invalid media parameters.', items: [] });
          return;
        }
        const sha = resolveCommit(repoDir, shaParam, options.env);
        let asset: { oid: string; size: number } | null;
        try {
          asset = readSingleLfsAsset(repoDir, sha, relPath, options.env);
        } catch {
          sendJson(res, 400, { code: 'INVALID_REQUEST', error: 'Invalid media parameters.', items: [] });
          return;
        }
        if (!asset || asset.oid !== oid) {
          sendJson(res, 404, { code: 'ASSET_NOT_FOUND', error: 'Asset not found in snapshot.', items: [] });
          return;
        }
        const commonDir = getCommonDir();
        const objPath = lfsObjectPath(repoDir, oid, options.env, commonDir);
        let stat: fs.Stats;
        try {
          stat = fs.lstatSync(objPath);
        } catch {
          sendJson(res, 404, { code: 'OBJECT_MISSING', error: 'Local LFS object is missing.', items: [relPath] });
          return;
        }
        if (!stat.isFile() || stat.size !== asset.size) {
          sendJson(res, 409, { code: 'OBJECT_CORRUPT', error: 'Local LFS object size mismatch.', items: [relPath] });
          return;
        }
        if (!verifiedOids.has(oid)) {
          const status = await checkObject(repoDir, oid, asset.size, options.env, commonDir);
          if (status !== 'ok') {
            sendJson(res, status === 'missing' ? 404 : 409, {
              code: status === 'missing' ? 'OBJECT_MISSING' : 'OBJECT_CORRUPT',
              error: `Local LFS object is ${status}.`,
              items: [relPath],
            });
            return;
          }
          verifiedOids.add(oid);
        }

        const range = parseByteRange(
          typeof req.headers.range === 'string' ? req.headers.range : undefined,
          stat.size,
        );
        if (range.kind === 'invalid') {
          res.statusCode = 400;
          res.end('Invalid Range');
          return;
        }
        if (range.kind === 'unsatisfiable') {
          res.statusCode = 416;
          res.setHeader('Content-Range', `bytes */${stat.size}`);
          res.end();
          return;
        }
        const start = range.kind === 'partial' ? range.start : 0;
        const end = range.kind === 'partial' ? range.end : Math.max(stat.size - 1, 0);
        const length = stat.size === 0 ? 0 : end - start + 1;
        res.statusCode = range.kind === 'partial' ? 206 : 200;
        res.setHeader('Accept-Ranges', 'bytes');
        res.setHeader('Content-Type', mimeFromPath(relPath));
        res.setHeader('Content-Length', String(length));
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader('Content-Security-Policy', 'sandbox');
        if (assetKindFromPath(relPath) === 'other') {
          const encodedName = encodeURIComponent(path.basename(relPath));
          res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodedName}`);
        }
        if (range.kind === 'partial') {
          res.setHeader('Content-Range', `bytes ${start}-${end}/${stat.size}`);
        }
        if (length === 0) {
          res.end();
          return;
        }
        const stream = fs.createReadStream(objPath, { start, end });
        stream.on('error', (err) => {
          if (!res.headersSent) {
            sendJson(res, 500, { code: 'INTERNAL_ERROR', error: 'Failed to read media object.', items: [relPath] });
          } else {
            res.destroy(err);
          }
        });
        res.on('close', () => {
          if (!res.writableEnded) {
            stream.destroy();
          }
        });
        stream.pipe(res);
        return;
      }

      if (method === 'POST' && (pathname === '/api/cart/preview' || pathname === '/api/cart/apply')) {
        if (!checkSameOrigin(req, expectedOrigin)) {
          sendJson(res, 403, { code: 'FORBIDDEN', error: 'Cross-origin or invalid request.', items: [] });
          return;
        }
        let body: unknown;
        try {
          body = await readJsonBody(req, MAX_CART_BODY_BYTES);
        } catch (err) {
          const e = err as { statusCode?: number; code?: string; message?: string };
          sendJson(res, e.statusCode ?? 400, { code: e.code ?? 'INVALID_REQUEST', error: e.message ?? 'Bad request', items: [] });
          return;
        }
        const cartReq = validateCartRequest(body);
        const currentWs = computeWorkspaceId(repoDir, options.env);
        if (cartReq.workspaceId !== currentWs) {
          sendJson(res, 409, { code: 'WORKSPACE_MISMATCH', error: 'workspaceId does not match server repo.', items: [] });
          return;
        }
        if (pathname === '/api/cart/preview') {
          const plan = await planCart(repoDir, cartReq.baseSha, cartReq.items, { env: options.env });
          sendJson(res, 200, plan);
          return;
        }
        const result = await applyCart(repoDir, cartReq, { env: options.env });
        sendJson(res, 200, result);
        return;
      }

      if (method === 'POST' && pathname === '/api/cart/release-applied') {
        if (!checkSameOrigin(req, expectedOrigin)) {
          sendJson(res, 403, { code: 'FORBIDDEN', error: 'Cross-origin or invalid request.', items: [] });
          return;
        }
        let body: unknown;
        try {
          body = await readJsonBody(req, MAX_SAVE_BODY_BYTES);
        } catch (err) {
          const e = err as { statusCode?: number; code?: string; message?: string };
          sendJson(res, e.statusCode ?? 400, { code: e.code ?? 'INVALID_REQUEST', error: e.message ?? 'Bad request', items: [] });
          return;
        }
        const releaseReq = validateSavePlanRequest(body, { allowDrops: false });
        const result = await releaseStaleAppliedRecords(repoDir, releaseReq, { env: options.env });
        sendJson(res, 200, result);
        return;
      }

      if (method === 'POST' && pathname === '/api/save/plan') {
        if (!checkSameOrigin(req, expectedOrigin)) {
          sendJson(res, 403, { code: 'FORBIDDEN', error: 'Cross-origin or invalid request.', items: [] });
          return;
        }
        let body: unknown;
        try {
          body = await readJsonBody(req, MAX_SAVE_BODY_BYTES);
        } catch (err) {
          const e = err as { statusCode?: number; code?: string; message?: string };
          sendJson(res, e.statusCode ?? 400, { code: e.code ?? 'INVALID_REQUEST', error: e.message ?? 'Bad request', items: [] });
          return;
        }
        const planReq = validateSavePlanRequest(body);
        const plan = await buildSavePlan(repoDir, planReq, { env: options.env });
        sendJson(res, 200, plan);
        return;
      }

      if (method === 'POST' && pathname === '/api/save/commit') {
        if (!checkSameOrigin(req, expectedOrigin)) {
          sendJson(res, 403, { code: 'FORBIDDEN', error: 'Cross-origin or invalid request.', items: [] });
          return;
        }
        let body: unknown;
        try {
          body = await readJsonBody(req, MAX_SAVE_BODY_BYTES);
        } catch (err) {
          const e = err as { statusCode?: number; code?: string; message?: string };
          sendJson(res, e.statusCode ?? 400, { code: e.code ?? 'INVALID_REQUEST', error: e.message ?? 'Bad request', items: [] });
          return;
        }
        const commitReq = validateSaveCommitRequest(body);
        const result = await saveCartPlan(repoDir, {
          ...commitReq,
          env: options.env,
        });
        sendJson(res, 200, result);
        return;
      }

      if (method === 'POST' && pathname === '/api/checkout') {
        if (!checkSameOrigin(req, expectedOrigin)) {
          sendJson(res, 403, { code: 'FORBIDDEN', error: 'Cross-origin or invalid request.', items: [] });
          return;
        }
        let body: unknown;
        try {
          body = await readJsonBody(req, MAX_CHECKOUT_BODY_BYTES);
        } catch (err) {
          const e = err as { statusCode?: number; code?: string; message?: string };
          sendJson(res, e.statusCode ?? 400, { code: e.code ?? 'INVALID_REQUEST', error: e.message ?? 'Bad request', items: [] });
          return;
        }
        const checkoutReq = validateCheckoutRequest(body);
        const result = await checkoutCommit(repoDir, checkoutReq, { env: options.env });
        sendJson(res, 200, result);
        return;
      }

      if (method === 'POST' && pathname === '/api/release') {
        if (!checkSameOrigin(req, expectedOrigin)) {
          sendJson(res, 403, { code: 'FORBIDDEN', error: 'Cross-origin or invalid request.', items: [] });
          return;
        }
        let body: unknown;
        try {
          body = await readJsonBody(req, MAX_RELEASE_BODY_BYTES);
        } catch (err) {
          const e = err as { statusCode?: number; code?: string; message?: string };
          sendJson(res, e.statusCode ?? 400, { code: e.code ?? 'INVALID_REQUEST', error: e.message ?? 'Bad request', items: [] });
          return;
        }
        const releaseReq = validateReleaseRequest(body);
        const result = await createReleaseTag(repoDir, releaseReq, { env: options.env });
        sendJson(res, 200, result);
        return;
      }

      if (method === 'GET' && pathname === '/api/save/status') {
        const requestId = url.searchParams.get('requestId') ?? '';
        if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(requestId)) {
          sendJson(res, 400, { code: 'INVALID_REQUEST', error: 'Invalid requestId parameter.', items: [] });
          return;
        }
        const status = getSaveRequestStatus(repoDir, requestId, options.env);
        sendJson(res, 200, status);
        return;
      }

      sendJson(res, 404, { code: 'NOT_FOUND', error: 'Not found.', items: [] });
    } catch (err) {
      if (err instanceof CartRollbackError) {
        sendJson(res, 409, {
          code: err.code,
          error: err.message,
          items: [],
          rolledBack: err.rolledBack,
          leftBehind: err.leftBehind,
        });
        return;
      }
      if (err instanceof SaveFailedError) {
        sendJson(res, 409, {
          code: err.code,
          error: err.message,
          phase: err.phase,
          items: [],
          targets: err.targets,
          rolledBack: err.rolledBack,
          leftBehind: err.leftBehind,
        });
        return;
      }
      if (err instanceof PlanChangedError) {
        sendJson(res, 409, {
          code: err.code,
          error: err.message,
          items: [],
          plan: err.freshPlan,
        });
        return;
      }
      if (err instanceof CheckoutError) {
        sendJson(res, err.httpStatus, {
          code: err.code,
          error: err.message,
          items: err.items,
        });
        return;
      }
      if (err instanceof ReleasePreviewError) {
        sendJson(res, err.httpStatus, {
          code: err.code,
          error: err.message,
          items: err.items,
        });
        return;
      }
      if (err instanceof ReleaseError) {
        sendJson(res, err.httpStatus, {
          code: err.code,
          error: err.message,
          items: err.items,
        });
        return;
      }
      if (err instanceof BlockedError) {
        sendJson(res, 409, {
          code: err.code,
          reasonCode: err.reasonCode,
          error: err.message,
          items: err.items,
        });
        return;
      }
      const status = errorToStatus(err);
      const code = err instanceof VideoFlowError ? err.code : 'INTERNAL';
      sendJson(res, status, {
        code,
        error: err instanceof Error ? err.message : String(err),
        items: [],
      });
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(listenPort, '127.0.0.1', () => {
      const addr = server.address();
      if (addr && typeof addr === 'object') {
        listenPort = addr.port;
      }
      allowed.set(`127.0.0.1:${listenPort}`, `http://127.0.0.1:${listenPort}`);
      allowed.set(`localhost:${listenPort}`, `http://localhost:${listenPort}`);
      resolve();
    });
  });

  let originRegistered = false;
  if (options.onOriginRegistrar) {
    options.onOriginRegistrar((rawOrigin: string) => {
      if (originRegistered) {
        throw new Error('Origin has already been registered for this server.');
      }
      const parsed = parsePublicOrigin(rawOrigin);
      allowed.set(parsed.host, parsed.origin);
      originRegistered = true;
    });
  }

  let closePromise: Promise<void> | undefined;
  const closeServer = (): Promise<void> => {
    if (!closePromise) {
      closePromise = new Promise((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve())),
      );
    }
    return closePromise;
  };

  return {
    url: `http://127.0.0.1:${listenPort}`,
    port: listenPort,
    close: closeServer,
    stopAccepting: () => {
      const p = closeServer();
      server.closeIdleConnections?.();
      return p;
    },
    forceCloseConnections: () => {
      server.closeAllConnections?.();
    },
  };
}
