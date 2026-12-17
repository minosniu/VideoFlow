// Preload: pause once right before unlinkSync(run.lock).
// Used to make the compare→unlink reclaim race deterministic.
// Wait for a resume file (sync point), not a timeout-only delay.
import fs from 'node:fs';
import path from 'node:path';

const orig = fs.unlinkSync;
let done = false;

function sleep(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function waitForResume(resumePath, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (!fs.existsSync(resumePath)) {
    if (Date.now() > deadline) {
      throw new Error(`pause-unlink: timed out waiting for ${resumePath}`);
    }
    sleep(10);
  }
}

fs.unlinkSync = function patchedUnlinkSync(p, ...rest) {
  if (!done && path.basename(String(p)) === 'run.lock') {
    done = true;
    const ready = process.env.VIDEOFLOW_TEST_PAUSE_READY ?? process.env.PAUSE_MARK;
    const resume = process.env.VIDEOFLOW_TEST_PAUSE_RESUME;
    const timeoutMs = Number(
      process.env.VIDEOFLOW_TEST_PAUSE_TIMEOUT_MS ?? process.env.PAUSE_MS ?? 15_000,
    );
    let before = '<missing>';
    try {
      before = fs.readFileSync(p, 'utf8').trim();
    } catch {
      // Lock may already be gone.
    }
    if (ready) {
      fs.writeFileSync(ready, `paused pid=${process.pid} lock=${before}\n`);
    }
    if (resume) {
      waitForResume(resume, Number.isFinite(timeoutMs) ? timeoutMs : 15_000);
    } else if (process.env.PAUSE_MS) {
      sleep(Number(process.env.PAUSE_MS));
    }
    let now = '<missing>';
    try {
      now = fs.readFileSync(p, 'utf8').trim();
    } catch {
      // Lock may already be gone.
    }
    if (ready) {
      fs.appendFileSync(ready, `resuming pid=${process.pid}, unlinking lock=${now}\n`);
    }
  }
  return orig.call(this, p, ...rest);
};
