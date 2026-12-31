import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  clampTime,
  createGridSync,
  GRID_STEP_SECONDS,
  seekTargetFor,
  selectClock,
  shouldHandleGridKey,
  stepTime,
  // @ts-expect-error plain ES module without .d.ts
} from '../../../../src/features/grid/grid-state.js';

function fakeVideo(duration: number, initialTime = 0) {
  let played = 0;
  let paused = 0;
  return {
    duration,
    currentTime: initialTime,
    playbackRate: 1,
    defaultPlaybackRate: 1,
    get playedCount() { return played; },
    get pausedCount() { return paused; },
    play() { played += 1; },
    pause() { paused += 1; },
  };
}

describe('v0.5.34 T1: grid sync', () => {
  it('selects longest valid duration as clock and breaks ties by insertion order', () => {
    const a = { key: 'a', status: 'paused', video: fakeVideo(NaN) };
    const b = { key: 'b', status: 'paused', video: fakeVideo(6) };
    const c = { key: 'c', status: 'paused', video: fakeVideo(10) };
    const d = { key: 'd', status: 'paused', video: fakeVideo(10) };
    assert.equal(selectClock([a, b, c, d])?.key, 'c');
    assert.equal(selectClock([a]), null);
  });

  it('clamps seek targets, handles ended skip on playAll, and preserves node identity on speed', () => {
    const shortV = fakeVideo(3);
    const longV = fakeVideo(10);
    const cells = [
      { key: 'short', status: 'paused', userPaused: false, video: shortV },
      { key: 'long', status: 'paused', userPaused: false, video: longV },
    ];
    let lastRender: { maxDuration: number; currentTime: number; speed: number } | null = null;
    const sync = createGridSync({
      getCells: () => cells,
      isLive: () => true,
      render: (s: { maxDuration: number; currentTime: number; speed: number }) => { lastRender = s; },
    });

    sync.recompute();
    assert.equal(sync.getState().clockKey, 'long');
    assert.equal(sync.getState().maxDuration, 10);

    sync.setTime(5);
    assert.equal(shortV.currentTime, 3);
    assert.equal(longV.currentTime, 5);

    sync.playAll();
    assert.equal(shortV.playedCount, 0);
    assert.equal(longV.playedCount, 1);

    sync.setSpeed(0.25);
    assert.equal(shortV.playbackRate, 0.25);
    assert.equal(longV.playbackRate, 0.25);

    sync.setSpeed(2);
    assert.equal(cells[0]!.video, shortV);
    assert.equal(cells[1]!.video, longV);
    assert.equal(shortV.playbackRate, 2);
    assert.equal(longV.playbackRate, 2);

    sync.step(1);
    assert.ok(Math.abs(sync.getState().currentTime - (5 + GRID_STEP_SECONDS)) < 1e-6);
    assert.equal(longV.pausedCount, 1);
    assert.ok(lastRender);
  });

  it('guards grid shortcuts and clamps helper math', () => {
    assert.equal(clampTime(-1, 5), 0);
    assert.equal(clampTime(9, 5), 5);
    assert.equal(seekTargetFor(7, 3), 3);
    assert.equal(stepTime(0, -1, 10), 0);
    assert.equal(shouldHandleGridKey({ key: '.' }), true);
    assert.equal(shouldHandleGridKey({ key: ',', ctrlKey: true }), false);
    assert.equal(shouldHandleGridKey({ key: '.', isComposing: true }), false);
    assert.equal(shouldHandleGridKey({ key: '.' }, { tagName: 'INPUT' }), false);
    assert.equal(shouldHandleGridKey({ key: '.' }, { dialogOpen: true }), false);
  });

  it('ignores clock timeupdate while scrubbing and resumes after scrub ends', () => {
    const longV = fakeVideo(10, 2);
    const cells = [{ key: 'long', status: 'paused', userPaused: false, video: longV }];
    const sync = createGridSync({ getCells: () => cells, isLive: () => true, render: () => {} });
    sync.recompute();
    sync.setScrubbing(true);
    sync.setTime(5);
    assert.equal(sync.getState().currentTime, 5);
    longV.currentTime = 2;
    sync.onTimeUpdate(cells[0]);
    assert.equal(sync.getState().currentTime, 5);
    sync.setScrubbing(false);
    longV.currentTime = 6;
    sync.onTimeUpdate(cells[0]);
    assert.equal(sync.getState().currentTime, 6);
  });

  it('applies current time clamped to duration for a newly ready cell', () => {
    const longV = fakeVideo(10, 0);
    const shortNewV = fakeVideo(3, 0);
    const longNewV = fakeVideo(8, 0);
    const cells = [
      { key: 'long', status: 'paused', userPaused: false, video: longV },
    ];
    const sync = createGridSync({ getCells: () => cells, isLive: () => true, render: () => {} });
    sync.recompute();
    sync.setTime(5);

    sync.applyTimeToCell({ key: 'shortNew', status: 'paused', video: shortNewV });
    sync.applyTimeToCell({ key: 'longNew', status: 'paused', video: longNewV });
    assert.equal(shortNewV.currentTime, 3);
    assert.equal(longNewV.currentTime, 5);
  });
});
