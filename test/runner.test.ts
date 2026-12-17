import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  ASSET_REUSE_RULE,
  buildStagePrompt,
  listExistingAssets,
  runAgentCli,
  type AgentChunk,
} from '../src/runner.js';
import { parseWorkflow } from '../src/workflow.js';
import type { AgentProfile, WorkflowSpec } from '../src/types.js';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));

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

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeRel(root: string, rel: string, contents: string): void {
  const abs = path.join(root, ...rel.split('/'));
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, contents);
}

function loadExplainer(): WorkflowSpec {
  const raw = fs.readFileSync(
    path.join(REPO_DIR, 'workflows', 'animated-explainer.wf.md'),
    'utf8',
  );
  return parseWorkflow('animated-explainer', raw);
}

function mockProfile(extraArgs: string[]): AgentProfile {
  return {
    cmd: process.execPath,
    args: [MOCK_AGENT, ...extraArgs, '--prompt', '{{prompt}}'],
  };
}

function waitForReady(chunks: AgentChunk[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const tick = (): void => {
      const text = chunks.map((chunk) => chunk.text).join('');
      if (text.includes('READY\n')) {
        resolve();
        return;
      }
      if (Date.now() - started > 5_000) {
        reject(new Error(`Timed out waiting for READY. got: ${JSON.stringify(text)}`));
        return;
      }
      setTimeout(tick, 10);
    };
    tick();
  });
}

describe('buildStagePrompt', () => {
  it('includes existing assets, the reuse rule, contract, and user instruction', () => {
    const workflow = loadExplainer();
    const stage = workflow.stages.find((item) => item.id === 'assets');
    assert.ok(stage);
    const prompt = buildStagePrompt({
      workflow,
      stage,
      existingAssets: [
        'renders/draft.mp4',
        'assets/audio/scene_01.wav',
        'assets/generated/shot_01.png',
      ],
      userInstruction: 'Fill missing shots only.',
    });
    assert.match(prompt, /Stage: assets/);
    assert.match(prompt, /metadata\/asset_manifest\.json/);
    assert.match(prompt, /gate: human/);
    assert.match(prompt, /tts/);
    assert.match(prompt, /assets\/audio\/scene_01\.wav/);
    assert.match(prompt, /assets\/generated\/shot_01\.png/);
    assert.match(prompt, /renders\/draft\.mp4/);
    assert.ok(prompt.includes(ASSET_REUSE_RULE));
    assert.match(prompt, /Fill missing shots only/);
    const audioIndex = prompt.indexOf('assets/audio/scene_01.wav');
    const renderIndex = prompt.indexOf('renders/draft.mp4');
    assert.ok(audioIndex >= 0 && renderIndex > audioIndex);
  });
});

describe('runAgentCli', () => {
  let projectDir: string;

  before(() => {
    projectDir = makeTempDir('vf-runner-');
    writeRel(projectDir, 'assets/audio/kept.wav', 'kept');
    writeRel(projectDir, 'renders/draft.mp4', 'draft');
  });

  after(() => {
    fs.rmSync(projectDir, { recursive: true, force: true });
  });

  it('lists existing assets under assets/ and renders/', () => {
    assert.deepEqual(listExistingAssets(projectDir), [
      'assets/audio/kept.wav',
      'renders/draft.mp4',
    ]);
  });

  it('does not follow a top-level assets or renders symlink', () => {
    const isolated = makeTempDir('vf-runner-symlink-');
    const outside = makeTempDir('vf-runner-outside-');
    try {
      writeRel(outside, 'secret.bin', 'nope');
      fs.symlinkSync(outside, path.join(isolated, 'assets'));
      fs.mkdirSync(path.join(isolated, 'renders'));
      writeRel(isolated, 'renders/ok.mp4', 'ok');
      assert.deepEqual(listExistingAssets(isolated), ['renders/ok.mp4']);
    } finally {
      fs.rmSync(isolated, { recursive: true, force: true });
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  it('streams stdout then stderr, writes outputs in cwd, and returns exit 0', async () => {
    const chunks: AgentChunk[] = [];
    const result = await runAgentCli({
      profile: mockProfile([
        '--stdout',
        'OUT1\n',
        '--stderr',
        'ERR1\n',
        '--stdout',
        'OUT2\n',
        '--write',
        'assets/generated/new.png=pixel',
      ]),
      projectDir,
      prompt: 'create the missing still',
      onChunk: (chunk) => chunks.push(chunk),
    });
    assert.equal(result.exitCode, 0);
    assert.equal(result.aborted, false);
    assert.ok(result.durationMs >= 0);
    assert.deepEqual(
      chunks.map((chunk) => `${chunk.stream}:${chunk.text}`),
      ['stdout:OUT1\n', 'stderr:ERR1\n', 'stdout:OUT2\n'],
    );
    assert.equal(
      fs.readFileSync(path.join(projectDir, 'assets/generated/new.png'), 'utf8'),
      'pixel',
    );
  });

  it('forwards a non-zero exit code', async () => {
    const result = await runAgentCli({
      profile: mockProfile(['--stdout', 'boom\n', '--exit', '7']),
      projectDir,
      prompt: 'fail please',
    });
    assert.equal(result.exitCode, 7);
    assert.equal(result.aborted, false);
  });

  it('sends SIGINT when the abort signal fires', async () => {
    const controller = new AbortController();
    const chunks: AgentChunk[] = [];
    const running = runAgentCli({
      profile: mockProfile(['--linger', '--sleep-ms', '15000']),
      projectDir,
      prompt: 'hang',
      signal: controller.signal,
      onChunk: (chunk) => chunks.push(chunk),
      killTimeoutMs: 500,
    });
    await waitForReady(chunks);
    controller.abort();
    const result = await running;
    assert.equal(result.aborted, true);
    assert.equal(result.exitCode, 0);
    const text = chunks.map((chunk) => chunk.text).join('');
    assert.match(text, /READY/);
    assert.match(text, /interrupted:SIGINT/);
    assert.doesNotMatch(text, /TIMED_OUT_NO_SIGTERM/);
  });

  it('falls back to SIGTERM when SIGINT is ignored', async () => {
    const controller = new AbortController();
    const chunks: AgentChunk[] = [];
    const running = runAgentCli({
      profile: mockProfile([
        '--linger',
        '--ignore-sigint',
        '--sleep-ms',
        '2000',
        '--exit',
        '99',
      ]),
      projectDir,
      prompt: 'hang',
      signal: controller.signal,
      onChunk: (chunk) => chunks.push(chunk),
      killTimeoutMs: 200,
    });
    await waitForReady(chunks);
    controller.abort();
    const result = await running;
    assert.equal(result.aborted, true);
    assert.equal(result.exitCode, 0);
    assert.ok(result.durationMs < 1500);
    const text = chunks.map((chunk) => chunk.text).join('');
    assert.match(text, /GOT_SIGINT_IGNORING/);
    assert.match(text, /interrupted:SIGTERM/);
    assert.doesNotMatch(text, /TIMED_OUT_NO_SIGTERM/);
  });

  it('passes an explicit child env and does not inherit banned parent keys', async () => {
    const dump = path.join(projectDir, 'child-env.json');
    process.env.VF_PARENT_SECRET = 'should-not-leak';
    try {
      const result = await runAgentCli({
        profile: mockProfile(['--dump-env', dump]),
        projectDir,
        prompt: 'env',
        env: {
          PATH: process.env.PATH ?? '',
          MARKER: 'allowlisted',
        },
      });
      assert.equal(result.exitCode, 0);
      const parsed = JSON.parse(fs.readFileSync(dump, 'utf8')) as Record<string, string>;
      assert.equal(parsed.MARKER, 'allowlisted');
      assert.equal(parsed.VF_PARENT_SECRET, undefined);
    } finally {
      delete process.env.VF_PARENT_SECRET;
    }
  });

  it('aborts when timeoutMs elapses', async () => {
    const result = await runAgentCli({
      profile: mockProfile(['--linger', '--sleep-ms', '15000']),
      projectDir,
      prompt: 'hang',
      timeoutMs: 250,
      killTimeoutMs: 200,
    });
    assert.equal(result.aborted, true);
    assert.ok(result.durationMs < 3_000);
  });
});
