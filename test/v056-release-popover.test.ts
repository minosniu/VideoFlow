import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  createPopoverController,
  extractReleaseIdFromNodeId,
} from '../src/gui/release-popover.js';

function createFakeTimers() {
  let nextId = 1;
  let now = 0;
  const tasks = new Map<number, { at: number; fn: () => void }>();
  return {
    setTimeout(fn: () => void, ms: number) {
      const id = nextId++;
      tasks.set(id, { at: now + ms, fn });
      return id;
    },
    clearTimeout(handle: unknown) {
      tasks.delete(handle as number);
    },
    advance(ms: number) {
      now += ms;
      for (const [id, task] of [...tasks.entries()]) {
        if (task.at <= now) {
          tasks.delete(id);
          task.fn();
        }
      }
    },
  };
}

test('release nodes use Mermaid data-id and reject invalid or conflicting identities', () => {
  assert.equal(extractReleaseIdFromNodeId('', 'V2'), 'V2');
  assert.equal(extractReleaseIdFromNodeId('', 'V0'), null);
  assert.equal(extractReleaseIdFromNodeId('flowchart-V2-0', 'V3'), null);
});

test('extractReleaseIdFromNodeId supports legacy Mermaid flowchart node ids', () => {
  assert.equal(extractReleaseIdFromNodeId('flowchart-V2-0'), 'V2');
  assert.equal(extractReleaseIdFromNodeId('flowchart-V12-42'), 'V12');
  assert.equal(extractReleaseIdFromNodeId('flowchart-other-1'), null);
  assert.equal(extractReleaseIdFromNodeId('flowchart-V0-1'), null);
});

test('popover closes after 200ms, cancels on re-entry, stays open >= 10s while inside', () => {
  const timers = createFakeTimers();
  const ctrl = createPopoverController({ closeDelayMs: 200, timers });

  ctrl.enterNode('V2');
  assert.equal(ctrl.getState().open, true);
  assert.equal(ctrl.getState().targetId, 'V2');

  timers.advance(10_000);
  assert.equal(ctrl.getState().open, true);

  ctrl.leaveRegion();
  timers.advance(199);
  assert.equal(ctrl.getState().open, true);

  ctrl.enterRegion();
  timers.advance(500);
  assert.equal(ctrl.getState().open, true);

  ctrl.leaveRegion();
  timers.advance(200);
  assert.equal(ctrl.getState().open, false);
});

test('popover Esc suppresses, retargeting V2 -> V3 swaps target, focus keeps open', () => {
  const timers = createFakeTimers();
  const ctrl = createPopoverController({ closeDelayMs: 200, timers });

  ctrl.enterNode('V2');
  ctrl.escape();
  assert.equal(ctrl.getState().open, false);
  assert.equal(ctrl.getState().suppressed, true);

  ctrl.activateNode('V3');
  assert.equal(ctrl.getState().open, true);
  assert.equal(ctrl.getState().targetId, 'V3');
  assert.equal(ctrl.getState().suppressed, false);

  ctrl.focusIn();
  ctrl.leaveRegion();
  timers.advance(1000);
  assert.equal(ctrl.getState().open, true);

  ctrl.focusOut();
  timers.advance(200);
  assert.equal(ctrl.getState().open, false);
});

test('popover enforces single in-flight switch and blocks current release', () => {
  const timers = createFakeTimers();
  let current: string | null = 'V5';
  const ctrl = createPopoverController({
    closeDelayMs: 200,
    timers,
    getCurrentReleaseId: () => current,
  });

  ctrl.enterNode('V5');
  assert.equal(ctrl.beginSwitch('V5'), false);

  ctrl.enterNode('V2');
  assert.equal(ctrl.beginSwitch('V2'), true);
  assert.equal(ctrl.beginSwitch('V2'), false);
  assert.equal(ctrl.getState().inFlight, true);

  ctrl.settle();
  assert.equal(ctrl.getState().inFlight, false);
  current = 'V2';
  assert.equal(ctrl.beginSwitch('V2'), false);
});
