import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { MainToWorkerMessage, WorkerToMainMessage } from './ipc.js';
import { validateRepoPath } from './repo-session.js';

// Finder-launched macOS apps have a minimal PATH (/usr/bin:/bin:/usr/sbin:/sbin).
// Append common tool directories (deduplicated) so git-lfs and ffmpeg are found.
function ensureMacToolPaths(): void {
  const existing = (process.env.PATH ?? '').split(path.delimiter).filter(Boolean);
  const seen = new Set(existing);
  const extras: string[] = [];
  if (typeof process.resourcesPath === 'string' && process.resourcesPath) {
    extras.push(path.join(process.resourcesPath, 'bin'));
  }
  extras.push('/opt/homebrew/bin', '/usr/local/bin', '/opt/local/bin');
  for (const dir of extras) {
    if (!seen.has(dir) && fs.existsSync(dir)) {
      existing.push(dir);
      seen.add(dir);
    }
  }
  process.env.PATH = existing.join(path.delimiter);
}

ensureMacToolPaths();

interface ServerHandleLike {
  port: number;
  stopAccepting(): Promise<void>;
  forceCloseConnections(): void;
}

interface ShareSessionLike {
  ready: Promise<{ url: string; port: number; readOnly: boolean; token: string }>;
  stop(): Promise<void>;
  done: Promise<{ reason: string; code?: string; detail?: string }>;
}

interface CoreModules {
  startServer: (
    repoDir: string,
    opts: { port: number; accessToken: string; readOnly: boolean },
  ) => Promise<ServerHandleLike>;
  startShareSession: (opts: {
    repoDir: string;
    readOnly: boolean;
    cloudflaredPath: string;
    port?: number;
  }) => ShareSessionLike;
  runDoctor?: (opts: { repo: string }) => Promise<{ ok: boolean; checks?: Array<{ id: string; status: string; message?: string }> }>;
}

const port = (process as unknown as {
  parentPort?: {
    on(event: string, listener: (e: { data: MainToWorkerMessage }) => void): void;
    postMessage(msg: WorkerToMainMessage): void;
  };
}).parentPort;

let activeServer: ServerHandleLike | null = null;
let activeShare: ShareSessionLike | null = null;
let loadedCoreDir: string | null = null;
let core: CoreModules | null = null;

async function loadCore(coreDir: string): Promise<CoreModules> {
  if (core && loadedCoreDir === coreDir) return core;
  const serverUrl = pathToFileURL(path.join(coreDir, 'dist', 'service', 'server.js')).href;
  const shareUrl = pathToFileURL(path.join(coreDir, 'dist', 'service', 'share.js')).href;
  const doctorUrl = pathToFileURL(path.join(coreDir, 'dist', 'doctor', 'index.js')).href;
  const serverMod = (await import(serverUrl)) as { startServer: CoreModules['startServer'] };
  const shareMod = (await import(shareUrl)) as { startShareSession: CoreModules['startShareSession'] };
  let runDoctor: CoreModules['runDoctor'];
  try {
    const doctorMod = (await import(doctorUrl)) as { runDoctor?: CoreModules['runDoctor'] };
    runDoctor = doctorMod.runDoctor;
  } catch {
    runDoctor = undefined;
  }
  core = {
    startServer: serverMod.startServer,
    startShareSession: shareMod.startShareSession,
    runDoctor,
  };
  loadedCoreDir = coreDir;
  return core;
}

async function stopActiveShare(): Promise<void> {
  if (!activeShare) return;
  const s = activeShare;
  activeShare = null;
  await s.stop();
  await s.done;
}

async function stopActiveServer(): Promise<void> {
  if (!activeServer) return;
  const srv = activeServer;
  activeServer = null;
  try {
    await srv.stopAccepting();
  } catch {
    srv.forceCloseConnections();
  }
}

async function cleanupAll(): Promise<void> {
  await stopActiveShare();
  await stopActiveServer();
}

function send(msg: WorkerToMainMessage): void {
  port?.postMessage(msg);
}

if (port) {
  port.on('close', () => {
    void cleanupAll();
  });

  port.on('message', (event) => {
    const msg = event.data;
    void (async () => {
      try {
        if (msg.type === 'open-repo') {
          const checked = validateRepoPath(msg.repoDir);
          if (!checked.ok || !checked.repoDir) {
            send({
              type: 'repo-error',
              reqId: msg.reqId,
              gen: msg.gen,
              message: checked.error ?? 'Invalid repository path.',
            });
            return;
          }
          const c = await loadCore(msg.coreDir);
          if (c.runDoctor) {
            const doc = await c.runDoctor({ repo: checked.repoDir });
            if (!doc.ok) {
              const failed = (doc.checks ?? [])
                .filter((chk) => chk.status === 'fail')
                .map((chk) => `${chk.id}: ${chk.message ?? 'failed'}`)
                .join('; ');
              send({
                type: 'repo-error',
                reqId: msg.reqId,
                gen: msg.gen,
                message: failed || 'Repository doctor check failed.',
              });
              return;
            }
          }
          await cleanupAll();
          const token = crypto.randomBytes(32).toString('base64url');
          const srv = await c.startServer(checked.repoDir, {
            port: 0,
            accessToken: token,
            readOnly: false,
          });
          activeServer = srv;
          send({
            type: 'repo-ready',
            reqId: msg.reqId,
            gen: msg.gen,
            repoDir: checked.repoDir,
            port: srv.port,
            token,
          });
          return;
        }

        if (msg.type === 'close-repo') {
          await cleanupAll();
          send({ type: 'repo-closed', reqId: msg.reqId, gen: msg.gen });
          return;
        }

        if (msg.type === 'start-share') {
          await stopActiveShare();
          if (!fs.existsSync(msg.cloudflaredPath)) {
            send({
              type: 'share-done',
              reqId: msg.reqId,
              gen: msg.gen,
              reason: 'failed',
              code: 'TUNNEL_SPAWN_FAILED',
              detail: `Bundled cloudflared not found at ${msg.cloudflaredPath}`,
            });
            return;
          }
          fs.accessSync(msg.cloudflaredPath, fs.constants.X_OK);
          if (!core) {
            throw new Error('Core is not loaded yet.');
          }
          const session = core.startShareSession({
            repoDir: msg.repoDir,
            readOnly: msg.readOnly,
            cloudflaredPath: msg.cloudflaredPath,
          });
          activeShare = session;

          session.ready.then(
            (info) => {
              send({
                type: 'share-ready',
                reqId: msg.reqId,
                gen: msg.gen,
                url: info.url,
                port: info.port,
                readOnly: info.readOnly,
                token: info.token,
              });
            },
            () => {
              // Reported via done below
            },
          );

          const done = await session.done;
          if (activeShare === session) {
            activeShare = null;
          }
          send({
            type: 'share-done',
            reqId: msg.reqId,
            gen: msg.gen,
            reason: done.reason,
            code: done.code,
            detail: done.detail,
          });
          return;
        }

        if (msg.type === 'stop-share') {
          await stopActiveShare();
          send({
            type: 'share-done',
            reqId: msg.reqId,
            gen: msg.gen,
            reason: 'stopped',
          });
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (msg.type === 'open-repo') {
          send({ type: 'repo-error', reqId: msg.reqId, gen: msg.gen, message });
        } else {
          send({ type: 'error', reqId: msg.reqId, gen: msg.gen, message });
        }
      }
    })();
  });
}
