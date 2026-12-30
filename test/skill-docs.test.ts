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

describe('v0.5.10 skill docs & local rehearsal (core)', () => {
  it('SKILL.md and README.md contain no removed subcommands and include required triggers and routes', () => {
    const skill = fs.readFileSync('skills/videoflow/SKILL.md', 'utf8');
    const readme = fs.readFileSync('README.md', 'utf8');
    const serverSrc = fs.readFileSync('src/service/server.ts', 'utf8');

    const forbidden = /\bvf\s+(publish|remix|switch)\b/;
    assert.equal(forbidden.test(skill), false, 'SKILL.md must not mention removed vf subcommands');
    assert.equal(forbidden.test(readme), false, 'README.md must not mention removed vf subcommands');
    const readmeZh = fs.readFileSync('README-zh-CN.md', 'utf8');
    assert.equal(forbidden.test(readmeZh), false, 'README-zh-CN.md must not mention removed vf subcommands');

    assert.match(skill, /^name:\s*videoflow$/m);
    for (const phrase of ['找回上一版素材', '混用几次提交', '只换旁白', '另存试剪', '批准发布']) {
      assert.ok(skill.includes(phrase), `SKILL.md missing trigger phrase: ${phrase}`);
    }

    const coreRefFiles = [
      'skills/videoflow/SKILL.md',
      'skills/videoflow/references/api-walkthrough.md',
      'skills/videoflow/references/publish-and-recovery.md',
      'skills/videoflow/references/repo-init.md',
    ];
    for (const f of coreRefFiles) {
      const text = fs.readFileSync(f, 'utf8');
      const routes = text.match(/\/api\/[a-z0-9/_-]+/g) || [];
      for (const route of routes) {
        assert.ok(serverSrc.includes(route), `Route ${route} in ${f} not found in src/service/server.ts`);
      }
    }

    const cliHelp = execFileSync(process.execPath, [path.resolve('dist/cli.js'), '--help'], {
      encoding: 'utf8',
    });
    assert.ok(/\bvf\s+init\b/.test(cliHelp), 'vf --help must contain init subcommand');
    assert.ok(cliHelp.includes('--dry-run'), 'vf --help must contain --dry-run');
    assert.ok(/\bvf\s+init\b/.test(skill), 'SKILL.md must mention vf init');
    assert.ok(skill.includes('--dry-run'), 'SKILL.md must mention --dry-run');

    assert.match(skill, /^description:/m);
    assert.ok(skill.includes('### 1. 环境预检（Preflight）'), 'SKILL.md must contain Preflight heading');
    assert.ok(skill.includes('integrations/openmontage/cold-start.md'), 'SKILL.md must link integrations/openmontage/cold-start.md');
    assert.ok(skill.includes('integrations/openmontage/prompt-routing.md'), 'SKILL.md must link integrations/openmontage/prompt-routing.md');

    const pubRec = fs.readFileSync('skills/videoflow/references/publish-and-recovery.md', 'utf8');
    const fallbackRe = /git tag -a[^\n]*兜底|兜底[^\n]*git tag -a/;
    assert.equal(fallbackRe.test(skill), false, 'SKILL.md must not describe git tag -a as a fallback');
    assert.equal(fallbackRe.test(pubRec), false, 'publish-and-recovery.md must not describe git tag -a as a fallback');

    for (const flag of ['--public-origin', '--read-only', '--expect-head', '--expect-ref']) {
      assert.ok(cliHelp.includes(flag), `CLI --help missing documented flag: ${flag}`);
      assert.ok(skill.includes(flag), `SKILL.md missing flag: ${flag}`);
    }
    for (const route of ['/api/revision', '/api/auth/login']) {
      assert.ok(serverSrc.includes(route), `server.ts missing route: ${route}`);
    }
  });

  it('single Skill entry replaces size cap with structure, routing, boundary, and link checks', () => {
    const skillRoot = path.resolve('skills/videoflow');
    const allFiles = walkFiles(skillRoot);

    // (a) exactly one SKILL.md under skills/videoflow/
    const skillMdFiles = allFiles.filter((f) => path.basename(f) === 'SKILL.md');
    assert.deepEqual(skillMdFiles, [path.join(skillRoot, 'SKILL.md')]);

    const skill = fs.readFileSync(path.join(skillRoot, 'SKILL.md'), 'utf8');

    // (b) routing table names all target paths
    for (const rel of [
      'references/api-walkthrough.md',
      'references/publish-and-recovery.md',
      'integrations/openmontage/cold-start.md',
      'integrations/openmontage/prompt-routing.md',
      'integrations/multica/setup.md',
      'integrations/acceptance-template.md',
    ]) {
      assert.ok(skill.includes(rel), `SKILL.md routing table missing ${rel}`);
    }

    // (c) SKILL.md contains none of the integration-only markers
    for (const marker of ['multica skill import', 'agent skills add', 'environments.toml', 'S0 → S5', 'S0→S5']) {
      assert.equal(skill.includes(marker), false, `SKILL.md must not contain integration-only marker: ${marker}`);
    }

    // (d) Preflight section does not mention OpenMontage or Multica
    const preflightMatch = skill.match(/### 1\. 环境预检（Preflight）([\s\S]*?)(?=### 2\.)/);
    const preflightBody = preflightMatch?.[1] ?? '';
    assert.ok(preflightBody.length > 0, 'SKILL.md must contain Preflight section');
    assert.equal(/openmontage|multica/i.test(preflightBody), false, 'Preflight must not require OpenMontage or Multica');
    for (const token of ['min_vf_version', 'vf --version', '-rc.N', '数值', '停止']) {
      assert.ok(preflightBody.includes(token), `Preflight missing required token: ${token}`);
    }

    // (e) approval and authorization phrases are present
    for (const phrase of ['继续', '明确批准', 'vf release', 'git push', '-f']) {
      assert.ok(skill.includes(phrase), `SKILL.md missing approval/boundary phrase: ${phrase}`);
    }

    // (f) every relative markdown link in skills/videoflow/**/*.md resolves inside skills/videoflow/
    const mdFiles = allFiles.filter((f) => f.endsWith('.md'));
    const linkRe = /\[[^\]]*\]\(([^)#\s]+)(?:#[^)\s]*)?\)/g;
    for (const md of mdFiles) {
      const text = fs.readFileSync(md, 'utf8');
      let m: RegExpExecArray | null;
      while ((m = linkRe.exec(text)) !== null) {
        const href = m[1];
        if (!href || /^(https?:|mailto:)/.test(href)) continue;
        const resolved = path.resolve(path.dirname(md), href);
        assert.ok(
          resolved === skillRoot || resolved.startsWith(skillRoot + path.sep),
          `Relative link ${href} in ${path.relative(skillRoot, md)} escapes skills/videoflow/`,
        );
        assert.ok(fs.existsSync(resolved), `Broken relative link ${href} in ${path.relative(skillRoot, md)}`);
      }
    }

    // (g) every old stub links to its new path and contains no operating instructions
    const stubs: Array<[string, string]> = [
      ['references/openmontage-cold-start.md', '../integrations/openmontage/cold-start.md'],
      ['references/prompt-routing.md', '../integrations/openmontage/prompt-routing.md'],
      ['references/multica-setup.md', '../integrations/multica/setup.md'],
      ['references/acceptance-template.md', '../integrations/acceptance-template.md'],
    ];
    for (const [oldRel, expectedTarget] of stubs) {
      const content = fs.readFileSync(path.join(skillRoot, oldRel), 'utf8').trim();
      assert.ok(content.includes(expectedTarget), `Stub ${oldRel} must link to ${expectedTarget}`);
      assert.ok(content.split('\n').length <= 5, `Stub ${oldRel} must not contain operating instructions`);
    }
  });

  it('min_vf_version frontmatter, comparator, version scanner, and bundled replace example', async () => {
    const bumpMod = (await import(path.resolve('scripts/release/bump-version.mjs'))) as {
      VERSION_RE: RegExp;
      parseVersion: (s: string) => { major: number; minor: number; patch: number; rc: number | null };
      compareVersions: (a: string, b: string) => number;
    };
    const pkg = JSON.parse(fs.readFileSync('package.json', 'utf8')) as { version: string };

    const readMinVfVersion = (skillText: string): string => {
      const fm = skillText.match(/^---\r?\n([\s\S]*?)\r?\n---/);
      assert.ok(fm && fm[1] !== undefined, 'SKILL.md must start with YAML frontmatter');
      const lines = fm[1].split(/\r?\n/).filter((l) => /^min_vf_version\s*:/.test(l));
      if (lines.length === 0) throw new Error('missing min_vf_version');
      if (lines.length > 1) throw new Error('duplicate min_vf_version');
      const firstLine = lines[0] ?? '';
      const m = firstLine.match(/^min_vf_version:\s*"([^"]+)"\s*$/);
      if (!m || m[1] === undefined) throw new Error(`malformed min_vf_version line: ${firstLine}`);
      const val = m[1];
      if (!bumpMod.VERSION_RE.test(val)) throw new Error(`invalid min_vf_version value: ${val}`);
      if (bumpMod.compareVersions(val, '0.5.24') < 0) {
        throw new Error(`min_vf_version below supported floor: ${val}`);
      }
      if (bumpMod.compareVersions(val, pkg.version) > 0) {
        throw new Error(`min_vf_version above package.json version: ${val}`);
      }
      return val;
    };

    const findVersionLiterals = (text: string): string[] => {
      const hits: string[] = [];
      const dottedRe = /(?<![\d.])v?\d+\.\d+\.\d+(?:-rc\.\d+)?(?!\.?\d)/g;
      const compactRe = /\bv\d{4,}\b/g;
      for (const line of text.split(/\r?\n/)) {
        let m: RegExpExecArray | null;
        while ((m = dottedRe.exec(line)) !== null) {
          const prefix = line.slice(0, m.index);
          if (/Node(?:\.js)?`?\s*(?:≥|>=|v)?\s*$/i.test(prefix)) continue;
          hits.push(m[0]);
        }
        while ((m = compactRe.exec(line)) !== null) {
          hits.push(m[0]);
        }
      }
      return hits;
    };

    // Real SKILL.md check
    const skill = fs.readFileSync('skills/videoflow/SKILL.md', 'utf8');
    assert.equal(readMinVfVersion(skill), '0.5.32');

    // Inline fixture failures for readMinVfVersion
    assert.throws(() => readMinVfVersion('---\nname: videoflow\n---\n'));
    assert.throws(() => readMinVfVersion('---\nmin_vf_version: "0.5.24"\nmin_vf_version: "0.5.24"\n---\n'));
    for (const badLine of [
      'min_vf_version: 0.5.24',
      'min_vf_version: "v0.5.24"',
      'min_vf_version: "0.5"',
      'min_vf_version: "01.5.24"',
      'min_vf_version: "0.5.24-rc.0"',
      'min_vf_version: "0.5.23"',
      'min_vf_version: "99.0.0"',
    ]) {
      assert.throws(() => readMinVfVersion(`---\n${badLine}\n---\n`), badLine);
    }

    // Comparator checks
    assert.ok(bumpMod.compareVersions('0.5.9', '0.5.24') < 0);
    assert.ok(bumpMod.compareVersions('0.5.24-rc.1', '0.5.24') < 0);
    assert.ok(bumpMod.compareVersions('0.5.24-rc.2', '0.5.24-rc.10') < 0);

    // Preflight body must contain no version literals
    const preflightMatch = skill.match(/### 1\. 环境预检（Preflight）([\s\S]*?)(?=### 2\.)/);
    assert.deepEqual(findVersionLiterals(preflightMatch?.[1] ?? ''), []);

    // Scanner fixture checks
    for (const flagged of ['v0.5.23', '0.5.23', '…/tree/v0.5.23/skills/videoflow', 'save-plan-replace-v0524.json']) {
      assert.ok(findVersionLiterals(flagged).length > 0, `Expected scanner to flag: ${flagged}`);
    }
    for (const clean of ['Node.js ≥ 22.13.0', '127.0.0.1:<port>', 'Git ≥ 2.40', 'V1', 'v<version>', '<version>']) {
      assert.deepEqual(findVersionLiterals(clean), [], `Expected scanner to ignore: ${clean}`);
    }

    // Scan README.md, README-zh-CN.md, and all skills/videoflow/**/*.md
    const targets = ['README.md', 'README-zh-CN.md'];
    targets.push(...walkFiles(path.resolve('skills/videoflow')).filter((f) => f.endsWith('.md')));
    for (const file of targets) {
      let text = fs.readFileSync(file, 'utf8');
      if (path.resolve(file) === path.resolve('skills/videoflow/SKILL.md')) {
        text = text.replace(/^min_vf_version:\s*"[^"]+"\s*$/m, '');
      }
      assert.deepEqual(
        findVersionLiterals(text),
        [],
        `Unexpected version literal(s) in ${file}`,
      );
    }

    // Bundled example JSON check
    const bundled = JSON.parse(fs.readFileSync('skills/videoflow/examples/save-plan-replace.json', 'utf8'));
    const origPath = 'examples/save-plan-replace-v0524.json';
    assert.ok(fs.existsSync(origPath), 'original replace example must remain');
    const original = JSON.parse(fs.readFileSync(origPath, 'utf8'));
    assert.deepEqual(bundled, original);

    const apiDoc = fs.readFileSync('skills/videoflow/references/api-walkthrough.md', 'utf8');
    assert.ok(apiDoc.includes('[Replace example](../examples/save-plan-replace.json)'));
    assert.equal(apiDoc.includes('save-plan-replace-v0524'), false);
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

  it('v0.5.33 repo-init route, scope, and reference', () => {
    const skill = fs.readFileSync('skills/videoflow/SKILL.md', 'utf8');
    const repoInit = fs.readFileSync('skills/videoflow/references/repo-init.md', 'utf8');

    // Description triggers (3 new + 5 existing)
    const descMatch = skill.match(/^description:\s*(.+)$/m);
    assert.ok(descMatch && descMatch[1], 'SKILL.md must have a frontmatter description');
    const desc = descMatch[1];
    for (const phrase of [
      '初始化仓库',
      '建库',
      '整理项目目录',
      '找回上一版素材',
      '混用几次提交',
      '只换旁白',
      '另存试剪',
      '批准发布',
    ]) {
      assert.ok(desc.includes(phrase), `SKILL.md description missing phrase: ${phrase}`);
    }

    // Section-scoped checks
    const scopesSlice = skill.match(/## 权限边界（Scopes）([\s\S]*?)(?=## )/)?.[1] ?? '';
    assert.ok(scopesSlice.includes('初始化仓库'), 'Scopes section missing 初始化仓库');
    assert.ok(scopesSlice.includes('不写入已有仓库'), 'Scopes section missing existing-repo stop rule');
    assert.ok(scopesSlice.includes('§3A'), 'Scopes section missing §3A');

    const routingSlice = skill.match(/## 按需加载路由([\s\S]*?)(?=## )/)?.[1] ?? '';
    assert.ok(routingSlice.includes('references/repo-init.md'), 'Routing table missing references/repo-init.md');

    const refsSlice = skill.match(/## 参考文档([\s\S]*?)(?=## )/)?.[1] ?? '';
    assert.ok(
      refsSlice.includes('[repo-init.md](references/repo-init.md)'),
      '参考文档 section missing [repo-init.md](references/repo-init.md)',
    );

    // Preflight checks
    const preflightSlice = skill.match(/### 1\. 环境预检（Preflight）([\s\S]*?)(?=### 2\.)/)?.[1] ?? '';
    assert.ok(preflightSlice.includes('references/repo-init.md'), 'Preflight missing references/repo-init.md');
    assert.equal(
      preflightSlice.includes('再执行 `vf init --repo <dir>`'),
      false,
      'Preflight must not contain the old vf init apply shortcut',
    );
    assert.equal(
      /openmontage|multica/i.test(preflightSlice),
      false,
      'Preflight must not mention openmontage or multica',
    );

    // repo-init.md positive anchors
    for (const anchor of [
      'min_vf_version',
      '--dry-run --json',
      'git.exists',
      'lfs.addedRules',
      'manifestRewrites',
      'manualRefChecks',
      'FORBIDDEN_LOCAL_SCHEMAS',
      'UNIGNORED_PROXY_OR_SECRET',
      'MANIFEST_PARSE_ERROR',
      'git check-attr filter --',
      '--strict-lfs',
      'no_change',
      'git ls-tree -r -z --name-only HEAD',
      'git lfs ls-files --name-only HEAD',
      'assets/images/',
      'assets/audio/',
      'artifacts/qa/',
      'REFERENCED',
      'DELIVERY',
      'keep (REFERENCED)',
      '§3A',
      'diff -u',
      'shasum -a 256 -c',
      'approved new digest',
      '不编辑媒体或二进制文件',
      'grep -rnIE',
      '及（如启用 §3A）文本引用改写计划',
    ]) {
      assert.ok(repoInit.includes(anchor), `repo-init.md missing required anchor: ${anchor}`);
    }
    assert.equal(
      repoInit.includes('若 CLI 预览的 `moves` 已覆盖所有需要移动的文件，跳过本节。'),
      false,
      'repo-init.md must not contain the old vague §3 skip sentence',
    );

    // repo-init.md negative anchors in fenced code blocks only
    const fencedBlocks = [...repoInit.matchAll(/```[\s\S]*?```/g)].map((m) => m[0]);
    const forbiddenInCode: RegExp[] = [
      /\bgit\s+add\b/,
      /\bgit\s+commit\b/,
      /\bgit\s+push\b/,
      /\bgit\s+tag\b/,
      /\brm\s+-rf\b/,
      /--global\b/,
      /--system\b/,
      /\bgit\s+config\s+user\./,
      /(?:^|\s)(?:-f|--force)(?:\s|$)/,
    ];
    for (const block of fencedBlocks) {
      for (const re of forbiddenInCode) {
        assert.equal(re.test(block), false, `repo-init.md code block contains forbidden pattern ${re}: ${block}`);
      }
    }
  });
});
