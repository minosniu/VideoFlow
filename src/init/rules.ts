import { compareRepoPaths } from '../git/lfs-policy.js';
import { IGNORE_RULES } from './layout.js';

export const LFS_ATTR_SUFFIX = 'filter=lfs diff=lfs merge=lfs -text';

/** Convert ASCII extension like "mp4" to case-class pattern "*.[mM][pP]4". */
export function extensionToLfsPattern(ext: string): string {
  let pat = '*.';
  for (const ch of ext) {
    if (ch >= 'a' && ch <= 'z') {
      pat += `[${ch}${ch.toUpperCase()}]`;
    } else if (ch >= 'A' && ch <= 'Z') {
      pat += `[${ch.toLowerCase()}${ch}]`;
    } else {
      pat += ch;
    }
  }
  return pat;
}

/**
 * Format an exact repository-relative path as a rooted gitattributes pattern.
 * Returns null if the path contains newlines or control characters.
 */
export function exactPathToLfsPattern(rel: string): string | null {
  for (let i = 0; i < rel.length; i++) {
    const code = rel.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) {
      return null;
    }
  }
  let escaped = '/';
  for (const ch of rel) {
    if (ch === '\\' || ch === '*' || ch === '?' || ch === '[') {
      escaped += `\\${ch}`;
    } else {
      escaped += ch;
    }
  }
  const needsQuote = /\s/.test(escaped) || escaped.includes('"') || escaped.startsWith('#') || escaped.startsWith('!');
  if (needsQuote) {
    return `"${escaped.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
  }
  return escaped;
}

export function buildGitattributesRuleLines(extensions: Iterable<string>, exactPaths: Iterable<string>): string[] {
  const extPatterns = [...new Set([...extensions].map(extensionToLfsPattern))].sort(compareRepoPaths);
  const pathPatterns: string[] = [];
  for (const p of exactPaths) {
    const pat = exactPathToLfsPattern(p);
    if (pat !== null) {
      pathPatterns.push(pat);
    }
  }
  pathPatterns.sort(compareRepoPaths);
  const all = [...new Set([...extPatterns, ...pathPatterns])];
  return all.map((p) => `${p} ${LFS_ATTR_SUFFIX}`);
}

export function mergeRuleFile(
  existingText: string | null,
  desiredLines: readonly string[],
): { newText: string; addedLines: string[] } {
  const base = existingText ?? '';
  const hasBom = base.startsWith('\uFEFF');
  const body = hasBom ? base.slice(1) : base;
  const eol = body.includes('\r\n') ? '\r\n' : '\n';
  const existingLines = new Set(body.split(/\r?\n/));

  const addedLines: string[] = [];
  for (const line of desiredLines) {
    if (!existingLines.has(line)) {
      addedLines.push(line);
      existingLines.add(line);
    }
  }

  if (addedLines.length === 0) {
    return { newText: base, addedLines: [] };
  }

  let prefix = body;
  if (prefix.length > 0 && !prefix.endsWith('\n')) {
    prefix += eol;
  }
  const newText = `${hasBom ? '\uFEFF' : ''}${prefix}${addedLines.join(eol)}${eol}`;
  return { newText, addedLines };
}

export function getDesiredIgnoreLines(): string[] {
  return [...IGNORE_RULES];
}
