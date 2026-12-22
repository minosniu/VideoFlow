export interface PopoverTimerHandle {}

export interface PopoverTimers {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export interface PopoverState {
  targetId: string | null;
  open: boolean;
  suppressed: boolean;
  inFlight: boolean;
}

export interface PopoverControllerOptions {
  closeDelayMs?: number;
  timers?: PopoverTimers;
  onChange?: (state: PopoverState) => void;
  getCurrentReleaseId?: () => string | null;
}

export interface PopoverController {
  getState(): PopoverState;
  enterNode(id: string): void;
  leaveRegion(): void;
  enterRegion(): void;
  focusIn(id?: string): void;
  focusOut(): void;
  escape(): void;
  clickOutside(): void;
  activateNode(id: string): void;
  beginSwitch(id: string): boolean;
  settle(): void;
  destroy(): void;
}

export function extractReleaseIdFromNodeId(nodeId: string, dataId: string | null = null): string | null {
  const legacyId = nodeId.match(/flowchart-(V[1-9][0-9]*)-\d+$/)?.[1];
  if (dataId === null) return legacyId ?? null;
  if (!/^V[1-9][0-9]*$/.test(dataId) || (legacyId && legacyId !== dataId)) return null;
  return dataId;
}

export function createPopoverController(options: PopoverControllerOptions = {}): PopoverController {
  const closeDelayMs = options.closeDelayMs ?? 200;
  const timers: PopoverTimers = options.timers ?? {
    setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
    clearTimeout: (handle) => globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>),
  };
  const onChange = options.onChange ?? (() => {});
  const getCurrentReleaseId = options.getCurrentReleaseId ?? (() => null);

  let targetId: string | null = null;
  let open = false;
  let suppressed = false;
  let inFlight = false;
  let focusInside = false;
  let closeTimer: unknown = null;
  let destroyed = false;

  function snapshot(): PopoverState {
    return { targetId, open, suppressed, inFlight };
  }

  function emit(): void {
    if (!destroyed) {
      onChange(snapshot());
    }
  }

  function clearCloseTimer(): void {
    if (closeTimer !== null) {
      timers.clearTimeout(closeTimer);
      closeTimer = null;
    }
  }

  function scheduleClose(): void {
    if (destroyed || focusInside || inFlight) return;
    clearCloseTimer();
    closeTimer = timers.setTimeout(() => {
      closeTimer = null;
      if (!focusInside && !inFlight && !destroyed) {
        open = false;
        emit();
      }
    }, closeDelayMs);
  }

  return {
    getState: snapshot,

    enterNode(id: string): void {
      if (destroyed) return;
      clearCloseTimer();
      if (targetId === id && suppressed) {
        suppressed = false;
      } else if (targetId !== id) {
        suppressed = false;
      }
      targetId = id;
      open = true;
      emit();
    },

    leaveRegion(): void {
      if (destroyed) return;
      scheduleClose();
    },

    enterRegion(): void {
      if (destroyed) return;
      clearCloseTimer();
    },

    focusIn(id?: string): void {
      if (destroyed) return;
      clearCloseTimer();
      focusInside = true;
      if (id !== undefined) {
        targetId = id;
        suppressed = false;
        open = true;
      }
      emit();
    },

    focusOut(): void {
      if (destroyed) return;
      focusInside = false;
      scheduleClose();
    },

    escape(): void {
      if (destroyed) return;
      clearCloseTimer();
      open = false;
      suppressed = true;
      emit();
    },

    clickOutside(): void {
      if (destroyed) return;
      clearCloseTimer();
      focusInside = false;
      open = false;
      emit();
    },

    activateNode(id: string): void {
      if (destroyed) return;
      clearCloseTimer();
      suppressed = false;
      targetId = id;
      open = true;
      emit();
    },

    beginSwitch(id: string): boolean {
      if (destroyed || inFlight) return false;
      if (!open || targetId !== id) return false;
      if (getCurrentReleaseId() === id) return false;
      inFlight = true;
      clearCloseTimer();
      emit();
      return true;
    },

    settle(): void {
      if (destroyed) return;
      inFlight = false;
      emit();
    },

    destroy(): void {
      destroyed = true;
      clearCloseTimer();
    },
  };
}
