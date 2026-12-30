import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { startServer } from '../src/service/server.js';

function git(cwd: string, args: string[]) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function walkFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...walkFiles(full));
    } else {
      out.push(full);
    }
  }
  return out;
}

describe('v0.5.27 core independence', () => {
  it('src/ only names openmontage/multica in security filters', () => {
    const srcRoot = path.resolve('src');
    const files = walkFiles(srcRoot);
    const allowed = new Set([
      'cli.ts',
      'git/artifacts.ts',
      'git/ref-scope.ts',
      'init/apply.ts',
      'init/layout.ts',
      'init/options.ts',
      'init/plan.ts',
      'init/report.ts',
    ]);
    const hits: string[] = [];
    for (const f of files) {
      const text = fs.readFileSync(f, 'utf8');
      if (/openmontage|multica/i.test(text)) {
        const rel = path.relative(srcRoot, f).split(path.sep).join('/');
        if (!allowed.has(rel)) hits.push(rel);
      }
    }
    assert.deepEqual(hits, [], `Unexpected integration references in src/: ${hits.join(', ')}`);
  });

  it('has zero runtime dependencies and no external script tags in src/gui', () => {
    const pkg = JSON.parse(fs.readFileSync('package.json', 'utf8')) as { dependencies?: Record<string, string> };
    assert.equal(pkg.dependencies, undefined, 'package.json must have no runtime dependencies');

    const guiFiles = walkFiles(path.resolve('src/gui'));
    for (const f of guiFiles) {
      if (!f.endsWith('.html')) continue;
      const html = fs.readFileSync(f, 'utf8');
      assert.equal(/<script[^>]+src=["']https?:/i.test(html), false, `${f} must not load external scripts`);
    }
  });

  it('works with custom footage/ LFS directory without OpenMontage/Multica env or recommended dirs', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-core-indep-'));
    let srv: Awaited<ReturnType<typeof startServer>> | undefined;
    const savedEnv = { ...process.env };
    try {
      for (const k of Object.keys(process.env)) {
        if (k === 'OPENMONTAGE_DIR' || k.startsWith('MULTICA_')) {
          delete process.env[k];
        }
      }

      git(dir, ['init', '-b', 'main']);
      git(dir, ['config', 'user.name', 'Test User']);
      git(dir, ['config', 'user.email', 'test@example.com']);
      git(dir, ['lfs', 'install', '--local']);
      fs.writeFileSync(path.join(dir, '.gitattributes'), 'footage/*.mp4 filter=lfs diff=lfs merge=lfs -text\n');
      git(dir, ['add', '.gitattributes']);
      git(dir, ['commit', '-m', 'init footage lfs']);

      fs.mkdirSync(path.join(dir, 'footage'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'footage/clip.mp4'), Buffer.from('clip-v1-bytes'));
      fs.writeFileSync(path.join(dir, 'footage/notes.txt'), 'private note\n');
      git(dir, ['add', 'footage/clip.mp4', 'footage/notes.txt']);
      git(dir, ['commit', '-m', 'v1 clip']);
      const v1Sha = git(dir, ['rev-parse', 'HEAD']);

      fs.writeFileSync(path.join(dir, 'footage/clip.mp4'), Buffer.from('clip-v2-bytes'));
      git(dir, ['add', 'footage/clip.mp4']);
      git(dir, ['commit', '-m', 'v2 clip']);
      const v2Sha = git(dir, ['rev-parse', 'HEAD']);

      srv = await startServer(dir, { port: 0 });
      const base = srv.url;

      const snapRes = await fetch(`${base}/api/snapshots`);
      assert.equal(snapRes.status, 200);
      const snapText = await snapRes.text();
      assert.equal(/openmontage|multica/i.test(snapText.replaceAll(dir, '<REPO>')), false);
      const snap = JSON.parse(snapText) as { workspaceId: string };

      const show1 = (await (await fetch(`${base}/api/show?sha=${v1Sha}`)).json()) as {
        allAssets: Array<{ path: string; oid: string }>;
      };
      const show2 = (await (await fetch(`${base}/api/show?sha=${v2Sha}`)).json()) as {
        allAssets: Array<{ path: string; oid: string }>;
      };
      const a1 = show1.allAssets.find((a) => a.path === 'footage/clip.mp4');
      const a2 = show2.allAssets.find((a) => a.path === 'footage/clip.mp4');
      assert.ok(a1 && a2);
      assert.notEqual(a1.oid, a2.oid);

      const m1 = await fetch(`${base}/api/media?sha=${v1Sha}&path=footage/clip.mp4&oid=${a1.oid}`);
      const m2 = await fetch(`${base}/api/media?sha=${v2Sha}&path=footage/clip.mp4&oid=${a2.oid}`);
      assert.equal(m1.status, 200);
      assert.equal(m2.status, 200);

      const forbidden = await fetch(`${base}/api/artifact?sha=${v1Sha}&path=footage/notes.txt`);
      assert.equal(forbidden.status, 403);
      assert.equal(((await forbidden.json()) as { code: string }).code, 'ARTIFACT_FORBIDDEN');

      const planRes = await fetch(`${base}/api/save/plan`, {
        method: 'POST',
        headers: { Origin: base, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          workspaceId: snap.workspaceId,
          items: [{ sourceSha: v1Sha, sourcePath: 'footage/clip.mp4', oid: a1.oid }],
        }),
      });
      assert.equal(planRes.status, 200);
      const plan = (await planRes.json()) as { planHash: string };

      const planFile = path.join(dir, 'save-plan.json');
      fs.writeFileSync(
        planFile,
        JSON.stringify({ requestId: crypto.randomUUID(), message: 'pick v1 footage', planHash: plan.planHash, plan }),
      );
      const saveOut = execFileSync(
        process.execPath,
        [path.resolve('dist/cli.js'), 'save', '--repo', dir, '--plan', planFile, '--json'],
        { encoding: 'utf8', env: process.env },
      );
      assert.equal(/openmontage|multica/i.test(saveOut), false);
      const saved = JSON.parse(saveOut) as { sha: string };
      fs.rmSync(planFile, { force: true });

      const manifest = JSON.parse(fs.readFileSync(path.join(dir, '.videoflow/sources.json'), 'utf8')) as {
        items: Array<{ sourceSha: string; sourcePath: string; oid: string }>;
      };
      assert.ok(
        manifest.items.some((i) => i.sourceSha === v1Sha && i.sourcePath === 'footage/clip.mp4' && i.oid === a1.oid),
      );

      const relOut = execFileSync(
        process.execPath,
        [path.resolve('dist/cli.js'), 'release', '--repo', dir, '--sha', saved.sha, '--tag', 'V1', '--json'],
        { encoding: 'utf8', env: process.env },
      );
      assert.equal(/openmontage|multica/i.test(relOut), false);
      assert.equal(git(dir, ['rev-parse', 'V1^{commit}']), saved.sha);
    } finally {
      if (srv) await srv.close();
      process.env = savedEnv;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
