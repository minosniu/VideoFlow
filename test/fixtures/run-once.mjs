#!/usr/bin/env node
import fs from 'node:fs';
import { createEngine } from '../../dist/engine.js';
import { VideoFlowError } from '../../dist/errors.js';

function delay(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

const args = process.argv.slice(2);
const opts = {
  home: '',
  repo: '',
  project: '',
  instruction: 'run once',
  agent: undefined,
  waitFile: '',
  waitMs: 10_000,
};

for (let i = 0; i < args.length; i += 1) {
  const arg = args[i];
  const next = () => {
    i += 1;
    return args[i] ?? '';
  };
  if (arg === '--home') {
    opts.home = next();
  } else if (arg === '--repo') {
    opts.repo = next();
  } else if (arg === '--project') {
    opts.project = next();
  } else if (arg === '--instruction') {
    opts.instruction = next();
  } else if (arg === '--agent') {
    opts.agent = next();
  } else if (arg === '--wait-file') {
    opts.waitFile = next();
  } else if (arg === '--wait-ms') {
    opts.waitMs = Number(next());
  }
}

if (!opts.home || !opts.repo || !opts.project) {
  process.stderr.write('run-once: --home, --repo, and --project are required\n');
  process.exit(64);
}

if (opts.waitFile) {
  const deadline = Date.now() + opts.waitMs;
  while (!fs.existsSync(opts.waitFile)) {
    if (Date.now() > deadline) {
      process.stderr.write(`run-once: timed out waiting for ${opts.waitFile}\n`);
      process.exit(98);
    }
    await delay(10);
  }
}

try {
  const engine = createEngine({ homeDir: opts.home, repoDir: opts.repo });
  const result = await engine.runStage(opts.project, opts.instruction, {
    agent: opts.agent,
  });
  process.stdout.write(
    `${JSON.stringify({
      ok: true,
      pid: process.pid,
      exitCode: result.exitCode,
      aborted: result.aborted,
    })}\n`,
  );
  process.exit(result.exitCode === 0 ? 0 : (result.exitCode ?? 1));
} catch (err) {
  if (err instanceof VideoFlowError) {
    process.stderr.write(`${err.message}\n`);
    process.exit(err.exitCode);
  }
  const message = err instanceof Error ? err.message : String(err);
  process.stderr.write(`${message}\n`);
  process.exit(1);
}
