import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';

const GITHUB_BLOB_PREFIX = 'https://github.com/minosniu/VideoFlow/blob/main/';

function extractFenceLines(md: string): string[] {
  const re = /```(?:sh|bash|powershell)\r?\n([\s\S]*?)```/g;
  const lines = new Set<string>();
  let match: RegExpExecArray | null;
  while ((match = re.exec(md)) !== null) {
    for (const raw of (match[1] ?? '').split(/\r?\n/)) {
      const line = raw.trim();
      if (line.length > 0) lines.add(line);
    }
  }
  return [...lines].sort();
}

function extractLinks(md: string): string[] {
  const re = /\[[^\]]+\]\(([^)]+)\)/g;
  const links: string[] = [];
  let match: RegExpExecArray | null;
  while ((match = re.exec(md)) !== null) {
    links.push((match[1] ?? '').trim());
  }
  return links;
}

describe('bilingual README and docs integrity', () => {
  it('(a) both READMEs exist and have language switch links in first 5 lines', () => {
    const en = fs.readFileSync('README.md', 'utf8');
    const zh = fs.readFileSync('README-zh-CN.md', 'utf8');

    const enHead = en.split(/\r?\n/).slice(0, 5).join('\n');
    const zhHead = zh.split(/\r?\n/).slice(0, 5).join('\n');

    assert.ok(enHead.includes('README-zh-CN.md'), 'README.md top must link to README-zh-CN.md');
    assert.ok(zhHead.includes('README.md'), 'README-zh-CN.md top must link to README.md');
  });

  it('(b) both READMEs contain required commands and references', () => {
    const required = [
      'npm i -g videoflow',
      'vf --version',
      'vf serve [--repo <your-project>]',
      'scripts/share-cloudflare.sh --repo <project>',
      '--tag V1',
      'integrations/multica/setup.md',
      'developer.md',
      'CHANGELOG.md',
      'multica-ai/multica',
    ];

    for (const file of ['README.md', 'README-zh-CN.md']) {
      const text = fs.readFileSync(file, 'utf8');
      const count = text.split('npx skills add minosniu/VideoFlow').length - 1;
      assert.equal(count, 1, `${file} must contain "npx skills add minosniu/VideoFlow" exactly once`);
      for (const token of required) {
        assert.ok(text.includes(token), `${file} missing required token: ${token}`);
      }
    }
  });

  it('(c) sh/bash/powershell code fence command sets match in both READMEs', () => {
    const enLines = extractFenceLines(fs.readFileSync('README.md', 'utf8'));
    const zhLines = extractFenceLines(fs.readFileSync('README-zh-CN.md', 'utf8'));
    assert.deepEqual(zhLines, enLines);
  });

  it('(d) README.md relative links stay under skills/ and GitHub blob links exist', () => {
    const en = fs.readFileSync('README.md', 'utf8');
    for (const raw of extractLinks(en)) {
      if (raw.startsWith(GITHUB_BLOB_PREFIX)) {
        const rel = raw.slice(GITHUB_BLOB_PREFIX.length).split('#')[0] ?? '';
        assert.ok(fs.existsSync(rel), `README.md GitHub blob target missing: ${rel}`);
      } else if (/^https?:\/\//.test(raw) || raw.startsWith('#')) {
        continue;
      } else {
        const rel = raw.split('#')[0] ?? '';
        assert.ok(rel.startsWith('skills/'), `README.md relative link must be under skills/: ${rel}`);
        assert.ok(fs.existsSync(rel), `README.md relative link target missing: ${rel}`);
      }
    }
  });

  it('(e) relative links in README-zh-CN.md, docs/developer.md, and setup.md resolve', () => {
    const files = [
      'README-zh-CN.md',
      'docs/developer.md',
      'skills/videoflow/integrations/multica/setup.md',
    ];
    for (const file of files) {
      const text = fs.readFileSync(file, 'utf8');
      const baseDir = path.dirname(path.resolve(file));
      for (const raw of extractLinks(text)) {
        if (/^https?:\/\//.test(raw) || raw.startsWith('#')) continue;
        const target = path.resolve(baseDir, raw.split('#')[0] ?? '');
        assert.ok(fs.existsSync(target), `${file} relative link missing: ${raw} -> ${target}`);
      }
    }
  });

  it('(f) multica setup.md includes local SHA256SUMS verification, safe local import forms, and excludes remote URL / overwrite instructions', () => {
    const setup = fs.readFileSync('skills/videoflow/integrations/multica/setup.md', 'utf8');
    assert.ok(setup.includes('SHA256SUMS'), 'setup.md missing SHA256SUMS');
    assert.ok(setup.includes('shasum -a 256 -c'), 'setup.md missing shasum -a 256 -c');
    assert.ok(setup.includes('multica skill import --file'), 'setup.md missing --file import');
    assert.ok(setup.includes('multica skill import --dir'), 'setup.md missing --dir import');
    assert.equal(setup.includes('multica skill import --url'), false, 'setup.md must not instruct remote --url skill import');
    assert.equal(setup.includes('--on-conflict overwrite'), false, 'setup.md must not instruct --on-conflict overwrite');
    assert.equal(setup.includes('curl -fsSLO'), false, 'setup.md must not instruct remote curl download');
  });
});
