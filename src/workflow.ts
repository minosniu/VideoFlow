import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fromMarkdown } from 'mdast-util-from-markdown';
import picomatch from 'picomatch';
import { parseDocument } from 'yaml';
import { GitError, InvalidPathError, WorkflowParseError } from './errors.js';
import {
  STAGE_ID_PATTERN,
  assertGitCommitSha,
  assertPosixRelativePath,
  assertStageId,
  assertWorkflowId,
} from './paths.js';
import type {
  StageContract,
  StageOutputCheckResult,
  WorkflowRuntime,
  WorkflowSpec,
  WorkflowStage,
} from './types.js';

const WORKFLOWS_DIR = 'workflows';
const WORKFLOW_EXT = '.wf.md';
const STAGE_HEADING = /^Stage:\s+(.+)$/;
const FRONTMATTER = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/;

interface MdNode {
  type: string;
  depth?: number;
  lang?: string | null;
  meta?: string | null;
  value?: string;
  children?: MdNode[];
  position?: {
    start: { line: number; offset?: number };
    end: { line: number; offset?: number };
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function lineOf(node: MdNode, lineOffset: number): number {
  const raw = node.position?.start.line;
  if (typeof raw !== 'number') {
    return Math.max(1, lineOffset + 1);
  }
  return raw + lineOffset;
}

function nodeText(node: MdNode): string {
  if (typeof node.value === 'string') {
    return node.value;
  }
  if (!node.children) {
    return '';
  }
  return node.children.map(nodeText).join('');
}

function headingText(node: MdNode): string {
  return nodeText(node).replace(/\s+/g, ' ').trim();
}

function isYamlContract(node: MdNode): boolean {
  if (node.type !== 'code') {
    return false;
  }
  const lang = (node.lang ?? '').trim().toLowerCase();
  const meta = (node.meta ?? '').trim().toLowerCase();
  if (lang === 'yaml' && meta === 'contract') {
    return true;
  }
  return `${lang} ${meta}`.trim() === 'yaml contract';
}

function splitFrontmatter(raw: string): {
  yamlText: string;
  body: string;
  yamlLineOffset: number;
  bodyLineOffset: number;
} {
  const match = FRONTMATTER.exec(raw);
  if (!match || match.index !== 0) {
    throw new WorkflowParseError(
      'Workflow must start with YAML frontmatter delimited by ---.',
      1,
    );
  }
  const yamlText = match[1] ?? '';
  const body = raw.slice(match[0].length);
  const yamlLineOffset = 1;
  const bodyLineOffset = (match[0].match(/\n/g) ?? []).length;
  return { yamlText, body, yamlLineOffset, bodyLineOffset };
}

function yamlErrorLine(
  err: { linePos?: Array<{ line: number }> },
  lineOffset: number,
  fallbackLine: number,
): number {
  const line = err.linePos?.[0]?.line;
  if (typeof line === 'number') {
    return line + lineOffset;
  }
  return fallbackLine;
}

function parseFrontmatter(
  yamlText: string,
  yamlLineOffset: number,
): {
  name: string;
  description: string;
  runtime?: WorkflowRuntime;
  openmontage_pipeline?: string;
  defaults: { snapshot?: boolean; budget_hint_usd?: number };
} {
  const doc = parseDocument(yamlText);
  const firstError = doc.errors[0];
  if (firstError) {
    throw new WorkflowParseError(
      `Invalid YAML frontmatter: ${firstError.message}`,
      yamlErrorLine(firstError, yamlLineOffset, 1),
    );
  }
  const data: unknown = doc.toJS();
  if (!isRecord(data)) {
    throw new WorkflowParseError(
      'YAML frontmatter must be a mapping with name and description.',
      1 + yamlLineOffset,
    );
  }
  if (typeof data.name !== 'string' || data.name.trim().length === 0) {
    throw new WorkflowParseError(
      'Frontmatter must include a non-empty "name" string.',
      1 + yamlLineOffset,
    );
  }
  if (typeof data.description !== 'string' || data.description.trim().length === 0) {
    throw new WorkflowParseError(
      'Frontmatter must include a non-empty "description" string.',
      1 + yamlLineOffset,
    );
  }

  const defaults: { snapshot?: boolean; budget_hint_usd?: number } = {};
  if (data.defaults !== undefined) {
    if (!isRecord(data.defaults)) {
      throw new WorkflowParseError(
        'Frontmatter "defaults" must be a mapping.',
        1 + yamlLineOffset,
      );
    }
    if (data.defaults.snapshot !== undefined) {
      if (typeof data.defaults.snapshot !== 'boolean') {
        throw new WorkflowParseError(
          'Frontmatter defaults.snapshot must be a boolean.',
          1 + yamlLineOffset,
        );
      }
      defaults.snapshot = data.defaults.snapshot;
    }
    if (data.defaults.budget_hint_usd !== undefined) {
      if (typeof data.defaults.budget_hint_usd !== 'number') {
        throw new WorkflowParseError(
          'Frontmatter defaults.budget_hint_usd must be a number.',
          1 + yamlLineOffset,
        );
      }
      defaults.budget_hint_usd = data.defaults.budget_hint_usd;
    }
  }

  let runtime: WorkflowRuntime | undefined;
  if (data.runtime !== undefined) {
    if (data.runtime !== 'openmontage' && data.runtime !== 'local' && data.runtime !== 'manual') {
      throw new WorkflowParseError(
        'Frontmatter "runtime" must be "openmontage", "local", or "manual".',
        1 + yamlLineOffset,
      );
    }
    runtime = data.runtime;
  }

  let openmontage_pipeline: string | undefined;
  if (data.openmontage_pipeline !== undefined) {
    if (typeof data.openmontage_pipeline !== 'string' || data.openmontage_pipeline.trim().length === 0) {
      throw new WorkflowParseError(
        'Frontmatter "openmontage_pipeline" must be a non-empty string when present.',
        1 + yamlLineOffset,
      );
    }
    openmontage_pipeline = data.openmontage_pipeline.trim();
  }

  return {
    name: data.name.trim(),
    description: data.description.trim(),
    ...(runtime !== undefined ? { runtime } : {}),
    ...(openmontage_pipeline !== undefined ? { openmontage_pipeline } : {}),
    defaults,
  };
}

function parseContract(
  yamlText: string,
  line: number,
  defaults: { snapshot?: boolean; budget_hint_usd?: number },
): StageContract {
  const doc = parseDocument(yamlText);
  const firstError = doc.errors[0];
  if (firstError) {
    throw new WorkflowParseError(
      `Invalid yaml contract: ${firstError.message}`,
      yamlErrorLine(firstError, line, line),
    );
  }
  const data: unknown = doc.toJS();
  if (!isRecord(data)) {
    throw new WorkflowParseError('yaml contract must be a mapping.', line);
  }

  if (!Array.isArray(data.outputs) || data.outputs.length === 0) {
    throw new WorkflowParseError(
      'yaml contract must include a non-empty "outputs" list.',
      line,
    );
  }
  const outputs: string[] = [];
  for (const item of data.outputs) {
    if (typeof item !== 'string' || item.trim().length === 0) {
      throw new WorkflowParseError(
        'yaml contract "outputs" must be a list of non-empty strings.',
        line,
      );
    }
    try {
      outputs.push(assertPosixRelativePath(item.trim()));
    } catch (err) {
      const reason = err instanceof InvalidPathError ? err.message : String(err);
      throw new WorkflowParseError(
        `yaml contract output path is invalid: ${item}. ${reason}`,
        line,
      );
    }
  }

  if (data.gate !== 'auto' && data.gate !== 'human') {
    throw new WorkflowParseError(
      'yaml contract "gate" must be "auto" or "human".',
      line,
    );
  }

  let snapshot: boolean;
  if (data.snapshot === undefined) {
    snapshot = defaults.snapshot ?? true;
  } else if (typeof data.snapshot === 'boolean') {
    snapshot = data.snapshot;
  } else {
    throw new WorkflowParseError(
      'yaml contract "snapshot" must be a boolean when present.',
      line,
    );
  }

  let tools: string[] = [];
  if (data.tools !== undefined) {
    if (
      !Array.isArray(data.tools) ||
      !data.tools.every((tool): tool is string => typeof tool === 'string')
    ) {
      throw new WorkflowParseError(
        'yaml contract "tools" must be a list of strings when present.',
        line,
      );
    }
    tools = data.tools.map((tool) => tool.trim()).filter((tool) => tool.length > 0);
  }

  let openmontage_stage: string | undefined;
  if (data.openmontage_stage !== undefined) {
    if (typeof data.openmontage_stage !== 'string' || data.openmontage_stage.trim().length === 0) {
      throw new WorkflowParseError(
        'yaml contract "openmontage_stage" must be a non-empty string when present.',
        line,
      );
    }
    openmontage_stage = data.openmontage_stage.trim();
  }

  let skill: string | undefined;
  if (data.skill !== undefined) {
    if (typeof data.skill !== 'string' || data.skill.trim().length === 0) {
      throw new WorkflowParseError(
        'yaml contract "skill" must be a non-empty string when present.',
        line,
      );
    }
    try {
      skill = assertPosixRelativePath(data.skill.trim());
    } catch (err) {
      const reason = err instanceof InvalidPathError ? err.message : String(err);
      throw new WorkflowParseError(
        `yaml contract skill path is invalid: ${data.skill}. ${reason}`,
        line,
      );
    }
  }

  return {
    outputs,
    gate: data.gate,
    snapshot,
    tools,
    ...(openmontage_stage !== undefined ? { openmontage_stage } : {}),
    ...(skill !== undefined ? { skill } : {}),
  };
}

function sliceSection(body: string, nodes: MdNode[]): string {
  const first = nodes[0];
  const last = nodes[nodes.length - 1];
  if (!first || !last) {
    return '';
  }
  const start = first.position?.start.offset;
  const end = last.position?.end.offset;
  if (typeof start === 'number' && typeof end === 'number') {
    return body.slice(start, end).trim();
  }
  return nodes.map(nodeText).join('\n\n').trim();
}

interface StageAcc {
  id: string;
  line: number;
  contracts: MdNode[];
  instructionsNodes: MdNode[];
  constraintsNodes: MdNode[];
  currentH3: 'instructions' | 'constraints' | null;
}

function parseBody(
  body: string,
  bodyLineOffset: number,
  defaults: { snapshot?: boolean; budget_hint_usd?: number },
): { overview: string; stages: WorkflowStage[] } {
  const tree = fromMarkdown(body) as MdNode;
  const children = tree.children ?? [];

  let overviewNodes: MdNode[] = [];
  let seenOverview = false;
  let inOverview = false;
  const stages: StageAcc[] = [];
  const seenIds = new Set<string>();
  let current: StageAcc | null = null;

  for (const child of children) {
    if (child.type === 'heading' && child.depth === 2) {
      const text = headingText(child);
      const stageMatch = STAGE_HEADING.exec(text);
      if (text === 'Overview') {
        if (seenOverview) {
          throw new WorkflowParseError(
            'Duplicate "## Overview" heading.',
            lineOf(child, bodyLineOffset),
          );
        }
        if (stages.length > 0) {
          throw new WorkflowParseError(
            '"## Overview" must appear before any stage.',
            lineOf(child, bodyLineOffset),
          );
        }
        seenOverview = true;
        inOverview = true;
        current = null;
        continue;
      }
      if (!stageMatch) {
        throw new WorkflowParseError(
          `Unauthorized H2 heading "${text}". Only "## Overview" and "## Stage: <stage-id>" are allowed.`,
          lineOf(child, bodyLineOffset),
        );
      }
      const stageId = (stageMatch[1] ?? '').trim();
      if (!STAGE_ID_PATTERN.test(stageId)) {
        try {
          assertStageId(stageId);
        } catch {
          throw new WorkflowParseError(
            `Invalid stage id "${stageId}". Use lowercase letters, digits, and internal hyphens only.`,
            lineOf(child, bodyLineOffset),
          );
        }
      }
      if (seenIds.has(stageId)) {
        throw new WorkflowParseError(
          `Duplicate stage id "${stageId}".`,
          lineOf(child, bodyLineOffset),
        );
      }
      seenIds.add(stageId);
      inOverview = false;
      current = {
        id: stageId,
        line: lineOf(child, bodyLineOffset),
        contracts: [],
        instructionsNodes: [],
        constraintsNodes: [],
        currentH3: null,
      };
      stages.push(current);
      continue;
    }

    if (child.type === 'heading' && child.depth === 3) {
      if (!current) {
        throw new WorkflowParseError(
          'H3 headings are only allowed inside a stage.',
          lineOf(child, bodyLineOffset),
        );
      }
      const text = headingText(child);
      if (text === 'Instructions') {
        current.currentH3 = 'instructions';
        continue;
      }
      if (text === 'Constraints') {
        current.currentH3 = 'constraints';
        continue;
      }
      throw new WorkflowParseError(
        `Unauthorized H3 heading "${text}". Only "### Instructions" and "### Constraints" are allowed.`,
        lineOf(child, bodyLineOffset),
      );
    }

    if (child.type === 'heading') {
      throw new WorkflowParseError(
        `Unauthorized heading level ${child.depth ?? '?'}.`,
        lineOf(child, bodyLineOffset),
      );
    }

    if (isYamlContract(child)) {
      if (!current) {
        throw new WorkflowParseError(
          'yaml contract blocks are only allowed inside a stage.',
          lineOf(child, bodyLineOffset),
        );
      }
      current.contracts.push(child);
      continue;
    }

    if (inOverview) {
      overviewNodes.push(child);
      continue;
    }
    if (current?.currentH3 === 'instructions') {
      current.instructionsNodes.push(child);
    } else if (current?.currentH3 === 'constraints') {
      current.constraintsNodes.push(child);
    }
  }

  if (stages.length === 0) {
    throw new WorkflowParseError(
      'Workflow must declare at least one "## Stage: <stage-id>" heading.',
      Math.max(1, bodyLineOffset + 1),
    );
  }

  const parsedStages: WorkflowStage[] = stages.map((stage) => {
    if (stage.contracts.length === 0) {
      throw new WorkflowParseError(
        `Stage "${stage.id}" must contain exactly one yaml contract block.`,
        stage.line,
      );
    }
    if (stage.contracts.length > 1) {
      const extra = stage.contracts[1];
      throw new WorkflowParseError(
        `Stage "${stage.id}" must contain exactly one yaml contract block.`,
        extra ? lineOf(extra, bodyLineOffset) : stage.line,
      );
    }
    const contractNode = stage.contracts[0];
    if (!contractNode) {
      throw new WorkflowParseError(
        `Stage "${stage.id}" must contain exactly one yaml contract block.`,
        stage.line,
      );
    }
    const contract = parseContract(
      contractNode.value ?? '',
      lineOf(contractNode, bodyLineOffset),
      defaults,
    );
    return {
      id: stage.id,
      contract,
      instructions: sliceSection(body, stage.instructionsNodes),
      constraints: sliceSection(body, stage.constraintsNodes),
    };
  });

  return {
    overview: sliceSection(body, overviewNodes),
    stages: parsedStages,
  };
}

export function parseWorkflow(workflowId: string, rawMarkdown: string): WorkflowSpec {
  assertWorkflowId(workflowId);
  const { yamlText, body, yamlLineOffset, bodyLineOffset } =
    splitFrontmatter(rawMarkdown);
  const frontmatter = parseFrontmatter(yamlText, yamlLineOffset);
  const { overview, stages } = parseBody(body, bodyLineOffset, frontmatter.defaults);
  return {
    id: workflowId,
    name: frontmatter.name,
    description: frontmatter.description,
    ...(frontmatter.runtime !== undefined ? { runtime: frontmatter.runtime } : {}),
    ...(frontmatter.openmontage_pipeline !== undefined
      ? { openmontage_pipeline: frontmatter.openmontage_pipeline }
      : {}),
    defaults: frontmatter.defaults,
    overview,
    stages,
  };
}

export function workflowRelPath(workflowId: string): string {
  assertWorkflowId(workflowId);
  return `${WORKFLOWS_DIR}/${workflowId}${WORKFLOW_EXT}`;
}

export function gitExec(repoDir: string, args: readonly string[]): string {
  try {
    return execFileSync('git', args, {
      cwd: repoDir,
      encoding: 'utf8',
      maxBuffer: 20 * 1024 * 1024,
      windowsHide: true,
    }).replace(/\n$/, '');
  } catch (cause) {
    const err = cause as NodeJS.ErrnoException & {
      stderr?: Buffer | string;
      status?: number | null;
    };
    const stderr =
      typeof err.stderr === 'string'
        ? err.stderr
        : Buffer.isBuffer(err.stderr)
          ? err.stderr.toString('utf8')
          : err.message;
    throw new GitError(
      `git ${args.join(' ')} failed: ${stderr.trim() || err.message}`,
      { cause },
    );
  }
}

export function listWorkflows(repoDir: string): WorkflowSpec[] {
  const dir = path.join(repoDir, WORKFLOWS_DIR);
  if (!fs.existsSync(dir)) {
    return [];
  }
  const names = fs
    .readdirSync(dir)
    .filter((name) => name.endsWith(WORKFLOW_EXT))
    .sort();
  const specs: WorkflowSpec[] = [];
  for (const name of names) {
    const id = name.slice(0, -WORKFLOW_EXT.length);
    try {
      assertWorkflowId(id);
    } catch {
      continue;
    }
    const raw = fs.readFileSync(path.join(dir, name), 'utf8');
    specs.push(parseWorkflow(id, raw));
  }
  return specs;
}

export function resolveWorkflowCommit(repoDir: string, workflowId: string): string {
  const rel = workflowRelPath(workflowId);
  const sha = gitExec(repoDir, ['rev-parse', 'HEAD']);
  gitExec(repoDir, ['cat-file', '-e', `${sha}:${rel}`]);
  return sha;
}

export function assertWorkflowMatchesHead(repoDir: string, workflowId: string): string {
  const rel = workflowRelPath(workflowId);
  const abs = path.join(repoDir, rel);
  if (!fs.existsSync(abs)) {
    throw new GitError(`Workflow file ${rel} does not exist in workspace.`);
  }
  const sha = gitExec(repoDir, ['rev-parse', 'HEAD']);
  let headRaw: string;
  try {
    headRaw = gitExec(repoDir, ['show', `${sha}:${rel}`]);
  } catch (cause) {
    throw new GitError(
      `Workflow ${rel} is not committed in HEAD. Commit ${rel} before creating a project.`,
      { cause },
    );
  }
  const worktreeRaw = fs.readFileSync(abs, 'utf8').replace(/\n$/, '');
  if (worktreeRaw !== headRaw) {
    throw new GitError(
      `Workflow ${rel} has uncommitted changes that differ from HEAD. Commit ${rel} before creating a project.`,
    );
  }
  return sha;
}

export function loadWorkflowAtCommit(
  repoDir: string,
  workflowId: string,
  commitSha: string,
): WorkflowSpec {
  assertGitCommitSha(commitSha);
  const rel = workflowRelPath(workflowId);
  const raw = gitExec(repoDir, ['show', `${commitSha}:${rel}`]);
  return parseWorkflow(workflowId, raw);
}

function posixRelFromRoot(root: string, abs: string): string {
  return path.relative(root, abs).split(path.sep).join('/');
}

export function listProjectFiles(projectDir: string): string[] {
  if (!fs.existsSync(projectDir)) {
    return [];
  }
  const out: string[] = [];
  const stack = [projectDir];
  while (stack.length > 0) {
    const dir = stack.pop();
    if (dir === undefined) {
      continue;
    }
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      if (
        ent.name === '.git' ||
        ent.name === '.vf' ||
        ent.name === 'node_modules'
      ) {
        continue;
      }
      const abs = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        stack.push(abs);
        continue;
      }
      if (ent.isFile()) {
        const rel = posixRelFromRoot(projectDir, abs);
        if (rel.length > 0 && !rel.startsWith('..')) {
          out.push(rel);
        }
      }
    }
  }
  return out.sort();
}

export function checkStageOutputs(
  projectDir: string,
  stage: WorkflowStage,
): StageOutputCheckResult {
  const files = listProjectFiles(projectDir);
  const checks = stage.contract.outputs.map((pattern) => {
    const isMatch = picomatch(pattern, { dot: false, windows: false });
    const matched = files.filter((file) => isMatch(file)).sort();
    return { pattern, matched, missing: matched.length === 0 };
  });
  return {
    satisfied: checks.every((check) => !check.missing),
    checks,
  };
}
