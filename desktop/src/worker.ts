import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { MainToWorkerMessage, WorkerToMainMessage } from './ipc.js';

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
  const serverMod = (await import(serverUrl)) as { startServer: CoreModules['startServer'] };
  const shareMod = (await import(shareUrl)) as { startShareSession: CoreModules['startShareSession'] };
  core = {
    startServer: serverMod.startServer,
    startShareSession: shareMod.startShareSession,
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
          await cleanupAll();
          const c = await loadCore(msg.coreDir);
          const token = crypto.randomBytes(32).toString('base64url');
          const srv = await c.startServer(msg.repoDir, {
            port: 0,
            accessToken: token,
            readOnly: false,
          });
          activeServer = srv;
          send({
            type: 'repo-ready',
            reqId: msg.reqId,
            gen: msg.gen,
            repoDir: msg.repoDir,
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
