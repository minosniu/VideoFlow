import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';

export interface Violation {
  rule: string;
  file: string;
  line: number;
}

const FETCH_ALLOWED = new Set(['src/gui/api-client.js']);
const CHILD_PROCESS_ALLOWED = new Set([
  'src/git/exec.ts',
  'src/git/blob-sample.ts',
  'src/service/share.ts',
]);
const CHILD_PROCESS_SPECS = new Set(['node:child_process', 'child_process']);
const JS_SCRIPT_TYPES = new Set([
  '',
  'module',
  'text/javascript',
  'application/javascript',
  'text/ecmascript',
  'application/ecmascript',
]);

// Known limits: no alias or shadowing resolution, no computed bracket keys, no generated code.

function normalizePath(p: string): string {
  return p.replace(/\\/g, '/');
}

function isTestFile(relPath: string): boolean {
  return path.posix.basename(relPath).includes('.test.');
}

function isGuiOrFeature(relPath: string): boolean {
  return relPath.startsWith('src/gui/') || relPath.startsWith('src/features/');
}

function stringLiteralValue(node: ts.Node): string | undefined {
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
    return node.text;
  }
  return undefined;
}

export function extractExecutableScripts(html: string): Array<{ body: string; startLine: number }> {
  const scripts: Array<{ body: string; startLine: number }> = [];
  const re = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
  let match: RegExpExecArray | null;
  while ((match = re.exec(html)) !== null) {
    const attrs = match[1] ?? '';
    const body = match[2] ?? '';
    const typeMatch = attrs.match(/\btype\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i);
    const typeVal = (typeMatch?.[1] ?? typeMatch?.[2] ?? typeMatch?.[3] ?? '').trim().toLowerCase();
    if (!JS_SCRIPT_TYPES.has(typeVal)) continue;
    const hasSrc = /\bsrc\s*=/i.test(attrs);
    if (hasSrc && body.trim() === '') continue;
    const openTagEnd = match.index + match[0].indexOf('>') + 1;
    const startLine = html.slice(0, openTagEnd).split('\n').length;
    scripts.push({ body, startLine });
  }
  return scripts;
}

function scanScript(
  relPath: string,
  content: string,
  scriptKind: ts.ScriptKind,
  lineOffset: number,
  violations: Violation[],
): void {
  const sf = ts.createSourceFile(relPath, content, ts.ScriptTarget.Latest, true, scriptKind);
  const inGuiOrFeature = isGuiOrFeature(relPath);
  const isTest = isTestFile(relPath);
  const checkFetch = inGuiOrFeature && !isTest && !FETCH_ALLOWED.has(relPath);
  const checkChildProcess = relPath.startsWith('src/') && !isTest && !CHILD_PROCESS_ALLOWED.has(relPath);

  const lineOf = (node: ts.Node): number =>
    lineOffset + sf.getLineAndCharacterOfPosition(node.getStart(sf)).line;

  const push = (rule: string, node: ts.Node): void => {
    violations.push({ rule, file: relPath, line: lineOf(node) });
  };

  const isGlobalFetchTarget = (expr: ts.Expression): boolean =>
    ts.isIdentifier(expr) && (expr.text === 'window' || expr.text === 'globalThis');

  const visit = (node: ts.Node): void => {
    // no-eval
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'eval') {
      push('no-eval', node);
    }
    if (ts.isNewExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'Function') {
      push('no-eval', node);
    }

    // no-inner-html
    if (inGuiOrFeature) {
      if (ts.isPropertyAccessExpression(node) && node.name.text === 'innerHTML') {
        push('no-inner-html', node);
      } else if (ts.isElementAccessExpression(node) && stringLiteralValue(node.argumentExpression) === 'innerHTML') {
        push('no-inner-html', node);
      }
    }

    // fetch-outside-api-client
    if (checkFetch && ts.isCallExpression(node)) {
      const callee = node.expression;
      if (ts.isIdentifier(callee) && callee.text === 'fetch') {
        push('fetch-outside-api-client', node);
      } else if (ts.isPropertyAccessExpression(callee) && callee.name.text === 'fetch' && isGlobalFetchTarget(callee.expression)) {
        push('fetch-outside-api-client', node);
      } else if (
        ts.isElementAccessExpression(callee) &&
        stringLiteralValue(callee.argumentExpression) === 'fetch' &&
        isGlobalFetchTarget(callee.expression)
      ) {
        push('fetch-outside-api-client', node);
      }
    }

    // child-process-outside-allowlist
    if (checkChildProcess) {
      if (ts.isImportDeclaration(node)) {
        const spec = stringLiteralValue(node.moduleSpecifier);
        if (spec && CHILD_PROCESS_SPECS.has(spec)) push('child-process-outside-allowlist', node);
      } else if (ts.isExportDeclaration(node) && node.moduleSpecifier) {
        const spec = stringLiteralValue(node.moduleSpecifier);
        if (spec && CHILD_PROCESS_SPECS.has(spec)) push('child-process-outside-allowlist', node);
      } else if (
        ts.isImportEqualsDeclaration(node) &&
        ts.isExternalModuleReference(node.moduleReference)
      ) {
        const spec = stringLiteralValue(node.moduleReference.expression);
        if (spec && CHILD_PROCESS_SPECS.has(spec)) push('child-process-outside-allowlist', node);
      } else if (ts.isCallExpression(node) && node.arguments.length >= 1) {
        const spec = stringLiteralValue(node.arguments[0]!);
        if (spec && CHILD_PROCESS_SPECS.has(spec)) {
          const isDynamicImport = node.expression.kind === ts.SyntaxKind.ImportKeyword;
          const isRequire = ts.isIdentifier(node.expression) && node.expression.text === 'require';
          if (isDynamicImport || isRequire) {
            push('child-process-outside-allowlist', node);
          }
        }
      }
    }

    ts.forEachChild(node, visit);
  };

  visit(sf);
}

export function scanSource(rawRelPath: string, content: string): Violation[] {
  const relPath = normalizePath(rawRelPath);
  const violations: Violation[] = [];
  if (relPath.endsWith('.html')) {
    for (const script of extractExecutableScripts(content)) {
      scanScript(relPath, script.body, ts.ScriptKind.JS, script.startLine, violations);
    }
    return violations;
  }
  const kind = relPath.endsWith('.ts') ? ts.ScriptKind.TS : ts.ScriptKind.JS;
  scanScript(relPath, content, kind, 1, violations);
  return violations;
}

function collectFiles(dir: string, exts: Set<string>, out: string[] = []): string[] {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      collectFiles(full, exts, out);
    } else if (entry.isFile() && exts.has(path.extname(entry.name))) {
      out.push(full);
    }
  }
  return out;
}

export function scanTree(root: string): Violation[] {
  const exts = new Set(['.ts', '.js', '.mjs', '.cjs', '.html']);
  const files = collectFiles(path.join(root, 'src'), exts);
  const violations: Violation[] = [];
  for (const abs of files) {
    const rel = normalizePath(path.relative(root, abs));
    const content = fs.readFileSync(abs, 'utf8');
    violations.push(...scanSource(rel, content));
  }
  return violations;
}
