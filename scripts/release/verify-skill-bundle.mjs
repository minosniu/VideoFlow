#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';

const targetArg = process.argv[2];
if (!targetArg) {
  console.error('Usage: node scripts/release/verify-skill-bundle.mjs <skill-root-dir>');
  process.exit(2);
}

const skillRoot = path.resolve(targetArg);
if (!fs.existsSync(skillRoot) || !fs.statSync(skillRoot).isDirectory()) {
  console.error(`Skill root directory not found: ${skillRoot}`);
  process.exit(1);
}

function walkFiles(dir) {
  const out = [];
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

const errors = [];
const allFiles = walkFiles(skillRoot);

// 1. Exactly one SKILL.md at the root
const skillMds = allFiles
  .filter((f) => path.basename(f) === 'SKILL.md')
  .map((f) => path.relative(skillRoot, f).split(path.sep).join('/'));
if (skillMds.length !== 1 || skillMds[0] !== 'SKILL.md') {
  errors.push(`Expected exactly one SKILL.md at root, found: ${JSON.stringify(skillMds)}`);
}

// 2. General refs, 4 new integration docs, and 4 old stubs
const requiredFiles = [
  'SKILL.md',
  'references/api-walkthrough.md',
  'references/publish-and-recovery.md',
  'references/repo-init.md',
  'integrations/openmontage/cold-start.md',
  'integrations/openmontage/prompt-routing.md',
  'integrations/multica/setup.md',
  'integrations/acceptance-template.md',
  'references/openmontage-cold-start.md',
  'references/prompt-routing.md',
  'references/multica-setup.md',
  'references/acceptance-template.md',
];
for (const rel of requiredFiles) {
  const full = path.join(skillRoot, rel);
  if (!fs.existsSync(full)) {
    errors.push(`Missing required file: ${rel}`);
  }
}

// 3. Every relative link in **/*.md resolves inside skillRoot
const linkRe = /\[[^\]]*\]\(([^)#\s]+)(?:#[^)\s]*)?\)/g;
for (const file of allFiles) {
  if (!file.endsWith('.md')) continue;
  const text = fs.readFileSync(file, 'utf8');
  let m;
  while ((m = linkRe.exec(text)) !== null) {
    const href = m[1];
    if (/^(https?:|mailto:)/.test(href)) continue;
    const resolved = path.resolve(path.dirname(file), href);
    const relFrom = path.relative(skillRoot, file).split(path.sep).join('/');
    if (resolved !== skillRoot && !resolved.startsWith(skillRoot + path.sep)) {
      errors.push(`Relative link escapes skill root: ${href} in ${relFrom}`);
    } else if (!fs.existsSync(resolved)) {
      errors.push(`Broken relative link: ${href} in ${relFrom}`);
    }
  }
}

if (errors.length > 0) {
  for (const err of errors) {
    console.error(`ERROR: ${err}`);
  }
  process.exit(1);
}

console.log(`OK: verified skill bundle at ${skillRoot} (${allFiles.length} files)`);
