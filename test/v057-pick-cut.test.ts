import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { describe, it } from 'node:test';
import { saveSnapshot } from '../src/archive/save.js';
import { BlockedError } from '../src/errors.js';
import { applyPickRemix, planPickRemix } from '../src/remix/pick-plan.js';
import { resolveCutAt } from '../src/remix/native.js';

function initTempGitRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-v057-cut-'));
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: dir });
  fs.writeFileSync(path.join(dir, 'README.md'), 'init\n', 'utf8');
  execFileSync('git', ['add', 'README.md'], { cwd: dir });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir });
  return dir;
}

describe('v0.5.7 A6/A7: cutPointer updates and AMBIGUOUS_TARGET blocking', () => {
  it('blocks on invalid cutPointer, missing edit_decisions.json, and out-of-range index', () => {
    const repoDir = initTempGitRepo();
    try {
      fs.mkdirSync(path.join(repoDir, 'assets'), { recursive: true });
      fs.writeFileSync(path.join(repoDir, 'assets/new.mp4'), 'new-bytes', 'utf8');
      const s1 = saveSnapshot({ repoDir, paths: ['assets/new.mp4'], message: 'S1' });

      // Non-pointer target -> AMBIGUOUS_TARGET
      assert.throws(
        () =>
          applyPickRemix(repoDir, s1.sha, [
            {
              sourceRef: s1.sha,
              sourcePath: 'assets/new.mp4',
              mode: 'import',
              targetPath: 'assets/imports/new.mp4',
              cutPointer: 'shot 2',
            },
          ]),
        (err: unknown) => err instanceof Error && /AMBIGUOUS_TARGET/.test(err.message),
      );

      // Missing edit_decisions.json -> EDIT_DECISIONS_MISSING
      assert.throws(
        () =>
          applyPickRemix(repoDir, s1.sha, [
            {
              sourceRef: s1.sha,
              sourcePath: 'assets/new.mp4',
              mode: 'import',
              targetPath: 'assets/imports/new.mp4',
              cutPointer: '/cuts/0',
            },
          ]),
        (err: unknown) => err instanceof BlockedError && err.reasonCode === 'EDIT_DECISIONS_MISSING',
      );

      // Add edit_decisions.json with 1 cut
      fs.writeFileSync(
        path.join(repoDir, 'edit_decisions.json'),
        JSON.stringify({ cuts: [{ source: 'assets/old.mp4', in_seconds: 0, out_seconds: 2 }] }, null, 2),
        'utf8',
      );
      const s2 = saveSnapshot({ repoDir, paths: ['edit_decisions.json'], message: 'S2 ed' });

      // Out-of-range index -> CUT_OUT_OF_RANGE
      assert.throws(
        () =>
          applyPickRemix(repoDir, s2.sha, [
            {
              sourceRef: s1.sha,
              sourcePath: 'assets/new.mp4',
              mode: 'import',
              targetPath: 'assets/imports/new.mp4',
              cutPointer: '/cuts/99',
            },
          ]),
        (err: unknown) => err instanceof BlockedError && err.reasonCode === 'CUT_OUT_OF_RANGE',
      );

      // Valid /cuts/0 updates edit_decisions.json and commits cleanly
      const applied = applyPickRemix(repoDir, s2.sha, [
        {
          sourceRef: s1.sha,
          sourcePath: 'assets/new.mp4',
          mode: 'import',
          targetPath: 'assets/imports/new.mp4',
          cutPointer: '/cuts/0',
        },
      ]);
      // Without python jsonschema / OPENMONTAGE_DIR, schemaStatus must explicitly report 'unverified'
      assert.equal(applied.schemaStatus, 'unverified');
      assert.equal(applied.pickRecords[0]?.schemaStatus, 'unverified');
      const noCut = applyPickRemix(repoDir, applied.sha, [
        {
          sourceRef: s1.sha,
          sourcePath: 'assets/new.mp4',
          mode: 'import',
          targetPath: 'assets/imports/new2.mp4',
        },
      ]);
      assert.equal(noCut.schemaStatus, 'not_applicable');
      assert.equal(noCut.pickRecords[0]?.schemaStatus, 'not_applicable');
      const updated = JSON.parse(
        fs.readFileSync(path.join(repoDir, 'edit_decisions.json'), 'utf8'),
      ) as { cuts: Array<{ source: string }> };
      assert.equal(updated.cuts[0]?.source, 'assets/imports/new.mp4');
    } finally {
      fs.rmSync(repoDir, { recursive: true, force: true });
    }
  });

  it('resolveCutAt refuses ordinal indexing unless explicitCut is true', () => {
    const ed = { cuts: [{ source: 'assets/a.mp4', in_seconds: 0, out_seconds: 2 }] };
    assert.equal(resolveCutAt(ed, { ordinal: 1 }), null);
    const explicit = resolveCutAt(ed, { ordinal: 1, explicitCut: true });
    assert.ok(explicit);
    assert.equal(explicit.index, 0);
  });

  it('planPickRemix filters AMBIGUOUS_TARGET candidates by scene_id and falls back to all cuts for unknown scene', () => {
    const repoDir = initTempGitRepo();
    try {
      fs.mkdirSync(path.join(repoDir, 'assets'), { recursive: true });
      fs.writeFileSync(path.join(repoDir, 'assets/a.mp4'), 'a', 'utf8');
      fs.writeFileSync(
        path.join(repoDir, 'edit_decisions.json'),
        JSON.stringify({
          cuts: [
            { scene_id: 'scene-01', source: 'assets/a.mp4' },
            { scene_id: 'scene-02', source: 'assets/a.mp4' },
          ],
        }),
        'utf8',
      );
      const snap = saveSnapshot({ repoDir, paths: ['assets/a.mp4', 'edit_decisions.json'], message: 'S1' });

      const matched = planPickRemix(repoDir, snap.sha, [
        { sourceRef: snap.sha, sourcePath: 'assets/a.mp4', mode: 'import', targetPath: 'assets/a.mp4', cutPointer: 'scene-02' },
      ]);
      assert.ok(matched.conflicts.some((c) => c.includes('AMBIGUOUS_TARGET') && c.includes('candidates: /cuts/1') && !c.includes('/cuts/0')));

      const unknown = planPickRemix(repoDir, snap.sha, [
        { sourceRef: snap.sha, sourcePath: 'assets/a.mp4', mode: 'import', targetPath: 'assets/a.mp4', cutPointer: 'scene-99' },
      ]);
      assert.ok(unknown.conflicts.some((c) => c.includes('AMBIGUOUS_TARGET') && c.includes('/cuts/0, /cuts/1')));
    } finally {
      fs.rmSync(repoDir, { recursive: true, force: true });
    }
  });
});
