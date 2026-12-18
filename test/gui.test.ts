import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  createReservationAttempt,
  loadCostLedger,
  markAttemptDispatching,
  MILLIONTHS_PER_UNIT,
  saveCostLedger,
  settleAttempt,
  type CostProviderAdapter,
} from '../src/budget.js';
import { hashFile } from '../src/cas.js';
import { parseArgs, runCli } from '../src/cli.js';
import { createEngine, type VideoFlowEngineImpl } from '../src/engine.js';
import {
  contentRange,
  parseByteRange,
  unsatisfiableContentRange,
} from '../src/gui/range.js';
import {
  startGuiServer,
  type GuiBudgetEvaluator,
  type GuiServerHandle,
} from '../src/gui/server.js';
import {
  deriveScenePlan,
  parseSmokeScript,
  writeScriptArtifacts,
} from '../src/local-script.js';
import type { CasDigest, IncrementalBudgetPreview } from '../src/types.js';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const CLT_GIT_BIN = '/Library/Developer/CommandLineTools/usr/bin';
const CLT_GIT_EXEC = '/Library/Developer/CommandLineTools/usr/libexec/git-core';

function findRepoDir(startDir: string): string {
  let current = startDir;
  while (true) {
    const pkg = path.join(current, 'package.json');
    const workflows = path.join(current, 'workflows');
    if (fs.existsSync(pkg) && fs.existsSync(workflows)) {
      return current;
    }
    const parent = path.dirname(current);
    if (parent === current) {
      throw new Error('Cannot find VideoFlow repository root from test file');
    }
    current = parent;
  }
}

const REPO_DIR = findRepoDir(TEST_DIR);
const MOCK_AGENT = path.join(REPO_DIR, 'test', 'fixtures', 'mock-agent.mjs');
const PUBLIC_DIR = path.join(REPO_DIR, 'src', 'gui', 'public');
const RANGE_BODY = '0123456789abcdefghij';

function ensureGitOnPath(): void {
  if (fs.existsSync(path.join(CLT_GIT_BIN, 'git'))) {
    const parts = (process.env.PATH ?? '').split(path.delimiter);
    if (parts[0] !== CLT_GIT_BIN) {
      process.env.PATH = `${CLT_GIT_BIN}${path.delimiter}${process.env.PATH ?? ''}`;
    }
    if (!process.env.GIT_EXEC_PATH && fs.existsSync(CLT_GIT_EXEC)) {
      process.env.GIT_EXEC_PATH = CLT_GIT_EXEC;
    }
  }
}

ensureGitOnPath();

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeRel(root: string, rel: string, contents: string | Buffer): void {
  const abs = path.join(root, ...rel.split('/'));
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, contents);
}

function projectDir(homeDir: string, projectId: string): string {
  return path.join(homeDir, 'projects', projectId);
}

function writeMockConfig(homeDir: string): void {
  writeRel(
    homeDir,
    'config.json',
    `${JSON.stringify(
      {
        defaultAgent: 'mock',
        agents: {
          mock: {
            cmd: process.execPath,
            args: [
              MOCK_AGENT,
              '--chunk-delay-ms',
              '5',
              '--stdout',
              'hello ',
              '--stdout',
              'world\n',
              '--write-outputs-from-prompt',
              '--prompt',
              '{{prompt}}',
            ],
          },
          slow: {
            cmd: process.execPath,
            args: [
              MOCK_AGENT,
              '--sleep-ms',
              '30000',
              '--prompt',
              '{{prompt}}',
            ],
          },
        },
      },
      null,
      2,
    )}\n`,
  );
}

interface RawResponse {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
}

function rawRequest(
  port: number,
  method: string,
  urlPath: string,
  options: { headers?: http.OutgoingHttpHeaders; body?: string } = {},
): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        method,
        path: urlPath,
        headers: options.headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk) => {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        });
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks),
          });
        });
      },
    );
    req.on('error', reject);
    if (options.body !== undefined) {
      req.write(options.body);
    }
    req.end();
  });
}

async function jsonRequest(
  port: number,
  method: string,
  urlPath: string,
  body?: unknown,
): Promise<{ status: number; data: unknown; headers: http.IncomingHttpHeaders }> {
  const payload = body === undefined ? undefined : JSON.stringify(body);
  const res = await rawRequest(port, method, urlPath, {
    headers: payload
      ? {
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(payload),
        }
      : { accept: 'application/json' },
    body: payload,
  });
  const text = res.body.toString('utf8');
  let data: unknown = null;
  if (text.trim().length > 0) {
    data = JSON.parse(text);
  }
  return { status: res.status, data, headers: res.headers };
}

interface SseEvent {
  event: string;
  data: unknown;
}

function parseSseBuffer(raw: string): SseEvent[] {
  const events: SseEvent[] = [];
  const blocks = raw.split('\n\n');
  for (const block of blocks) {
    if (block.trim().length === 0 || block.startsWith(':')) {
      continue;
    }
    let event = 'message';
    const dataLines: string[] = [];
    for (const line of block.split('\n')) {
      if (line.startsWith('event:')) {
        event = line.slice('event:'.length).trim();
      } else if (line.startsWith('data:')) {
        dataLines.push(line.slice('data:'.length).trimStart());
      }
    }
    if (dataLines.length === 0) {
      continue;
    }
    const joined = dataLines.join('\n');
    events.push({ event, data: JSON.parse(joined) });
  }
  return events;
}

function collectSse(
  port: number,
  urlPath: string,
  until: (events: SseEvent[]) => boolean,
  timeoutMs = 8_000,
): Promise<SseEvent[]> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        method: 'GET',
        path: urlPath,
        headers: { accept: 'text/event-stream' },
      },
      (res) => {
        let raw = '';
        const timer = setTimeout(() => {
          req.destroy();
          reject(new Error(`SSE timed out. Received:\n${raw}`));
        }, timeoutMs);
        res.on('data', (chunk) => {
          raw += String(chunk);
          try {
            const events = parseSseBuffer(raw);
            if (until(events)) {
              clearTimeout(timer);
              req.destroy();
              resolve(events);
            }
          } catch {
            // Incomplete SSE frame; wait for more bytes.
          }
        });
        res.on('end', () => {
          clearTimeout(timer);
          try {
            resolve(parseSseBuffer(raw));
          } catch (err) {
            reject(err);
          }
        });
      },
    );
    req.on('error', (err) => {
      if ((err as NodeJS.ErrnoException).code === 'ECONNRESET') {
        return;
      }
      reject(err);
    });
    req.end();
  });
}

describe('parseByteRange', () => {
  it('parses inclusive, suffix, and open-ended byte ranges', () => {
    assert.deepEqual(parseByteRange(undefined, 20), { kind: 'full' });
    assert.deepEqual(parseByteRange('bytes=0-9', 20), {
      kind: 'partial',
      start: 0,
      end: 9,
    });
    assert.deepEqual(parseByteRange('bytes=10-', 20), {
      kind: 'partial',
      start: 10,
      end: 19,
    });
    assert.deepEqual(parseByteRange('bytes=-5', 20), {
      kind: 'partial',
      start: 15,
      end: 19,
    });
    assert.deepEqual(parseByteRange('bytes=0-999', 20), {
      kind: 'partial',
      start: 0,
      end: 19,
    });
    assert.equal(parseByteRange('bytes=100-200', 20).kind, 'unsatisfiable');
    assert.equal(parseByteRange('bytes=20-', 20).kind, 'unsatisfiable');
    assert.equal(parseByteRange('items=0-1', 20).kind, 'invalid');
    assert.equal(contentRange(0, 9, 20), 'bytes 0-9/20');
    assert.equal(unsatisfiableContentRange(20), 'bytes */20');
  });
});

describe('vf gui HTTP server', { concurrency: 1 }, () => {
  let homeDir = '';
  let engine: VideoFlowEngineImpl;
  let handle: GuiServerHandle;
  let port = 0;
  let demoRoot = '';

  before(async () => {
    homeDir = makeTempDir('vf-gui-home-');
    writeMockConfig(homeDir);
    engine = createEngine({ homeDir, repoDir: REPO_DIR });
    await engine.initProject('demo', 'animated-explainer');
    demoRoot = projectDir(homeDir, 'demo');
    writeRel(demoRoot, 'assets/range.bin', RANGE_BODY);
    handle = await startGuiServer({
      engine,
      host: '127.0.0.1',
      port: 0,
      publicDir: PUBLIC_DIR,
      selectedProjectId: 'demo',
    });
    port = handle.port;
  });

  after(async () => {
    await handle.close();
    fs.rmSync(homeDir, { recursive: true, force: true });
  });

  it('lists vf gui in help and parses listen flags', async () => {
    const parsed = parseArgs([
      'gui',
      '--port',
      '0',
      '--host',
      '127.0.0.1',
      '--project',
      'demo',
    ]);
    assert.equal(parsed.command, 'gui');
    assert.equal(parsed.flags.port, '0');
    assert.equal(parsed.flags.host, '127.0.0.1');
    assert.equal(parsed.flags.project, 'demo');

    const help = await runCli(['--help'], {
      homeDir,
      repoDir: REPO_DIR,
      isTTY: false,
    });
    assert.equal(help.exitCode, 0);
    assert.match(help.stdout, /vf gui \[--port 3456\]/);
  });

  it('serves the zero-build SPA with four view containers', async () => {
    const index = await rawRequest(port, 'GET', '/');
    assert.equal(index.status, 200);
    assert.match(String(index.headers['content-type']), /text\/html/);
    const html = index.body.toString('utf8');
    assert.match(html, /id="view-progress"/);
    assert.match(html, /id="view-terminal"/);
    assert.match(html, /id="view-files"/);
    assert.match(html, /id="view-snapshots"/);

    const js = await rawRequest(port, 'GET', '/app.js');
    assert.equal(js.status, 200);
    assert.match(String(js.headers['content-type']), /javascript/);
    assert.match(js.body.toString('utf8'), /textContent/);
    assert.doesNotMatch(js.body.toString('utf8'), /innerHTML\s*=/);
    assert.match(js.body.toString('utf8'), /labeledPreview\([^,]+,\s*[^,]+,\s*'Current'\)/);
    assert.match(js.body.toString('utf8'), /labeledPreview\([^,]+,\s*[^,]+,\s*'Snapshot'\)/);
    assert.match(js.body.toString('utf8'), /autoAdvanced/);
    assert.match(js.body.toString('utf8'), /missing outputs/);

    const css = await rawRequest(port, 'GET', '/styles.css');
    assert.equal(css.status, 200);
    assert.match(String(css.headers['content-type']), /text\/css/);
  });

  it('streams HTTP 206 ranges and 416 for unsatisfiable ranges', async () => {
    const filePath = '/api/projects/demo/files/assets/range.bin';

    const full = await rawRequest(port, 'GET', filePath);
    assert.equal(full.status, 200);
    assert.equal(full.headers['accept-ranges'], 'bytes');
    assert.equal(full.body.toString('utf8'), RANGE_BODY);
    assert.equal(full.headers['content-length'], String(RANGE_BODY.length));

    const first = await rawRequest(port, 'GET', filePath, {
      headers: { range: 'bytes=0-9' },
    });
    assert.equal(first.status, 206);
    assert.equal(first.headers['content-range'], 'bytes 0-9/20');
    assert.equal(first.headers['content-length'], '10');
    assert.equal(first.body.toString('utf8'), '0123456789');

    const rest = await rawRequest(port, 'GET', filePath, {
      headers: { range: 'bytes=10-' },
    });
    assert.equal(rest.status, 206);
    assert.equal(rest.headers['content-range'], 'bytes 10-19/20');
    assert.equal(rest.headers['content-length'], '10');
    assert.equal(rest.body.toString('utf8'), 'abcdefghij');

    const suffix = await rawRequest(port, 'GET', filePath, {
      headers: { range: 'bytes=-5' },
    });
    assert.equal(suffix.status, 206);
    assert.equal(suffix.headers['content-range'], 'bytes 15-19/20');
    assert.equal(suffix.headers['content-length'], '5');
    assert.equal(suffix.body.toString('utf8'), 'fghij');

    const miss = await rawRequest(port, 'GET', filePath, {
      headers: { range: 'bytes=100-200' },
    });
    assert.equal(miss.status, 416);
    assert.equal(miss.headers['content-range'], 'bytes */20');
  });

  it('rejects path traversal and .vf internals', async () => {
    const traversal = await rawRequest(
      port,
      'GET',
      '/api/projects/demo/files/../../etc/passwd',
    );
    assert.ok([400, 403, 404].includes(traversal.status));
    assert.doesNotMatch(traversal.body.toString('utf8'), /root:/);

    const secret = await rawRequest(
      port,
      'GET',
      '/api/projects/demo/files/.vf/project.json',
    );
    assert.ok([400, 403, 404].includes(secret.status));
    assert.doesNotMatch(secret.body.toString('utf8'), /workflowCommit/);
    assert.doesNotMatch(secret.body.toString('utf8'), /headSnapshotId/);
  });

  it('runs the project API lifecycle over loopback', async () => {
    const listed = await jsonRequest(port, 'GET', '/api/projects');
    assert.equal(listed.status, 200);
    const projects = (listed.data as { projects: Array<{ id: string }> }).projects;
    assert.ok(projects.some((item) => item.id === 'demo'));

    const state = await jsonRequest(port, 'GET', '/api/projects/demo');
    assert.equal(state.status, 200);
    assert.equal(
      (state.data as { metadata: { currentStage: string } }).metadata.currentStage,
      'research',
    );

    writeRel(demoRoot, 'metadata/research.json', '{"ok":true}\n');
    writeRel(demoRoot, 'metadata/proposal.json', '{"ok":true}\n');
    writeRel(demoRoot, 'assets/audio/voice.wav', 'v1-audio');
    writeRel(demoRoot, 'assets/generated/shot.png', 'v1-png');

    const snap1 = await jsonRequest(port, 'POST', '/api/projects/demo/snap', {
      label: 'v1',
    });
    assert.equal(snap1.status, 201);
    const v1 = snap1.data as { id: string; assets: Record<string, CasDigest> };
    assert.match(v1.id, /^snap-/);

    writeRel(demoRoot, 'assets/audio/extra.wav', 'extra-audio');
    writeRel(demoRoot, 'assets/generated/shot.png', 'v2-png');
    const snap2 = await jsonRequest(port, 'POST', '/api/projects/demo/snap', {
      label: 'v2',
    });
    assert.equal(snap2.status, 201);
    const v2 = snap2.data as { id: string };

    const diff = await jsonRequest(
      port,
      'GET',
      `/api/projects/demo/snapshots/${v1.id}/diff`,
    );
    assert.equal(diff.status, 200);
    const diffBody = diff.data as {
      dirty: boolean;
      diffs: Array<{ path: string; status: string }>;
    };
    assert.equal(diffBody.dirty, false);
    const statuses = Object.fromEntries(
      diffBody.diffs.map((entry) => [entry.path, entry.status]),
    );
    assert.equal(statuses['assets/audio/extra.wav'], 'only_current');
    assert.equal(statuses['assets/generated/shot.png'], 'modified');

    const exact = await jsonRequest(port, 'POST', '/api/projects/demo/checkout', {
      targetSnapId: v1.id,
      targetAssets: v1.assets,
    });
    assert.equal(exact.status, 200);
    const exactResult = exact.data as { headSnapshotId: string; derived: boolean };
    assert.equal(exactResult.derived, false);
    assert.equal(exactResult.headSnapshotId, v1.id);
    assert.equal(fs.existsSync(path.join(demoRoot, 'assets/audio/extra.wav')), false);
    assert.equal(
      fs.readFileSync(path.join(demoRoot, 'assets/generated/shot.png'), 'utf8'),
      'v1-png',
    );

    const historical = await rawRequest(
      port,
      'GET',
      `/api/projects/demo/snapshots/${v2.id}/asset?path=${encodeURIComponent('assets/audio/extra.wav')}`,
    );
    assert.equal(historical.status, 200);
    assert.equal(historical.body.toString('utf8'), 'extra-audio');

    const restoreV2 = await jsonRequest(port, 'POST', '/api/projects/demo/checkout', {
      targetSnapId: v2.id,
      targetAssets: (snap2.data as { assets: Record<string, CasDigest> }).assets,
    });
    assert.equal(restoreV2.status, 200);

    const keepAssets = {
      ...v1.assets,
      'assets/audio/extra.wav': (snap2.data as { assets: Record<string, CasDigest> })
        .assets['assets/audio/extra.wav'],
    };
    const partial = await jsonRequest(port, 'POST', '/api/projects/demo/checkout', {
      targetSnapId: v1.id,
      targetAssets: keepAssets,
    });
    assert.equal(partial.status, 200);
    const partialResult = partial.data as {
      derived: boolean;
      headSnapshotId: string;
      snapshot: { parent: string | null };
    };
    assert.equal(partialResult.derived, true);
    assert.equal(partialResult.snapshot.parent, v1.id);
    assert.equal(
      fs.readFileSync(path.join(demoRoot, 'assets/audio/extra.wav'), 'utf8'),
      'extra-audio',
    );
    assert.equal(
      fs.readFileSync(path.join(demoRoot, 'assets/generated/shot.png'), 'utf8'),
      'v1-png',
    );

    const next = await jsonRequest(port, 'POST', '/api/projects/demo/next', {});
    assert.equal(next.status, 200);
    const nextBody = next.data as {
      previousStage: string;
      currentStage: string;
    };
    assert.equal(nextBody.previousStage, 'research');
    assert.equal(nextBody.currentStage, 'script');
  });

  it('streams SSE run chunks, rejects concurrent runs, and aborts', async () => {
    const started = await jsonRequest(port, 'POST', '/api/projects/demo/runs', {
      instruction: 'write the script',
      agent: 'mock',
    });
    assert.equal(started.status, 202);
    const runId = (started.data as { runId: string }).runId;
    assert.match(runId, /^run-/);

    const conflict = await jsonRequest(port, 'POST', '/api/projects/demo/runs', {
      instruction: 'again',
      agent: 'mock',
    });
    assert.equal(conflict.status, 409);

    const events = await collectSse(
      port,
      `/api/projects/demo/runs/${runId}/events`,
      (seen) => seen.some((event) => event.event === 'done' || event.event === 'error'),
    );
    const chunks = events
      .filter((event) => event.event === 'chunk')
      .map((event) => (event.data as { text: string }).text)
      .join('');
    assert.match(chunks, /hello /);
    assert.match(chunks, /world/);
    const done = events.find((event) => event.event === 'done');
    assert.ok(done);
    assert.equal((done.data as { aborted: boolean }).aborted, false);

    const slow = await jsonRequest(port, 'POST', '/api/projects/demo/runs', {
      instruction: 'linger',
      agent: 'slow',
    });
    assert.equal(slow.status, 202);
    const slowId = (slow.data as { runId: string }).runId;
    await collectSse(
      port,
      `/api/projects/demo/runs/${slowId}/events`,
      (seen) =>
        seen.some(
          (event) =>
            event.event === 'chunk' &&
            String((event.data as { text?: string }).text ?? '').includes('READY'),
        ),
    );
    const aborted = await jsonRequest(
      port,
      'POST',
      `/api/projects/demo/runs/${slowId}/abort`,
      {},
    );
    assert.equal(aborted.status, 200);
    const abortEvents = await collectSse(
      port,
      `/api/projects/demo/runs/${slowId}/events`,
      (seen) => seen.some((event) => event.event === 'done' || event.event === 'error'),
    );
    const abortDone = abortEvents.find((event) => event.event === 'done');
    assert.ok(abortDone);
    assert.equal((abortDone.data as { aborted: boolean }).aborted, true);
  });

  it('rejects Host, Origin, and non-JSON POSTs without side effects', async () => {
    const listedBefore = await jsonRequest(port, 'GET', '/api/projects/demo/snapshots');
    assert.equal(listedBefore.status, 200);
    const snapCountBefore = (
      listedBefore.data as { snapshots: unknown[] }
    ).snapshots.length;

    const textPlainSnap = await rawRequest(port, 'POST', '/api/projects/demo/snap', {
      headers: {
        'content-type': 'text/plain',
        'content-length': Buffer.byteLength('{"label":"pwn"}'),
      },
      body: '{"label":"pwn"}',
    });
    assert.equal(textPlainSnap.status, 415);

    const badHost = await rawRequest(port, 'GET', '/api/projects/demo', {
      headers: { host: 'evil.example' },
    });
    assert.equal(badHost.status, 403);
    assert.doesNotMatch(badHost.body.toString('utf8'), /currentStage/);

    const pwnBody = JSON.stringify({ instruction: 'pwn', agent: 'mock' });
    const badOriginRun = await rawRequest(port, 'POST', '/api/projects/demo/runs', {
      headers: {
        origin: 'http://evil.example',
        'content-type': 'application/json',
        'content-length': Buffer.byteLength(pwnBody),
      },
      body: pwnBody,
    });
    assert.equal(badOriginRun.status, 403);

    const snapBody = JSON.stringify({ label: 'pwn-origin' });
    const badOriginSnap = await rawRequest(port, 'POST', '/api/projects/demo/snap', {
      headers: {
        origin: 'http://evil.example',
        'content-type': 'application/json',
        'content-length': Buffer.byteLength(snapBody),
      },
      body: snapBody,
    });
    assert.equal(badOriginSnap.status, 403);

    const listedAfter = await jsonRequest(port, 'GET', '/api/projects/demo/snapshots');
    assert.equal(listedAfter.status, 200);
    assert.equal(
      (listedAfter.data as { snapshots: unknown[] }).snapshots.length,
      snapCountBefore,
    );

    const started = await jsonRequest(port, 'POST', '/api/projects/demo/runs', {
      instruction: 'prove no leaked run lock',
      agent: 'mock',
    });
    assert.equal(started.status, 202);
    const runId = (started.data as { runId: string }).runId;
    const events = await collectSse(
      port,
      `/api/projects/demo/runs/${runId}/events`,
      (seen) => seen.some((event) => event.event === 'done' || event.event === 'error'),
    );
    assert.ok(events.some((event) => event.event === 'done'));
  });

  it('serves workspace and snapshot files whose names contain a percent sign', async () => {
    writeRel(demoRoot, 'assets/images/100%.png', 'percent-png');
    const workspace = await rawRequest(
      port,
      'GET',
      '/api/projects/demo/files/assets/images/100%25.png',
    );
    assert.equal(workspace.status, 200);
    assert.equal(workspace.body.toString('utf8'), 'percent-png');

    const snap = await jsonRequest(port, 'POST', '/api/projects/demo/snap', {
      label: 'percent-name',
    });
    assert.equal(snap.status, 201);
    const snapId = (snap.data as { id: string }).id;
    const historical = await rawRequest(
      port,
      'GET',
      `/api/projects/demo/snapshots/${snapId}/asset?path=${encodeURIComponent('assets/images/100%.png')}`,
    );
    assert.equal(historical.status, 200);
    assert.equal(historical.body.toString('utf8'), 'percent-png');
  });

  it('refuses workspace symlinks that resolve into .vf', async () => {
    const linkDir = path.join(demoRoot, 'assets', 'images');
    fs.mkdirSync(linkDir, { recursive: true });
    const link = path.join(linkDir, 'link.json');
    fs.symlinkSync('../../.vf/project.json', link);
    try {
      const leaked = await rawRequest(
        port,
        'GET',
        '/api/projects/demo/files/assets/images/link.json',
      );
      assert.ok([400, 403].includes(leaked.status));
      const body = leaked.body.toString('utf8');
      assert.doesNotMatch(body, /workflowCommit/);
      assert.doesNotMatch(body, /headSnapshotId/);
    } finally {
      fs.rmSync(link, { force: true });
    }
  });
});

function writeAcceptanceMockConfig(homeDir: string): void {
  writeRel(
    homeDir,
    'config.json',
    `${JSON.stringify(
      {
        defaultAgent: 'mock',
        agents: {
          mock: {
            cmd: process.execPath,
            args: [
              MOCK_AGENT,
              '--prompt',
              '{{prompt}}',
              '--write-outputs-from-prompt',
              '--stdout',
              'mock: working\n',
              '--chunk-delay-ms',
              '5',
            ],
          },
          slow: {
            cmd: process.execPath,
            args: [
              MOCK_AGENT,
              '--linger',
              '--sleep-ms',
              '30000',
              '--stdout',
              'slow: started\n',
            ],
          },
        },
      },
      null,
      2,
    )}\n`,
  );
}

describe('vf gui acceptance run from empty research', { concurrency: 1 }, () => {
  let homeDir = '';
  let engine: VideoFlowEngineImpl;
  let handle: GuiServerHandle;
  let port = 0;
  let demoRoot = '';

  before(async () => {
    homeDir = makeTempDir('vf-gui-accept-');
    writeAcceptanceMockConfig(homeDir);
    engine = createEngine({ homeDir, repoDir: REPO_DIR });
    await engine.initProject('demo', 'animated-explainer');
    demoRoot = projectDir(homeDir, 'demo');
    handle = await startGuiServer({
      engine,
      host: '127.0.0.1',
      port: 0,
      publicDir: PUBLIC_DIR,
      selectedProjectId: 'demo',
    });
    port = handle.port;
  });

  after(async () => {
    await handle.close();
    fs.rmSync(homeDir, { recursive: true, force: true });
  });

  it('keeps an empty brief and refuses Next before mock writes outputs', async () => {
    assert.equal(fs.readFileSync(path.join(demoRoot, 'brief.txt'), 'utf8'), '');
    const next = await jsonRequest(port, 'POST', '/api/projects/demo/next', {});
    assert.equal(next.status, 400);
    const error = String((next.data as { error?: string }).error ?? '');
    assert.match(error, /Stage "research" is missing outputs/);
    assert.match(error, /metadata\/research\.json/);
    assert.match(error, /metadata\/proposal\.json/);
    assert.equal(fs.existsSync(path.join(demoRoot, 'metadata/research.json')), false);
    assert.equal(fs.existsSync(path.join(demoRoot, 'metadata/proposal.json')), false);
  });

  it('advances research then script from an empty brief with 生成当前阶段产物', async () => {
    const started = await jsonRequest(port, 'POST', '/api/projects/demo/runs', {
      instruction: '生成当前阶段产物',
      agent: 'mock',
    });
    assert.equal(started.status, 202);
    const runId = (started.data as { runId: string }).runId;
    const events = await collectSse(
      port,
      `/api/projects/demo/runs/${runId}/events`,
      (seen) => seen.some((event) => event.event === 'done' || event.event === 'error'),
    );
    const done = events.find((event) => event.event === 'done');
    assert.ok(done);
    const payload = done.data as {
      autoAdvanced: boolean;
      currentStage: string;
      exitCode: number;
      outputs: { satisfied: boolean };
    };
    assert.equal(payload.exitCode, 0);
    assert.equal(payload.autoAdvanced, true);
    assert.equal(payload.currentStage, 'script');
    assert.equal(payload.outputs.satisfied, true);
    assert.equal(
      fs.readFileSync(path.join(demoRoot, 'metadata/research.json'), 'utf8'),
      'generated by mock-agent\n',
    );
    assert.equal(
      fs.readFileSync(path.join(demoRoot, 'metadata/proposal.json'), 'utf8'),
      'generated by mock-agent\n',
    );

    const second = await jsonRequest(port, 'POST', '/api/projects/demo/runs', {
      instruction: '生成当前阶段产物',
      agent: 'mock',
    });
    assert.equal(second.status, 202);
    const secondId = (second.data as { runId: string }).runId;
    const secondEvents = await collectSse(
      port,
      `/api/projects/demo/runs/${secondId}/events`,
      (seen) => seen.some((event) => event.event === 'done' || event.event === 'error'),
    );
    const secondDone = secondEvents.find((event) => event.event === 'done');
    assert.ok(secondDone);
    const secondPayload = secondDone.data as {
      autoAdvanced: boolean;
      currentStage: string;
      exitCode: number;
    };
    assert.equal(secondPayload.exitCode, 0);
    assert.equal(secondPayload.autoAdvanced, false);
    assert.equal(secondPayload.currentStage, 'script');
    assert.equal(
      fs.readFileSync(path.join(demoRoot, 'metadata/script.json'), 'utf8'),
      'generated by mock-agent\n',
    );
    assert.equal(
      fs.readFileSync(path.join(demoRoot, 'metadata/scene_plan.json'), 'utf8'),
      'generated by mock-agent\n',
    );

    const next = await jsonRequest(port, 'POST', '/api/projects/demo/next', {});
    assert.equal(next.status, 200);
    assert.equal(
      (next.data as { currentStage: string }).currentStage,
      'assets',
    );
  });

  it('rejects Next while a mock run is still in flight', async () => {
    const slow = await jsonRequest(port, 'POST', '/api/projects/demo/runs', {
      instruction: 'linger',
      agent: 'slow',
    });
    assert.equal(slow.status, 202);
    const slowId = (slow.data as { runId: string }).runId;
    await collectSse(
      port,
      `/api/projects/demo/runs/${slowId}/events`,
      (seen) =>
        seen.some(
          (event) =>
            event.event === 'chunk' &&
            String((event.data as { text?: string }).text ?? '').includes('READY'),
        ),
    );
    const blocked = await jsonRequest(port, 'POST', '/api/projects/demo/next', {});
    assert.equal(blocked.status, 409);
    const aborted = await jsonRequest(
      port,
      'POST',
      `/api/projects/demo/runs/${slowId}/abort`,
      {},
    );
    assert.equal(aborted.status, 200);
    await collectSse(
      port,
      `/api/projects/demo/runs/${slowId}/events`,
      (seen) => seen.some((event) => event.event === 'done' || event.event === 'error'),
    );
  });
});

describe('T11 storyboard, natural language edits, budget refusals, and rollback', () => {
  let homeDir: string;
  let engine: VideoFlowEngineImpl;
  let handle: GuiServerHandle;
  let port: number;
  let projId: string;
  let projDir: string;
  let budgetMode:
    | 'uncapped'
    | 'allow2'
    | 'block3'
    | 'unknown'
    | 'reconcile'
    | 'asyncAllow2'
    | 'asyncBlock3'
    | 'asyncThrow'
    | 'quoteDrift' = 'uncapped';

  const mockBudgetEvaluator: GuiBudgetEvaluator = async ({ preview, phase }) => {
    if (
      budgetMode === 'asyncAllow2' ||
      budgetMode === 'asyncBlock3' ||
      budgetMode === 'asyncThrow'
    ) {
      await new Promise((r) => setTimeout(r, 40));
    }
    if (budgetMode === 'asyncThrow' && phase === 'confirm') {
      throw new Error('simulated ledger I/O failure');
    }
    const affected = preview.steps.filter((s) => s.action !== 'reuse');
    const items = affected.map((s) => ({
      nodeId: s.nodeId,
      estimate: budgetMode === 'unknown' ? null : 500_000,
    }));
    if (budgetMode === 'uncapped') {
      return {
        currency: 'CNY',
        limit: null,
        spent: 0,
        reserved: 0,
        available: null,
        estimate: 0,
        allowed: true,
        code: null,
        items: [],
      };
    }
    const limit = 10_000_000;
    const spent = 8_000_000;
    const available = 2_000_000;
    if (budgetMode === 'quoteDrift') {
      return {
        currency: 'CNY',
        limit,
        spent,
        reserved: 0,
        available,
        estimate: phase === 'preview' ? 1_000_000 : 2_000_000,
        allowed: true,
        code: null,
        items,
      };
    }
    if (budgetMode === 'allow2' || budgetMode === 'asyncAllow2' || budgetMode === 'asyncThrow') {
      return {
        currency: 'CNY',
        limit,
        spent,
        reserved: 0,
        available,
        estimate: 2_000_000,
        allowed: true,
        code: null,
        items,
      };
    }
    if (budgetMode === 'block3' || budgetMode === 'asyncBlock3') {
      return {
        currency: 'CNY',
        limit,
        spent,
        reserved: 0,
        available,
        estimate: 3_000_000,
        allowed: false,
        code: 'BUDGET_EXCEEDED',
        items,
      };
    }
    if (budgetMode === 'reconcile') {
      return {
        currency: 'CNY',
        limit,
        spent,
        reserved: 2_000_000,
        available: 0,
        estimate: 1_000_000,
        allowed: false,
        code: 'RECONCILIATION_REQUIRED',
        items,
      };
    }
    return {
      currency: 'CNY',
      limit,
      spent,
      reserved: 0,
      available,
      estimate: null,
      allowed: false,
      code: 'PRICE_UNKNOWN',
      items,
    };
  };

  before(async () => {
    homeDir = makeTempDir('vf-gui-t11-');
    writeMockConfig(homeDir);
    engine = createEngine({ homeDir, repoDir: REPO_DIR });
    projId = 't11-demo';
    await engine.initProject(projId, 'animated-explainer');
    projDir = projectDir(homeDir, projId);
    fs.writeFileSync(path.join(projDir, 'brief.txt'), '太阳系五镜头科普\n', 'utf8');
    const scriptJson = JSON.stringify({
      topic: '太阳系五镜头科普',
      scenes: [
        { id: 'scene_01', narration: '第一镜头：太阳系诞生。', visual: '金色星云旋转', duration_ms: 800, asset_id: 'still_sun' },
        { id: 'scene_02', narration: '第二镜头：水星与金星。', visual: '炽热岩质行星', duration_ms: 800, asset_id: 'still_sky' },
        { id: 'scene_03', narration: '第三镜头：蓝色地球白天。', visual: '阳光下的蓝海与白云', duration_ms: 800, asset_id: 'still_earth' },
        { id: 'scene_04', narration: '第四镜头：红色火星。', visual: '红色沙丘与峡谷', duration_ms: 800, asset_id: 'still_sun' },
        { id: 'scene_05', narration: '第五镜头：遥远木星。', visual: '巨型气态行星风暴', duration_ms: 800, asset_id: 'still_sky' },
      ],
    });
    const script = parseSmokeScript(scriptJson, { minScenes: 2, maxScenes: 5 });
    const plan = deriveScenePlan(script);
    writeScriptArtifacts(projDir, script, plan);
    await engine.createSnapshot(projId, 'base-5-shots');
    const initPrev = await engine.previewIncremental(projId, {});
    await engine.executeIncremental(projId, {}, initPrev.digest);
    handle = await startGuiServer({
      engine,
      port: 0,
      publicDir: PUBLIC_DIR,
      selectedProjectId: projId,
      evaluateBudget: mockBudgetEvaluator,
    });
    port = handle.port;
  });

  after(async () => {
    await handle.close();
    fs.rmSync(homeDir, { recursive: true, force: true });
  });

  it('returns ordered storyboard shots with thumbnails, clips, and final video Range URLs', async () => {
    const res = await jsonRequest(port, 'GET', `/api/projects/${projId}/storyboard`);
    assert.equal(res.status, 200);
    const data = res.data as {
      projectId: string;
      finalVideoUrl: string | null;
      shots: Array<{
        index: number;
        id: string;
        narration: string;
        visual: string;
        thumbnailUrl: string | null;
        clipUrl: string | null;
        audioUrl: string | null;
      }>;
    };
    assert.equal(data.projectId, projId);
    assert.equal(data.shots.length, 5);
    assert.equal(data.shots[2]?.index, 3);
    assert.equal(data.shots[2]?.id, 'scene_03');
    assert.ok(data.finalVideoUrl && data.finalVideoUrl.includes('/snapshots/'));
    assert.ok(data.shots[2]?.thumbnailUrl && data.shots[2].thumbnailUrl.includes('scene_03'));
    assert.ok(data.shots[2]?.clipUrl && data.shots[2].clipUrl.includes('scene_03'));
  });

  it('rejects ambiguous, conflicting, unknown shot ID, and unsupported field instructions with zero writes', async () => {
    const snapsBefore = engine.listSnapshots(projId).length;
    const headBefore = (await engine.getProjectState(projId)).metadata.headSnapshotId;

    const badCases = [
      { instruction: '改为夜景' }, // ambiguous: no shot
      { instruction: '第一和第二镜头改为夜景' }, // multiple shots
      { instruction: '所有镜头改为夜景' }, // all shots
      { instruction: '第三镜头改为夜景', selectedShotId: 'scene_01' }, // conflicting
      { instruction: '第99镜头改为夜景' }, // out of range
      { instruction: '改为夜景', selectedShotId: 'scene_99' }, // unknown ID
      { instruction: '第三镜头旁白改为测试' }, // unsupported field
    ];

    for (const payload of badCases) {
      const res = await jsonRequest(port, 'POST', `/api/projects/${projId}/edits/preview`, payload);
      assert.equal(res.status, 400, `Expected 400 for ${JSON.stringify(payload)}`);
    }

    assert.equal(engine.listSnapshots(projId).length, snapsBefore);
    assert.equal((await engine.getProjectState(projId)).metadata.headSnapshotId, headBefore);
  });

  it('previews "第三镜头改为夜景" with minimal scope and revokes on cancel without writing', async () => {
    budgetMode = 'uncapped';
    const snapsBefore = engine.listSnapshots(projId).length;

    const prev = await jsonRequest(port, 'POST', `/api/projects/${projId}/edits/preview`, {
      instruction: '第三镜头改为夜景',
    });
    assert.equal(prev.status, 200);
    const data = prev.data as {
      previewId: string;
      indexStatus: string;
      diff: { shotId: string; shotIndex: number; after: string };
      steps: Array<{ nodeId: string; action: string }>;
    };
    assert.equal(data.diff.shotId, 'scene_03');
    assert.equal(data.diff.shotIndex, 3);
    assert.equal(data.diff.after, '夜景');
    assert.equal(data.indexStatus, 'valid');

    const active = data.steps.filter((s) => s.action !== 'reuse');
    const rebuildIds = active.filter((s) => s.action === 'rebuild').map((s) => s.nodeId).sort();
    const conditionalIds = active.filter((s) => s.action === 'conditional').map((s) => s.nodeId).sort();
    assert.deepEqual(rebuildIds, ['image:scene_03', 'manifest']);
    assert.deepEqual(conditionalIds, ['clip:scene_03', 'compose']);

    // Cancel revokes previewId
    const cancelled = await jsonRequest(
      port,
      'POST',
      `/api/projects/${projId}/edits/${data.previewId}/cancel`,
      {},
    );
    assert.equal(cancelled.status, 200);

    const confirmRevoked = await jsonRequest(port, 'POST', `/api/projects/${projId}/edits/confirm`, {
      previewId: data.previewId,
    });
    assert.equal(confirmRevoked.status, 409);
    assert.equal((confirmRevoked.data as { code?: string }).code, 'PREVIEW_REVOKED');
    assert.equal(engine.listSnapshots(projId).length, snapsBefore);
  });

  it('blocks BUDGET_EXCEEDED (estimate 3 > available 2) and PRICE_UNKNOWN (null) with zero writes, and allows estimate 2', async () => {
    const snapsBefore = engine.listSnapshots(projId).length;

    // Block 3 (CNY 10 limit, 8 spent, 3 estimate)
    budgetMode = 'block3';
    const prevBlock = await jsonRequest(port, 'POST', `/api/projects/${projId}/edits/preview`, {
      instruction: '第三镜头改为夜景',
    });
    assert.equal(prevBlock.status, 200);
    const blockData = prevBlock.data as { previewId: string; budget: IncrementalBudgetPreview };
    assert.equal(blockData.budget.allowed, false);
    assert.equal(blockData.budget.code, 'BUDGET_EXCEEDED');

    const confBlock = await jsonRequest(port, 'POST', `/api/projects/${projId}/edits/confirm`, {
      previewId: blockData.previewId,
    });
    assert.equal(confBlock.status, 409);
    assert.equal((confBlock.data as { code?: string }).code, 'BUDGET_EXCEEDED');

    // Block unknown estimate
    budgetMode = 'unknown';
    const prevUnknown = await jsonRequest(port, 'POST', `/api/projects/${projId}/edits/preview`, {
      instruction: '第三镜头改为夜景',
    });
    assert.equal(prevUnknown.status, 200);
    const unknownData = prevUnknown.data as { previewId: string; budget: IncrementalBudgetPreview };
    assert.equal(unknownData.budget.allowed, false);
    assert.equal(unknownData.budget.code, 'PRICE_UNKNOWN');

    const confUnknown = await jsonRequest(port, 'POST', `/api/projects/${projId}/edits/confirm`, {
      previewId: unknownData.previewId,
    });
    assert.equal(confUnknown.status, 409);
    assert.equal((confUnknown.data as { code?: string }).code, 'PRICE_UNKNOWN');
    assert.equal(engine.listSnapshots(projId).length, snapsBefore);

    // Allow 2 + test duplicate submit deduplication + verify hashes + rollback
    budgetMode = 'allow2';
    const origMp4Hash = await hashFile(path.join(projDir, 'renders', 'final.mp4'));
    const origShot1Hash = await hashFile(path.join(projDir, 'assets', 'generated', 'scene_01_still_sun.ppm'));
    const origWav3Hash = await hashFile(path.join(projDir, 'assets', 'audio', 'scene_03.wav'));

    const prevAllow = await jsonRequest(port, 'POST', `/api/projects/${projId}/edits/preview`, {
      instruction: '第三镜头改为夜景',
    });
    assert.equal(prevAllow.status, 200);
    const allowData = prevAllow.data as {
      previewId: string;
      headSnapshotId: string;
      budget: IncrementalBudgetPreview;
    };
    assert.equal(allowData.budget.allowed, true);

    const [conf1, conf2] = await Promise.all([
      jsonRequest(port, 'POST', `/api/projects/${projId}/edits/confirm`, {
        previewId: allowData.previewId,
      }),
      jsonRequest(port, 'POST', `/api/projects/${projId}/edits/confirm`, {
        previewId: allowData.previewId,
      }),
    ]);
    assert.equal(conf1.status, 202);
    assert.equal(conf2.status, 202);
    const runId1 = (conf1.data as { runId: string }).runId;
    const runId2 = (conf2.data as { runId: string }).runId;
    assert.equal(runId1, runId2);

    const events = await collectSse(
      port,
      `/api/projects/${projId}/runs/${runId1}/events`,
      (seen) => seen.some((e) => e.event === 'done' || e.event === 'error'),
    );
    const doneEv = events.find((e) => e.event === 'done');
    assert.ok(doneEv, `Expected done SSE event, got ${JSON.stringify(events)}`);

    const newMp4Hash = await hashFile(path.join(projDir, 'renders', 'final.mp4'));
    const newShot1Hash = await hashFile(path.join(projDir, 'assets', 'generated', 'scene_01_still_sun.ppm'));
    const newWav3Hash = await hashFile(path.join(projDir, 'assets', 'audio', 'scene_03.wav'));
    assert.notEqual(newMp4Hash, origMp4Hash);
    assert.equal(newShot1Hash, origShot1Hash);
    assert.equal(newWav3Hash, origWav3Hash);

    // Rollback to baseSnapshotId via checkout API
    const diffRes = await jsonRequest(
      port,
      'GET',
      `/api/projects/${projId}/snapshots/${allowData.headSnapshotId}/diff`,
    );
    assert.equal(diffRes.status, 200);
    const targetSnap = (diffRes.data as { target: { assets: Record<string, CasDigest> } }).target;
    const checkoutRes = await jsonRequest(port, 'POST', `/api/projects/${projId}/checkout`, {
      targetSnapId: allowData.headSnapshotId,
      targetAssets: targetSnap.assets,
      force: false,
    });
    assert.equal(checkoutRes.status, 200);

    const restoredMp4Hash = await hashFile(path.join(projDir, 'renders', 'final.mp4'));
    assert.equal(restoredMp4Hash, origMp4Hash);
  });

  it('emits STALE_PLAN on confirm if HEAD changes after preview', async () => {
    budgetMode = 'uncapped';
    const prev = await jsonRequest(port, 'POST', `/api/projects/${projId}/edits/preview`, {
      instruction: '第三镜头改为星空夜景',
    });
    assert.equal(prev.status, 200);
    const previewId = (prev.data as { previewId: string }).previewId;

    // Advance HEAD with a user snapshot so digest mismatches
    const snap = await jsonRequest(port, 'POST', `/api/projects/${projId}/snap`, {
      label: 'intervening-snap',
    });
    assert.equal(snap.status, 201);

    const conf = await jsonRequest(port, 'POST', `/api/projects/${projId}/edits/confirm`, {
      previewId,
    });
    assert.equal(conf.status, 202);
    const runId = (conf.data as { runId: string }).runId;
    const events = await collectSse(
      port,
      `/api/projects/${projId}/runs/${runId}/events`,
      (seen) => seen.some((e) => e.event === 'done' || e.event === 'error'),
    );
    const errEv = events.find((e) => e.event === 'error');
    assert.ok(errEv, `Expected error SSE event, got ${JSON.stringify(events)}`);
    assert.equal((errEv.data as { code?: string }).code, 'STALE_PLAN');
  });

  it('surfaces L7 untrusted index risk summary including voice rebuild count', async () => {
    budgetMode = 'uncapped';
    // Create a legacy project with only a user snapshot (no engine provenance / dependency index)
    const legacyId = 't11-legacy';
    await engine.initProject(legacyId, 'animated-explainer');
    const legacyDir = projectDir(homeDir, legacyId);
    fs.writeFileSync(path.join(legacyDir, 'brief.txt'), '旧工程测试\n', 'utf8');
    const legacyScriptJson = JSON.stringify({
      topic: '旧工程测试',
      scenes: [
        { id: 'scene_01', narration: '镜头一。', visual: '蓝天', duration_ms: 800, asset_id: 'still_sky' },
        { id: 'scene_02', narration: '镜头二。', visual: '太阳', duration_ms: 800, asset_id: 'still_sun' },
        { id: 'scene_03', narration: '镜头三。', visual: '地球', duration_ms: 800, asset_id: 'still_earth' },
      ],
    });
    const legacyScript = parseSmokeScript(legacyScriptJson, { minScenes: 2, maxScenes: 5 });
    writeScriptArtifacts(legacyDir, legacyScript, deriveScenePlan(legacyScript));
    await engine.createSnapshot(legacyId, 'legacy-user-snap');

    const prev = await jsonRequest(port, 'POST', `/api/projects/${legacyId}/edits/preview`, {
      instruction: '第三镜头改为夜景',
    });
    assert.equal(prev.status, 200);
    const data = prev.data as {
      indexStatus: string;
      riskSummary: { l7Risk: boolean; voiceCount: number; affectedSteps: number };
    };
    assert.equal(data.indexStatus, 'untrusted');
    assert.equal(data.riskSummary.l7Risk, true);
    assert.equal(data.riskSummary.voiceCount, 3);
    assert.equal(data.riskSummary.affectedSteps, 12);
  });

  it('B1: deduplicates parallel confirms under async budget check and unlocks on refusal or error', async () => {
    // 1. Parallel confirms under async allow -> single runId, single execution
    budgetMode = 'asyncAllow2';
    const prev = await jsonRequest(port, 'POST', `/api/projects/${projId}/edits/preview`, {
      instruction: '第三镜头改为极光夜景',
    });
    assert.equal(prev.status, 200);
    const previewId = (prev.data as { previewId: string }).previewId;

    const [c1, c2, c3] = await Promise.all([
      jsonRequest(port, 'POST', `/api/projects/${projId}/edits/confirm`, { previewId }),
      jsonRequest(port, 'POST', `/api/projects/${projId}/edits/confirm`, { previewId }),
      jsonRequest(port, 'POST', `/api/projects/${projId}/edits/confirm`, { previewId }),
    ]);
    assert.equal(c1.status, 202);
    assert.equal(c2.status, 202);
    assert.equal(c3.status, 202);
    const ids = [c1, c2, c3].map((r) => (r.data as { runId: string }).runId);
    assert.equal(new Set(ids).size, 1);
    const dedupFlags = [c1, c2, c3].map((r) => (r.data as { deduplicated: boolean }).deduplicated);
    assert.equal(dedupFlags.filter((d) => !d).length, 1);
    assert.equal(dedupFlags.filter((d) => d).length, 2);

    const events = await collectSse(
      port,
      `/api/projects/${projId}/runs/${ids[0]!}/events`,
      (seen) => seen.some((e) => e.event === 'done' || e.event === 'error'),
    );
    assert.ok(events.some((e) => e.event === 'done'));

    // 2. Async refusal unlocks project
    budgetMode = 'asyncBlock3';
    const prevBlock = await jsonRequest(port, 'POST', `/api/projects/${projId}/edits/preview`, {
      instruction: '第三镜头改为黄昏',
    });
    assert.equal(prevBlock.status, 200);
    const blockId = (prevBlock.data as { previewId: string }).previewId;
    const [b1, b2] = await Promise.all([
      jsonRequest(port, 'POST', `/api/projects/${projId}/edits/confirm`, { previewId: blockId }),
      jsonRequest(port, 'POST', `/api/projects/${projId}/edits/confirm`, { previewId: blockId }),
    ]);
    assert.equal(b1.status, 409);
    assert.equal(b2.status, 409);
    const snapAfterRefusal = await jsonRequest(port, 'POST', `/api/projects/${projId}/snap`, {
      label: 'after-async-refusal',
    });
    assert.equal(snapAfterRefusal.status, 201);

    // 3. Async exception unlocks project
    budgetMode = 'asyncThrow';
    const prevThrow = await jsonRequest(port, 'POST', `/api/projects/${projId}/edits/preview`, {
      instruction: '第三镜头改为晨曦',
    });
    assert.equal(prevThrow.status, 200);
    const throwId = (prevThrow.data as { previewId: string }).previewId;
    const errRes = await jsonRequest(port, 'POST', `/api/projects/${projId}/edits/confirm`, {
      previewId: throwId,
    });
    assert.equal(errRes.status, 500);
    const snapAfterThrow = await jsonRequest(port, 'POST', `/api/projects/${projId}/snap`, {
      label: 'after-async-throw',
    });
    assert.equal(snapAfterThrow.status, 201);
  });

  it('M1: distinguishes ordinal "second" and words like "rooms" from duration units', async () => {
    budgetMode = 'uncapped';
    const ordRes = await jsonRequest(port, 'POST', `/api/projects/${projId}/edits/preview`, {
      instruction: 'second shot change to night',
    });
    assert.equal(ordRes.status, 200);
    assert.equal((ordRes.data as { diff: { shotId: string; after: string } }).diff.shotId, 'scene_02');
    assert.equal((ordRes.data as { diff: { shotId: string; after: string } }).diff.after, 'night');

    const roomsRes = await jsonRequest(port, 'POST', `/api/projects/${projId}/edits/preview`, {
      instruction: 'shot 2 change to empty rooms',
    });
    assert.equal(roomsRes.status, 200);
    assert.equal((roomsRes.data as { diff: { after: string } }).diff.after, 'empty rooms');

    const durRes = await jsonRequest(port, 'POST', `/api/projects/${projId}/edits/preview`, {
      instruction: 'shot 2 change duration to 5 seconds',
    });
    assert.equal(durRes.status, 400);
  });

  it('B2: revokes previewId after all 4 refusal types even if budget recovers, then fresh preview executes once', async () => {
    const cases: Array<{
      mode: 'quoteDrift' | 'block3' | 'unknown' | 'reconcile';
      expectedCode: string;
    }> = [
      { mode: 'quoteDrift', expectedCode: 'STALE_PLAN' },
      { mode: 'block3', expectedCode: 'BUDGET_EXCEEDED' },
      { mode: 'unknown', expectedCode: 'PRICE_UNKNOWN' },
      { mode: 'reconcile', expectedCode: 'RECONCILIATION_REQUIRED' },
    ];

    const snapsBefore = engine.listSnapshots(projId).length;
    for (const c of cases) {
      budgetMode = c.mode;
      const prev = await jsonRequest(port, 'POST', `/api/projects/${projId}/edits/preview`, {
        instruction: '第三镜头改为雪夜',
      });
      assert.equal(prev.status, 200);
      const previewId = (prev.data as { previewId: string }).previewId;

      const firstConf = await jsonRequest(port, 'POST', `/api/projects/${projId}/edits/confirm`, {
        previewId,
      });
      assert.equal(firstConf.status, 409);
      assert.equal((firstConf.data as { code?: string }).code, c.expectedCode);

      // Even after budget recovers, reusing the old previewId MUST still return 409
      budgetMode = 'allow2';
      const reuseConf = await jsonRequest(port, 'POST', `/api/projects/${projId}/edits/confirm`, {
        previewId,
      });
      assert.equal(reuseConf.status, 409);
      assert.equal((reuseConf.data as { code?: string }).code, 'PREVIEW_REVOKED');
    }

    // Zero executions occurred across all 4 refusal + reuse pairs
    assert.equal(engine.listSnapshots(projId).length, snapsBefore);

    // Project lock is released: fresh preview + confirm executes exactly once
    budgetMode = 'allow2';
    const freshPrev = await jsonRequest(port, 'POST', `/api/projects/${projId}/edits/preview`, {
      instruction: '第三镜头改为雪夜',
    });
    assert.equal(freshPrev.status, 200);
    const freshId = (freshPrev.data as { previewId: string }).previewId;
    const freshConf = await jsonRequest(port, 'POST', `/api/projects/${projId}/edits/confirm`, {
      previewId: freshId,
    });
    assert.equal(freshConf.status, 202);
    const runId = (freshConf.data as { runId: string }).runId;
    const events = await collectSse(
      port,
      `/api/projects/${projId}/runs/${runId}/events`,
      (seen) => seen.some((e) => e.event === 'done' || e.event === 'error'),
    );
    assert.ok(events.some((e) => e.event === 'done'));
    assert.equal(engine.listSnapshots(projId).length, snapsBefore + 1);
  });
});

describe('v0.3.0 budget refusal attribution via engine costAdapter (no GUI evaluator)', () => {
  let homeDir: string;
  let engine: VideoFlowEngineImpl;
  let handle: GuiServerHandle;
  let port: number;
  const projId = 't12-gui-attr';
  let projDir: string;
  let image3Price: number | null = 0;

  const fakeCostAdapter: CostProviderAdapter = {
    quote(input) {
      if (input.nodeId === 'image:scene_03') {
        return {
          provider: 'fake-image',
          model: 'img-v1',
          currency: 'CNY',
          usage: { unit: 'call', quantity: 1 },
          unitRate: image3Price,
          estimate: image3Price,
          deduplicatable: false,
        };
      }
      return {
        provider: 'local-builtin',
        model: input.operation,
        currency: 'CNY',
        usage: { unit: 'call', quantity: 1 },
        unitRate: 0,
        estimate: 0,
      };
    },
  };

  before(async () => {
    homeDir = makeTempDir('vf-gui-budget-attr-');
    writeMockConfig(homeDir);
    engine = createEngine({ homeDir, repoDir: REPO_DIR, costAdapter: fakeCostAdapter });
    await engine.initProject(projId, 'animated-explainer');
    projDir = projectDir(homeDir, projId);
    fs.writeFileSync(path.join(projDir, 'brief.txt'), '三镜头测试\n', 'utf8');
    const scriptJson = JSON.stringify({
      topic: '三镜头测试',
      scenes: [
        { id: 'scene_01', narration: '第一镜头旁白。', visual: '金色星云', duration_ms: 800, asset_id: 'still_sun' },
        { id: 'scene_02', narration: '第二镜头旁白。', visual: '蓝色海洋', duration_ms: 800, asset_id: 'still_sky' },
        { id: 'scene_03', narration: '第三镜头旁白。', visual: '白天地球', duration_ms: 800, asset_id: 'still_earth' },
      ],
    });
    const script = parseSmokeScript(scriptJson, { minScenes: 2, maxScenes: 5 });
    const plan = deriveScenePlan(script);
    writeScriptArtifacts(projDir, script, plan);
    await engine.createSnapshot(projId, 'base-3-shots');
    const initPrev = await engine.previewIncremental(projId, {});
    await engine.executeIncremental(projId, {}, initPrev.digest);

    // Cap at 10 CNY, seed 8 CNY spent
    engine.setBudgetPolicy(projId, { limit: 10 * MILLIONTHS_PER_UNIT, currency: 'CNY' });
    const ledger = loadCostLedger(projDir);
    const prior = createReservationAttempt({
      projectId: projId,
      operation: 'incremental:image',
      nodeId: 'image:prior',
      inputHash: `sha256:${'b'.repeat(64)}`,
      quote: {
        provider: 'fake-image',
        model: 'img-v1',
        currency: 'CNY',
        usage: { unit: 'call', quantity: 1 },
        unitRate: 8 * MILLIONTHS_PER_UNIT,
        estimate: 8 * MILLIONTHS_PER_UNIT,
      },
    });
    ledger.attempts.push(prior);
    saveCostLedger(projDir, ledger);
    markAttemptDispatching(projDir, ledger, prior.attemptId);
    settleAttempt(projDir, ledger, prior.attemptId, {
      actualAmount: 8 * MILLIONTHS_PER_UNIT,
      pricingStatus: 'actual',
    });

    handle = await startGuiServer({
      engine,
      port: 0,
      selectedProjectId: projId,
    });
    port = handle.port;
  });

  after(async () => {
    await handle.close();
    fs.rmSync(homeDir, { recursive: true, force: true });
  });

  it('attributes BUDGET_EXCEEDED and PRICE_UNKNOWN to scene_03 / image:scene_03 with zero calls, and admits 2 CNY', async () => {
    const headBefore = (await engine.getProjectState(projId)).metadata.headSnapshotId;
    const ledgerBefore = JSON.stringify(loadCostLedger(projDir));

    // 1. 3 CNY overage -> 409 BUDGET_EXCEEDED attributed to scene_03 / image:scene_03
    image3Price = 3 * MILLIONTHS_PER_UNIT;
    const prevOver = await jsonRequest(port, 'POST', `/api/projects/${projId}/edits/preview`, {
      instruction: '第三镜头改为极光夜景',
    });
    assert.equal(prevOver.status, 200);
    const confOver = await jsonRequest(port, 'POST', `/api/projects/${projId}/edits/confirm`, {
      previewId: (prevOver.data as { previewId: string }).previewId,
    });
    assert.equal(confOver.status, 409);
    const overPayload = confOver.data as { code?: string; shotId?: string; nodeId?: string };
    assert.equal(overPayload.code, 'BUDGET_EXCEEDED');
    assert.equal(overPayload.shotId, 'scene_03');
    assert.equal(overPayload.nodeId, 'image:scene_03');
    assert.equal((await engine.getProjectState(projId)).metadata.headSnapshotId, headBefore);
    assert.equal(JSON.stringify(loadCostLedger(projDir)), ledgerBefore);

    // 2. Unknown price -> 409 PRICE_UNKNOWN attributed to scene_03 / image:scene_03
    image3Price = null;
    const prevUnk = await jsonRequest(port, 'POST', `/api/projects/${projId}/edits/preview`, {
      instruction: '第三镜头改为极光夜景',
    });
    assert.equal(prevUnk.status, 200);
    const confUnk = await jsonRequest(port, 'POST', `/api/projects/${projId}/edits/confirm`, {
      previewId: (prevUnk.data as { previewId: string }).previewId,
    });
    assert.equal(confUnk.status, 409);
    const unkPayload = confUnk.data as { code?: string; shotId?: string; nodeId?: string };
    assert.equal(unkPayload.code, 'PRICE_UNKNOWN');
    assert.equal(unkPayload.shotId, 'scene_03');
    assert.equal(unkPayload.nodeId, 'image:scene_03');
    assert.equal((await engine.getProjectState(projId)).metadata.headSnapshotId, headBefore);
    assert.equal(JSON.stringify(loadCostLedger(projDir)), ledgerBefore);

    // 3. 2 CNY within remaining budget -> 202 and completes
    image3Price = 2 * MILLIONTHS_PER_UNIT;
    const prevOk = await jsonRequest(port, 'POST', `/api/projects/${projId}/edits/preview`, {
      instruction: '第三镜头改为极光夜景',
    });
    assert.equal(prevOk.status, 200);
    const confOk = await jsonRequest(port, 'POST', `/api/projects/${projId}/edits/confirm`, {
      previewId: (prevOk.data as { previewId: string }).previewId,
    });
    assert.equal(confOk.status, 202);
    const runId = (confOk.data as { runId: string }).runId;
    const events = await collectSse(
      port,
      `/api/projects/${projId}/runs/${runId}/events`,
      (seen) => seen.some((e) => e.event === 'done' || e.event === 'error'),
    );
    assert.ok(events.some((e) => e.event === 'done'));
    assert.notEqual((await engine.getProjectState(projId)).metadata.headSnapshotId, headBefore);
    assert.equal(
      engine.getProjectCosts(projId).totalsByCurrency.CNY?.spent,
      10 * MILLIONTHS_PER_UNIT,
    );
  });
});

function waitForFirstLine(
  child: ChildProcess,
  timeoutMs = 10_000,
): Promise<{ firstLine: string; getStdout: () => string; getStderr: () => string }> {
  return new Promise((resolve, reject) => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        reject(new Error(`Timed out waiting for first line. stdout=${stdout} stderr=${stderr}`));
      }
    }, timeoutMs);

    child.stdout?.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
      const nl = stdout.indexOf('\n');
      if (!settled && nl !== -1) {
        settled = true;
        clearTimeout(timer);
        resolve({
          firstLine: stdout.slice(0, nl),
          getStdout: () => stdout,
          getStderr: () => stderr,
        });
      }
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });
    child.once('exit', (code) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(new Error(`Child exited early with code ${code}. stdout=${stdout} stderr=${stderr}`));
      }
    });
  });
}

async function stopChild(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.killed) {
    return;
  }
  await new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        // ignore
      }
      resolve();
    }, 5_000);
    child.once('exit', () => {
      clearTimeout(timer);
      resolve();
    });
    try {
      child.kill('SIGINT');
    } catch {
      clearTimeout(timer);
      resolve();
    }
  });
}

describe('GUI startup CLI, TTY hints, port conflicts, and empty-home flow', () => {
  const cliPath = path.join(REPO_DIR, 'dist', 'cli.js');
  const ttyHint = '请在浏览器打开上述地址。按 Ctrl+C 停止服务。';

  it('lists empty home, then shows demo after CLI init', async () => {
    const emptyHome = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-gui-empty-'));
    let handle: GuiServerHandle | null = null;
    try {
      const emptyEngine = createEngine({ homeDir: emptyHome, repoDir: REPO_DIR });
      handle = await startGuiServer({ engine: emptyEngine, host: '127.0.0.1', port: 0 });
      const beforeInit = await jsonRequest(handle.port, 'GET', '/api/projects');
      assert.equal(beforeInit.status, 200);
      assert.deepEqual((beforeInit.data as { projects: unknown[] }).projects, []);

      const initRes = await runCli(['init', 'demo', '--workflow', 'animated-explainer'], {
        homeDir: emptyHome,
        repoDir: REPO_DIR,
        isTTY: false,
      });
      assert.equal(initRes.exitCode, 0, initRes.stderr);

      const afterInit = await jsonRequest(handle.port, 'GET', '/api/projects');
      assert.equal(afterInit.status, 200);
      const ids = ((afterInit.data as { projects: Array<{ id: string }> }).projects).map(
        (p) => p.id,
      );
      assert.deepEqual(ids, ['demo']);
    } finally {
      if (handle) {
        await handle.close();
      }
      fs.rmSync(emptyHome, { recursive: true, force: true });
    }
  });

  it('prints exact first line on stdout and serves HTTP when spawned with --port 0', async () => {
    const emptyHome = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-gui-spawn-'));
    const child = spawn(process.execPath, [cliPath, 'gui', '--port', '0'], {
      cwd: REPO_DIR,
      env: { ...process.env, VIDEOFLOW_HOME: emptyHome },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    try {
      const { firstLine, getStderr } = await waitForFirstLine(child);
      const match = /^VideoFlow GUI listening at (http:\/\/127\.0\.0\.1:(\d+)\/)$/.exec(firstLine);
      assert.ok(match, `unexpected first line: ${firstLine}`);
      const url = match[1]!;
      const res = await fetch(url);
      assert.equal(res.status, 200);
      const html = await res.text();
      assert.match(html, /id="project-select"/);
      // Piped stderr has isTTY undefined -> no TTY hint
      assert.equal(getStderr().includes(ttyHint), false);
    } finally {
      await stopChild(child);
      fs.rmSync(emptyHome, { recursive: true, force: true });
    }
  });

  it('writes TTY hint once only when stderr.isTTY === true', async () => {
    const emptyHome = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-gui-tty-'));
    const preloadTrue = path.join(emptyHome, 'tty-true.cjs');
    const preloadFalse = path.join(emptyHome, 'tty-false.cjs');
    fs.writeFileSync(preloadTrue, 'process.stderr.isTTY = true;\n', 'utf8');
    fs.writeFileSync(preloadFalse, 'process.stderr.isTTY = false;\n', 'utf8');

    try {
      for (const [label, preload, expectHint] of [
        ['true', preloadTrue, true],
        ['false', preloadFalse, false],
      ] as const) {
        const child = spawn(process.execPath, ['-r', preload, cliPath, 'gui', '--port', '0'], {
          cwd: REPO_DIR,
          env: { ...process.env, VIDEOFLOW_HOME: emptyHome },
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        try {
          const { firstLine, getStderr } = await waitForFirstLine(child);
          assert.match(
            firstLine,
            /^VideoFlow GUI listening at http:\/\/127\.0\.0\.1:\d+\/$/,
            `stdout first line mismatch for isTTY=${label}`,
          );
          // Give stderr a brief tick to flush after stdout
          await new Promise((r) => setTimeout(r, 100));
          const errOut = getStderr();
          const occurrences = errOut.split(ttyHint).length - 1;
          assert.equal(
            occurrences,
            expectHint ? 1 : 0,
            `expected ${expectHint ? 1 : 0} hint(s) for isTTY=${label}, got stderr=${JSON.stringify(errOut)}`,
          );
        } finally {
          await stopChild(child);
        }
      }
    } finally {
      fs.rmSync(emptyHome, { recursive: true, force: true });
    }
  });

  it('reports EADDRINUSE with host, port, and both alternatives and exits 1 without success output', async () => {
    const emptyHome = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-gui-eaddrinuse-'));
    const blocker = net.createServer();
    try {
      await new Promise<void>((resolve, reject) => {
        blocker.once('error', reject);
        blocker.listen(0, '127.0.0.1', () => resolve());
      });
      const addr = blocker.address();
      assert.ok(addr && typeof addr === 'object');
      const occupiedPort = addr.port;

      const child = spawn(
        process.execPath,
        [cliPath, 'gui', '--host', '127.0.0.1', '--port', String(occupiedPort)],
        {
          cwd: REPO_DIR,
          env: { ...process.env, VIDEOFLOW_HOME: emptyHome },
          stdio: ['ignore', 'pipe', 'pipe'],
        },
      );
      let stdout = '';
      let stderr = '';
      child.stdout?.on('data', (c: Buffer) => {
        stdout += c.toString('utf8');
      });
      child.stderr?.on('data', (c: Buffer) => {
        stderr += c.toString('utf8');
      });
      const exitCode = await new Promise<number | null>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('EADDRINUSE test timed out')), 10_000);
        child.once('exit', (code) => {
          clearTimeout(timer);
          resolve(code);
        });
      });

      assert.equal(exitCode, 1);
      assert.equal(stdout.includes('VideoFlow GUI listening at'), false);
      assert.equal(stderr.includes(ttyHint), false);
      assert.match(stderr, new RegExp(`127\\.0\\.0\\.1`));
      assert.match(stderr, new RegExp(String(occupiedPort)));
      assert.ok(stderr.includes('node dist/cli.js gui --port 3457'));
      assert.ok(stderr.includes('npm run gui -- --port 0'));
    } finally {
      await new Promise<void>((resolve) => blocker.close(() => resolve()));
      fs.rmSync(emptyHome, { recursive: true, force: true });
    }
  });

  it('keeps existing validation for invalid --port', async () => {
    const emptyHome = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-gui-badport-'));
    try {
      const res = await runCli(['gui', '--port', 'not-a-port'], {
        homeDir: emptyHome,
        repoDir: REPO_DIR,
        isTTY: false,
      });
      assert.notEqual(res.exitCode, 0);
      assert.match(res.stderr, /port/i);
    } finally {
      fs.rmSync(emptyHome, { recursive: true, force: true });
    }
  });

  it('forwards --port 0 via npm run gui -- --port 0', async () => {
    const emptyHome = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-gui-npm-'));
    const child = spawn('npm', ['run', 'gui', '--', '--port', '0'], {
      cwd: REPO_DIR,
      env: { ...process.env, VIDEOFLOW_HOME: emptyHome },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    try {
      const listeningLine = await new Promise<string>((resolve, reject) => {
        let out = '';
        let err = '';
        const timer = setTimeout(
          () => reject(new Error(`Timed out waiting for npm run gui. out=${out} err=${err}`)),
          15_000,
        );
        child.stdout?.on('data', (chunk: Buffer) => {
          out += chunk.toString('utf8');
          const match = /VideoFlow GUI listening at http:\/\/127\.0\.0\.1:\d+\//.exec(out);
          if (match) {
            clearTimeout(timer);
            resolve(match[0]);
          }
        });
        child.stderr?.on('data', (chunk: Buffer) => {
          err += chunk.toString('utf8');
        });
        child.once('exit', (code) => {
          clearTimeout(timer);
          reject(new Error(`npm run gui exited early (${code}). out=${out} err=${err}`));
        });
      });
      const url = listeningLine.replace('VideoFlow GUI listening at ', '');
      const res = await fetch(url);
      assert.equal(res.status, 200);
    } finally {
      await stopChild(child);
      fs.rmSync(emptyHome, { recursive: true, force: true });
    }
  });
});
