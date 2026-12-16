#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';

function delay(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

const args = process.argv.slice(2);
const stdoutChunks = [];
const stderrChunks = [];
const writes = [];
let exitCode = 0;
let linger = false;
let sleepMs = 0;
let chunkDelayMs = 25;
let ignoreSigint = false;

for (let i = 0; i < args.length; i += 1) {
  const arg = args[i];
  const next = () => {
    i += 1;
    return args[i] ?? '';
  };
  if (arg === '--stdout') {
    stdoutChunks.push(next());
  } else if (arg === '--stderr') {
    stderrChunks.push(next());
  } else if (arg === '--write') {
    writes.push(next());
  } else if (arg === '--exit') {
    exitCode = Number(next());
  } else if (arg === '--linger') {
    linger = true;
  } else if (arg === '--ignore-sigint') {
    ignoreSigint = true;
  } else if (arg === '--sleep-ms') {
    sleepMs = Number(next());
  } else if (arg === '--chunk-delay-ms') {
    chunkDelayMs = Number(next());
  } else if (arg === '--prompt') {
    next();
  }
}

const maxChunks = Math.max(stdoutChunks.length, stderrChunks.length);
for (let i = 0; i < maxChunks; i += 1) {
  const out = stdoutChunks[i];
  if (out !== undefined) {
    process.stdout.write(out);
  }
  if (chunkDelayMs > 0) {
    await delay(chunkDelayMs);
  }
  const err = stderrChunks[i];
  if (err !== undefined) {
    process.stderr.write(err);
  }
  if (chunkDelayMs > 0) {
    await delay(chunkDelayMs);
  }
}

for (const spec of writes) {
  const eq = spec.indexOf('=');
  const rel = eq === -1 ? spec : spec.slice(0, eq);
  const contents = eq === -1 ? '' : spec.slice(eq + 1);
  const abs = path.join(process.cwd(), rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, contents);
}

if (linger || sleepMs > 0) {
  let stopped = false;
  const stop = (signal) => {
    if (stopped) {
      return;
    }
    stopped = true;
    process.stdout.write(`interrupted:${signal}\n`);
    process.exit(0);
  };
  if (ignoreSigint) {
    process.on('SIGINT', () => {
      process.stdout.write('GOT_SIGINT_IGNORING\n');
    });
  } else {
    process.on('SIGINT', () => stop('SIGINT'));
  }
  process.on('SIGTERM', () => stop('SIGTERM'));
  process.stdout.write('READY\n');
  await delay(sleepMs > 0 ? sleepMs : 30_000);
  process.stdout.write('TIMED_OUT_NO_SIGTERM\n');
}

process.exit(Number.isFinite(exitCode) ? exitCode : 1);
