#!/usr/bin/env node
// Builds a real V1..V5 release-graph acceptance repo for v0.5.5 using make-remix-ideal.mjs
// and the real remix flow: plan -> confirm -> apply -> result -> tag V5.
// Output directory defaults to a new temp directory; pass --out <dir> (must be absent or empty).
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const IDEAL_SCRIPT = path.join(ROOT, 'scripts', 'acceptance', 'make-remix-ideal.mjs');
const VF = path.join(ROOT, 'dist', 'cli.js');

const outIdx = process.argv.indexOf('--out');
let outDir;
if (outIdx >= 0) {
  const arg = process.argv[outIdx + 1];
  if (!arg) {
    console.error('Error: --out requires a directory path.');
    process.exit(1);
  }
  outDir = path.resolve(arg);
  if (fs.existsSync(outDir)) {
    const stat = fs.statSync(outDir);
    if (!stat.isDirectory()) {
      console.error(`Error: --out path exists and is not a directory: ${outDir}`);
      process.exit(1);
    }
    const entries = fs.readdirSync(outDir);
    if (entries.length > 0) {
      console.error(`Error: refusing to overwrite non-empty --out directory: ${outDir}`);
      process.exit(1);
    }
  }
}

function run(cmd, args, opts = {}) {
  const res = spawnSync(cmd, args, { encoding: 'utf8', ...opts });
  if (res.status !== 0) {
    throw new Error(`${cmd} ${args.join(' ')} failed (${res.status}):\n${res.stdout}\n${res.stderr}`);
  }
  return res.stdout.trim();
}

function git(repo, args) {
  return run('git', args, { cwd: repo });
}

function sha256(text) {
  return createHash('sha256').update(text).digest('hex');
}

function main() {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-v055-home-'));
  const env = { ...process.env, VIDEOFLOW_HOME: homeDir };

  // 1. Build V1..V4 using the real make-remix-ideal.mjs fixture generator
  const idealOut = run(process.execPath, [IDEAL_SCRIPT], { env });
  const ideal = JSON.parse(idealOut);
  const projectId = ideal.projectId;
  let repoDir = ideal.repo;

  if (outDir) {
    fs.mkdirSync(path.dirname(outDir), { recursive: true });
    if (fs.existsSync(outDir)) fs.rmSync(outDir, { recursive: true, force: true });
    fs.cpSync(ideal.repo, outDir, { recursive: true });
    repoDir = outDir;
  }

  // 2. Plan V5: reuse A1(V4), B2(V2), C3(V3), N1(V1), M4(V4)
  const intentPath = path.join(homeDir, 'v5-intent.json');
  fs.writeFileSync(
    intentPath,
    JSON.stringify(
      {
        format: 1,
        projectId,
        baseRef: 'V4',
        selections: [
          { kind: 'shotClip', target: 'scene-01', sourceRef: 'V4', sourceSelector: { ordinal: 1 } },
          { kind: 'shotClip', target: 'scene-02', sourceRef: 'V2', sourceSelector: { ordinal: 2 } },
          { kind: 'shotClip', target: 'scene-03', sourceRef: 'V3', sourceSelector: { ordinal: 3 } },
          { kind: 'fullNarration', target: 'narration', sourceRef: 'V1' },
          { kind: 'music', target: 'music', sourceRef: 'V4' },
        ],
        resolutions: {
          'AV_OVERRUN:scene-03': 'extend_still',
          SUBTITLES: 'reuse_source_subtitles',
          TEXT_CHANGE: 'keep_source_text',
        },
      },
      null,
      2,
    ),
    'utf8',
  );

  const planRaw = run(process.execPath, [VF, 'remix', 'plan', '--repo', repoDir, '--file', intentPath, '--json'], { env });
  const plan = JSON.parse(planRaw);
  const planPath = path.join(homeDir, 'v5-plan.json');
  fs.writeFileSync(planPath, `${JSON.stringify(plan, null, 2)}\n`, 'utf8');

  // 3. Confirm plan
  run(
    process.execPath,
    [VF, 'remix', 'confirm', '--repo', repoDir, '--plan-file', planPath, '--issue', 'ISSUE-120', '--approver', 'acceptance', '--json'],
    { env },
  );

  // 4. Apply plan
  const applyRaw = run(
    process.execPath,
    [VF, 'remix', 'apply', '--repo', repoDir, '--plan-file', planPath, '--request', 'req-v5-apply', '--json'],
    { env },
  );
  const applied = JSON.parse(applyRaw);
  const recordPath = applied.recordPath;
  const attemptId = applied.attemptId;
  const planId = plan.planId;
  const planDigest = plan.planDigest;

  // 5. Record result with real entries derived from plan selections (including narrationSegments)
  const resultId = `res-${planId}`;
  const entries = [];
  for (const sel of plan.selections) {
    if (Array.isArray(sel.narrationSegments) && sel.narrationSegments.length > 0) {
      for (const seg of sel.narrationSegments) {
        entries.push({
          target: seg.id,
          kind: 'reuse',
          ...(sel.sourceReleaseId ? { sourceReleaseId: sel.sourceReleaseId } : {}),
          sourceSha: sel.sourceSha,
          sourcePath: seg.path,
        });
      }
    } else {
      entries.push({
        target: sel.target,
        kind: sel.inherited ? 'inherit' : 'reuse',
        ...(sel.sourceReleaseId ? { sourceReleaseId: sel.sourceReleaseId } : {}),
        sourceSha: sel.sourceSha,
        sourcePath: sel.sourcePath,
      });
    }
  }
  const resultPath = `videoflow/remixes/${planId}/results/${resultId}.json`;
  const resultAbs = path.join(repoDir, resultPath);
  fs.mkdirSync(path.dirname(resultAbs), { recursive: true });
  fs.writeFileSync(
    resultAbs,
    `${JSON.stringify({ format: 1, planId, resultId, attemptId, entries, recordedAt: '2026-12-21T00:00:00.000Z' }, null, 2)}\n`,
    'utf8',
  );

  git(repoDir, ['add', resultPath]);
  git(repoDir, ['commit', '-q', '-m', `remix result ${resultId}`]);
  const v5Sha = git(repoDir, ['rev-parse', 'HEAD']);

  // 6. Tag V5 with body.remix referencing the real plan and result
  const v5Body = {
    format: 1,
    releaseId: 'V5',
    projectId,
    requestId: 'req-v5',
    attemptId,
    snapshotSha: v5Sha,
    finalPath: 'exports/final.mp4',
    finalSha256: sha256(`V5:${v5Sha}`),
    bundleDigest: sha256(`bundle:V5:${v5Sha}`),
    approvalRef: 'ISSUE-120',
    createdAt: '2026-12-21T00:00:00.000Z',
    remix: {
      planId,
      planDigest,
      resultId,
      recordPath,
      resultPath,
    },
  };
  git(repoDir, ['tag', '-a', 'V5', v5Sha, '-m', `${JSON.stringify(v5Body)}\n`]);

  console.log(JSON.stringify({ repoDir, projectId, releases: ['V1', 'V2', 'V3', 'V4', 'V5'] }));
}

main();
