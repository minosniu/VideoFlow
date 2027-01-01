import type { ShareMode } from './ipc.js';

export interface ShareState {
  active: boolean;
  mode: ShareMode;
  url: string | null;
  port: number | null;
  gen: number;
}

/**
 * Tracks the single allowed public share session.
 * Tokens are NEVER stored in this state object or persisted anywhere.
 */
export class ShareManager {
  private state: ShareState = {
    active: false,
    mode: 'read-only',
    url: null,
    port: null,
    gen: 0,
  };

  getState(): ShareState {
    return { ...this.state };
  }

  beginStart(mode: ShareMode, gen: number): void {
    this.state = {
      active: false,
      mode,
      url: null,
      port: null,
      gen,
    };
  }

  markReady(gen: number, url: string, port: number, readOnly: boolean): boolean {
    if (gen !== this.state.gen) return false;
    this.state = {
      active: true,
      mode: readOnly ? 'read-only' : 'write',
      url,
      port,
      gen,
    };
    return true;
  }

  clear(gen?: number): void {
    if (gen !== undefined && gen !== this.state.gen) return;
    this.state = {
      active: false,
      mode: 'read-only',
      url: null,
      port: null,
      gen: this.state.gen,
    };
  }
}
