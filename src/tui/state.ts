import type {
  AssetDiffEntry,
  CasDigest,
  CheckoutPlan,
  ProjectStateView,
} from '../types.js';

export const MAX_LOG_LINES = 1000;
export const ESC_FLUSH_MS = 50;

export type StageProgressStatus = 'done' | 'active' | 'pending';

export interface TuiStageProgress {
  id: string;
  gate: 'auto' | 'human';
  status: StageProgressStatus;
}

export interface TuiHeader {
  projectId: string;
  workflowId: string;
  workflowName: string;
  stages: TuiStageProgress[];
  headSnapshotId: string | null;
  agent: string;
  dirty: boolean;
  projectStatus: 'active' | 'completed';
}

export interface CheckoutRow {
  path: string;
  status: AssetDiffEntry['status'];
  currentDigest?: CasDigest;
  targetDigest?: CasDigest;
  keepCurrent: boolean;
}

export interface CheckoutPicker {
  rows: CheckoutRow[];
  cursor: number;
  exactAlign: boolean;
}

export interface CheckoutOverlay {
  targetSnapId: string;
  plan: CheckoutPlan;
  picker: CheckoutPicker;
  dirty: boolean;
}

export type TuiMode = 'normal' | 'checkout';

export interface TuiState {
  header: TuiHeader;
  logs: string[];
  logScroll: number;
  logColumn: number;
  input: string;
  statusLine: string;
  mode: TuiMode;
  running: boolean;
  quitRequested: boolean;
  checkout: CheckoutOverlay | null;
  knownAgents: string[];
}

export type ParsedInput =
  | { kind: 'empty' }
  | { kind: 'instruction'; text: string }
  | { kind: 'snap'; label: string }
  | { kind: 'snaps' }
  | { kind: 'checkout'; snapId: string }
  | { kind: 'next' }
  | { kind: 'agent'; name: string }
  | { kind: 'help' }
  | { kind: 'quit' }
  | { kind: 'invalid'; raw: string; reason: string };

export type TuiKey =
  | { type: 'char'; value: string }
  | { type: 'space' }
  | { type: 'enter' }
  | { type: 'backspace' }
  | { type: 'ctrl-c' }
  | { type: 'esc' }
  | { type: 'up' }
  | { type: 'down' }
  | { type: 'pgup' }
  | { type: 'pgdn' };

export type TuiAction =
  | { type: 'none' }
  | { type: 'submit'; text: string }
  | { type: 'quit' }
  | { type: 'abort' }
  | { type: 'checkout-confirm' }
  | { type: 'checkout-cancel' };

export function headerFromProjectState(
  view: ProjectStateView,
  agent: string,
): TuiHeader {
  const currentIndex = view.workflow.stages.findIndex(
    (stage) => stage.id === view.metadata.currentStage,
  );
  const completed = view.metadata.status === 'completed';
  return {
    projectId: view.metadata.id,
    workflowId: view.workflow.id,
    workflowName: view.workflow.name,
    stages: view.workflow.stages.map((stage, index) => {
      let status: StageProgressStatus = 'pending';
      if (completed || (currentIndex >= 0 && index < currentIndex)) {
        status = 'done';
      } else if (currentIndex >= 0 && index === currentIndex) {
        status = 'active';
      }
      return { id: stage.id, gate: stage.contract.gate, status };
    }),
    headSnapshotId: view.metadata.headSnapshotId,
    agent,
    dirty: view.dirty,
    projectStatus: view.metadata.status,
  };
}

export function createTuiState(options: {
  header: TuiHeader;
  knownAgents: string[];
  logs?: string[];
}): TuiState {
  return {
    header: options.header,
    logs: options.logs ? [...options.logs] : [''],
    logScroll: 0,
    logColumn: 0,
    input: '',
    statusLine: '',
    mode: 'normal',
    running: false,
    quitRequested: false,
    checkout: null,
    knownAgents: [...options.knownAgents],
  };
}

export function parseSlashCommand(raw: string): ParsedInput {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return { kind: 'empty' };
  }
  if (!trimmed.startsWith('/')) {
    return { kind: 'instruction', text: trimmed };
  }

  const withoutSlash = trimmed.slice(1);
  const space = withoutSlash.search(/\s/);
  const command = (space === -1 ? withoutSlash : withoutSlash.slice(0, space)).toLowerCase();
  const rest = space === -1 ? '' : withoutSlash.slice(space).trim();

  if (command.length === 0) {
    return { kind: 'invalid', raw: trimmed, reason: 'Missing command name.' };
  }

  switch (command) {
    case 'snap':
      if (rest.length === 0) {
        return { kind: 'invalid', raw: trimmed, reason: 'Usage: /snap <label>' };
      }
      return { kind: 'snap', label: rest };
    case 'snaps':
      if (rest.length > 0) {
        return { kind: 'invalid', raw: trimmed, reason: 'Usage: /snaps' };
      }
      return { kind: 'snaps' };
    case 'checkout':
      if (rest.length === 0) {
        return { kind: 'invalid', raw: trimmed, reason: 'Usage: /checkout <snap-id>' };
      }
      return { kind: 'checkout', snapId: rest.split(/\s+/)[0] ?? rest };
    case 'next':
      if (rest.length > 0) {
        return { kind: 'invalid', raw: trimmed, reason: 'Usage: /next' };
      }
      return { kind: 'next' };
    case 'agent':
      if (rest.length === 0) {
        return { kind: 'invalid', raw: trimmed, reason: 'Usage: /agent <name>' };
      }
      return { kind: 'agent', name: rest.split(/\s+/)[0] ?? rest };
    case 'help':
      if (rest.length > 0) {
        return { kind: 'invalid', raw: trimmed, reason: 'Usage: /help' };
      }
      return { kind: 'help' };
    case 'quit':
    case 'exit':
    case 'q':
      if (rest.length > 0) {
        return { kind: 'invalid', raw: trimmed, reason: 'Usage: /quit' };
      }
      return { kind: 'quit' };
    default:
      return {
        kind: 'invalid',
        raw: trimmed,
        reason: `Unknown command /${command}. Type /help.`,
      };
  }
}

export const HELP_TEXT = [
  'Commands:',
  '  /snap <label>       Create a snapshot',
  '  /snaps              List snapshots (marks HEAD)',
  '  /checkout <snap-id> Open asset checkout overlay',
  '  /next               Advance the current stage',
  '  /agent <name>       Switch Agent profile',
  '  /help               Show this help',
  '  /quit               Exit',
  'Type text and Enter to run the current stage.',
  'PgUp/PgDn scroll logs. Ctrl+C aborts a run or exits when idle.',
].join('\n');

function isLogPrintable(ch: string): boolean {
  if (ch === '\t') {
    return true;
  }
  const code = ch.codePointAt(0);
  if (code === undefined) {
    return false;
  }
  return code >= 0x20 && code !== 0x7f;
}

function applyLogChars(line: string, column: number, text: string): {
  line: string;
  column: number;
} {
  let out = line;
  let col = column;
  for (const ch of text) {
    if (ch === '\r') {
      col = 0;
      continue;
    }
    if (!isLogPrintable(ch)) {
      continue;
    }
    if (col < out.length) {
      out = `${out.slice(0, col)}${ch}${out.slice(col + ch.length)}`;
    } else {
      if (col > out.length) {
        out = `${out}${' '.repeat(col - out.length)}`;
      }
      out += ch;
    }
    col += ch.length;
  }
  return { line: out, column: col };
}

export function appendLog(
  state: TuiState,
  text: string,
  maxLines = MAX_LOG_LINES,
): TuiState {
  const logs = state.logs.length > 0 ? [...state.logs] : [''];
  let current = logs.pop() ?? '';
  let column = Math.min(Math.max(0, state.logColumn), current.length);
  for (const ch of text) {
    if (ch === '\n') {
      logs.push(current);
      current = '';
      column = 0;
      continue;
    }
    const next = applyLogChars(current, column, ch);
    current = next.line;
    column = next.column;
  }
  logs.push(current);
  const dropped = Math.max(0, logs.length - maxLines);
  if (dropped > 0) {
    logs.splice(0, dropped);
  }
  return clampLogScroll({ ...state, logs, logColumn: column }, 1);
}

export function pushNotice(state: TuiState, text: string): TuiState {
  const line = text.endsWith('\n') ? text : `${text}\n`;
  const statusLine = text.replace(/\s+/g, ' ').trim();
  return { ...appendLog(state, line), statusLine };
}

export function maxLogScroll(logCount: number, visibleRows: number): number {
  return Math.max(0, logCount - Math.max(1, visibleRows));
}

export function clampLogScroll(state: TuiState, visibleRows: number): TuiState {
  const max = Number.isFinite(visibleRows)
    ? maxLogScroll(state.logs.length, visibleRows)
    : Math.max(0, state.logs.length - 1);
  const logScroll = Math.min(Math.max(0, state.logScroll), max);
  return logScroll === state.logScroll ? state : { ...state, logScroll };
}

export function scrollLogs(
  state: TuiState,
  delta: number,
  visibleRows: number,
): TuiState {
  return clampLogScroll(
    { ...state, logScroll: state.logScroll + delta },
    visibleRows,
  );
}

export function visibleLogSlice(
  state: TuiState,
  visibleRows: number,
): string[] {
  const rows = Math.max(0, visibleRows);
  if (rows === 0) {
    return [];
  }
  const clamped = clampLogScroll(state, rows);
  const start = Math.max(0, clamped.logs.length - rows - clamped.logScroll);
  return clamped.logs.slice(start, start + rows);
}

export function typeInput(state: TuiState, ch: string): TuiState {
  if (state.running || state.mode === 'checkout' || ch.length === 0) {
    return state;
  }
  return { ...state, input: `${state.input}${ch}` };
}

export function backspaceInput(state: TuiState): TuiState {
  if (state.running || state.mode === 'checkout' || state.input.length === 0) {
    return state;
  }
  return { ...state, input: state.input.slice(0, -1) };
}

export function checkoutRowsFromDiffs(diffs: AssetDiffEntry[]): CheckoutRow[] {
  return diffs
    .filter((diff) => diff.status !== 'unchanged')
    .map((diff) => ({
      path: diff.path,
      status: diff.status,
      currentDigest: diff.currentDigest,
      targetDigest: diff.targetDigest,
      keepCurrent: false,
    }));
}

export function createCheckoutPicker(diffs: AssetDiffEntry[]): CheckoutPicker {
  return {
    rows: checkoutRowsFromDiffs(diffs),
    cursor: 0,
    exactAlign: true,
  };
}

export function openCheckout(
  state: TuiState,
  plan: CheckoutPlan,
  snapId: string,
): TuiState {
  return {
    ...state,
    mode: 'checkout',
    checkout: {
      targetSnapId: snapId,
      plan,
      picker: createCheckoutPicker(plan.diffs),
      dirty: plan.dirty,
    },
    statusLine: plan.dirty
      ? 'Workspace is dirty. Run /snap first, or Esc to cancel.'
      : `Checkout ${snapId}`,
  };
}

export function closeCheckout(state: TuiState, notice?: string): TuiState {
  const next: TuiState = {
    ...state,
    mode: 'normal',
    checkout: null,
  };
  return notice ? pushNotice(next, notice) : { ...next, statusLine: '' };
}

export function applyExactAlign(picker: CheckoutPicker): CheckoutPicker {
  return {
    ...picker,
    exactAlign: true,
    rows: picker.rows.map((row) => ({ ...row, keepCurrent: false })),
  };
}

export function toggleCheckoutRow(picker: CheckoutPicker): CheckoutPicker {
  const row = picker.rows[picker.cursor];
  if (!row || (row.status !== 'only_current' && row.status !== 'modified')) {
    return picker;
  }
  const rows = picker.rows.map((item, index) =>
    index === picker.cursor ? { ...item, keepCurrent: !item.keepCurrent } : item,
  );
  return {
    ...picker,
    rows,
    exactAlign: rows.every((item) => !item.keepCurrent),
  };
}

export function moveCheckoutCursor(
  picker: CheckoutPicker,
  delta: number,
): CheckoutPicker {
  if (picker.rows.length === 0) {
    return picker;
  }
  const next =
    (picker.cursor + delta + picker.rows.length) % picker.rows.length;
  return { ...picker, cursor: next };
}

export function targetAssetsFromCheckout(
  overlay: CheckoutOverlay,
): Record<string, CasDigest> {
  const targetAssets: Record<string, CasDigest> = {
    ...overlay.plan.target.assets,
  };
  for (const row of overlay.picker.rows) {
    if (
      (row.status === 'only_current' || row.status === 'modified') &&
      row.keepCurrent &&
      row.currentDigest
    ) {
      targetAssets[row.path] = row.currentDigest;
    }
  }
  return targetAssets;
}

function updateCheckoutPicker(
  state: TuiState,
  picker: CheckoutPicker,
): TuiState {
  if (!state.checkout) {
    return state;
  }
  return {
    ...state,
    checkout: { ...state.checkout, picker },
  };
}

export function reduceCheckoutKey(
  state: TuiState,
  key: TuiKey,
): { state: TuiState; action: TuiAction } {
  if (!state.checkout) {
    return { state, action: { type: 'none' } };
  }
  if (key.type === 'ctrl-c') {
    return {
      state: { ...state, quitRequested: true },
      action: { type: 'quit' },
    };
  }
  if (key.type === 'esc') {
    return { state, action: { type: 'checkout-cancel' } };
  }
  if (key.type === 'enter') {
    return { state, action: { type: 'checkout-confirm' } };
  }
  if (key.type === 'char' && (key.value === 'a' || key.value === 'A')) {
    return {
      state: updateCheckoutPicker(
        state,
        applyExactAlign(state.checkout.picker),
      ),
      action: { type: 'none' },
    };
  }
  if (key.type === 'space') {
    return {
      state: updateCheckoutPicker(
        state,
        toggleCheckoutRow(state.checkout.picker),
      ),
      action: { type: 'none' },
    };
  }
  if (key.type === 'up') {
    return {
      state: updateCheckoutPicker(
        state,
        moveCheckoutCursor(state.checkout.picker, -1),
      ),
      action: { type: 'none' },
    };
  }
  if (key.type === 'down') {
    return {
      state: updateCheckoutPicker(
        state,
        moveCheckoutCursor(state.checkout.picker, 1),
      ),
      action: { type: 'none' },
    };
  }
  return { state, action: { type: 'none' } };
}

export function reduceTuiKey(
  state: TuiState,
  key: TuiKey,
  visibleLogRows = 10,
): { state: TuiState; action: TuiAction } {
  if (state.mode === 'checkout') {
    if (key.type === 'pgup') {
      return {
        state: scrollLogs(state, Math.max(1, visibleLogRows - 1), visibleLogRows),
        action: { type: 'none' },
      };
    }
    if (key.type === 'pgdn') {
      return {
        state: scrollLogs(state, -Math.max(1, visibleLogRows - 1), visibleLogRows),
        action: { type: 'none' },
      };
    }
    return reduceCheckoutKey(state, key);
  }

  if (key.type === 'ctrl-c') {
    if (state.running) {
      return { state, action: { type: 'abort' } };
    }
    return {
      state: { ...state, quitRequested: true },
      action: { type: 'quit' },
    };
  }

  if (key.type === 'pgup') {
    return {
      state: scrollLogs(state, Math.max(1, visibleLogRows - 1), visibleLogRows),
      action: { type: 'none' },
    };
  }
  if (key.type === 'pgdn') {
    return {
      state: scrollLogs(state, -Math.max(1, visibleLogRows - 1), visibleLogRows),
      action: { type: 'none' },
    };
  }

  if (state.running) {
    return { state, action: { type: 'none' } };
  }

  if (key.type === 'enter') {
    const text = state.input;
    return { state: { ...state, input: '' }, action: { type: 'submit', text } };
  }
  if (key.type === 'backspace') {
    return { state: backspaceInput(state), action: { type: 'none' } };
  }
  if (key.type === 'space') {
    return { state: typeInput(state, ' '), action: { type: 'none' } };
  }
  if (key.type === 'char') {
    return { state: typeInput(state, key.value), action: { type: 'none' } };
  }
  return { state, action: { type: 'none' } };
}

function takeCsiSequence(buffer: string): string | null {
  if (!buffer.startsWith('\u001b[')) {
    return null;
  }
  for (let i = 2; i < buffer.length; i += 1) {
    const code = buffer.charCodeAt(i);
    if (code >= 0x40 && code <= 0x7e) {
      return buffer.slice(0, i + 1);
    }
    if (code < 0x20 || code > 0x3f) {
      return buffer.slice(0, i);
    }
  }
  return null;
}

function codePointChar(buffer: string): { char: string; size: number } | null {
  const cp = buffer.codePointAt(0);
  if (cp === undefined) {
    return null;
  }
  const size = cp > 0xffff ? 2 : 1;
  return { char: buffer.slice(0, size), size };
}

function keyFromCsi(seq: string): TuiKey | null {
  if (seq === '\u001b[A') {
    return { type: 'up' };
  }
  if (seq === '\u001b[B') {
    return { type: 'down' };
  }
  if (seq === '\u001b[5~') {
    return { type: 'pgup' };
  }
  if (seq === '\u001b[6~') {
    return { type: 'pgdn' };
  }
  return null;
}

export function consumeTuiBuffer(
  buffer: string,
  options: { flushEsc?: boolean } = {},
): { rest: string; keys: TuiKey[]; pendingEsc: boolean } {
  const keys: TuiKey[] = [];
  let rest = buffer;
  let pendingEsc = false;

  while (rest.length > 0) {
    if (rest[0] !== '\u001b') {
      const next = codePointChar(rest);
      if (!next) {
        break;
      }
      rest = rest.slice(next.size);
      if (next.char === '\u0003') {
        keys.push({ type: 'ctrl-c' });
      } else if (next.char === '\r' || next.char === '\n') {
        keys.push({ type: 'enter' });
      } else if (next.char === '\u007f' || next.char === '\b') {
        keys.push({ type: 'backspace' });
      } else if (next.char === ' ') {
        keys.push({ type: 'space' });
      } else if (next.char >= ' ') {
        keys.push({ type: 'char', value: next.char });
      }
      continue;
    }

    if (rest.length === 1) {
      pendingEsc = true;
      break;
    }

    if (rest[1] === '[') {
      const csi = takeCsiSequence(rest);
      if (csi === null) {
        pendingEsc = true;
        break;
      }
      rest = rest.slice(csi.length);
      const key = keyFromCsi(csi);
      if (key) {
        keys.push(key);
      }
      continue;
    }

    if (rest[1] === 'O') {
      if (rest.length < 3) {
        pendingEsc = true;
        break;
      }
      const seq = rest.slice(0, 3);
      rest = rest.slice(3);
      if (seq === '\u001bOA') {
        keys.push({ type: 'up' });
      } else if (seq === '\u001bOB') {
        keys.push({ type: 'down' });
      }
      continue;
    }

    keys.push({ type: 'esc' });
    rest = rest.slice(1);
  }

  if (options.flushEsc && pendingEsc) {
    if (rest === '\u001b') {
      keys.push({ type: 'esc' });
    }
    rest = '';
    pendingEsc = false;
  }

  return { rest, keys, pendingEsc };
}
