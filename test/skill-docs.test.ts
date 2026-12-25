import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { computePlanHash, validateSaveCommitRequest, validateSavePlanRequest } from '../src/save-plan.js';
import { startServer } from '../src/service/server.js';

function git(cwd: string, args: string[]) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function makeTempLfsRepo(): { dir: string; cleanup: () => void } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-skill-rehearsal-'));
  git(dir, ['init', '-b', 'main']);
  git(dir, ['config', 'user.name', 'Test User']);
  git(dir, ['config', 'user.email', 'test@example.com']);
  git(dir, ['lfs', 'install', '--local']);
  fs.writeFileSync(path.join(dir, '.gitattributes'), '*.mp4 filter=lfs diff=lfs merge=lfs -text\n');
  git(dir, ['add', '.gitattributes']);
  git(dir, ['commit', '-m', 'init lfs']);
  return {
    dir,
    cleanup: () => fs.rmSync(dir, { recursive: true, force: true }),
  };
}

function addLfsCommit(dir: string, relPath: string, bytes: Buffer, message: string): string {
  const full = path.join(dir, relPath);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, bytes);
  git(dir, ['add', relPath]);
  git(dir, ['commit', '-m', message]);
  return git(dir, ['rev-parse', 'HEAD']);
}

describe('v0.5.10 skill docs & local rehearsal', () => {
  it('SKILL.md and README.md contain no removed subcommands and include required triggers and routes', () => {
    const skill = fs.readFileSync('skills/videoflow/SKILL.md', 'utf8');
    const readme = fs.readFileSync('README.md', 'utf8');
    const serverSrc = fs.readFileSync('src/service/server.ts', 'utf8');

    const forbidden = /\bvf\s+(publish|remix|switch)\b/;
    assert.equal(forbidden.test(skill), false, 'SKILL.md must not mention removed vf subcommands');
    assert.equal(forbidden.test(readme), false, 'README.md must not mention removed vf subcommands');

    assert.match(skill, /^name:\s*videoflow$/m);
    for (const phrase of ['找回上一版素材', '混用几次提交', '只换旁白', '另存试剪', '批准发布']) {
      assert.ok(skill.includes(phrase), `SKILL.md missing trigger phrase: ${phrase}`);
    }
    assert.ok(Buffer.byteLength(skill, 'utf8') <= 6144, 'SKILL.md should stay <= 6 KB');

    const refFiles = [
      'skills/videoflow/SKILL.md',
      'skills/videoflow/references/api-walkthrough.md',
      'skills/videoflow/references/publish-and-recovery.md',
      'skills/videoflow/references/multica-setup.md',
      'skills/videoflow/references/openmontage-cold-start.md',
      'skills/videoflow/references/prompt-routing.md',
    ];
    const multicaRouteExclusions = ['/api/tasks/', '/api/attachments/'];
    for (const f of refFiles) {
      const text = fs.readFileSync(f, 'utf8');
      const routes = text.match(/\/api\/[a-z0-9/_-]+/g) || [];
      for (const route of routes) {
        if (multicaRouteExclusions.some((prefix) => route.startsWith(prefix))) continue;
        assert.ok(serverSrc.includes(route), `Route ${route} in ${f} not found in src/service/server.ts`);
      }
    }

    const cliHelp = execFileSync(process.execPath, [path.resolve('dist/cli.js'), '--help'], {
      encoding: 'utf8',
    });
    assert.equal(/\bvf\s+init\b/.test(cliHelp), false, 'vf --help must not contain init subcommand');

    const multicaSetup = fs.readFileSync('skills/videoflow/references/multica-setup.md', 'utf8');
    assert.ok(multicaSetup.includes('url = "http://localhost:$MULTICA_PORT"'));
    assert.ok(multicaSetup.includes('ttl = "24h"'));
    assert.equal(multicaSetup.includes('ttl = "1h"'), false);
    assert.ok(multicaSetup.includes('multica skill import'), 'multica-setup.md must include multica skill import');
    assert.ok(multicaSetup.includes('agent skills add'), 'multica-setup.md must include agent skills add');

    assert.ok(skill.includes('v0.5.22-rc.1'), 'SKILL.md must mention v0.5.22-rc.1');
    assert.ok(skill.includes('openmontage-cold-start.md'), 'SKILL.md must link openmontage-cold-start.md');
    assert.ok(skill.includes('prompt-routing.md'), 'SKILL.md must link prompt-routing.md');

    const pubRec = fs.readFileSync('skills/videoflow/references/publish-and-recovery.md', 'utf8');
    const fallbackRe = /git tag -a[^\n]*兜底|兜底[^\n]*git tag -a/;
    assert.equal(fallbackRe.test(skill), false, 'SKILL.md must not describe git tag -a as a fallback');
    assert.equal(fallbackRe.test(pubRec), false, 'publish-and-recovery.md must not describe git tag -a as a fallback');

    const tpl = fs.readFileSync('skills/videoflow/references/acceptance-template.md', 'utf8');
    for (const id of ['T1', 'T2', 'T3', 'T4a', 'T4b', 'T5', 'T6', 'T7', 'T8']) {
      const row = tpl.split('\n').find((line) => line.startsWith(`| ${id} |`));
      assert.ok(row, `acceptance-template.md missing row ${id}`);
      assert.ok(row.trimEnd().endsWith('| 通过 |'), `row ${id} must end with | 通过 |`);
    }
    for (let i = 1; i <= 6; i++) {
      const row = tpl.split('\n').find((line) => line.startsWith(`| C${i} |`));
      assert.ok(row, `acceptance-template.md missing row C${i}`);
      assert.ok(row.trimEnd().endsWith('| 未执行 |'), `row C${i} must end with | 未执行 |`);
    }

    const guide = fs.readFileSync('docs/guides/multica-openmontage-cold-start.md', 'utf8');
    assert.ok(guide.includes('本片仅供健康科普，具体康复时机与方案请遵从神经科及康复医学科医师评估'));
    for (const flag of ['--public-origin', '--read-only', '--expect-head', '--expect-ref']) {
      assert.ok(cliHelp.includes(flag), `CLI --help missing documented flag: ${flag}`);
      assert.ok(skill.includes(flag), `SKILL.md missing flag: ${flag}`);
    }
    for (const route of ['/api/revision', '/api/auth/login']) {
      assert.ok(serverSrc.includes(route), `server.ts missing route: ${route}`);
    }
  });

  it('example JSON files satisfy save-plan validators and computePlanHash', () => {
    const planReq = JSON.parse(fs.readFileSync('skills/videoflow/examples/save-plan-request.json', 'utf8'));
    validateSavePlanRequest(planReq);

    const commitReq = JSON.parse(fs.readFileSync('skills/videoflow/examples/save-commit-request.json', 'utf8'));
    validateSaveCommitRequest(commitReq);
    assert.equal(commitReq.planHash, computePlanHash(commitReq.plan));
  });

  it('local rehearsal follows api-walkthrough end to end (separate from real Multica acceptance)', async () => {
    const repo = makeTempLfsRepo();
    let srv: Awaited<ReturnType<typeof startServer>> | undefined;
    try {
      const v1Sha = addLfsCommit(repo.dir, 'clips/sunset.mp4', Buffer.from('sunset-v1-bytes'), 'v1 sunset');
      addLfsCommit(repo.dir, 'clips/sunset.mp4', Buffer.from('sunset-v2-bytes'), 'v2 sunset');

      srv = await startServer(repo.dir, { port: 0 });
      const base = srv.url;

      // 1. /api/snapshots
      const snapRes = await fetch(`${base}/api/snapshots`);
      assert.equal(snapRes.status, 200);
      const snapData = (await snapRes.json()) as { workspaceId: string; headSha: string };
      assert.ok(snapData.workspaceId);

      // 2. /api/show + /api/media (valid and mismatched OID)
      const showRes = await fetch(`${base}/api/show?sha=${encodeURIComponent(v1Sha)}`);
      assert.equal(showRes.status, 200);
      const showData = (await showRes.json()) as { allAssets: Array<{ path: string; oid: string }> };
      const asset = showData.allAssets.find((a) => a.path === 'clips/sunset.mp4');
      assert.ok(asset);

      const okMedia = await fetch(
        `${base}/api/media?sha=${encodeURIComponent(v1Sha)}&path=${encodeURIComponent(asset.path)}&oid=${encodeURIComponent(asset.oid)}`,
      );
      assert.equal(okMedia.status, 200);
      const badMedia = await fetch(
        `${base}/api/media?sha=${encodeURIComponent(v1Sha)}&path=${encodeURIComponent(asset.path)}&oid=${'0'.repeat(64)}`,
      );
      assert.notEqual(badMedia.status, 200);

      // 3. POST /api/save/plan (same-origin)
      const planRes = await fetch(`${base}/api/save/plan`, {
        method: 'POST',
        headers: { Origin: base, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          workspaceId: snapData.workspaceId,
          items: [{ sourceSha: v1Sha, sourcePath: asset.path, oid: asset.oid }],
        }),
      });
      assert.equal(planRes.status, 200);
      const plan = (await planRes.json()) as { planHash: string };
      assert.ok(plan.planHash);

      // 4. vf save --plan --json
      const requestId = crypto.randomUUID();
      const planFile = path.join(repo.dir, 'rehearsal-plan.json');
      fs.writeFileSync(
        planFile,
        JSON.stringify({ requestId, message: 'rehearsal: apply sunset v1', planHash: plan.planHash, plan }),
      );
      const savePlanOut = execFileSync(
        process.execPath,
        [path.resolve('dist/cli.js'), 'save', '--repo', repo.dir, '--plan', planFile, '--json'],
        { encoding: 'utf8' },
      );
      assert.ok(JSON.parse(savePlanOut));
      fs.rmSync(planFile, { force: true });

      // 5. GET /api/save/status?requestId=
      const statusRes = await fetch(`${base}/api/save/status?requestId=${encodeURIComponent(requestId)}`);
      assert.equal(statusRes.status, 200);
      const statusData = (await statusRes.json()) as { status: string };
      assert.equal(statusData.status, 'committed');

      // 6. vf save --paths --json
      fs.writeFileSync(path.join(repo.dir, 'notes.txt'), 'cut 2 notes\n');
      const savePathsOut = execFileSync(
        process.execPath,
        [path.resolve('dist/cli.js'), 'save', '--repo', repo.dir, '--paths', 'notes.txt', '--message', 'cut 2', '--json'],
        { encoding: 'utf8' },
      );
      const savePathsData = JSON.parse(savePathsOut) as { sha: string };
      assert.ok(savePathsData.sha);

      // 7. Native git tag -a V6 (no -f) with §7.3 annotation fields, read-back, and verify duplicate fails
      const msgFile = path.join(repo.dir, 'tag-msg.txt');
      const notesSha256 = crypto
        .createHash('sha256')
        .update(fs.readFileSync(path.join(repo.dir, 'notes.txt')))
        .digest('hex');
      fs.writeFileSync(
        msgFile,
        [
          'Project: videoflow-rehearsal',
          'Release: V6',
          `Release-Request-ID: ${requestId}`,
          `Approved-Commit: ${savePathsData.sha}`,
          `Final-Cut: notes.txt (sha256:${notesSha256})`,
          `Sources: clips/sunset.mp4 (${v1Sha})`,
          'Multica-Issue: ISSUE-135',
          'Approval-Message: rehearsal-approval',
        ].join('\n') + '\n',
      );
      git(repo.dir, ['check-ref-format', 'refs/tags/V6']);
      git(repo.dir, ['tag', '-a', 'V6', savePathsData.sha, '-F', msgFile]);
      assert.equal(git(repo.dir, ['cat-file', '-t', 'refs/tags/V6']), 'tag');
      assert.equal(git(repo.dir, ['rev-parse', 'V6^{commit}']), savePathsData.sha);
      assert.throws(() => git(repo.dir, ['tag', '-a', 'V6', savePathsData.sha, '-F', msgFile]));
    } finally {
      if (srv) await srv.close();
      repo.cleanup();
    }
  });
});
