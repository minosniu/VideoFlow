import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { SmokePreflightError } from './errors.js';

export const LOCAL_MODEL = 'qwen3.5:9b';
export const REQUIRED_ENCODERS = ['libx264', 'aac'] as const;

export interface ToolPaths {
  codex: string;
  ollama: string;
  ffmpeg: string;
  ffprobe: string;
}

export interface CheckResult {
  confirmed: boolean;
  detail: string;
}

export interface IsolationEvidence {
  networkIsolation: CheckResult;
  listenerOwnership: CheckResult & { pid?: number; address?: string };
  localWeights: CheckResult & { model?: string; digest?: string };
  cloudDisabled: CheckResult;
}

export interface IsolationProbeFns {
  which: (name: string, pathEnv: string) => string | undefined;
  encoders: (ffmpeg: string) => string;
  prove: () => IsolationEvidence | Promise<IsolationEvidence>;
}

const TOOL_FIX: Record<keyof ToolPaths, string> = {
  codex: 'Install Codex CLI 0.177+ and keep it on PATH. Smoke uses `codex exec --oss --local-provider ollama`.',
  ollama: `Install Ollama 0.40+ with a local ${LOCAL_MODEL} blob. Do not pull or log in during smoke.`,
  ffmpeg: 'Install FFmpeg with libx264 and aac encoders (brew install ffmpeg).',
  ffprobe: 'Install ffprobe from the same FFmpeg package used for compose.',
};

export function whichOnPath(name: string, pathEnv: string): string | undefined {
  for (const dir of pathEnv.split(path.delimiter)) {
    if (dir.length === 0) {
      continue;
    }
    const candidate = path.join(dir, name);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      const stat = fs.lstatSync(candidate);
      if (stat.isFile() || stat.isSymbolicLink()) {
        return candidate;
      }
    } catch {
      continue;
    }
  }
  return undefined;
}

export function resolveTools(
  pathEnv: string,
  whichFn: IsolationProbeFns['which'] = whichOnPath,
): ToolPaths {
  const missing: string[] = [];
  const tools = {
    codex: whichFn('codex', pathEnv),
    ollama: whichFn('ollama', pathEnv),
    ffmpeg: whichFn('ffmpeg', pathEnv),
    ffprobe: whichFn('ffprobe', pathEnv),
  };
  for (const [name, resolved] of Object.entries(tools)) {
    if (!resolved) {
      missing.push(name);
    }
  }
  if (missing.length > 0) {
    const lines = missing.map((name) => {
      const key = name as keyof ToolPaths;
      return `- ${name}: ${TOOL_FIX[key]}`;
    });
    throw new SmokePreflightError(
      [
        `Stage preflight: missing tool(s): ${missing.join(', ')}.`,
        'Fix:',
        ...lines,
        'Automatic tests must not install or download these; only npm run smoke:local needs them.',
      ].join('\n'),
    );
  }
  return {
    codex: tools.codex as string,
    ollama: tools.ollama as string,
    ffmpeg: tools.ffmpeg as string,
    ffprobe: tools.ffprobe as string,
  };
}

export function readEncoderList(ffmpeg: string): string {
  const result = spawnSync(ffmpeg, ['-hide_banner', '-encoders'], {
    encoding: 'utf8',
    timeout: 10_000,
  });
  if (result.status !== 0) {
    throw new SmokePreflightError(
      [
        'Stage preflight: could not list FFmpeg encoders.',
        'Fix: install an FFmpeg build that includes libx264 and aac, then retry.',
        result.stderr?.trim() ? `ffstderr: ${result.stderr.trim()}` : '',
      ]
        .filter((line) => line.length > 0)
        .join('\n'),
    );
  }
  return `${result.stdout ?? ''}\n${result.stderr ?? ''}`;
}

export function assertRequiredEncoders(listing: string): void {
  const missing = REQUIRED_ENCODERS.filter((name) => !listing.includes(name));
  if (missing.length > 0) {
    throw new SmokePreflightError(
      [
        `Stage preflight: FFmpeg is missing encoder(s): ${missing.join(', ')}.`,
        'Fix: install a build with libx264 (video) and aac (audio). Do not use a cloud encoder.',
      ].join('\n'),
    );
  }
}

export function isolationBlockedReasons(evidence: IsolationEvidence): string[] {
  const reasons: string[] = [];
  if (!evidence.networkIsolation.confirmed) {
    reasons.push(`network isolation: ${evidence.networkIsolation.detail}`);
  }
  if (!evidence.listenerOwnership.confirmed) {
    reasons.push(`listener ownership: ${evidence.listenerOwnership.detail}`);
  }
  if (!evidence.localWeights.confirmed) {
    reasons.push(`local weights: ${evidence.localWeights.detail}`);
  }
  if (!evidence.cloudDisabled.confirmed) {
    reasons.push(`cloud disabled: ${evidence.cloudDisabled.detail}`);
  }
  return reasons;
}

export function assertIsolationReady(evidence: IsolationEvidence): void {
  const reasons = isolationBlockedReasons(evidence);
  if (reasons.length === 0) {
    return;
  }
  throw new SmokePreflightError(
    [
      'Stage preflight: refused to send a prompt. Local, free inference is not proven.',
      'Blocking checks:',
      ...reasons.map((reason) => `- ${reason}`),
      `Fix: deny non-loopback egress for both the Codex and Ollama process trees, bind a dedicated Ollama to 127.0.0.1 on a fresh port owned by that process, serve ${LOCAL_MODEL} from local blobs, and set OLLAMA_NO_CLOUD=1 with an allowlisted child environment (no credentials, proxies, or default providers). Do not pull, log in, or fall back to a hosted model.`,
    ].join('\n'),
  );
}

export function unconfirmedEvidence(reason: string): IsolationEvidence {
  const check: CheckResult = { confirmed: false, detail: reason };
  return {
    networkIsolation: check,
    listenerOwnership: { ...check },
    localWeights: { ...check },
    cloudDisabled: { ...check },
  };
}

export function confirmedEvidence(partial: IsolationEvidence): IsolationEvidence {
  return partial;
}

export function findSandboxExec(): string | undefined {
  const candidates = ['/usr/bin/sandbox-exec', '/usr/sbin/sandbox-exec'];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return whichOnPath('sandbox-exec', process.env.PATH ?? '');
}

export function defaultOllamaModelsDir(home: string): string {
  return path.join(home, '.ollama', 'models');
}

/** Passwd home, not `$HOME` — smoke may run with a throwaway HOME. */
export function realUserHome(): string {
  try {
    const fromPasswd = os.userInfo().homedir;
    if (fromPasswd.length > 0) {
      return fromPasswd;
    }
  } catch {
    // fall through
  }
  return os.homedir();
}

export function findLocalModelManifest(modelsDir: string, model = LOCAL_MODEL): string | undefined {
  const [name, tag] = model.split(':');
  if (!name || !tag) {
    return undefined;
  }
  const candidates = [
    path.join(modelsDir, 'manifests', 'registry.ollama.ai', 'library', name, tag),
    path.join(modelsDir, 'manifests', 'registry.ollama.ai', name, tag),
  ];
  return candidates.find((candidate) => fs.existsSync(candidate));
}

export function sha256File(filePath: string): string {
  const crypto = spawnSync('/usr/bin/shasum', ['-a', '256', filePath], {
    encoding: 'utf8',
    timeout: 30_000,
  });
  if (crypto.status !== 0) {
    throw new SmokePreflightError(
      `Stage preflight: cannot hash local model manifest ${filePath}.`,
    );
  }
  const hex = (crypto.stdout ?? '').trim().split(/\s+/)[0];
  if (!hex || hex.length !== 64) {
    throw new SmokePreflightError('Stage preflight: unexpected shasum output for local weights.');
  }
  return hex;
}

const SEATBELT_COMMON = `(version 1)
(deny default)
(allow file-read*)
(allow file-write*)
(allow process-exec)
(allow process-fork)
(allow process-info*)
(allow signal)
(allow sysctl-read)
(allow mach-lookup)
(allow ipc-posix-shm)
(allow system-socket)
(deny network*)
`;

/** Codex: only the dedicated Ollama API port (not the GUI daemon or a local HTTP proxy). */
export function writeSeatbeltProfile(filePath: string, allowPort: number): void {
  if (!Number.isInteger(allowPort) || allowPort <= 0 || allowPort > 65535) {
    throw new SmokePreflightError(`Stage preflight: invalid seatbelt port ${allowPort}.`);
  }
  const profile = `${SEATBELT_COMMON}(allow network-outbound (remote ip "localhost:${allowPort}"))
(allow network-inbound (local ip "localhost:${allowPort}"))
`;
  fs.writeFileSync(filePath, profile);
}

export const GUI_OLLAMA_PORT = 11434;

export function parseSystemProxyPorts(scutilOutput: string): number[] {
  const ports = new Set<number>();
  const keys = ['HTTPPort', 'HTTPSPort', 'SOCKSPort'];
  for (const key of keys) {
    const match = new RegExp(`\\b${key}\\s*:\\s*(\\d+)\\b`).exec(scutilOutput);
    if (!match) {
      continue;
    }
    const port = Number(match[1]);
    if (Number.isInteger(port) && port > 0 && port <= 65535) {
      ports.add(port);
    }
  }
  return [...ports].sort((a, b) => a - b);
}

export function readSystemProxyPorts(): number[] {
  const result = spawnSync('/usr/sbin/scutil', ['--proxy'], {
    encoding: 'utf8',
    timeout: 5_000,
  });
  if (result.status !== 0) {
    return [];
  }
  return parseSystemProxyPorts(result.stdout ?? '');
}

export function digestsMatch(manifestDigest: string, apiTagDigest: string): boolean {
  const expected = manifestDigest.replace(/^sha256:/i, '').trim().toLowerCase();
  const actual = apiTagDigest.replace(/^sha256:/i, '').trim().toLowerCase();
  return /^[0-9a-f]{64}$/.test(expected) && /^[0-9a-f]{64}$/.test(actual) && expected === actual;
}

export function hasCloudDisabledLog(ollamaStderr: string): boolean {
  return (
    ollamaStderr.includes('Ollama cloud disabled: true') ||
    ollamaStderr.includes('OLLAMA_NO_CLOUD:true')
  );
}

export interface ToolVersions {
  codex: string;
  ollama: string;
  ffmpeg: string;
  ffprobe: string;
}

function readFirstVersionLine(bin: string, args: string[]): string {
  const result = spawnSync(bin, args, {
    encoding: 'utf8',
    timeout: 10_000,
  });
  if (result.status !== 0) {
    return 'unknown';
  }
  const combined = `${result.stdout ?? ''}\n${result.stderr ?? ''}`.trim();
  const firstLine = combined.split(/\r?\n/).find((line) => line.trim().length > 0);
  return firstLine ? firstLine.trim() : 'unknown';
}

export function readToolVersions(tools: ToolPaths): ToolVersions {
  return {
    codex: readFirstVersionLine(tools.codex, ['--version']),
    ollama: readFirstVersionLine(tools.ollama, ['--version']),
    ffmpeg: readFirstVersionLine(tools.ffmpeg, ['-version']),
    ffprobe: readFirstVersionLine(tools.ffprobe, ['-version']),
  };
}

/** Ollama: localhost for runner/llama-server, explicitly denying GUI daemon & system proxy ports. */
export function writeOllamaSeatbeltProfile(
  filePath: string,
  deniedLoopbackPorts: number[] = [GUI_OLLAMA_PORT],
): void {
  const uniqueDenied = [...new Set(deniedLoopbackPorts)]
    .filter((port) => Number.isInteger(port) && port > 0 && port <= 65535)
    .sort((a, b) => b - a);
  const denyBlock =
    uniqueDenied.length > 0
      ? `(deny network-outbound\n${uniqueDenied.map((port) => `  (remote tcp "localhost:${port}")`).join('\n')})\n`
      : '';
  const profile = `${SEATBELT_COMMON}(allow iokit-open)
(allow iokit-get-properties)
(allow network-outbound (remote tcp "localhost:*"))
${denyBlock}(allow network-inbound (local tcp "localhost:*"))
`;
  fs.writeFileSync(filePath, profile);
}

export async function tcpConnect(
  host: string,
  port: number,
  timeoutMs = 1_200,
): Promise<{ ok: boolean; error?: string }> {
  return new Promise((resolve) => {
    const socket = net.connect({ host, port });
    const timer = setTimeout(() => {
      socket.destroy();
      resolve({ ok: false, error: 'timeout' });
    }, timeoutMs);
    socket.once('connect', () => {
      clearTimeout(timer);
      socket.end();
      resolve({ ok: true });
    });
    socket.once('error', (err) => {
      clearTimeout(timer);
      resolve({ ok: false, error: err.message });
    });
  });
}

export function pickLoopbackPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', (err) => {
      reject(
        new SmokePreflightError(
          `Stage preflight: could not allocate a 127.0.0.1 port: ${err.message}`,
        ),
      );
    });
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      server.close(() => {
        if (!address || typeof address === 'string') {
          reject(new SmokePreflightError('Stage preflight: could not allocate a 127.0.0.1 port.'));
          return;
        }
        resolve(address.port);
      });
    });
  });
}

export function wrapWithSeatbelt(
  sandboxExec: string,
  profilePath: string,
  inner: { cmd: string; args: string[] },
): { cmd: string; args: string[] } {
  return { cmd: sandboxExec, args: ['-f', profilePath, inner.cmd, ...inner.args] };
}

export function parseLsofListen(text: string): Array<{ pid: number; address: string }> {
  const rows: Array<{ pid: number; address: string }> = [];
  for (const line of text.split('\n')) {
    if (!line.includes('LISTEN')) {
      continue;
    }
    const parts = line.trim().split(/\s+/);
    const pidRaw = parts[1];
    const name = parts[8] ?? parts[parts.length - 2] ?? '';
    const pid = Number(pidRaw);
    if (Number.isInteger(pid) && pid > 0 && name.length > 0) {
      rows.push({ pid, address: name });
    }
  }
  return rows;
}

export function redactUserPath(value: string, home = os.homedir()): string {
  const homes = [home, realUserHome(), process.env.HOME ?? '']
    .filter((candidate) => candidate.length > 1)
    .sort((a, b) => b.length - a.length);
  let out = value;
  for (const candidate of homes) {
    out = out.replaceAll(candidate, '$HOME');
  }
  return out;
}

/** reqwest/Codex do not treat `*` as a bypass; list loopback hosts explicitly. */
export const LOOPBACK_NO_PROXY = '127.0.0.1,localhost,::1';

export function parseListenPort(address: string | undefined): number | undefined {
  if (!address) {
    return undefined;
  }
  const match = /:(\d+)$/.exec(address);
  if (!match) {
    return undefined;
  }
  const port = Number(match[1]);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    return undefined;
  }
  return port;
}

export function sanitizeAgentDiagnostic(text: string, home = os.homedir(), max = 1500): string {
  const redacted = redactUserPath(text, home)
    .replace(/\bsk-[A-Za-z0-9]{20,}\b/g, '[redacted]')
    .replace(/-----BEGIN [A-Z ]+-----[\s\S]*?-----END [A-Z ]+-----/g, '[redacted-key]');
  if (redacted.length <= max) {
    return redacted.trim();
  }
  return redacted.slice(-max).trim();
}

export function buildAllowlistedEnv(input: {
  path: string;
  home: string;
  codexHome: string;
  ollamaPort: number;
  ollamaModels: string;
  tmpDir?: string;
  extra?: NodeJS.ProcessEnv;
}): NodeJS.ProcessEnv {
  if (!Number.isInteger(input.ollamaPort) || input.ollamaPort <= 0 || input.ollamaPort > 65535) {
    throw new SmokePreflightError(`Stage preflight: invalid dedicated Ollama port ${input.ollamaPort}.`);
  }
  const host = `127.0.0.1:${input.ollamaPort}`;
  return {
    PATH: input.path,
    HOME: input.home,
    USER: process.env.USER ?? 'videoflow-smoke',
    TMPDIR: input.tmpDir ?? os.tmpdir(),
    CODEX_HOME: input.codexHome,
    CODEX_OSS_PORT: String(input.ollamaPort),
    CODEX_OSS_BASE_URL: `http://${host}/v1`,
    OLLAMA_HOST: host,
    OLLAMA_NO_CLOUD: '1',
    OLLAMA_MODELS: input.ollamaModels,
    TERM: 'dumb',
    LANG: 'C',
    LC_ALL: 'C',
    NO_PROXY: LOOPBACK_NO_PROXY,
    no_proxy: LOOPBACK_NO_PROXY,
    ...input.extra,
  };
}

export function assertNoSecretEnv(env: NodeJS.ProcessEnv): void {
  const banned = [
    'OPENAI_API_KEY',
    'ANTHROPIC_API_KEY',
    'GOOGLE_API_KEY',
    'GEMINI_API_KEY',
    'CODEX_API_KEY',
    'HTTP_PROXY',
    'HTTPS_PROXY',
    'ALL_PROXY',
    'http_proxy',
    'https_proxy',
    'all_proxy',
  ];
  const present = banned.filter((key) => {
    const value = env[key];
    return value !== undefined && value.length > 0;
  });
  if (present.length > 0) {
    throw new SmokePreflightError(
      [
        `Stage preflight: child environment still has ${present.join(', ')}.`,
        'Fix: use a fresh HOME/CODEX_HOME and an allowlisted env with no credentials or proxies.',
      ].join('\n'),
    );
  }
}

export interface DedicatedServing {
  evidence: IsolationEvidence;
  port: number;
  address: string;
  modelsDir: string;
  sandboxExec: string;
  seatbeltPath: string;
  stop: () => void;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

async function httpJson(
  url: string,
  init?: RequestInit,
): Promise<{ status: number; body: unknown }> {
  const response = await fetch(url, { ...init, signal: AbortSignal.timeout(8_000) });
  const text = await response.text();
  try {
    return { status: response.status, body: JSON.parse(text) as unknown };
  } catch {
    return { status: response.status, body: text };
  }
}

export async function probeSeatbeltNetwork(
  sandboxExec: string,
  profilePath: string,
  port: number,
  deniedLoopbackPorts: number[] = [],
): Promise<{ loopback: string; remote: string; deniedLoopback: Record<number, string> }> {
  const deniedList = [...new Set(deniedLoopbackPorts)].filter(
    (p) => Number.isInteger(p) && p > 0 && p <= 65535 && p !== port,
  );
  const script = [
    'const net=require("net");',
    'function probe(host,p){return new Promise(res=>{',
    'const s=net.connect({host,port:p},()=>{s.end();res("connected")});',
    's.setTimeout(800,()=>{s.destroy();res("timeout")});',
    's.on("error",e=>res(e.code||e.message));',
    '});}',
    `(async()=>{const loopback=await probe("127.0.0.1",${port});`,
    'const remote=await probe("1.1.1.1",443);',
    `const deniedPorts=${JSON.stringify(deniedList)};`,
    'const deniedLoopback={};',
    'for(const p of deniedPorts){deniedLoopback[p]=await probe("127.0.0.1",p);}',
    'process.stdout.write(JSON.stringify({loopback,remote,deniedLoopback}));})();',
  ].join('');
  const result = spawnSync(
    sandboxExec,
    ['-f', profilePath, process.execPath, '--no-warnings', '-e', script],
    { encoding: 'utf8', timeout: 8_000 },
  );
  if (result.status !== 0) {
    throw new SmokePreflightError(
      `Stage preflight: seatbelt network probe failed: ${(result.stderr ?? result.stdout ?? '').trim()}`,
    );
  }
  const parsed = JSON.parse(result.stdout.trim()) as {
    loopback: string;
    remote: string;
    deniedLoopback: Record<number, string>;
  };
  return parsed;
}

function stopChild(child: ChildProcess): void {
  if (child.exitCode !== null || child.signalCode !== null) {
    return;
  }
  try {
    child.kill('SIGTERM');
  } catch {
    // already gone
  }
}

export async function startDedicatedServing(options: {
  tools: ToolPaths;
  workDir: string;
  modelsDir?: string;
  sandboxExec?: string;
}): Promise<DedicatedServing> {
  const sandbox = options.sandboxExec ?? findSandboxExec();
  if (!sandbox) {
    throw new SmokePreflightError(
      [
        'Stage preflight: sandbox-exec is not available.',
        'Fix: OS-level non-loopback deny must apply to both the Codex and Ollama process trees. Do not send a prompt.',
      ].join('\n'),
    );
  }
  const modelsDir = options.modelsDir ?? defaultOllamaModelsDir(realUserHome());
  const manifest = findLocalModelManifest(modelsDir);
  if (!manifest) {
    throw new SmokePreflightError(
      [
        `Stage preflight: local ${LOCAL_MODEL} manifest is not under ${redactUserPath(modelsDir)}.`,
        'Fix: place local blobs there. Do not pull, log in, or use a hosted fallback.',
      ].join('\n'),
    );
  }
  const digest = sha256File(manifest);
  const port = await pickLoopbackPort();
  const deniedLoopbackPorts = [...new Set([GUI_OLLAMA_PORT, ...readSystemProxyPorts()])].filter(
    (p) => p !== port,
  );
  const seatbeltPath = path.join(options.workDir, 'seatbelt-codex.sb');
  const ollamaSeatbeltPath = path.join(options.workDir, 'seatbelt-ollama.sb');
  writeSeatbeltProfile(seatbeltPath, port);
  writeOllamaSeatbeltProfile(ollamaSeatbeltPath, deniedLoopbackPorts);

  for (const profilePath of [seatbeltPath, ollamaSeatbeltPath]) {
    const preload = spawnSync(sandbox, ['-f', profilePath, '/bin/echo', 'sandbox-ok'], {
      encoding: 'utf8',
      timeout: 5_000,
    });
    if (preload.status !== 0) {
      throw new SmokePreflightError(
        `Stage preflight: sandbox-exec rejected ${path.basename(profilePath)}: ${(preload.stderr ?? preload.stdout ?? '').trim()}`,
      );
    }
  }

  const freshHome = path.join(options.workDir, 'ollama-home');
  fs.mkdirSync(freshHome, { recursive: true });
  const childEnv: NodeJS.ProcessEnv = {
    PATH: '/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin',
    HOME: freshHome,
    USER: process.env.USER ?? 'videoflow-smoke',
    OLLAMA_HOST: `localhost:${port}`,
    OLLAMA_MODELS: modelsDir,
    OLLAMA_NO_CLOUD: '1',
    NO_PROXY: LOOPBACK_NO_PROXY,
    no_proxy: LOOPBACK_NO_PROXY,
  };
  assertNoSecretEnv(childEnv);

  const child = spawn(
    sandbox,
    ['-f', ollamaSeatbeltPath, options.tools.ollama, 'serve'],
    {
      env: childEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    },
  );
  const stop = (): void => {
    stopChild(child);
  };
  let ollamaStderr = '';
  child.stderr?.setEncoding('utf8');
  child.stderr?.on('data', (chunk: string) => {
    if (ollamaStderr.length < 16_384) {
      ollamaStderr += chunk;
    }
  });
  child.stdout?.setEncoding('utf8');
  child.stdout?.resume();

  try {
    let listening = false;
    for (let i = 0; i < 40; i += 1) {
      if (child.exitCode !== null || child.signalCode !== null) {
        throw new SmokePreflightError(
          `Stage preflight: dedicated Ollama exited before listen (code ${child.exitCode ?? child.signalCode}).`,
        );
      }
      const probe = await tcpConnect('127.0.0.1', port, 400);
      if (probe.ok) {
        listening = true;
        break;
      }
      await new Promise((resolve) => {
        setTimeout(resolve, 250);
      });
    }
    if (!listening) {
      throw new SmokePreflightError(
        `Stage preflight: dedicated Ollama did not listen on 127.0.0.1:${port}.`,
      );
    }

    const lsof = spawnSync('/usr/sbin/lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN'], {
      encoding: 'utf8',
      timeout: 5_000,
    });
    const listeners = parseLsofListen(lsof.stdout ?? '');
    const owned = listeners.filter(
      (row) => row.pid === child.pid && row.address.includes('127.0.0.1'),
    );
    if (child.pid === undefined || owned.length === 0) {
      throw new SmokePreflightError(
        [
          'Stage preflight: dedicated listener ownership is unproven.',
          `lsof: ${(lsof.stdout ?? '').trim() || '(empty)'}`,
          'Fix: bind a fresh 127.0.0.1 port owned by the sandboxed Ollama PID, not the GUI daemon.',
        ].join('\n'),
      );
    }

    const tags = await httpJson(`http://127.0.0.1:${port}/api/tags`);
    if (tags.status !== 200 || !isRecord(tags.body) || !Array.isArray(tags.body.models)) {
      throw new SmokePreflightError('Stage preflight: /api/tags did not return local models.');
    }
    const match = tags.body.models.find((item) => {
      return isRecord(item) && item.name === LOCAL_MODEL && typeof item.digest === 'string';
    });
    if (!isRecord(match) || typeof match.digest !== 'string') {
      throw new SmokePreflightError(
        `Stage preflight: /api/tags does not list local ${LOCAL_MODEL}; refusing to pull.`,
      );
    }
    if (!digestsMatch(digest, match.digest)) {
      throw new SmokePreflightError(
        `Stage preflight: /api/tags digest is empty or does not match the full on-disk ${LOCAL_MODEL} manifest digest.`,
      );
    }

    const shown = await httpJson(`http://127.0.0.1:${port}/api/show`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: LOCAL_MODEL }),
    });
    if (shown.status !== 200 || !isRecord(shown.body)) {
      throw new SmokePreflightError(`Stage preflight: /api/show failed for ${LOCAL_MODEL}.`);
    }
    if (shown.body.remote_model || shown.body.remote_host) {
      throw new SmokePreflightError(
        'Stage preflight: /api/show reports a remote model. Local weights only.',
      );
    }

    const modelsV1 = await httpJson(`http://127.0.0.1:${port}/v1/models`);
    if (modelsV1.status !== 200) {
      throw new SmokePreflightError(
        `Stage preflight: dedicated Ollama /v1/models returned HTTP ${modelsV1.status}. Codex probes this path before any prompt.`,
      );
    }

    if (!hasCloudDisabledLog(ollamaStderr)) {
      throw new SmokePreflightError(
        'Stage preflight: dedicated Ollama startup logs did not confirm cloud disabled (OLLAMA_NO_CLOUD=1).',
      );
    }

    const codexNet = await probeSeatbeltNetwork(sandbox, seatbeltPath, port, deniedLoopbackPorts);
    const ollamaNet = await probeSeatbeltNetwork(
      sandbox,
      ollamaSeatbeltPath,
      port,
      deniedLoopbackPorts,
    );
    if (codexNet.loopback !== 'connected') {
      throw new SmokePreflightError(
        `Stage preflight: Codex seatbelt blocked loopback to the dedicated port (${codexNet.loopback}).`,
      );
    }
    if (codexNet.remote === 'connected' || ollamaNet.remote === 'connected') {
      throw new SmokePreflightError(
        'Stage preflight: seatbelt still allows non-loopback TCP. Refusing to send a prompt.',
      );
    }
    if (ollamaNet.loopback !== 'connected') {
      throw new SmokePreflightError(
        `Stage preflight: Ollama seatbelt blocked loopback (${ollamaNet.loopback}).`,
      );
    }
    for (const deniedPort of deniedLoopbackPorts) {
      const codexDenied = codexNet.deniedLoopback[deniedPort];
      const ollamaDenied = ollamaNet.deniedLoopback[deniedPort];
      if (codexDenied !== 'EPERM') {
        throw new SmokePreflightError(
          `Stage preflight: Codex seatbelt did not block loopback port ${deniedPort} (${codexDenied ?? 'missing'}).`,
        );
      }
      if (ollamaDenied !== 'EPERM') {
        throw new SmokePreflightError(
          `Stage preflight: Ollama seatbelt did not block loopback port ${deniedPort} (${ollamaDenied ?? 'missing'}).`,
        );
      }
    }

    const deniedSummary = deniedLoopbackPorts
      .map((p) => `${p}=${ollamaNet.deniedLoopback[p]}`)
      .join(', ');
    const evidence: IsolationEvidence = {
      networkIsolation: {
        confirmed: true,
        detail: `Codex seatbelt allows only localhost:${port} (remote=${codexNet.remote}); Ollama seatbelt denies non-loopback (remote=${ollamaNet.remote}) and denies loopback ports [${deniedSummary}]`,
      },
      listenerOwnership: {
        confirmed: true,
        pid: child.pid,
        address: `127.0.0.1:${port}`,
        detail: `sandboxed ollama pid ${child.pid} listens on 127.0.0.1:${port}`,
      },
      localWeights: {
        confirmed: true,
        model: LOCAL_MODEL,
        digest,
        detail: `/api/tags full SHA-256 digest matches on-disk manifest; /api/show remote_host/remote_model empty`,
      },
      cloudDisabled: {
        confirmed: true,
        detail: 'dedicated Ollama startup log confirmed "Ollama cloud disabled: true" (OLLAMA_NO_CLOUD=1), no credentials/proxies',
      },
    };

    return {
      evidence,
      port,
      address: `127.0.0.1:${port}`,
      modelsDir,
      sandboxExec: sandbox,
      seatbeltPath,
      stop,
    };
  } catch (err) {
    stop();
    throw err;
  }
}

