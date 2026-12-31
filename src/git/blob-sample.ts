import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { gitEnv } from './exec.js';
import { SAMPLE_BYTES } from './lfs-policy.js';

export interface BlobSample {
  sample: Uint8Array;
  atEof: boolean;
}

export function readFileSample(
  absPath: string,
  maxBytes = SAMPLE_BYTES,
): BlobSample {
  const fd = fs.openSync(absPath, 'r');
  try {
    const buf = Buffer.alloc(maxBytes);
    const n = fs.readSync(fd, buf, 0, maxBytes, 0);
    const stat = fs.fstatSync(fd);
    return { sample: buf.subarray(0, n), atEof: n >= stat.size };
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Stream at most `maxBytes` from a Git blob without buffering the whole object.
 * Kills the child process as soon as the limit is reached.
 */
export async function readBlobSample(
  repoDir: string,
  oid: string,
  maxBytes = SAMPLE_BYTES,
  env?: NodeJS.ProcessEnv,
): Promise<BlobSample> {
  return new Promise<BlobSample>((resolve, reject) => {
    const child = spawn('git', ['cat-file', 'blob', oid], {
      cwd: repoDir,
      env: gitEnv(env),
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    let truncated = false;
    let stderrText = '';

    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      fn();
    };

    child.stderr.on('data', (chunk: Buffer) => {
      if (stderrText.length < 2048) {
        stderrText += chunk.toString('utf8');
      }
    });

    child.stdout.on('data', (chunk: Buffer) => {
      if (truncated) return;
      const remaining = maxBytes - total;
      if (chunk.length > remaining) {
        chunks.push(chunk.subarray(0, remaining));
        total += remaining;
        truncated = true;
        child.kill('SIGKILL');
        finish(() => {
          resolve({ sample: Buffer.concat(chunks, total), atEof: false });
        });
        return;
      }
      chunks.push(chunk);
      total += chunk.length;
    });

    child.on('error', (err) => {
      finish(() => reject(err));
    });

    child.on('close', (code) => {
      if (truncated) {
        finish(() => resolve({ sample: Buffer.concat(chunks, total), atEof: false }));
        return;
      }
      if (code !== 0) {
        finish(() => reject(new Error(`git cat-file blob ${oid} exited with ${String(code)}: ${stderrText.trim()}`)));
        return;
      }
      finish(() => resolve({ sample: Buffer.concat(chunks, total), atEof: true }));
    });
  });
}
