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

export async function runShare(opts: ShareOptions, deps: ShareDeps = {}): Promise<number> {
  const env = envWithoutToken(deps.env ?? process.env);
  const stdout = deps.stdout ?? process.stdout;
  const stderr = deps.stderr ?? process.stderr;
  const spawnFn = deps.spawn ?? nodeSpawn;
  const startServerFn = deps.startServer ?? defaultStartServer;
  const randomBytesFn = deps.randomBytes ?? nodeRandomBytes;
  const timeoutMs = deps.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const graceMs = deps.graceMs ?? DEFAULT_GRACE_MS;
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

  const accessToken = randomBytesFn(32).toString('base64url');
  let registerOrigin: ((origin: string) => void) | undefined;
  let serverHandle: ServerHandle | null = null;
  let child: ChildProcess | null = null;
  let ready = false;
  let cleanupPromise: Promise<void> | null = null;

  const cleanup = (): Promise<void> => {
    if (cleanupPromise) return cleanupPromise;
    cleanupPromise = (async () => {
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
            graceTimer.unref?.();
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

  let resolveExit!: (code: number) => void;
  const exitPromise = new Promise<number>((resolve) => {
    resolveExit = resolve;
  });

  let signalHandled = false;
  const onSignal = () => {
    if (signalHandled) return;
    signalHandled = true;
    const code = ready ? 0 : 130;
    void cleanup().then(() => resolveExit(code));
  };
  signals.on('SIGINT', onSignal);
  signals.on('SIGTERM', onSignal);
  signals.on('SIGHUP', onSignal);

  try {
    serverHandle = await startServerFn(repoDir, {
      port: opts.port ?? 0,
      env,
      accessToken,
      readOnly,
      onOriginRegistrar: (fn) => {
        registerOrigin = fn;
      },
    });
  } catch (err) {
    signals.off('SIGINT', onSignal);
    signals.off('SIGTERM', onSignal);
    signals.off('SIGHUP', onSignal);
    stderr.write(`Failed to start local server: ${err instanceof Error ? err.message : String(err)}\n`);
    return EXIT_CODE.GENERIC;
  }

  let pendingOrigin: string | null = null;
  let tunnelRegistered = false;
  let announced = false;
  let startupTimer: NodeJS.Timeout | undefined;
  const recentDiagnostics: string[] = [];

  const recordDiagnostic = (line: string) => {
    if (!/(err|error|fail|warn|fatal|429|502|1033|refused|reset|timeout)/i.test(line)) return;
    const redacted = redactDiagnosticLine(line, accessToken);
    if (!redacted) return;
    recentDiagnostics.push(redacted);
    if (recentDiagnostics.length > 6) recentDiagnostics.shift();
  };

  const stdoutScanner = { stopScanning: () => {} };
  const stderrScanner = { stopScanning: () => {} };

  const finalizeReady = () => {
    if (announced || signalHandled || !pendingOrigin || !tunnelRegistered) return;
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
      stderr.write(`Failed to register tunnel origin: ${err instanceof Error ? err.message : String(err)}\n`);
      void cleanup().then(() => resolveExit(EXIT_CODE.GENERIC));
      return;
    }
    ready = true;
    if (opts.json) {
      stdout.write(`${JSON.stringify({ url: origin, port: serverHandle!.port, tunnel: 'cloudflared', readOnly })}\n`);
    } else {
      stdout.write(`${origin}\n`);
    }
    stderr.write(`Access token (send URL and token via separate channels): ${accessToken}\n`);
  };

  const handleCandidateLine = (line: string) => {
    if (announced || signalHandled) return;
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
      cloudflaredPath,
      ['tunnel', '--url', `http://127.0.0.1:${serverHandle.port}`, '--no-autoupdate'],
      {
        shell: false,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: withLoopbackNoProxy(env),
      },
    );
  } catch (err) {
    signals.off('SIGINT', onSignal);
    signals.off('SIGTERM', onSignal);
    signals.off('SIGHUP', onSignal);
    await cleanup();
    stderr.write(`Failed to start cloudflared: ${err instanceof Error ? err.message : String(err)}\n`);
    return EXIT_CODE.GENERIC;
  }

  const s1 = attachLineScanner(child.stdout, handleCandidateLine);
  const s2 = attachLineScanner(child.stderr, handleCandidateLine);
  stdoutScanner.stopScanning = s1.stopScanning;
  stderrScanner.stopScanning = s2.stopScanning;

  child.once('error', () => {
    if (signalHandled) return;
    if (startupTimer) clearTimeout(startupTimer);
    stderr.write('cloudflared tunnel process encountered an error.\n');
    void cleanup().then(() => resolveExit(EXIT_CODE.GENERIC));
  });

  child.once('exit', (code, signal) => {
    if (signalHandled) return;
    if (startupTimer) clearTimeout(startupTimer);
    const exitInfo = signal ? `signal=${signal}` : `code=${code ?? 'unknown'}`;
    const summary = recentDiagnostics.length > 0 ? `\nLast tunnel diagnostics:\n${recentDiagnostics.map((l) => `  ${l}`).join('\n')}` : '';
    stderr.write(
      ready
        ? `Tunnel exited unexpectedly (${exitInfo}).${summary}\n`
        : `Tunnel exited before becoming ready (${exitInfo}).${summary}\n`,
    );
    void cleanup().then(() => resolveExit(EXIT_CODE.GENERIC));
  });

  startupTimer = setTimeout(() => {
    if (announced || signalHandled) return;
    if (pendingOrigin && !tunnelRegistered) {
      stderr.write(
        'Timed out waiting for cloudflared tunnel connection to register (Error 1033 risk). Check network/proxy/firewall access to Cloudflare edge.\n',
      );
    } else {
      stderr.write('Timed out waiting for cloudflared quick tunnel URL.\n');
    }
    void cleanup().then(() => resolveExit(EXIT_CODE.GENERIC));
  }, timeoutMs);
  startupTimer.unref?.();

  try {
    return await exitPromise;
  } finally {
    if (startupTimer) clearTimeout(startupTimer);
    signals.off('SIGINT', onSignal);
    signals.off('SIGTERM', onSignal);
    signals.off('SIGHUP', onSignal);
  }
}
