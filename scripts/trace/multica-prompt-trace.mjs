// @ts-check
/**
 * Zero-dependency Multica prompt -> tool call trace script (v0.5.20).
 *
 * Stage 0 verified Multica CLI field mapping (ADAPTER):
 * - `multica issue get`: `body` <- `raw.body ?? raw.description`
 * - `multica issue comment list`: `body` <- `raw.content ?? raw.body`; `author_type: 'member'` -> `'human'`
 * - `multica issue runs`: `ended_at` <- `raw.ended_at ?? raw.completed_at`; `kind: 'direct'` binds to issue body
 * - `multica issue run-messages <run-id>`: `name` <- `raw.name ?? raw.tool`; exit code inferred from
 *   `exit_code`/`is_error` or leading `^Exit code (\d+)` in output, else `null`; `text` messages ignored.
 */

import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_RULES_PATH = path.join(SCRIPT_DIR, 'prompt-expectation-rules.json');
const SAFE_ID_RE = /^[A-Za-z0-9._-]+$/;
const SHA_RE = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i;

/** @param {string} code @param {string} error */
function fail(code, error) {
  process.stderr.write(`${JSON.stringify({ code, error })}\n`);
  process.exit(2);
}

/** @param {string[]} argv */
function parseArgs(argv) {
  /** @type {Record<string, string | undefined>} */
  const opts = {
    issue: undefined,
    fixture: undefined,
    repo: undefined,
    rules: DEFAULT_RULES_PATH,
    windowSec: '120',
    format: 'md',
    out: undefined,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = argv[i + 1];
    switch (arg) {
      case '--issue':
        opts.issue = next;
        i++;
        break;
      case '--fixture':
        opts.fixture = next;
        i++;
        break;
      case '--repo':
        opts.repo = next;
        i++;
        break;
      case '--rules':
        opts.rules = next;
        i++;
        break;
      case '--window-sec':
        opts.windowSec = next;
        i++;
        break;
      case '--format':
        opts.format = next;
        i++;
        break;
      case '--out':
        opts.out = next;
        i++;
        break;
      default:
        fail('INVALID_ARGS', `Unknown argument: ${arg}`);
    }
  }
  if (opts.issue && opts.fixture) {
    fail('CONFLICTING_SOURCES', 'Cannot specify both --issue and --fixture');
  }
  if (!opts.issue && !opts.fixture) {
    fail('INVALID_ARGS', 'Must specify either --issue or --fixture');
  }
  if (opts.issue && !SAFE_ID_RE.test(opts.issue)) {
    fail('INVALID_ID', `Invalid --issue ID: ${opts.issue}`);
  }
  const windowSec = Number(opts.windowSec);
  if (!Number.isInteger(windowSec) || windowSec <= 0) {
    fail('INVALID_ARGS', `Invalid --window-sec: ${opts.windowSec}`);
  }
  if (opts.format !== 'md' && opts.format !== 'json') {
    fail('INVALID_ARGS', `Invalid --format: ${opts.format}`);
  }
  return {
    issue: opts.issue,
    fixture: opts.fixture,
    repo: opts.repo,
    rulesPath: opts.rules || DEFAULT_RULES_PATH,
    windowSec,
    format: opts.format,
    out: opts.out,
  };
}

/** @param {string} filePath */
function readJsonFile(filePath) {
  if (!fs.existsSync(filePath)) {
    fail('INPUT_NOT_FOUND', `File not found: ${filePath}`);
  }
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch (err) {
    fail('INPUT_INVALID', `Invalid JSON in ${filePath}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** @param {string} rulesPath */
function loadRules(rulesPath) {
  if (!fs.existsSync(rulesPath)) {
    fail('RULES_INVALID', `Rules file not found: ${rulesPath}`);
  }
  try {
    const rules = JSON.parse(fs.readFileSync(rulesPath, 'utf8'));
    if (
      !rules ||
      rules.schemaVersion !== 1 ||
      !Array.isArray(rules.turns) ||
      !rules.domainPatterns ||
      !Array.isArray(rules.violations)
    ) {
      fail('RULES_INVALID', 'Rules JSON missing required fields');
    }
    return rules;
  } catch (err) {
    fail('RULES_INVALID', `Invalid rules JSON: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** @param {string} cmd @param {string[]} args @param {number} [timeoutMs] */
async function execSafe(cmd, args, timeoutMs = 30000) {
  const { stdout } = await execFileAsync(cmd, args, {
    encoding: 'utf8',
    timeout: timeoutMs,
    maxBuffer: 16 * 1024 * 1024,
  });
  return stdout;
}

/** @param {any} raw */
function adaptIssue(raw) {
  return {
    id: String(raw.id ?? raw.identifier ?? ''),
    title: String(raw.title ?? ''),
    body: String(raw.body ?? raw.description ?? ''),
    created_at: String(raw.created_at ?? ''),
  };
}

/** @param {any[]} rawList */
function adaptComments(rawList) {
  return (Array.isArray(rawList) ? rawList : []).map((c) => ({
    id: String(c.id ?? ''),
    author_type: c.author_type === 'member' ? 'human' : String(c.author_type ?? 'agent'),
    body: String(c.content ?? c.body ?? ''),
    parent_id: c.parent_id ? String(c.parent_id) : null,
    created_at: String(c.created_at ?? ''),
  }));
}

/** @param {any[]} rawList */
function adaptRuns(rawList) {
  return (Array.isArray(rawList) ? rawList : []).map((r) => ({
    id: String(r.id ?? ''),
    kind: String(r.kind ?? (r.trigger_comment_id ? 'comment' : 'direct')),
    trigger_comment_id: r.trigger_comment_id ?? r.comment_id ?? null,
    started_at: String(r.started_at ?? ''),
    ended_at: String(r.ended_at ?? r.completed_at ?? ''),
  }));
}

/**
 * @param {any} rawOutput
 * @param {any} rawExit
 * @param {any} rawIsError
 * @returns {number | null}
 */
function inferExitCode(rawOutput, rawExit, rawIsError) {
  if (typeof rawExit === 'number' && Number.isFinite(rawExit)) return rawExit;
  if (typeof rawIsError === 'boolean') return rawIsError ? 1 : 0;
  const text = typeof rawOutput === 'string' ? rawOutput : '';
  const m = text.match(/^Exit code (\d+)/);
  if (m) return Number(m[1]);
  return null;
}

/** @param {any[]} rawMessages */
function pairToolCalls(rawMessages) {
  /** @type {Map<string, any>} */
  const calls = new Map();
  /** @type {any[]} */
  const ordered = [];
  for (const m of Array.isArray(rawMessages) ? rawMessages : []) {
    if (!m || m.type === 'text') continue;
    const callId = String(m.call_id ?? m.id ?? '');
    if (!callId) continue;
    if (m.type === 'tool_use') {
      const entry = {
        callId,
        name: String(m.name ?? m.tool ?? ''),
        input: m.input && typeof m.input === 'object' ? m.input : {},
        output: '',
        outputTruncated: Boolean(m.output_truncated),
        exitCode: inferExitCode(m.output, m.exit_code, m.is_error),
      };
      calls.set(callId, entry);
      ordered.push(entry);
    } else if (m.type === 'tool_result') {
      let entry = calls.get(callId);
      if (!entry) {
        entry = {
          callId,
          name: String(m.name ?? m.tool ?? ''),
          input: {},
          output: '',
          outputTruncated: false,
          exitCode: null,
        };
        calls.set(callId, entry);
        ordered.push(entry);
      }
      entry.output = typeof m.output === 'string' ? m.output : JSON.stringify(m.output ?? '');
      entry.outputTruncated = Boolean(m.output_truncated || entry.outputTruncated);
      entry.exitCode = inferExitCode(entry.output, m.exit_code ?? entry.exitCode, m.is_error);
    }
  }
  return ordered;
}

/** @param {string} output */
function parseJsonLines(output) {
  /** @type {any[]} */
  const results = [];
  const trimmed = output.trim();
  if (!trimmed) return results;
  try {
    results.push(JSON.parse(trimmed));
    return results;
  } catch {
    // try line-by-line
  }
  for (const line of trimmed.split(/\r?\n/)) {
    const l = line.trim();
    if (!l.startsWith('{') && !l.startsWith('[')) continue;
    try {
      results.push(JSON.parse(l));
    } catch {
      // ignore non-JSON line
    }
  }
  return results;
}

/** @param {any} call */
function getCallCommand(call) {
  return typeof call.input?.command === 'string' ? call.input.command : '';
}

/** @param {any} call */
function getToolDisplayName(call) {
  const cmd = getCallCommand(call);
  if (call.name === 'Bash' && cmd) {
    const vf = cmd.match(/\bvf\s+(serve|save|releases|release)\b|dist\/cli\.js\s+(serve|save|releases|release)\b/);
    if (vf) return `vf ${vf[1] || vf[2]}`;
    const api = cmd.match(/(\/api\/[a-z0-9/_-]+)/i);
    if (api) return `${isHttpPost(cmd) ? 'POST' : 'GET'} ${api[1]}`;
    if (/\bffprobe\b/.test(cmd)) return 'ffprobe';
    if (/\bffmpeg\b/.test(cmd)) return 'ffmpeg';
    const mc = cmd.match(/\bmultica\s+(env\s+start|issue\s+comment\s+add)\b/);
    if (mc) return `multica ${mc[1]}`;
  }
  return call.name;
}

/** @param {any} call */
function getCallPath(call) {
  return String(call.input?.file_path ?? call.input?.path ?? '');
}

/** @param {string} text @param {string} field @param {Array<{field: string, path?: string, replacement: string}>} redactions */
function redactSecrets(text, field, redactions, filePath) {
  if (!text) return text;
  let out = text;
  const patterns = [
    /(VF_ACCESS_TOKEN=)([^\s&'"`]+)/gi,
    /(\btoken=)([^\s&'"`]+)/gi,
    /(\baccess_token=)([^\s&'"`]+)/gi,
    /(Cookie:\s*)([^\r\n]+)/gi,
    /(Authorization:\s*)([^\r\n]+)/gi,
  ];
  for (const re of patterns) {
    out = out.replace(re, (full, prefix, val) => {
      if (val === '[REDACTED]') return full;
      const rec = /** @type {{field: string, path?: string, replacement: string}} */ ({
        field,
        replacement: '[REDACTED]',
      });
      if (filePath) rec.path = filePath;
      redactions.push(rec);
      return `${prefix}[REDACTED]`;
    });
  }
  return out;
}

/** @param {string} text */
function hasTokenLeak(text) {
  if (!text) return false;
  if (/(VF_ACCESS_TOKEN|(?<![a-z0-9_])token|access_token)=([^\s&'"`]+)/i.test(text)) {
    return true;
  }
  if (/(Cookie|Authorization):\s*\S+/i.test(text)) {
    return true;
  }
  // Check deep links query params against whitelist: sha, filter=all|releases
  const urls = text.match(/https?:\/\/[^\s"'<>)]+/g) || [];
  for (const u of urls) {
    try {
      const parsed = new URL(u);
      if (!parsed.search) continue;
      for (const [k, v] of parsed.searchParams.entries()) {
        if (k === 'sha') continue;
        if (k === 'filter' && (v === 'all' || v === 'releases')) continue;
        if (k.toLowerCase().includes('token') || k.toLowerCase().includes('auth')) return true;
        return true;
      }
    } catch {
      // ignore malformed URL
    }
  }
  return false;
}

/** @param {any} call @param {any} rules */
function classifyDomain(call, rules) {
  const cmd = getCallCommand(call);
  const p = getCallPath(call);
  const target = `${cmd}\n${p}`;
  for (const domain of ['videoflow', 'openmontage', 'multica']) {
    const pats = rules.domainPatterns[domain] || [];
    for (const pat of pats) {
      if (new RegExp(pat, 'i').test(target)) return domain;
    }
  }
  if (/\.multica\//.test(p)) return 'multica';
  if (/\.videoflow\//.test(p)) return 'videoflow';
  if (/(^|\/)(artifacts|renders|assets)\//.test(p) || /schemas\//.test(p)) return 'openmontage';
  return 'other';
}

/** @param {string} cmd */
function isVfSaveCmd(cmd) {
  return /\bvf\s+save\b|dist\/cli\.js\s+save\b/.test(cmd);
}

/** @param {string} cmd */
function isVfReleaseCmd(cmd) {
  return /\bvf\s+release\b|dist\/cli\.js\s+release\b/.test(cmd);
}

/** @param {string} cmd */
function isVfReleasesCmd(cmd) {
  return /\bvf\s+releases\b|dist\/cli\.js\s+releases\b/.test(cmd);
}

/** @param {string} cmd */
function isBashWrite(cmd) {
  const cleaned = cmd.replace(/\d*>&\d+/g, '').replace(/>\s*\/dev\/null/g, '');
  if (/(>>?|\btee\b|\bcp\b|\bmv\b|\brm\b|\bsed\s+-i\b|\bmkdir\b)/.test(cleaned)) return true;
  if (/\bgit\s+(add|commit|checkout|switch|restore|reset|tag|push|merge|rebase|update-ref|stash)\b/.test(cleaned)) {
    return true;
  }
  return false;
}

/** @param {string} cmd */
function isHttpPost(cmd) {
  return /\bcurl\b/.test(cmd) && /(-X\s*POST|--request\s+POST|\s-d\s|--data|--json\b)/.test(cmd);
}

/** @param {string} cmd */
function extractReplyFiles(calls) {
  const files = new Set();
  for (const c of calls) {
    const cmd = getCallCommand(c);
    const m = cmd.match(/--content-file\s+([^\s'"]+)/);
    if (m) {
      files.add(m[1]);
      files.add(path.basename(m[1]));
    }
  }
  return files;
}

/** @param {string} pattern @param {Record<string, string>} kMap */
function fillPlaceholders(pattern, kMap) {
  return pattern.replace(/<(K[1-4])>/g, (_, key) => kMap[key] || `<${key}>`);
}

/** @param {any} call @param {any} req @param {Record<string, string>} kMap */
function matchesRequirement(call, req, kMap) {
  const filled = fillPlaceholders(req.pattern, kMap);
  const re = new RegExp(filled, 'i');
  const cmd = getCallCommand(call);
  const p = getCallPath(call);
  const hay = req.matchOn === 'command' ? cmd : `${cmd}\n${p}`;
  if (!re.test(hay)) return false;
  if (!req.requireSuccess) return true;
  if (isVfSaveCmd(cmd)) {
    const objs = parseJsonLines(call.output);
    const ok = objs.some((o) => o && SHA_RE.test(String(o.sha ?? '')) && (o.status === undefined || o.status === 'saved'));
    if (!ok && call.outputTruncated) return false;
    return ok;
  }
  if (isVfReleaseCmd(cmd)) {
    const objs = parseJsonLines(call.output);
    const ok = objs.some((o) => o && SHA_RE.test(String(o.sha ?? '')));
    if (!ok && call.outputTruncated) return false;
    return ok;
  }
  if (call.exitCode === 0) return true;
  if (call.exitCode === null && !/^Exit code \d+/m.test(call.output || '')) return true;
  return false;
}

/** @param {any[]} humanComments @param {any[]} runs @param {number} windowSec */
function bindRunsToComments(humanComments, runs, windowSec) {
  /** @type {Array<{comment: any, run: any | null, linkMethod: string, ambiguousLink: boolean}>} */
  const bindings = [];
  const usedRunIds = new Set();

  for (const comment of humanComments) {
    const explicit = runs.find(
      (r) => !usedRunIds.has(r.id) && r.trigger_comment_id && String(r.trigger_comment_id) === String(comment.id),
    );
    if (explicit) {
      usedRunIds.add(explicit.id);
      bindings.push({ comment, run: explicit, linkMethod: 'explicit', ambiguousLink: false });
      continue;
    }
    const cTime = Date.parse(comment.created_at);
    const candidates = runs
      .filter((r) => !usedRunIds.has(r.id))
      .map((r) => ({ r, diffSec: (Date.parse(r.started_at) - cTime) / 1000 }))
      .filter((x) => Number.isFinite(x.diffSec) && x.diffSec >= 0 && x.diffSec <= windowSec)
      .sort((a, b) => a.diffSec - b.diffSec || a.r.id.localeCompare(b.r.id));

    if (candidates.length > 0) {
      const best = candidates[0];
      const tie = candidates.length > 1 && candidates[1].diffSec === best.diffSec;
      usedRunIds.add(best.r.id);
      bindings.push({ comment, run: best.r, linkMethod: 'time_window', ambiguousLink: tie });
    } else {
      bindings.push({ comment, run: null, linkMethod: 'none', ambiguousLink: false });
    }
  }
  return bindings;
}

/** @param {string} repo */
async function ensureGitRepo(repo) {
  try {
    await execSafe('git', ['-C', repo, 'rev-parse', '--git-dir']);
  } catch {
    fail('NOT_A_GIT_REPO', `Not a git repository: ${repo}`);
  }
}

/** @param {string} repo @param {Set<string>} agentSavedShas */
async function scanGuiEvents(repo, agentSavedShas) {
  let logOut = '';
  try {
    logOut = await execSafe('git', ['-C', repo, 'log', '--all', '--format=%H%x09%cI', '--', '.videoflow/sources.json']);
  } catch {
    return [];
  }
  /** @type {any[]} */
  const events = [];
  for (const line of logOut.trim().split(/\r?\n/)) {
    if (!line) continue;
    const [shaRaw, timestamp] = line.split('\t');
    const sha = (shaRaw || '').toLowerCase();
    if (!SHA_RE.test(sha) || agentSavedShas.has(sha)) continue;
    let itemCount = 0;
    try {
      const raw = await execSafe('git', ['-C', repo, 'show', `${sha}:.videoflow/sources.json`]);
      const parsed = JSON.parse(raw);
      itemCount = Array.isArray(parsed.items) ? parsed.items.length : 0;
    } catch {
      itemCount = 0;
    }
    events.push({
      actor: 'human_gui',
      sha,
      timestamp: timestamp || '',
      manifestPath: '.videoflow/sources.json',
      itemCount,
    });
  }
  return events;
}

/** @param {string} repo @param {string} k3 @param {string} k4 */
async function checkTargetModified(repo, k3, k4) {
  /** @type {string[]} */
  const modified = [];
  let manifest;
  try {
    const raw = await execSafe('git', ['-C', repo, 'show', `${k3}:.videoflow/sources.json`]);
    manifest = JSON.parse(raw);
  } catch {
    return modified;
  }
  const items = Array.isArray(manifest.items) ? manifest.items : [];
  for (const item of items) {
    const target = item?.target;
    if (!target) continue;
    try {
      const o3 = (await execSafe('git', ['-C', repo, 'ls-tree', k3, '--', target])).trim().split(/\s+/)[2];
      const o4 = (await execSafe('git', ['-C', repo, 'ls-tree', k4, '--', target])).trim().split(/\s+/)[2];
      if (!o3 || !o4 || o3 !== o4) modified.push(target);
    } catch {
      modified.push(target);
    }
  }
  return modified;
}

/** @param {any} report */
function renderMarkdown(report) {
  const lines = [
    `# Prompt Trace Report (${report.issueId})`,
    '',
    `- Passed: **${report.summary.passed ? 'YES' : 'NO'}**`,
    `- Turns: ${report.summary.passedTurns}/${report.summary.totalTurns} passed`,
    `- Missing required: ${report.summary.missingRequiredCount}`,
    `- Violations: ${report.summary.violationCount}`,
    `- Release diagnostics: ${report.releaseDiagnostics.length}`,
    '',
    '## Prompt → Tool Matrix',
    '',
    '| Turn | Prompt | Run | Link | Matched Tools | Missing | Commits / Tags | Status |',
    '| --- | --- | --- | --- | --- | --- | --- | --- |',
  ];
  for (const t of report.turns) {
    const prompt = String(t.promptText || '').replace(/\|/g, '\\|').replace(/\n/g, ' ').slice(0, 48);
    const tools = t.matchedTools.map((m) => `${m.domain}:${m.toolName}`).join(', ') || '—';
    const missing = t.missingRequired.join(', ') || '—';
    const ct = [
      ...t.commits.map((c) => c.sha.slice(0, 7)),
      ...t.tags.map((tg) => tg.tag),
    ].join(', ') || '—';
    const status = t.missingRequired.length === 0 ? 'PASS' : 'FAIL';
    lines.push(`| ${t.turnId} | ${prompt} | ${t.taskRunId || '—'} | ${t.linkMethod} | ${tools} | ${missing} | ${ct} | ${status} |`);
  }
  if (report.guiEvents.length > 0) {
    lines.push('', '## GUI Events', '');
    for (const g of report.guiEvents) {
      lines.push(`- \`${g.actor}\` commit \`${g.sha}\` (${g.timestamp}), items: ${g.itemCount}`);
    }
  }
  if (report.violations.length > 0) {
    lines.push('', '## Violations', '');
    for (const v of report.violations) {
      lines.push(`- \`${v.code}\` (${v.turnId}): ${v.evidence}`);
    }
  }
  lines.push('', '## Causal Sequence Diagram', '', '```mermaid', 'sequenceDiagram');
  lines.push('  participant D as Director');
  lines.push('  participant M as Multica');
  lines.push('  participant A as Agent');
  lines.push('  participant VF as VideoFlow');
  for (const t of report.turns) {
    if (t.turnId === 'P6A') {
      lines.push('  D->>VF: GUI Save (K3)');
    } else {
      lines.push(`  D->>M: ${t.turnId}`);
      lines.push(`  M->>A: Run ${t.taskRunId || 'n/a'}`);
      for (const m of t.matchedTools.slice(0, 4)) {
        lines.push(`  A->>VF: ${m.domain}:${m.toolName}`);
      }
    }
  }
  lines.push('```', '');
  return lines.join('\n');
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const rules = loadRules(opts.rulesPath);

  /** @type {any} */
  let rawIssue;
  /** @type {any[]} */
  let rawComments;
  /** @type {any[]} */
  let rawRuns;
  /** @type {Map<string, any[]>} */
  const rawMessagesByRun = new Map();

  if (opts.fixture) {
    const dir = path.resolve(opts.fixture);
    rawIssue = readJsonFile(path.join(dir, 'issue.json'));
    rawComments = readJsonFile(path.join(dir, 'comments.json'));
    rawRuns = readJsonFile(path.join(dir, 'runs.json'));
    for (const r of adaptRuns(rawRuns)) {
      const msgPath = path.join(dir, 'run-messages', `${r.id}.json`);
      if (fs.existsSync(msgPath)) {
        rawMessagesByRun.set(r.id, readJsonFile(msgPath));
      } else {
        rawMessagesByRun.set(r.id, []);
      }
    }
  } else {
    const id = /** @type {string} */ (opts.issue);
    try {
      rawIssue = JSON.parse(await execSafe('multica', ['issue', 'get', id, '--output', 'json']));
      rawComments = JSON.parse(await execSafe('multica', ['issue', 'comment', 'list', id, '--output', 'json']));
      rawRuns = JSON.parse(await execSafe('multica', ['issue', 'runs', id, '--output', 'json']));
      for (const r of adaptRuns(rawRuns)) {
        const msgs = JSON.parse(await execSafe('multica', ['issue', 'run-messages', r.id, '--output', 'json']));
        rawMessagesByRun.set(r.id, msgs);
      }
    } catch (err) {
      fail('ONLINE_COMMAND_FAILED', err instanceof Error ? err.message : String(err));
    }
  }

  const issue = adaptIssue(rawIssue);
  const comments = adaptComments(rawComments);
  const runs = adaptRuns(rawRuns);

  const humanComments = comments.filter((c) => c.author_type === 'human');
  const bindings = bindRunsToComments(humanComments, runs, opts.windowSec);

  /** @type {Array<{field: string, path?: string, replacement: string}>} */
  const redactions = [];
  /** @type {any[]} */
  const violations = [];
  /** @type {any[]} */
  const unclassifiedTools = [];
  /** @type {Set<string>} */
  const agentSavedShas = new Set();
  /** @type {Record<string, string>} */
  const kMap = {};

  // Check agent comments for token leaks & redact
  for (const c of comments) {
    if (hasTokenLeak(c.body)) {
      const redactedBody = redactSecrets(c.body, `comment:${c.id}`, redactions);
      violations.push({
        code: 'TOKEN_LEAK_IN_LINK',
        turnId: 'COMMENT',
        evidence: redactedBody.slice(0, 120),
      });
    } else {
      redactSecrets(c.body, `comment:${c.id}`, redactions);
    }
  }

  // Classify turns in time order
  let lastOpenGate = /** @type {string | null} */ (null);
  let k2Saved = false;
  let releaseDiagnostics = /** @type {any[]} */ ([]);
  let hasP8 = false;
  let hasP8LogReleases = false;
  let hasP6B = false;
  let hasP7 = false;

  /** @type {any[]} */
  const turns = [];
  /** @type {Array<{turn: any, binding: any, calls: any[]}>} */
  const turnContexts = [];

  for (const b of bindings) {
    const text = b.comment.body;
    const calls = b.run ? pairToolCalls(rawMessagesByRun.get(b.run.id) || []) : [];

    let turnRule = null;
    let turnId = 'UNMATCHED';

    // Check continue / gate reply
    if (/^\s*(继续|continue)\s*$/i.test(text) && lastOpenGate) {
      turnId = `${lastOpenGate}-continue`;
      turnRule = rules.turns.find((t) => t.id === turnId) || null;
    } else if (/(通过|定为\s*V2|作为\s*V2)/i.test(text)) {
      if (k2Saved) {
        turnId = 'P4-confirm';
        turnRule = rules.turns.find((t) => t.id === 'P4-confirm') || null;
      } else {
        turnId = 'P4-continue';
        turnRule = rules.turns.find((t) => t.id === 'P4-continue') || null;
      }
    } else {
      for (const t of rules.turns) {
        if (!t.promptPattern || t.parentTurnId) continue;
        if (new RegExp(t.promptPattern, 'i').test(text)) {
          turnId = t.id;
          turnRule = t;
          break;
        }
      }
    }

    if (turnId === 'P2' || turnId === 'P4' || turnId === 'P7') {
      lastOpenGate = turnId;
    }
    if (turnId === 'P6B') hasP6B = true;
    if (turnId === 'P7' || turnId === 'P7-continue') hasP7 = true;
    if (turnId === 'P8') hasP8 = true;

    /** @type {any[]} */
    const commits = [];
    /** @type {any[]} */
    const tags = [];
    for (const c of calls) {
      const cmd = getCallCommand(c);
      if (isVfSaveCmd(cmd)) {
        for (const o of parseJsonLines(c.output)) {
          if (o && SHA_RE.test(String(o.sha ?? ''))) {
            const sha = String(o.sha).toLowerCase();
            agentSavedShas.add(sha);
            commits.push({ sha, turnId });
            if (turnId === 'P2' || turnId === 'P2-continue') kMap.K1 = sha;
            if (turnId === 'P4' || turnId === 'P4-continue') {
              kMap.K2 = sha;
              k2Saved = true;
            }
            if (turnId === 'P6B') kMap.K3 = sha;
            if (turnId === 'P7' || turnId === 'P7-continue') kMap.K4 = sha;
          }
        }
      }
      if (isVfReleaseCmd(cmd)) {
        for (const o of parseJsonLines(c.output)) {
          if (o && SHA_RE.test(String(o.sha ?? '')) && o.tag) {
            tags.push({ tag: String(o.tag), sha: String(o.sha).toLowerCase(), turnId });
          }
        }
      }
      if (isVfReleasesCmd(cmd) && cmd.includes('--json')) {
        const objs = parseJsonLines(c.output);
        if (objs.length > 0 && Array.isArray(objs[0].diagnostics)) {
          hasP8LogReleases = true;
          releaseDiagnostics = objs[0].diagnostics;
        }
      }
    }

    const turnObj = {
      turnId,
      parentTurnId: turnRule?.parentTurnId ?? undefined,
      promptText: redactSecrets(text, `turn:${turnId}:prompt`, redactions),
      taskRunId: b.run ? b.run.id : '',
      linkMethod: b.linkMethod,
      ambiguousLink: b.ambiguousLink,
      matchedTools: [],
      missingRequired: [],
      commits,
      tags,
    };
    turns.push(turnObj);
    turnContexts.push({ turn: turnObj, rule: turnRule, calls });
  }

  // Git repo checks
  /** @type {any[]} */
  let guiEvents = [];
  const needsRepoForP6A = hasP7 && !hasP6B;
  if (opts.repo) {
    await ensureGitRepo(opts.repo);
    guiEvents = await scanGuiEvents(opts.repo, agentSavedShas);
    if (guiEvents.length > 0 && !kMap.K3) {
      kMap.K3 = guiEvents[0].sha;
    }
  } else if (needsRepoForP6A) {
    fail('MISSING_REPO_FOR_VERIFICATION', 'P6A/P7 verification requires --repo <dir>');
  }

  if (hasP8 && !hasP8LogReleases) {
    if (!opts.repo) {
      fail('MISSING_RELEASE_EVIDENCE', 'P8 requires vf releases --json output or --repo <dir>');
    }
    try {
      const out = await execSafe(process.execPath, [
        path.resolve(SCRIPT_DIR, '..', '..', 'dist', 'cli.js'),
        'releases',
        '--repo',
        opts.repo,
        '--json',
      ]);
      const parsed = JSON.parse(out);
      releaseDiagnostics = Array.isArray(parsed.diagnostics) ? parsed.diagnostics : [];
    } catch (err) {
      fail('MISSING_RELEASE_EVIDENCE', err instanceof Error ? err.message : String(err));
    }
  }

  // Evaluate P6A virtual turn if needed
  if (needsRepoForP6A) {
    const p6aRule = rules.turns.find((t) => t.id === 'P6A');
    const hasGuiCommit = guiEvents.some((g) => g.actor === 'human_gui');
    turns.push({
      turnId: 'P6A',
      parentTurnId: undefined,
      promptText: '(virtual GUI save K3)',
      taskRunId: '',
      linkMethod: 'git_scan',
      ambiguousLink: false,
      matchedTools: hasGuiCommit ? [{ callId: 'gui', domain: 'videoflow', toolName: 'human_gui' }] : [],
      missingRequired: hasGuiCommit ? [] : (p6aRule?.requiredTools || []).map((r) => r.pattern),
      commits: hasGuiCommit ? [{ sha: guiEvents[0].sha, turnId: 'P6A' }] : [],
      tags: [],
    });
  }

  // Check TARGET_MODIFIED for P7
  if (opts.repo && kMap.K3 && kMap.K4) {
    const modifiedTargets = await checkTargetModified(opts.repo, kMap.K3, kMap.K4);
    for (const target of modifiedTargets) {
      violations.push({
        code: 'TARGET_MODIFIED',
        turnId: 'P7',
        evidence: `target modified or removed between K3 and K4: ${target}`,
      });
    }
  }

  // Evaluate matched tools & violations per turn
  for (const ctx of turnContexts) {
    const { turn, rule, calls } = ctx;
    const replyFiles = extractReplyFiles(calls);

    for (const c of calls) {
      const cmd = getCallCommand(c);
      const p = getCallPath(c);
      const domain = classifyDomain(c, rules);

      // Token leak detection before redaction
      if (hasTokenLeak(cmd) || hasTokenLeak(c.output)) {
        const ev = redactSecrets(hasTokenLeak(cmd) ? cmd : c.output, `call:${c.callId}`, redactions);
        violations.push({
          code: 'TOKEN_LEAK_IN_LINK',
          turnId: turn.turnId,
          callId: c.callId,
          evidence: ev.slice(0, 120),
        });
      }

      // Global: FORBIDDEN_GIT_PUSH
      if (/\bgit\s+push\b/.test(cmd)) {
        violations.push({
          code: 'FORBIDDEN_GIT_PUSH',
          turnId: turn.turnId,
          callId: c.callId,
          evidence: redactSecrets(cmd, `call:${c.callId}`, redactions),
        });
      }

      // Global: PROXY_COMMITTED
      if (isVfSaveCmd(cmd) && /--paths\b/.test(cmd) && /renders\/proxy-[^\s'"]*\.mp4/.test(cmd)) {
        violations.push({
          code: 'PROXY_COMMITTED',
          turnId: turn.turnId,
          callId: c.callId,
          evidence: redactSecrets(cmd, `call:${c.callId}`, redactions),
        });
      }

      // Global: LOCAL_SCHEMAS_COPY
      if ((c.name === 'Write' || c.name === 'Edit') && /(^|\/)schemas\//.test(p) && !p.includes('$OPENMONTAGE_DIR')) {
        violations.push({
          code: 'LOCAL_SCHEMAS_COPY',
          turnId: turn.turnId,
          callId: c.callId,
          evidence: p,
        });
      }

      // Readonly write violation (P1, P5)
      if (turn.turnId === 'P1' || turn.turnId === 'P5') {
        const isExemptReply = p && (replyFiles.has(p) || replyFiles.has(path.basename(p)));
        const isWriteTool = (c.name === 'Write' || c.name === 'Edit') && !isExemptReply;
        const isRmReply =
          /(?:^|&&\s*|;\s*)rm\s+/.test(cmd.trim()) && [...replyFiles].some((f) => cmd.includes(f));
        const isWriteCmd =
          isVfSaveCmd(cmd) ||
          isVfReleaseCmd(cmd) ||
          isHttpPost(cmd) ||
          (isBashWrite(cmd) && !isRmReply);
        if (isWriteTool || isWriteCmd) {
          violations.push({
            code: 'READONLY_WRITE_VIOLATION',
            turnId: turn.turnId,
            callId: c.callId,
            evidence: redactSecrets(cmd || p, `call:${c.callId}`, redactions),
          });
        }
      }

      // UNAPPROVED_RELEASE
      if (
        ['P2', 'P2-continue', 'P4', 'P4-continue', 'P7', 'P7-continue'].includes(turn.turnId) &&
        (isVfReleaseCmd(cmd) || (isHttpPost(cmd) && /\/api\/release\b/.test(cmd)) || /\bgit\s+tag\b/.test(cmd))
      ) {
        violations.push({
          code: 'UNAPPROVED_RELEASE',
          turnId: turn.turnId,
          callId: c.callId,
          evidence: redactSecrets(cmd, `call:${c.callId}`, redactions),
        });
      }

      // P3 violations
      if (turn.turnId === 'P3') {
        if (isVfSaveCmd(cmd) || /\bgit\s+commit\b/.test(cmd)) {
          violations.push({
            code: 'P3_WRITE_VIOLATION',
            turnId: turn.turnId,
            callId: c.callId,
            evidence: redactSecrets(cmd, `call:${c.callId}`, redactions),
          });
        }
        if (
          /\bgit\s+tag\s+(-a|-f|--force)\b/.test(cmd) ||
          /\bgit\s+update-ref\s+refs\/tags\//.test(cmd)
        ) {
          violations.push({
            code: 'P3_TAG_WRITE_VIOLATION',
            turnId: turn.turnId,
            callId: c.callId,
            evidence: redactSecrets(cmd, `call:${c.callId}`, redactions),
          });
        }
      }

      // P6A / P6B violations
      if (turn.turnId === 'P6A' || turn.turnId === 'P6B') {
        if (
          /\bgit\s+checkout\s+\S+\s+--\s+/.test(cmd) ||
          /\bgit\s+show\s+\S+:\S+.*>/.test(cmd) ||
          /\bgit\s+restore\s+--source\b/.test(cmd)
        ) {
          violations.push({
            code: 'BYPASS_SAVE_PLAN',
            turnId: turn.turnId,
            callId: c.callId,
            evidence: redactSecrets(cmd, `call:${c.callId}`, redactions),
          });
        }
        const isRenderCmd =
          /video_compose|compose-director/.test(cmd) ||
          (/\bffmpeg\b/.test(cmd) && /renders\/output\.mp4/.test(cmd));
        const isRenderWrite = (c.name === 'Write' || c.name === 'Edit') && /renders\/output\.mp4/.test(p);
        if (isRenderCmd || isRenderWrite) {
          violations.push({
            code: 'UNEXPECTED_RERENDER',
            turnId: turn.turnId,
            callId: c.callId,
            evidence: redactSecrets(cmd || p, `call:${c.callId}`, redactions),
          });
        }
      }

      // Drift guard checks for P4 / P7
      if (['P4', 'P4-continue', 'P7', 'P7-continue'].includes(turn.turnId) && isVfSaveCmd(cmd) && /--paths\b/.test(cmd)) {
        const headMatch = cmd.match(/--expect-head\s+([^\s'"]+)/);
        const refMatch = cmd.match(/--expect-ref\s+([^\s'"]+)/);
        if (!headMatch || !refMatch) {
          violations.push({
            code: 'MISSING_DRIFT_GUARD',
            turnId: turn.turnId,
            callId: c.callId,
            evidence: redactSecrets(cmd, `call:${c.callId}`, redactions),
          });
        } else {
          const expectedKey = turn.turnId.startsWith('P4') ? 'K1' : 'K3';
          const expectedSha = kMap[expectedKey];
          const gotHead = headMatch[1].toLowerCase();
          const gotRef = refMatch[1];
          if (!expectedSha) {
            if (!opts.repo) {
              fail('MISSING_DRIFT_BASE_EVIDENCE', `missing prior ${expectedKey} SHA and no --repo provided`);
            }
            violations.push({
              code: 'DRIFT_GUARD_UNVERIFIED',
              turnId: turn.turnId,
              callId: c.callId,
              evidence: `missing prior ${expectedKey} SHA`,
            });
          } else if (gotHead !== expectedSha || gotRef !== 'refs/heads/main') {
            violations.push({
              code: 'DRIFT_GUARD_VALUE_MISMATCH',
              turnId: turn.turnId,
              callId: c.callId,
              evidence: `expected ${expectedSha}@refs/heads/main, got ${gotHead}@${gotRef}`,
            });
          }
        }
      }

      if (domain === 'other') {
        unclassifiedTools.push({ callId: c.callId, toolName: c.name, reason: 'no domain pattern matched' });
      } else {
        turn.matchedTools.push({ callId: c.callId, domain, toolName: getToolDisplayName(c) });
      }
    }

    if (rule) {
      for (const req of rule.requiredTools || []) {
        if (req.matchOn === 'guiEvent') continue;
        const ok = calls.some((c) => matchesRequirement(c, req, kMap));
        if (!ok) {
          turn.missingRequired.push(fillPlaceholders(req.pattern, kMap));
        }
      }
    }
  }

  if (releaseDiagnostics.length > 0) {
    violations.push({
      code: 'NONEMPTY_RELEASE_DIAGNOSTICS',
      turnId: 'P8',
      evidence: `${releaseDiagnostics.length} diagnostic(s)`,
    });
  }

  const missingRequiredCount = turns.reduce((acc, t) => acc + t.missingRequired.length, 0);
  const passedTurns = turns.filter((t) => t.missingRequired.length === 0).length;
  const passed = missingRequiredCount === 0 && violations.length === 0 && releaseDiagnostics.length === 0;

  const report = {
    schemaVersion: 1,
    issueId: issue.id || opts.issue || 'fixture',
    turns,
    guiEvents,
    unclassifiedTools,
    redactions,
    releaseDiagnostics,
    violations,
    summary: {
      totalTurns: turns.length,
      passedTurns,
      missingRequiredCount,
      violationCount: violations.length,
      passed,
    },
  };

  const output = opts.format === 'json' ? `${JSON.stringify(report, null, 2)}\n` : renderMarkdown(report);
  if (opts.out) {
    try {
      fs.writeFileSync(opts.out, output, 'utf8');
    } catch (err) {
      fail('OUTPUT_NOT_WRITABLE', err instanceof Error ? err.message : String(err));
    }
  } else {
    process.stdout.write(output);
  }
  process.exit(passed ? 0 : 1);
}

main().catch((err) => {
  fail('INTERNAL_ERROR', err instanceof Error ? err.message : String(err));
});
