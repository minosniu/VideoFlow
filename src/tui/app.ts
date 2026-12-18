import type { VideoFlowEngine } from '../engine.js';
import { UnknownAgentError, VideoFlowError } from '../errors.js';
import type { ProjectStateView, Snapshot } from '../types.js';
import { logPaneRows, renderFrame } from './renderer.js';
import {
  ESC_FLUSH_MS,
  HELP_TEXT,
  appendLog,
  closeCheckout,
  consumeTuiBuffer,
  createTuiState,
  headerFromProjectState,
  openCheckout,
  parseSlashCommand,
  pushNotice,
  reduceTuiKey,
  targetAssetsFromCheckout,
  type TuiKey,
  type TuiState,
} from './state.js';

export interface TuiRunOptions {
  agents: string[];
  defaultAgent: string;
}

export interface TuiIo {
  stdin: NodeJS.ReadStream;
  stdout: NodeJS.WritableStream;
  stderr?: NodeJS.WritableStream;
  isTTY: boolean;
  columns?: number;
  rows?: number;
}

export function formatTuiError(err: unknown): string {
  if (err instanceof VideoFlowError) {
    return err.message;
  }
  if (err instanceof Error) {
    return err.message;
  }
  return String(err);
}

function formatSnapshots(snaps: Snapshot[], headId: string | null): string {
  if (snaps.length === 0) {
    return 'No snapshots.';
  }
  return snaps
    .map((snap) => {
      const mark = snap.id === headId ? ' [HEAD]' : '';
      return `${snap.id}  ${snap.label}${mark}`;
    })
    .join('\n');
}

export class TuiSession {
  state: TuiState;
  readonly engine: VideoFlowEngine;
  readonly projectId: string;
  onChange?: () => void;
  onQuit?: () => void;
  private abort: AbortController | null = null;
  private logRows = 10;
  private inflight: Promise<void> | null = null;

  constructor(
    engine: VideoFlowEngine,
    projectId: string,
    view: ProjectStateView,
    options: TuiRunOptions,
  ) {
    this.engine = engine;
    this.projectId = projectId;
    const agent = options.agents.includes(options.defaultAgent)
      ? options.defaultAgent
      : (options.agents[0] ?? options.defaultAgent);
    this.state = createTuiState({
      header: headerFromProjectState(view, agent),
      knownAgents: options.agents,
    });
  }

  static async create(
    engine: VideoFlowEngine,
    projectId: string,
    options: TuiRunOptions,
  ): Promise<TuiSession> {
    const view = await engine.getProjectState(projectId);
    return new TuiSession(engine, projectId, view, options);
  }

  setViewport(_cols: number, rows: number): void {
    this.logRows = Math.max(1, logPaneRows(rows));
  }

  lastAbortSignal(): AbortSignal | null {
    return this.abort?.signal ?? null;
  }

  private setState(next: TuiState): void {
    this.state = next;
  }

  private emit(): void {
    this.onChange?.();
    if (this.state.quitRequested) {
      this.onQuit?.();
    }
  }

  private startTask(task: () => Promise<void>): void {
    const work = task()
      .catch((err: unknown) => {
        this.setState(pushNotice(this.state, formatTuiError(err)));
      })
      .finally(() => {
        if (this.inflight === work) {
          this.inflight = null;
        }
        this.emit();
      });
    this.inflight = work;
  }

  async refresh(): Promise<void> {
    const view = await this.engine.getProjectState(this.projectId);
    this.setState({
      ...this.state,
      header: headerFromProjectState(view, this.state.header.agent),
    });
  }

  async handleKey(key: TuiKey): Promise<'continue' | 'quit'> {
    const reduced = reduceTuiKey(this.state, key, this.logRows);
    this.setState(reduced.state);
    switch (reduced.action.type) {
      case 'quit':
        return 'quit';
      case 'abort':
        this.abort?.abort();
        this.setState(pushNotice(this.state, 'Sending SIGINT to Agent CLI…'));
        this.emit();
        return 'continue';
      case 'submit': {
        const parsed = parseSlashCommand(reduced.action.text);
        if (parsed.kind === 'instruction') {
          this.startTask(() => this.runInstruction(parsed.text));
          return 'continue';
        }
        await this.submit(reduced.action.text);
        return this.state.quitRequested ? 'quit' : 'continue';
      }
      case 'checkout-cancel':
        this.setState(closeCheckout(this.state, 'Checkout cancelled.'));
        return 'continue';
      case 'checkout-confirm':
        await this.confirmCheckout();
        return 'continue';
      default:
        return 'continue';
    }
  }

  async submit(raw: string): Promise<void> {
    const parsed = parseSlashCommand(raw);
    switch (parsed.kind) {
      case 'empty':
        return;
      case 'invalid':
        this.setState(pushNotice(this.state, parsed.reason));
        return;
      case 'instruction':
        await this.runInstruction(parsed.text);
        return;
      case 'snap':
        await this.snap(parsed.label);
        return;
      case 'snaps':
        await this.listSnaps();
        return;
      case 'checkout':
        await this.beginCheckout(parsed.snapId);
        return;
      case 'next':
        await this.next();
        return;
      case 'agent':
        this.switchAgent(parsed.name);
        return;
      case 'help':
        this.setState(pushNotice(this.state, HELP_TEXT));
        return;
      case 'quit':
        this.setState({ ...this.state, quitRequested: true });
        return;
    }
  }

  switchAgent(name: string): void {
    if (!this.state.knownAgents.includes(name)) {
      const err = new UnknownAgentError(name, this.state.knownAgents);
      this.setState(pushNotice(this.state, err.message));
      return;
    }
    this.setState({
      ...this.state,
      header: { ...this.state.header, agent: name },
    });
    this.setState(pushNotice(this.state, `Agent set to ${name}.`));
  }

  appendChunk(text: string): void {
    this.setState(appendLog(this.state, text));
    this.emit();
  }

  async runInstruction(text: string): Promise<void> {
    if (this.state.running) {
      this.setState(pushNotice(this.state, 'A run is already in progress.'));
      return;
    }
    this.abort = new AbortController();
    const signal = this.abort.signal;
    this.setState({
      ...pushNotice(this.state, `run ${this.state.header.agent}: ${text}`),
      running: true,
    });
    this.emit();
    try {
      const result = await this.engine.runStage(this.projectId, text, {
        agent: this.state.header.agent,
        signal,
        onChunk: (chunk) => {
          this.appendChunk(chunk.text);
        },
      });
      if (result.timedOut) {
        this.setState(pushNotice(this.state, 'Run timed out.'));
      } else if (result.aborted) {
        this.setState(pushNotice(this.state, 'Run aborted.'));
      } else if (result.exitCode !== 0) {
        this.setState(
          pushNotice(
            this.state,
            `Agent CLI exited ${result.exitCode ?? 'null'}. Stage stays ${result.currentStage}.`,
          ),
        );
      } else if (!result.outputs.satisfied) {
        const missing = result.outputs.checks
          .filter((check) => check.missing)
          .map((check) => `- ${check.pattern}`)
          .join('\n');
        this.setState(
          pushNotice(
            this.state,
            `Stage ${result.currentStage} is missing outputs:\n${missing}`,
          ),
        );
      } else if (result.autoAdvanced) {
        if (result.snapshot) {
          this.setState(
            pushNotice(
              this.state,
              `Snapshot ${result.snapshot.id} (${result.snapshot.label})`,
            ),
          );
        }
        if (result.status === 'completed') {
          this.setState(
            pushNotice(
              this.state,
              `Project completed at stage ${result.currentStage}.`,
            ),
          );
        } else {
          this.setState(pushNotice(this.state, `Advanced to ${result.currentStage}.`));
        }
      } else {
        this.setState(
          pushNotice(
            this.state,
            `Stage ${result.currentStage} outputs are ready. Gate is human. Run /next to advance.`,
          ),
        );
      }
    } catch (err) {
      this.setState(pushNotice(this.state, formatTuiError(err)));
    } finally {
      this.abort = null;
      this.setState({ ...this.state, running: false });
      try {
        await this.refresh();
      } catch (err) {
        this.setState(pushNotice(this.state, formatTuiError(err)));
      }
      this.emit();
    }
  }

  async snap(label: string): Promise<void> {
    try {
      const snap = await this.engine.createSnapshot(this.projectId, label);
      this.setState(pushNotice(this.state, `Snapshot ${snap.id} (${snap.label})`));
      await this.refresh();
    } catch (err) {
      this.setState(pushNotice(this.state, formatTuiError(err)));
    }
  }

  async listSnaps(): Promise<void> {
    try {
      const snaps = this.engine.listSnapshots(this.projectId);
      this.setState(
        pushNotice(
          this.state,
          formatSnapshots(snaps, this.state.header.headSnapshotId),
        ),
      );
    } catch (err) {
      this.setState(pushNotice(this.state, formatTuiError(err)));
    }
  }

  async beginCheckout(snapId: string): Promise<void> {
    if (this.state.running) {
      this.setState(pushNotice(this.state, 'Wait for the current run to finish.'));
      return;
    }
    try {
      const plan = await this.engine.planCheckout(this.projectId, snapId);
      this.setState(openCheckout(this.state, plan, snapId));
    } catch (err) {
      this.setState(pushNotice(this.state, formatTuiError(err)));
    }
  }

  async confirmCheckout(): Promise<void> {
    const overlay = this.state.checkout;
    if (!overlay) {
      return;
    }
    if (overlay.dirty) {
      this.setState(
        pushNotice(
          this.state,
          'Workspace is dirty. Run /snap first, then /checkout again.',
        ),
      );
      return;
    }
    const targetAssets = targetAssetsFromCheckout(overlay);
    try {
      const result = await this.engine.applyCheckout(
        this.projectId,
        overlay.targetSnapId,
        targetAssets,
      );
      const notice = result.derived
        ? `Checked out ${overlay.targetSnapId}. Derived ${result.headSnapshotId} (parent ${overlay.targetSnapId}).`
        : `Checked out ${result.headSnapshotId}. HEAD points at the target snapshot.`;
      this.setState(closeCheckout(this.state, notice));
      await this.refresh();
    } catch (err) {
      this.setState(pushNotice(this.state, formatTuiError(err)));
    }
  }

  async next(): Promise<void> {
    try {
      const result = await this.engine.advanceStage(this.projectId);
      if (result.snapshot) {
        this.setState(
          pushNotice(
            this.state,
            `Snapshot ${result.snapshot.id} (${result.snapshot.label})`,
          ),
        );
      }
      if (result.completed) {
        this.setState(
          pushNotice(
            this.state,
            `Project completed at stage ${result.currentStage}.`,
          ),
        );
      } else {
        this.setState(
          pushNotice(
            this.state,
            `Advanced from ${result.previousStage} to ${result.currentStage}.`,
          ),
        );
      }
      await this.refresh();
    } catch (err) {
      this.setState(pushNotice(this.state, formatTuiError(err)));
    }
  }
}

function streamSize(
  stream: NodeJS.WritableStream,
  fallback: { columns: number; rows: number },
): { columns: number; rows: number } {
  const typed = stream as NodeJS.WriteStream;
  return {
    columns: typed.columns && typed.columns > 0 ? typed.columns : fallback.columns,
    rows: typed.rows && typed.rows > 0 ? typed.rows : fallback.rows,
  };
}

export async function runTui(
  engine: VideoFlowEngine,
  projectId: string,
  io: TuiIo,
  options: TuiRunOptions,
): Promise<number> {
  if (!io.isTTY) {
    throw new VideoFlowError(
      'vf tui needs a TTY. Run this command in an interactive terminal.',
      4,
      'VALIDATION',
    );
  }

  const session = await TuiSession.create(engine, projectId, options);
  const stdin = io.stdin;
  const stdout = io.stdout;
  const wasRaw = stdin.isTTY ? stdin.isRaw : false;

  const measure = (): { cols: number; rows: number } => {
    const size = streamSize(stdout, {
      columns: io.columns ?? 80,
      rows: io.rows ?? 24,
    });
    return {
      cols: Math.max(1, io.columns ?? size.columns),
      rows: Math.max(1, io.rows ?? size.rows),
    };
  };

  const redraw = (): void => {
    const { cols, rows } = measure();
    session.setViewport(cols, rows);
    stdout.write(renderFrame(session.state, cols, rows));
  };

  session.onChange = redraw;

  if (stdin.isTTY) {
    stdin.setRawMode(true);
  }
  stdin.resume();
  stdin.setEncoding('utf8');
  stdout.write('\u001b[?1049h\u001b[?25l');
  redraw();

  const restore = (): void => {
    stdout.write('\u001b[?25h\u001b[?1049l');
    stdin.pause();
    if (stdin.isTTY) {
      stdin.setRawMode(wasRaw);
    }
  };

  try {
    return await new Promise<number>((resolve, reject) => {
      let buffer = '';
      let settled = false;
      let escTimer: ReturnType<typeof setTimeout> | null = null;
      let chain = Promise.resolve();

      const clearEscTimer = (): void => {
        if (escTimer !== null) {
          clearTimeout(escTimer);
          escTimer = null;
        }
      };

      const finish = (code: number): void => {
        if (settled) {
          return;
        }
        settled = true;
        cleanup();
        resolve(code);
      };
      session.onQuit = (): void => {
        finish(0);
      };

      const fail = (err: unknown): void => {
        if (settled) {
          return;
        }
        settled = true;
        cleanup();
        reject(err);
      };

      const cleanup = (): void => {
        clearEscTimer();
        stdin.off('data', onData);
        stdin.off('error', onError);
        stdout.off?.('resize', onResize);
      };

      const onResize = (): void => {
        if (!settled) {
          redraw();
        }
      };

      const onError = (err: Error): void => {
        fail(err);
      };

      const handleKeys = (keys: TuiKey[]): void => {
        chain = chain.then(async () => {
          for (const key of keys) {
            if (settled) {
              return;
            }
            const result = await session.handleKey(key);
            if (result === 'quit') {
              finish(0);
              return;
            }
            if (!settled) {
              redraw();
            }
          }
        }, fail);
      };

      const processBuffer = (flushEsc: boolean): void => {
        if (settled) {
          return;
        }
        const consumed = consumeTuiBuffer(buffer, { flushEsc });
        buffer = consumed.rest;
        handleKeys(consumed.keys);
        if (consumed.pendingEsc) {
          clearEscTimer();
          escTimer = setTimeout(() => {
            escTimer = null;
            processBuffer(true);
          }, ESC_FLUSH_MS);
        }
      };

      const onData = (chunk: string | Buffer): void => {
        buffer += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
        clearEscTimer();
        processBuffer(false);
      };

      stdin.on('data', onData);
      stdin.on('error', onError);
      if (typeof stdout.on === 'function') {
        stdout.on('resize', onResize);
      }
    });
  } finally {
    restore();
  }
}
