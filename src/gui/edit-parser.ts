import { VideoFlowError } from '../errors.js';
import type { IncrementalEditRequest } from '../types.js';

export interface StoryboardShotRef {
  index: number; // 1-based displayed order
  id: string;
  visual: string;
  narration: string;
}

export interface ParsedShotVisualEdit {
  shotId: string;
  shotIndex: number;
  field: 'visual';
  before: string;
  after: string;
  edit: IncrementalEditRequest;
}

const CHINESE_DIGITS: Record<string, number> = {
  零: 0,
  一: 1,
  二: 2,
  两: 2,
  三: 3,
  四: 4,
  五: 5,
  六: 6,
  七: 7,
  八: 8,
  九: 9,
};

const ENGLISH_ORDINALS: Record<string, number> = {
  first: 1,
  second: 2,
  third: 3,
  fourth: 4,
  fifth: 5,
  sixth: 6,
  seventh: 7,
  eighth: 8,
  ninth: 9,
  tenth: 10,
};

function parseChineseNumber(raw: string): number | null {
  const trimmed = raw.trim();
  if (/^\d+$/.test(trimmed)) {
    const n = Number.parseInt(trimmed, 10);
    return Number.isSafeInteger(n) && n >= 1 ? n : null;
  }
  if (trimmed === '十') {
    return 10;
  }
  if (trimmed.length === 1) {
    return CHINESE_DIGITS[trimmed] ?? null;
  }
  const tenIdx = trimmed.indexOf('十');
  if (tenIdx !== -1) {
    const left = trimmed.slice(0, tenIdx);
    const right = trimmed.slice(tenIdx + 1);
    const tens = left.length === 0 ? 1 : (CHINESE_DIGITS[left] ?? -1);
    const ones = right.length === 0 ? 0 : (CHINESE_DIGITS[right] ?? -1);
    if (tens >= 1 && ones >= 0) {
      return tens * 10 + ones;
    }
    return null;
  }
  return null;
}

const MULTI_TARGET_PATTERNS: RegExp[] = [
  /(?:所有|全部|每个|各个|全部的|所有的)\s*(?:镜头|画面|分镜|场景)/i,
  /\b(?:all|every|each|both|multiple)\s+(?:shots?|scenes?)\b/i,
  /(?:第\s*[一二两三四五六七八九十\d]+\s*[和与及、,，到至-]\s*第?\s*[一二两三四五六七八九十\d]+)\s*(?:个)?(?:镜头|分镜|场景)?/i,
  /(?:镜头|分镜|场景)\s*[一二两三四五六七八九十\d]+\s*[和与及、,，到至-]\s*(?:镜头|分镜|场景)?\s*[一二两三四五六七八九十\d]+/i,
  /\bshots?\s*\d+\s*(?:and|&|,|-|to)\s*(?:shot\s*)?\d+\b/i,
];

const UNSUPPORTED_FIELD_PATTERNS: Array<{ pattern: RegExp; label: string }> = [
  { pattern: /(?:旁白|台词|解说|配音|语音|字幕|文案|\b(?:narration|voiceover|voice|audio|caption|subtitle)s?\b)/i, label: 'narration/voice/captions' },
  { pattern: /(?:背景音乐|配乐|音乐|\b(?:bgm|music|soundtrack)\b)/i, label: 'music' },
  { pattern: /(?:时长|秒数|延长|缩短|\bduration\b|\bseconds\b|\b\d+\s*(?:seconds?|secs?|ms)\b|\bms\b)/i, label: 'duration' },
  { pattern: /(?:删除|移除|新增|添加|插入|调换|交换|重排|排序|顺序|\b(?:delete|remove|add\s+shot|insert|reorder|swap)\b)/i, label: 'shot structure/order' },
];

interface TargetMatch {
  kind: 'index' | 'id';
  value: number | string;
  raw: string;
}

function extractTargets(instruction: string): { targets: TargetMatch[]; remainder: string } {
  const targets: TargetMatch[] = [];
  let remainder = instruction;

  // Match explicit scene/shot IDs like scene_03 or shot_03
  const idRegex = /\b((?:scene|shot)[_-]\d+)\b/gi;
  for (const match of instruction.matchAll(idRegex)) {
    const id = match[1];
    if (id) {
      targets.push({ kind: 'id', value: id, raw: match[0] });
    }
  }
  remainder = remainder.replace(idRegex, ' ');

  // Match Chinese ordinals: 第三镜头, 第3个镜头, 镜头3, 镜头三
  const zhOrdinalRegex = /(?:第\s*([一二两三四五六七八九十\d]+)\s*(?:个)?\s*(?:镜头|分镜|场景)|(?:镜头|分镜|场景)\s*([一二两三四五六七八九十\d]+))/g;
  for (const match of instruction.matchAll(zhOrdinalRegex)) {
    const numStr = match[1] ?? match[2] ?? '';
    const parsed = parseChineseNumber(numStr);
    if (parsed !== null) {
      targets.push({ kind: 'index', value: parsed, raw: match[0] });
    } else {
      throw new VideoFlowError(
        `Invalid shot reference "${match[0]}".`,
        4,
        'VALIDATION',
      );
    }
  }
  remainder = remainder.replace(zhOrdinalRegex, ' ');

  // Match English ordinals/numbers: "shot 3", "scene 3", "third shot", "3rd shot"
  const enNumRegex = /\b(?:shot|scene)\s*#?\s*(\d+)\b/gi;
  for (const match of instruction.matchAll(enNumRegex)) {
    const parsed = Number.parseInt(match[1] ?? '', 10);
    if (Number.isSafeInteger(parsed) && parsed >= 1) {
      targets.push({ kind: 'index', value: parsed, raw: match[0] });
    }
  }
  remainder = remainder.replace(enNumRegex, ' ');

  const enOrdRegex = /\b(first|second|third|fourth|fifth|sixth|seventh|eighth|ninth|tenth)\s+(?:shot|scene)\b/gi;
  for (const match of instruction.matchAll(enOrdRegex)) {
    const key = (match[1] ?? '').toLowerCase();
    const parsed = ENGLISH_ORDINALS[key];
    if (parsed !== undefined) {
      targets.push({ kind: 'index', value: parsed, raw: match[0] });
    }
  }
  remainder = remainder.replace(enOrdRegex, ' ');

  return { targets, remainder };
}

function extractVisualChange(remainder: string): string {
  let text = remainder.trim();
  // Strip leading connectors/verbs in Chinese and English
  text = text
    .replace(/^(?:的)?\s*(?:画面|视觉|风格|场景)?\s*(?:改为|改成|修改为|修改成|换成|换为|变成|变为|调整为|调整成|设为|设置为|改成是|改为是)\s*/i, '')
    .replace(/^(?:change|update|set|make|turn|switch|edit)\s+(?:the\s+)?(?:visual|image|scene|style|look)?\s*(?:to|into|as|:)?\s*/i, '')
    .replace(/^(?:to|into|:|：)\s*/i, '')
    .replace(/[。！!?.]+$/g, '')
    .trim();
  return text;
}

export function parseNaturalLanguageShotEdit(params: {
  instruction: string;
  selectedShotId?: string;
  shots: StoryboardShotRef[];
}): ParsedShotVisualEdit {
  const instruction = params.instruction.trim();
  if (instruction.length === 0) {
    throw new VideoFlowError('Edit instruction is required.', 4, 'VALIDATION');
  }
  if (params.shots.length === 0) {
    throw new VideoFlowError('Storyboard has no shots to edit.', 4, 'VALIDATION');
  }

  for (const pattern of MULTI_TARGET_PATTERNS) {
    if (pattern.test(instruction)) {
      throw new VideoFlowError(
        'Ambiguous or multi-shot instruction: only a single shot visual edit is supported per confirmation.',
        4,
        'VALIDATION',
      );
    }
  }

  for (const { pattern, label } of UNSUPPORTED_FIELD_PATTERNS) {
    if (pattern.test(instruction)) {
      throw new VideoFlowError(
        `Unsupported edit field (${label}): natural language GUI edits currently support only a single shot's visual description.`,
        4,
        'VALIDATION',
      );
    }
  }

  const { targets, remainder } = extractTargets(instruction);
  if (targets.length > 1) {
    throw new VideoFlowError(
      'Ambiguous instruction: multiple shots were referenced. Specify exactly one shot.',
      4,
      'VALIDATION',
    );
  }

  let selectedShot: StoryboardShotRef | undefined;
  if (params.selectedShotId !== undefined && params.selectedShotId.trim().length > 0) {
    const trimmedId = params.selectedShotId.trim();
    selectedShot = params.shots.find((s) => s.id === trimmedId);
    if (!selectedShot) {
      throw new VideoFlowError(
        `Unknown shot id "${trimmedId}".`,
        4,
        'VALIDATION',
      );
    }
  }

  let targetShot: StoryboardShotRef | undefined;
  const parsedTarget = targets[0];
  if (parsedTarget) {
    if (parsedTarget.kind === 'id') {
      targetShot = params.shots.find(
        (s) => s.id.toLowerCase() === String(parsedTarget.value).toLowerCase(),
      );
      if (!targetShot) {
        throw new VideoFlowError(
          `Unknown shot id "${String(parsedTarget.value)}".`,
          4,
          'VALIDATION',
        );
      }
    } else {
      const idx = Number(parsedTarget.value);
      targetShot = params.shots.find((s) => s.index === idx);
      if (!targetShot) {
        throw new VideoFlowError(
          `Shot index ${idx} is out of range (storyboard has ${params.shots.length} shots).`,
          4,
          'VALIDATION',
        );
      }
    }

    if (selectedShot && selectedShot.id !== targetShot.id) {
      throw new VideoFlowError(
        `Conflicting shot selection: instruction targets ${targetShot.id} (shot ${targetShot.index}) while selected shot is ${selectedShot.id} (shot ${selectedShot.index}).`,
        4,
        'VALIDATION',
      );
    }
  } else if (selectedShot) {
    targetShot = selectedShot;
  } else {
    throw new VideoFlowError(
      'Ambiguous instruction: specify a shot (e.g. "第三镜头改为夜景") or select a shot first.',
      4,
      'VALIDATION',
    );
  }

  const nextVisual = extractVisualChange(remainder);
  if (nextVisual.length === 0) {
    throw new VideoFlowError(
      'Could not parse a visual change from the instruction. Example: "第三镜头改为夜景".',
      4,
      'VALIDATION',
    );
  }

  return {
    shotId: targetShot.id,
    shotIndex: targetShot.index,
    field: 'visual',
    before: targetShot.visual,
    after: nextVisual,
    edit: {
      shots: [{ id: targetShot.id, visual: nextVisual }],
    },
  };
}
