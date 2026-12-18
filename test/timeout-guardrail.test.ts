import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { loadCostLedger } from '../src/budget.js';
import { runCli } from '../src/cli.js';
import { DEFAULT_STAGE_TIMEOUT_MS, parseConfig, resolveStageTimeoutMs } from '../src/config.js';
import { createEngine } from '../src/engine.js';
import { ConfigError, EXIT_CODE } from '../src/errors.js';
import { runAgentCli } from '../src/runner.js';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function initGitRepo(repoDir: string): void {
  fs.mkdirSync(path.join(repoDir, 'workflows'), { recursive: true });
  execFileSync('git', ['init'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'VF Test'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'vf@test.local'], { cwd: repoDir, stdio: 'ignore' });
  fs.writeFileSync(
    path.join(repoDir, 'workflows/simple.wf.md'),
    [
      '---',
      'name: Simple',
      'description: Simple workflow for timeout tests',
      '---',
      '',
      '## Stage: research',
      '',
      '```yaml contract',
      'outputs:',
      '  - artifacts/out.txt',
      'gate: auto',
      'snapshot: true',
      'tools: []',
      '```',
      '',
      '### Instructions',
      'Write artifacts/out.txt.',
      '',
    ].join('\n'),
    'utf8',
  );
  execFileSync('git', ['add', '.'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, stdio: 'ignore' });
}

describe('Timeout guardrails (G1-G8)', () => {
  it('1. times out a hanging agent and resolves within timeoutMs + 2*killTimeoutMs', async () => {
    const tmp = makeTempDir('vf-to-1-');
    const sleeper = path.join(tmp, 'sleep.mjs');
    fs.writeFileSync(sleeper, '#!/usr/bin/env node\nsetInterval(() => {}, 1000);\n', { mode: 0o755 });

    const started = Date.now();
    const res = await runAgentCli({
      profile: { cmd: sleeper, args: [] },
      projectDir: tmp,
      prompt: 'hi',
      timeoutMs: 300,
      killTimeoutMs: 150,
    });
    const elapsed = Date.now() - started;
    assert.equal(res.timedOut, true);
    assert.equal(res.aborted, true);
    assert.ok(elapsed < 2000, `Expected fast resolution, took ${elapsed}ms`);
  });

  it('2. escalates to SIGKILL when child ignores SIGINT/SIGTERM and kills grandchild process group', async () => {
    const tmp = makeTempDir('vf-to-2-');
    const pidFile = path.join(tmp, 'grandchild.pid');
    const stubborn = path.join(tmp, 'stubborn.mjs');
    fs.writeFileSync(
      stubborn,
      [
        '#!/usr/bin/env node',
        'import { spawn } from "node:child_process";',
        'import fs from "node:fs";',
        'process.on("SIGINT", () => {});',
        'process.on("SIGTERM", () => {});',
        'const gc = spawn("sleep", ["999"], { stdio: "ignore" });',
        `fs.writeFileSync(${JSON.stringify(pidFile)}, String(gc.pid));`,
        'setInterval(() => {}, 1000);',
      ].join('\n'),
      { mode: 0o755 },
    );

    const res = await runAgentCli({
      profile: { cmd: process.execPath, args: [stubborn] },
      projectDir: tmp,
      prompt: 'hi',
      timeoutMs: 700,
      killTimeoutMs: 150,
    });
    assert.equal(res.timedOut, true);
    assert.equal(res.aborted, true);

    const gcPid = Number(fs.readFileSync(pidFile, 'utf8').trim());
    assert.ok(Number.isInteger(gcPid) && gcPid > 0);
    await new Promise((r) => setTimeout(r, 100));
    assert.throws(() => process.kill(gcPid, 0), /ESRCH/);
  });

  it('3. engine timeout keeps stage/HEAD/snapshots unchanged, releases run.lock, marks ledger agent_timeout, and allows follow-up run', async () => {
    const tmp = makeTempDir('vf-to-3-');
    const repoDir = path.join(tmp, 'repo');
    const homeDir = path.join(tmp, 'home');
    initGitRepo(repoDir);
    fs.mkdirSync(homeDir, { recursive: true });

    const hangScript = path.join(tmp, 'hang.mjs');
    fs.writeFileSync(hangScript, '#!/usr/bin/env node\nsetInterval(() => {}, 1000);\n', { mode: 0o755 });
    const okScript = path.join(tmp, 'ok.mjs');
    fs.writeFileSync(
      okScript,
      '#!/usr/bin/env node\nimport fs from "node:fs";\nfs.mkdirSync("artifacts", { recursive: true });\nfs.writeFileSync("artifacts/out.txt", "ok");\n',
      { mode: 0o755 },
    );

    fs.writeFileSync(
      path.join(homeDir, 'config.json'),
      JSON.stringify({
        defaultAgent: 'hang',
        agents: {
          hang: { cmd: hangScript, args: [] },
          ok: { cmd: okScript, args: [] },
        },
      }),
    );

    const engine = createEngine({ homeDir, repoDir });
    const meta = await engine.initProject('p-hang', 'simple');
    const pDir = engine.projectDir('p-hang');
    const snapsBefore = engine.listSnapshots('p-hang').length;

    const res = await engine.runStage('p-hang', 'go', {
      agent: 'hang',
      timeoutMs: 300,
      killTimeoutMs: 100,
    });
    assert.equal(res.timedOut, true);
    assert.equal(res.aborted, true);
    assert.equal(res.currentStage, 'research');
    assert.equal(res.snapshot, null);
    assert.equal(engine.listSnapshots('p-hang').length, snapsBefore);
    assert.equal((await engine.getProjectState('p-hang')).metadata.headSnapshotId, meta.headSnapshotId);
    assert.equal(fs.existsSync(path.join(pDir, '.vf/run.lock')), false);
    assert.equal(fs.existsSync(path.join(pDir, 'checkpoint_research.json')), false);

    const ledger = loadCostLedger(pDir);
    const last = ledger.attempts[ledger.attempts.length - 1]!;
    assert.equal(last.status, 'reconciliation_required');
    assert.equal(last.errorCode, 'agent_timeout');

    // Follow-up run acquires lock without ConcurrentRunError
    const res2 = await engine.runStage('p-hang', 'go', { agent: 'ok' });
    assert.equal(res2.exitCode, 0);
    assert.equal(res2.autoAdvanced, true);
  });

  it('4 & 6. CLI --timeout exits 27 with stderr message, emits heartbeat, enforces precedence, and rejects invalid timeoutSec', async () => {
    // Precedence: flag > env > profile > default
    assert.equal(
      resolveStageTimeoutMs({
        flagSec: '5',
        env: { VF_AGENT_TIMEOUT_SEC: '10' },
        profile: { cmd: 'x', args: [], timeoutSec: 20 },
      }),
      5_000,
    );
    assert.equal(
      resolveStageTimeoutMs({
        env: { VF_AGENT_TIMEOUT_SEC: '10' },
        profile: { cmd: 'x', args: [], timeoutSec: 20 },
      }),
      10_000,
    );
    assert.equal(
      resolveStageTimeoutMs({
        env: {},
        profile: { cmd: 'x', args: [], timeoutSec: 20 },
      }),
      20_000,
    );
    assert.equal(resolveStageTimeoutMs({ env: {} }), DEFAULT_STAGE_TIMEOUT_MS);

    assert.throws(
      () => parseConfig({ defaultAgent: 'a', agents: { a: { cmd: 'x', args: [], timeoutSec: 0 } } }),
      (err: unknown) => err instanceof ConfigError && err.exitCode === EXIT_CODE.CONFIG,
    );
    assert.throws(
      () => parseConfig({ defaultAgent: 'a', agents: { a: { cmd: 'x', args: [], timeoutSec: -5 } } }),
      (err: unknown) => err instanceof ConfigError && err.exitCode === EXIT_CODE.CONFIG,
    );

    const tmp = makeTempDir('vf-to-4-');
    const repoDir = path.join(tmp, 'repo');
    const homeDir = path.join(tmp, 'home');
    initGitRepo(repoDir);
    fs.mkdirSync(homeDir, { recursive: true });

    const hangScript = path.join(tmp, 'hang.mjs');
    fs.writeFileSync(hangScript, '#!/usr/bin/env node\nsetInterval(() => {}, 1000);\n', { mode: 0o755 });
    fs.writeFileSync(
      path.join(homeDir, 'config.json'),
      JSON.stringify({ defaultAgent: 'hang', agents: { hang: { cmd: hangScript, args: [] } } }),
    );
    await runCli(['init', 'p-cli', '--workflow', 'simple'], { homeDir, repoDir });

    const res = await runCli(['run', 'p-cli', 'x', '--timeout', '1'], {
      homeDir,
      repoDir,
      heartbeatIntervalMs: 100,
    });
    assert.equal(res.exitCode, 27);
    assert.ok(res.stderr.includes('Agent CLI timed out after 1s at stage research'));
    assert.ok(res.stderr.includes('[vf] stage research running'));
  });

  it('5. SIGTERM to dist/cli.js kills child group, releases run.lock, exits non-zero, and keeps stage unchanged', async () => {
    const tmp = makeTempDir('vf-to-5-');
    const repoDir = path.join(tmp, 'repo');
    const homeDir = path.join(tmp, 'home');
    initGitRepo(repoDir);
    fs.mkdirSync(homeDir, { recursive: true });

    const childPidFile = path.join(tmp, 'child.pid');
    const hangScript = path.join(tmp, 'hang-sig.mjs');
    fs.writeFileSync(
      hangScript,
      `#!/usr/bin/env node\nimport fs from "node:fs";\nfs.writeFileSync(${JSON.stringify(childPidFile)}, String(process.pid));\nsetInterval(() => {}, 1000);\n`,
      { mode: 0o755 },
    );
    const realRepoDir = process.cwd();
    fs.writeFileSync(
      path.join(homeDir, 'config.json'),
      JSON.stringify({ defaultAgent: 'hang', agents: { hang: { cmd: process.execPath, args: [hangScript] } } }),
    );
    await runCli(['init', 'p-sig', '--workflow', 'animated-explainer'], { homeDir, repoDir: realRepoDir });

    const cliDist = path.resolve(realRepoDir, 'dist/cli.js');
    const cliProc = spawn(process.execPath, [cliDist, 'run', 'p-sig', 'x', '--timeout', '30'], {
      cwd: realRepoDir,
      env: { ...process.env, VIDEOFLOW_HOME: homeDir },
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    // Wait until child PID file appears
    const deadline = Date.now() + 5000;
    while (!fs.existsSync(childPidFile) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.ok(fs.existsSync(childPidFile), 'Expected agent child to start');
    const agentPid = Number(fs.readFileSync(childPidFile, 'utf8').trim());

    cliProc.kill('SIGTERM');
    const exitCode = await new Promise<number | null>((resolve) => {
      cliProc.on('close', (code) => resolve(code));
    });
    assert.notEqual(exitCode, 0);
    await new Promise((r) => setTimeout(r, 150));
    assert.throws(() => process.kill(agentPid, 0), /ESRCH/);
    assert.equal(fs.existsSync(path.join(homeDir, 'projects/p-sig/.vf/run.lock')), false);
  });

  it('T1a & T1b. kills grandchild when direct child exits on SIGINT or grandchild inherits stdio', async () => {
    const tmp = makeTempDir('vf-to-t1-');
    const gcPidFile = path.join(tmp, 'gc.pid');
    const parentScript = path.join(tmp, 'parent.mjs');
    const gcScript = path.join(tmp, 'gc.mjs');
    fs.writeFileSync(
      gcScript,
      [
        'import fs from "node:fs";',
        'process.on("SIGINT", () => {});',
        'process.on("SIGTERM", () => {});',
        `fs.writeFileSync(${JSON.stringify(gcPidFile)}, String(process.pid));`,
        'setInterval(() => {}, 1000);',
      ].join('\n'),
    );
    // Parent exits on SIGINT, while grandchild ignores SIGINT/SIGTERM and inherits stdout/stderr!
    fs.writeFileSync(
      parentScript,
      [
        'import { spawn } from "node:child_process";',
        `spawn(process.execPath, [${JSON.stringify(gcScript)}], { stdio: "inherit" });`,
        'process.on("SIGINT", () => process.exit(0));',
        'setInterval(() => {}, 1000);',
      ].join('\n'),
    );

    const started = Date.now();
    const res = await runAgentCli({
      profile: { cmd: process.execPath, args: [parentScript] },
      projectDir: tmp,
      prompt: 'hi',
      timeoutMs: 500,
      killTimeoutMs: 150,
    });
    const elapsed = Date.now() - started;
    assert.equal(res.timedOut, true);
    assert.ok(elapsed < 3000, `Should not hang on inherited stdio; took ${elapsed}ms`);

    const gcPid = Number(fs.readFileSync(gcPidFile, 'utf8').trim());
    await new Promise((r) => setTimeout(r, 100));
    assert.throws(() => process.kill(gcPid, 0), /ESRCH/);
  });

  it('T2. spawned dist/cli.js streams stderr heartbeat live before exit without duplicating on exit', async () => {
    const tmp = makeTempDir('vf-to-t2-');
    const homeDir = path.join(tmp, 'home');
    fs.mkdirSync(homeDir, { recursive: true });
    const realRepoDir = process.cwd();
    const hangScript = path.join(tmp, 'hang-hb.mjs');
    fs.writeFileSync(hangScript, 'setInterval(() => {}, 1000);\n');
    fs.writeFileSync(
      path.join(homeDir, 'config.json'),
      JSON.stringify({ defaultAgent: 'hang', agents: { hang: { cmd: process.execPath, args: [hangScript] } } }),
    );
    await runCli(['init', 'p-hb', '--workflow', 'animated-explainer'], { homeDir, repoDir: realRepoDir });

    const cliDist = path.resolve(realRepoDir, 'dist/cli.js');
    const cliProc = spawn(process.execPath, [cliDist, 'run', 'p-hb', 'x', '--timeout', '1'], {
      cwd: realRepoDir,
      env: { ...process.env, VIDEOFLOW_HOME: homeDir, VF_HEARTBEAT_INTERVAL_MS: '150' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let sawLiveHeartbeat = false;
    let stderrAll = '';
    cliProc.stderr?.setEncoding('utf8');
    cliProc.stderr?.on('data', (chunk: string) => {
      stderrAll += chunk;
      if (cliProc.exitCode === null && chunk.includes('[vf] stage research running')) {
        sawLiveHeartbeat = true;
      }
    });

    const code = await new Promise<number | null>((resolve) => {
      cliProc.on('close', (c) => resolve(c));
    });
    assert.equal(code, 27);
    assert.equal(sawLiveHeartbeat, true, `Expected live heartbeat before exit, got stderr: ${stderrAll}`);
    assert.ok(stderrAll.includes('Agent CLI timed out after 1s at stage research'));
    // Ensure timeout message is not printed twice
    assert.equal(stderrAll.split('Agent CLI timed out after 1s').length - 1, 1);
  });

  it('run --all stops on timeout with exit 27, and invalid VF_AGENT_TIMEOUT_SEC does not strand ledger', async () => {
    const tmp = makeTempDir('vf-to-all-');
    const repoDir = path.join(tmp, 'repo');
    const homeDir = path.join(tmp, 'home');
    initGitRepo(repoDir);
    fs.mkdirSync(homeDir, { recursive: true });

    const hangScript = path.join(tmp, 'hang-all.mjs');
    fs.writeFileSync(hangScript, '#!/usr/bin/env node\nsetInterval(() => {}, 1000);\n', { mode: 0o755 });
    fs.writeFileSync(
      path.join(homeDir, 'config.json'),
      JSON.stringify({ defaultAgent: 'hang', agents: { hang: { cmd: process.execPath, args: [hangScript] } } }),
    );
    await runCli(['init', 'p-all', '--workflow', 'simple'], { homeDir, repoDir });

    // Invalid env timeout throws ConfigError BEFORE reserving ledger attempt
    const engine = createEngine({ homeDir, repoDir });
    await assert.rejects(
      () => engine.runStage('p-all', 'x', { env: { ...process.env, VF_AGENT_TIMEOUT_SEC: 'abc' } }),
      (err: unknown) => err instanceof ConfigError && err.exitCode === EXIT_CODE.CONFIG,
    );
    assert.equal(loadCostLedger(engine.projectDir('p-all')).attempts.length, 0);

    // run --all stops on timeout with exit 27
    const res = await runCli(['run', 'p-all', 'x', '--all', '--timeout', '1'], {
      homeDir,
      repoDir,
      heartbeatIntervalMs: 200,
    });
    assert.equal(res.exitCode, 27);
    assert.equal(fs.existsSync(path.join(engine.projectDir('p-all'), '.vf/run.lock')), false);
  });
});
