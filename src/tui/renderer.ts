import type { CheckoutOverlay, TuiHeader, TuiState } from './state.js';
import { visibleLogSlice } from './state.js';

const RESET = '\u001b[0m';
const REVERSE = '\u001b[7m';
const DIM = '\u001b[2m';
const BOLD = '\u001b[1m';
const YELLOW = '\u001b[33m';
const GREEN = '\u001b[32m';
const CYAN = '\u001b[36m';
const CLEAR_HOME = '\u001b[2J\u001b[H';

export interface TuiLayout {
  header: number;
  log: number;
  footer: number;
}

export function layoutForRows(rows: number): TuiLayout {
  const r = Math.max(1, rows);
  if (r === 1) {
    return { header: 0, log: 0, footer: 1 };
  }
  if (r === 2) {
    return { header: 1, log: 0, footer: 1 };
  }
  if (r === 3) {
    return { header: 1, log: 1, footer: 1 };
  }
  if (r === 4) {
    return { header: 2, log: 1, footer: 1 };
  }
  if (r === 5) {
    return { header: 3, log: 1, footer: 1 };
  }
  if (r === 6) {
    return { header: 3, log: 1, footer: 2 };
  }
  return { header: 3, log: r - 5, footer: 2 };
}

export function logPaneRows(rows: number): number {
  return layoutForRows(rows).log;
}

function visibleWidth(text: string): number {
  return text.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, '').length;
}

function truncatePlain(text: string, cols: number): string {
  if (cols <= 0) {
    return '';
  }
  if (text.length <= cols) {
    return text;
  }
  if (cols === 1) {
    return text.slice(0, 1);
  }
  return `${text.slice(0, cols - 1)}~`;
}

export function fitLine(text: string, cols: number): string {
  const width = Math.max(0, cols);
  if (width === 0) {
    return '';
  }
  const stripped = text.replace(/\r/g, '').replace(/\n/g, ' ');
  const plain = stripped.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, '');
  if (visibleWidth(stripped) <= width) {
    const pad = width - visibleWidth(stripped);
    return pad > 0 ? `${stripped}${' '.repeat(pad)}` : stripped;
  }
  return truncatePlain(plain, width).padEnd(width, ' ');
}

function stageToken(stage: TuiHeader['stages'][number]): string {
  const gate = stage.gate === 'human' ? '/human' : '';
  return `[${stage.status} ${stage.id}${gate}]`;
}

export function renderHeaderLines(header: TuiHeader, cols: number): string[] {
  const dirty = header.dirty ? ' dirty' : '';
  const head = header.headSnapshotId ?? '(none)';
  const title = `${header.projectId} · ${header.workflowName} (${header.workflowId})`;
  const progress = header.stages.map(stageToken).join(' ');
  const meta = `HEAD ${head}  agent=${header.agent}${dirty}`;
  return [title, progress, meta].map((line) => fitLine(line, cols));
}

function rowChoice(row: CheckoutOverlay['picker']['rows'][number]): string {
  if (row.status === 'only_current') {
    return row.keepCurrent ? 'keep' : 'drop';
  }
  if (row.status === 'modified') {
    return row.keepCurrent ? 'current' : 'target';
  }
  if (row.status === 'only_target') {
    return 'restore';
  }
  return 'keep';
}

export function overlayRowWindow(
  rowCount: number,
  cursor: number,
  visible: number,
): { start: number; end: number } {
  if (visible <= 0 || rowCount <= 0) {
    return { start: 0, end: 0 };
  }
  if (rowCount <= visible) {
    return { start: 0, end: rowCount };
  }
  const clampedCursor = Math.min(Math.max(0, cursor), rowCount - 1);
  let start = clampedCursor - Math.floor((visible - 1) / 2);
  start = Math.min(Math.max(0, start), rowCount - visible);
  return { start, end: start + visible };
}

function formatCheckoutRow(
  overlay: CheckoutOverlay,
  index: number,
): string {
  const row = overlay.picker.rows[index];
  if (!row) {
    return '';
  }
  const marker = index === overlay.picker.cursor ? '>' : ' ';
  return `${marker} [${row.status}] ${row.path} (${rowChoice(row)})`;
}

export function renderCheckoutOverlay(
  overlay: CheckoutOverlay,
  cols: number,
  rows: number,
): string[] {
  const height = Math.max(1, rows);
  const dirtyNote = overlay.dirty ? '  DIRTY WORKSPACE' : '';
  const title = `Checkout ${overlay.targetSnapId}${dirtyNote}`;
  const help =
    'Up/Down move. Space toggle keep/version. a exact align. Enter confirm. Esc cancel.';
  const mode = overlay.picker.exactAlign ? 'Mode: exact align' : 'Mode: partial keep';

  if (height === 1) {
    return [fitLine(title, cols)];
  }
  if (height === 2) {
    return [fitLine(title, cols), fitLine(mode, cols)];
  }

  const lines: string[] = [fitLine(title, cols), fitLine(help, cols)];
  const rowSpace = height - 3;
  if (overlay.picker.rows.length === 0) {
    if (rowSpace > 0) {
      lines.push(fitLine('(no asset differences)', cols));
      while (lines.length < height - 1) {
        lines.push(fitLine('', cols));
      }
    }
  } else {
    const window = overlayRowWindow(
      overlay.picker.rows.length,
      overlay.picker.cursor,
      Math.max(0, rowSpace),
    );
    for (let i = window.start; i < window.end; i += 1) {
      lines.push(fitLine(formatCheckoutRow(overlay, i), cols));
    }
    while (lines.length < height - 1) {
      lines.push(fitLine('', cols));
    }
  }
  lines.push(fitLine(mode, cols));
  return lines.slice(0, height);
}

function renderFooterLines(state: TuiState, cols: number, footerRows: number): string[] {
  const prompt = state.mode === 'checkout'
    ? 'checkout> Space toggle  a exact  Enter confirm  Esc cancel'
    : state.running
      ? `run> ${state.input}  (Ctrl+C abort)`
      : `> ${state.input}`;
  if (footerRows <= 0) {
    return [];
  }
  if (footerRows === 1) {
    return [fitLine(prompt, cols)];
  }
  const status = state.statusLine.length > 0
    ? state.statusLine
    : state.running
      ? 'Running Agent CLI…'
      : state.header.dirty
        ? 'Workspace dirty'
        : '';
  return [fitLine(status, cols), fitLine(prompt, cols)];
}

function decorateHeader(lines: string[], count: number): string[] {
  return lines.slice(0, count).map((line, index) => {
    if (index === 0) {
      return `${REVERSE}${BOLD}${line}${RESET}`;
    }
    return `${CYAN}${line}${RESET}`;
  });
}

function decorateLogLine(line: string): string {
  return `${DIM}${line}${RESET}`;
}

function decorateOverlayLine(line: string, overlay: CheckoutOverlay): string {
  if (overlay.dirty && line.includes('DIRTY')) {
    return `${YELLOW}${line}${RESET}`;
  }
  if (line.startsWith('>')) {
    return `${REVERSE}${line}${RESET}`;
  }
  if (line.startsWith('Mode: exact')) {
    return `${GREEN}${line}${RESET}`;
  }
  return line;
}

export function renderFrame(state: TuiState, cols: number, rows: number): string {
  const width = Math.max(1, cols);
  const height = Math.max(1, rows);
  const layout = layoutForRows(height);

  const headerSource = renderHeaderLines(state.header, width);
  const header = decorateHeader(headerSource, layout.header).map((line) =>
    fitLine(line, width),
  );
  while (header.length < layout.header) {
    header.push(fitLine('', width));
  }

  const footer = renderFooterLines(state, width, layout.footer);

  let middle: string[];
  if (state.mode === 'checkout' && state.checkout && layout.log > 0) {
    middle = renderCheckoutOverlay(state.checkout, width, layout.log).map((line) =>
      decorateOverlayLine(line, state.checkout as CheckoutOverlay),
    );
  } else {
    const slice = visibleLogSlice(state, layout.log);
    middle = slice.map((line) => decorateLogLine(fitLine(line, width)));
    while (middle.length < layout.log) {
      middle.push(fitLine('', width));
    }
  }

  const frame = [...header, ...middle, ...footer]
    .slice(0, height)
    .map((line) => fitLine(line, width));
  while (frame.length < height) {
    frame.push(fitLine('', width));
  }
  return `${CLEAR_HOME}${frame.join('\r\n')}`;
}
