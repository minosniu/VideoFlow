import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { BlockedError } from '../src/errors.js';
import { gitStdout } from '../src/git/exec.js';
import { lfsObjectPath, parseLfsPointer, showFileAt } from '../src/git/index.js';
import { applyRemix, confirmRemix, planRemix } from '../src/remix/index.js';

const REPO_ROOT = path.resolve(process.cwd());

function sha256File(filePath: string): string {
  return createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

test('AC-5 tampered object: LFS_OID_MISMATCH throws and rolls back worktree', () => {
  const fxParent = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-ac5-tamper-'));
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-ac5-tamper-home-'));
  try {
    const out = execFileSync(
      process.execPath,
      [path.join(REPO_ROOT, 'scripts/acceptance/make-remix-ideal.mjs'), fxParent, '--variant', 'source-missing'],
      { encoding: 'utf8' },
    );
    const meta = JSON.parse(out) as { projectId: string; repo: string };
    const v2Sha = gitStdout(['rev-parse', 'V2^{commit}'], { cwd: meta.repo });
    const ptr = parseLfsPointer(showFileAt(meta.repo, v2Sha, 'assets/B2.mp4'));
    assert.ok(ptr, 'expected LFS pointer for assets/B2.mp4 at V2');
    const objPath = lfsObjectPath(meta.repo, ptr.oid);
    const original = fs.readFileSync(objPath);

    const plan = planRemix({
      repoDir: meta.repo,
      homeDir,
      intent: {
        format: 1,
        projectId: meta.projectId,
        baseRef: 'V4b',
        selections: [{ kind: 'shotClip', target: 'scene-02', sourceRef: 'V2', sourceSelector: { ordinal: 2 } }],
        resolutions: { TEXT_CHANGE: 'keep_source_text' },
      },
    });
    assert.equal(plan.blockers.length, 0);
    confirmRemix({ homeDir, plan, approver: 'alice', issueRef: 'ISSUE-115' });

    // Tamper the LFS store object bytes
    fs.writeFileSync(objPath, Buffer.from('tampered-corrupt-bytes-000'));
    assert.throws(
      () => applyRemix({ homeDir, repoDir: meta.repo, plan, requestId: 'ac5-tamper' }),
      (err: unknown) => err instanceof BlockedError && err.reasonCode === 'LFS_OID_MISMATCH',
    );
    // Rollback: missing assets/B2.mp4 must not remain in worktree
    assert.equal(fs.existsSync(path.join(meta.repo, 'assets/B2.mp4')), false);
    fs.writeFileSync(objPath, original);
  } finally {
    fs.rmSync(fxParent, { recursive: true, force: true });
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test('AC-3 same-path remap apply: V5 uses assets/remix/rmx-..., base sha256 unchanged, untouched cut JSON-identical', () => {
  const fxParent = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-ac3-samepath-'));
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-ac3-samepath-home-'));
  try {
    const out = execFileSync(
      process.execPath,
      [path.join(REPO_ROOT, 'scripts/acceptance/make-remix-ideal.mjs'), fxParent, '--variant', 'same-path'],
      { encoding: 'utf8' },
    );
    const meta = JSON.parse(out) as { projectId: string; repo: string };
    const baseHead = gitStdout(['rev-parse', 'HEAD'], { cwd: meta.repo });
    const baseC3Sha = sha256File(path.join(meta.repo, 'assets/C3.mp4'));
    const edBefore = JSON.parse(fs.readFileSync(path.join(meta.repo, 'artifacts/edit_decisions.json'), 'utf8')) as {
      cuts: Array<Record<string, unknown>>;
    };

    const plan = planRemix({
      repoDir: meta.repo,
      homeDir,
      intent: {
        format: 1,
        projectId: meta.projectId,
        baseRef: baseHead,
        selections: [{ kind: 'shotClip', target: 'scene-03', sourceRef: 'V3', sourceSelector: { ordinal: 3 } }],
        resolutions: { TEXT_CHANGE: 'keep_source_text' },
      },
    });
    assert.equal(plan.blockers.length, 0);
    assert.ok(plan.remaps.some((r) => r.sourcePath === 'assets/C3.mp4' && r.targetPath.startsWith('assets/remix/rmx-')));

    confirmRemix({ homeDir, plan, approver: 'alice', issueRef: 'ISSUE-115' });
    const applied = applyRemix({ homeDir, repoDir: meta.repo, plan, requestId: 'ac3-remap' });
    assert.ok(applied.snapshotSha);

    // Base assets/C3.mp4 must remain byte-identical
    assert.equal(sha256File(path.join(meta.repo, 'assets/C3.mp4')), baseC3Sha);

    // V5 edit_decisions cut 3 points to remapped path; untouched cut 1 is JSON-identical
    const edAfter = JSON.parse(fs.readFileSync(path.join(meta.repo, 'artifacts/edit_decisions.json'), 'utf8')) as {
      cuts: Array<Record<string, unknown>>;
    };
    assert.ok(String(edAfter.cuts[2]!.source).startsWith('assets/remix/rmx-'));
    assert.deepEqual(edAfter.cuts[0], edBefore.cuts[0]);
    assert.deepEqual(edAfter.cuts[1], edBefore.cuts[1]);
  } finally {
    fs.rmSync(fxParent, { recursive: true, force: true });
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});
