import { spawn as nodeSpawn, type ChildProcess } from 'node:child_process';
import { randomBytes as nodeRandomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { EXIT_CODE } from '../errors.js';
import { runGit } from '../git/exec.js';
import { startServer as defaultStartServer, type ServerHandle } from './server.js';

export interface ShareOptions {
  repo: string;
  port?: number;
  allowWrite?: boolean;
  json?: boolean;
}

export interface ShareStreamLike {
  isTTY?: boolean;
  write: (chunk: string) => unknown;
}

export interface ShareSignalSource {
  on: (event: 'SIGINT' | 'SIGTERM' | 'SIGHUP', listener: () => void) => void;
  off: (event: 'SIGINT' | 'SIGTERM' | 'SIGHUP', listener: () => void) => void;
}

export interface ShareDeps {
  env?: NodeJS.ProcessEnv;
  spawn?: typeof nodeSpawn;
  stdout?: ShareStreamLike;
  stderr?: ShareStreamLike;
  startServer?: typeof defaultStartServer;
  randomBytes?: (size: number) => Buffer;
  timeoutMs?: number;
  graceMs?: number;
  signals?: ShareSignalSource;
  findExecutable?: (name: string, env?: NodeJS.ProcessEnv) => string | null;
}

const MAX_STREAM_BUFFER_BYTES = 64 * 1024;
const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_GRACE_MS = 5_000;
const TRY_CLOUDFLARE_SUFFIX = '.trycloudflare.com';
const LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

export function parseQuickTunnelOrigin(text: string): string | null {
  const matches = text.match(/https:\/\/\S+/g);
  if (!matches) return null;
  for (const raw of matches) {
    const cleaned = raw.replace(/[),.;'"`>\]}]+$/, '');
    let url: URL;
    try {
      url = new URL(cleaned);
    } catch {
      continue;
    }
    if (url.protocol !== 'https:') continue;
    if (url.username !== '' || url.password !== '') continue;
    if (url.port !== '') continue;
    if (url.pathname !== '/') continue;
    if (url.search !== '' || url.hash !== '') continue;
    const host = url.hostname.toLowerCase();
    if (!host.endsWith(TRY_CLOUDFLARE_SUFFIX)) continue;
    const label = host.slice(0, -TRY_CLOUDFLARE_SUFFIX.length);
    if (label === 'api' || !LABEL_RE.test(label)) continue;
    return `https://${host}`;
  }
  return null;
}

export function findExecutable(name: string, env: NodeJS.ProcessEnv = process.env): string | null {
  const pathEnv = env.PATH ?? '';
  if (!pathEnv) return null;
  const sep = path.delimiter;
  for (const dir of pathEnv.split(sep)) {
    if (!dir) continue;
    const candidate = path.join(dir, name);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      const st = fs.statSync(candidate);
      if (st.isFile()) return candidate;
    } catch {
      // Keep scanning
    }
  }
  return null;
}

function envWithoutToken(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const copy: NodeJS.ProcessEnv = { ...env };
  delete copy.VF_ACCESS_TOKEN;
  return copy;
}

export function withLoopbackNoProxy(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const copy = envWithoutToken(env);
  const existing = copy.NO_PROXY ?? copy.no_proxy ?? '';
  const parts = existing
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  for (const host of ['127.0.0.1', 'localhost']) {
    if (!parts.includes(host)) parts.push(host);
  }
  const value = parts.join(',');
  copy.NO_PROXY = value;
  copy.no_proxy = value;
  return copy;
}

function redactDiagnosticLine(line: string, accessToken: string): string {
  let out = line.trim();
  if (accessToken) {
    out = out.split(accessToken).join('[REDACTED]');
  }
  out = out.replace(/(authorization\s*[:=]\s*)\S+/gi, '$1[REDACTED]');
  out = out.replace(/((?:access[_-]?token|secret)\s*[:=]\s*)\S+/gi, '$1[REDACTED]');
  return out.length > 240 ? `${out.slice(0, 237)}...` : out;
}

function attachLineScanner(
  stream: NodeJS.ReadableStream | null,
  onLine: (line: string) => void,
): { stopScanning: () => void } {
  if (!stream) return { stopScanning: () => {} };
  let active = true;
  let buffered = '';
  const onData = (chunk: Buffer | string) => {
    if (!active) {
      // Keep draining stdout/stderr so cloudflared never blocks on a full pipe.
      return;
    }
    buffered += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
    if (buffered.length > MAX_STREAM_BUFFER_BYTES) {
      buffered = buffered.slice(-MAX_STREAM_BUFFER_BYTES);
    }
    let idx: number;
    while ((idx = buffered.indexOf('\n')) !== -1) {
      const line = buffered.slice(0, idx);
      buffered = buffered.slice(idx + 1);
      onLine(line);
    }
  };
  stream.on('data', onData);
  return {
    stopScanning: () => {
      active = false;
      buffered = '';
    },
  };
}

export interface ShareSessionOptions {
  repoDir: string;
  readOnly: boolean;
  cloudflaredPath: string;
  port?: number;
}

export interface ShareReady {
  url: string;
  port: number;
  readOnly: boolean;
  token: string;
}

export type ShareErrorCode =
  | 'SERVER_START_FAILED'
  | 'TUNNEL_SPAWN_FAILED'
  | 'TUNNEL_ERROR'
  | 'TUNNEL_EXITED_EARLY'
  | 'TUNNEL_EXITED'
  | 'TIMEOUT_URL'
  | 'TIMEOUT_REGISTER'
  | 'ORIGIN_REGISTER_FAILED'
  | 'CANCELLED';

export interface ShareDone {
  reason: 'stopped' | 'cancelled' | 'failed';
  code?: ShareErrorCode;
  detail?: string;
  diagnostics: string[];
}

export interface ShareSession {
  ready: Promise<ShareReady>;
  stop(): Promise<void>;
  done: Promise<ShareDone>;
}

export interface ShareSessionDeps {
  env?: NodeJS.ProcessEnv;
  spawn?: typeof nodeSpawn;
  startServer?: typeof defaultStartServer;
  randomBytes?: (size: number) => Buffer;
  timeoutMs?: number;
  graceMs?: number;
}

export function startShareSession(
  opts: ShareSessionOptions,
  deps: ShareSessionDeps = {},
): ShareSession {
  const env = envWithoutToken(deps.env ?? process.env);
  const spawnFn = deps.spawn ?? nodeSpawn;
  const startServerFn = deps.startServer ?? defaultStartServer;
  const randomBytesFn = deps.randomBytes ?? nodeRandomBytes;
  const timeoutMs = deps.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const graceMs = deps.graceMs ?? DEFAULT_GRACE_MS;

  const accessToken = randomBytesFn(32).toString('base64url');
  let registerOrigin: ((origin: string) => void) | undefined;
  let serverHandle: ServerHandle | null = null;
  let child: ChildProcess | null = null;
  let isReady = false;
  let stopRequested = false;
  let settled = false;
  let startupTimer: NodeJS.Timeout | undefined;
  let cleanupPromise: Promise<void> | null = null;
  const recentDiagnostics: string[] = [];

  const stdoutScanner = { stopScanning: () => {} };
  const stderrScanner = { stopScanning: () => {} };

  let resolveReady!: (value: ShareReady) => void;
  let rejectReady!: (err: Error) => void;
  const ready = new Promise<ShareReady>((resolve, reject) => {
    resolveReady = resolve;
    rejectReady = reject;
  });
  // Prevent unhandled rejection when callers only await `done`.
  ready.catch(() => {});

  let resolveDone!: (value: ShareDone) => void;
  const done = new Promise<ShareDone>((resolve) => {
    resolveDone = resolve;
  });

  const recordDiagnostic = (line: string) => {
    if (!/(err|error|fail|warn|fatal|429|502|1033|refused|reset|timeout)/i.test(line)) return;
    const redacted = redactDiagnosticLine(line, accessToken);
    if (!redacted) return;
    recentDiagnostics.push(redacted);
    if (recentDiagnostics.length > 6) recentDiagnostics.shift();
  };

  const cleanup = (): Promise<void> => {
    if (cleanupPromise) return cleanupPromise;
    cleanupPromise = (async () => {
      if (startupTimer) clearTimeout(startupTimer);
      stdoutScanner.stopScanning();
      stderrScanner.stopScanning();
      const serverStop = serverHandle ? serverHandle.stopAccepting().catch(() => {}) : Promise.resolve();
      const proc = child;
      if (proc && proc.exitCode === null) {
        const exited = new Promise<void>((resolve) => {
          proc.once('exit', () => resolve());
          proc.once('error', () => resolve());
        });
        try {
          proc.kill('SIGTERM');
        } catch {
          // Process may have already exited
        }
        let graceTimer: NodeJS.Timeout | undefined;
        const timedOut = await Promise.race([
          exited.then(() => false),
          new Promise<boolean>((resolve) => {
            graceTimer = setTimeout(() => resolve(true), graceMs);
          }),
        ]);
        if (graceTimer) clearTimeout(graceTimer);
        if (timedOut) {
          serverHandle?.forceCloseConnections();
          if (proc.exitCode === null) {
            try {
              proc.kill('SIGKILL');
            } catch {
              // Ignore
            }
            await exited;
          }
        }
      } else {
        serverHandle?.forceCloseConnections();
      }
      await serverStop;
    })();
    return cleanupPromise;
  };

  const finish = (
    reason: ShareDone['reason'],
    code?: ShareErrorCode,
    rawDetail?: string,
  ): Promise<void> => {
    if (settled) return cleanup();
    settled = true;
    const detail = rawDetail !== undefined ? redactDiagnosticLine(rawDetail, accessToken) : undefined;
    const diagnostics = recentDiagnostics.map((l) => redactDiagnosticLine(l, accessToken));
    if (!isReady) {
      const errCode = code ?? 'CANCELLED';
      const err = Object.assign(new Error(detail || errCode), { code: errCode });
      rejectReady(err);
    }
    return cleanup().then(() => {
      resolveDone({
        reason,
        ...(code !== undefined ? { code } : {}),
        ...(detail !== undefined ? { detail } : {}),
        diagnostics,
      });
    });
  };

  const stop = (): Promise<void> => {
    if (stopRequested) return cleanup();
    stopRequested = true;
    if (isReady) {
      return finish('stopped');
    }
    return finish('cancelled', 'CANCELLED');
  };

  void (async () => {
    try {
      serverHandle = await startServerFn(opts.repoDir, {
        port: opts.port ?? 0,
        env,
        accessToken,
        readOnly: opts.readOnly,
        onOriginRegistrar: (fn) => {
          registerOrigin = fn;
        },
      });
    } catch (err) {
      if (stopRequested) {
        await finish('cancelled', 'CANCELLED');
        return;
      }
      await finish(
        'failed',
        'SERVER_START_FAILED',
        err instanceof Error ? err.message : String(err),
      );
      return;
    }

    if (stopRequested || settled) {
      await finish('cancelled', 'CANCELLED');
      return;
    }

    let pendingOrigin: string | null = null;
    let tunnelRegistered = false;
    let announced = false;

    const finalizeReady = () => {
      if (announced || stopRequested || settled || !pendingOrigin || !tunnelRegistered) return;
      announced = true;
      const origin = pendingOrigin;
      if (startupTimer) clearTimeout(startupTimer);
      stdoutScanner.stopScanning();
      stderrScanner.stopScanning();
      try {
        if (!registerOrigin) {
          throw new Error('Server origin registrar missing.');
        }
        registerOrigin(origin);
        if (!child || child.exitCode !== null) {
          throw new Error('Tunnel process exited before session was ready.');
        }
      } catch (err) {
        void finish(
          'failed',
          'ORIGIN_REGISTER_FAILED',
          err instanceof Error ? err.message : String(err),
        );
        return;
      }
      isReady = true;
      resolveReady({
        url: origin,
        port: serverHandle!.port,
        readOnly: opts.readOnly,
        token: accessToken,
      });
    };

    const handleCandidateLine = (line: string) => {
      if (announced || stopRequested || settled) return;
      recordDiagnostic(line);
      if (!pendingOrigin) {
        const origin = parseQuickTunnelOrigin(line);
        if (origin) {
          pendingOrigin = origin;
        }
      }
      if (!tunnelRegistered && /registered tunnel connection/i.test(line)) {
        tunnelRegistered = true;
      }
      if (pendingOrigin && tunnelRegistered) {
        finalizeReady();
      }
    };

    try {
      child = spawnFn(
        opts.cloudflaredPath,
        ['tunnel', '--url', `http://127.0.0.1:${serverHandle.port}`, '--no-autoupdate'],
        {
          shell: false,
          stdio: ['ignore', 'pipe', 'pipe'],
          env: withLoopbackNoProxy(env),
        },
      );
    } catch (err) {
      await finish(
        'failed',
        'TUNNEL_SPAWN_FAILED',
        err instanceof Error ? err.message : String(err),
      );
      return;
    }

    const s1 = attachLineScanner(child.stdout, handleCandidateLine);
    const s2 = attachLineScanner(child.stderr, handleCandidateLine);
    stdoutScanner.stopScanning = s1.stopScanning;
    stderrScanner.stopScanning = s2.stopScanning;

    child.once('error', () => {
      if (stopRequested || settled) return;
      void finish('failed', 'TUNNEL_ERROR', 'cloudflared tunnel process encountered an error.');
    });

    child.once('exit', (code, signal) => {
      if (stopRequested || settled) return;
      const exitInfo = signal ? `signal=${signal}` : `code=${code ?? 'unknown'}`;
      if (isReady) {
        void finish('failed', 'TUNNEL_EXITED', exitInfo);
      } else {
        void finish('failed', 'TUNNEL_EXITED_EARLY', exitInfo);
      }
    });

    startupTimer = setTimeout(() => {
      if (announced || stopRequested || settled) return;
      if (pendingOrigin && !tunnelRegistered) {
        void finish('failed', 'TIMEOUT_REGISTER');
      } else {
        void finish('failed', 'TIMEOUT_URL');
      }
    }, timeoutMs);
    startupTimer.unref?.();
  })();

  return { ready, stop, done };
}

function formatDiagnosticsSummary(diagnostics: string[]): string {
  return diagnostics.length > 0
    ? `\nLast tunnel diagnostics:\n${diagnostics.map((l) => `  ${l}`).join('\n')}`
    : '';
}

export async function runShare(opts: ShareOptions, deps: ShareDeps = {}): Promise<number> {
  const env = envWithoutToken(deps.env ?? process.env);
  const stdout = deps.stdout ?? process.stdout;
  const stderr = deps.stderr ?? process.stderr;
  const signals = deps.signals ?? process;
  const findExec = deps.findExecutable ?? findExecutable;

  const repoDir = path.resolve(opts.repo);
  const rev = runGit(['rev-parse', '--show-toplevel'], { cwd: repoDir, env, allowFail: true });
  if (rev.status !== 0) {
    stderr.write(`Not a Git repository: ${repoDir}\n`);
    return EXIT_CODE.VALIDATION;
  }

  if (stderr.isTTY !== true) {
    stderr.write('SHARE_REQUIRES_TTY: vf share requires an interactive terminal (stderr must be a TTY).\n');
    return EXIT_CODE.VALIDATION;
  }

  const cloudflaredPath = findExec('cloudflared', env);
  if (!cloudflaredPath) {
    stderr.write(
      'cloudflared not found in PATH. Install it (e.g. brew install cloudflared) or see https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/\n',
    );
    return EXIT_CODE.VALIDATION;
  }

  const readOnly = !opts.allowWrite;
  if (!readOnly) {
    stderr.write('WARNING: --allow-write is enabled. Anyone with the URL and token can modify this repository.\n');
  }

  const session = startShareSession(
    {
      repoDir,
      readOnly,
      cloudflaredPath,
      port: opts.port,
    },
    deps,
  );

  let signalHandled = false;
  const onSignal = () => {
    if (signalHandled) return;
    signalHandled = true;
    void session.stop();
  };
  signals.on('SIGINT', onSignal);
  signals.on('SIGTERM', onSignal);
  signals.on('SIGHUP', onSignal);

  let becameReady = false;
  session.ready.then(
    (info) => {
      if (signalHandled) return;
      becameReady = true;
      if (opts.json) {
        stdout.write(`${JSON.stringify({ url: info.url, port: info.port, tunnel: 'cloudflared', readOnly: info.readOnly })}\n`);
      } else {
        stdout.write(`${info.url}\n`);
      }
      stderr.write(`Access token (send URL and token via separate channels): ${info.token}\n`);
    },
    () => {
      // Handled via session.done below
    },
  );

  try {
    const result = await session.done;
    if (result.reason === 'stopped') return 0;
    if (result.reason === 'cancelled') return 130;

    const summary = formatDiagnosticsSummary(result.diagnostics);
    switch (result.code) {
      case 'SERVER_START_FAILED':
        stderr.write(`Failed to start local server: ${result.detail ?? ''}\n`);
        break;
      case 'TUNNEL_SPAWN_FAILED':
        stderr.write(`Failed to start cloudflared: ${result.detail ?? ''}\n`);
        break;
      case 'ORIGIN_REGISTER_FAILED':
        stderr.write(`Failed to register tunnel origin: ${result.detail ?? ''}\n`);
        break;
      case 'TUNNEL_ERROR':
        stderr.write('cloudflared tunnel process encountered an error.\n');
        break;
      case 'TUNNEL_EXITED':
        stderr.write(`Tunnel exited unexpectedly (${result.detail ?? 'code=unknown'}).${summary}\n`);
        break;
      case 'TUNNEL_EXITED_EARLY':
        stderr.write(`Tunnel exited before becoming ready (${result.detail ?? 'code=unknown'}).${summary}\n`);
        break;
      case 'TIMEOUT_REGISTER':
        stderr.write(
          'Timed out waiting for cloudflared tunnel connection to register (Error 1033 risk). Check network/proxy/firewall access to Cloudflare edge.\n',
        );
        break;
      case 'TIMEOUT_URL':
        stderr.write('Timed out waiting for cloudflared quick tunnel URL.\n');
        break;
      default:
        break;
    }
    return becameReady ? EXIT_CODE.GENERIC : EXIT_CODE.GENERIC;
  } finally {
    signals.off('SIGINT', onSignal);
    signals.off('SIGTERM', onSignal);
    signals.off('SIGHUP', onSignal);
  }
}
