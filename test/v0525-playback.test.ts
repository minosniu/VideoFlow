import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
// @ts-expect-error runtime ESM import of browser module
import { createReviewPlayback, createSyncSampler } from '../../src/gui/review-playback.js';

function makeFakeMedia(duration = 12) {
  const listeners = new Map<string, Set<() => void>>();
  let playImpl: () => Promise<void> = async () => {};
  const media = {
    currentTime: 0,
    duration,
    paused: true,
    readyState: 4,
    muted: true,
    playbackRate: 1,
    setPlayImpl(fn: () => Promise<void>) { playImpl = fn; },
    play() {
      media.paused = false;
      return playImpl();
    },
    pause() { media.paused = true; },
    on(evt: string, fn: () => void) {
      if (!listeners.has(evt)) listeners.set(evt, new Set());
      listeners.get(evt)!.add(fn);
      return () => listeners.get(evt)?.delete(fn);
    },
    emit(evt: string) {
      for (const fn of listeners.get(evt) ?? []) fn();
    },
  };
  return media;
}

describe('v0.5.25 T5: review-playback.js (G3-G7)', () => {
  it('G4: linked seek, loop 3-8, loop off pauses at total, end == total loops', () => {
    const a = makeFakeMedia(12);
    const b = makeFakeMedia(20);
    const pb = createReviewPlayback({
      setTimer: () => 1,
      clearTimer: () => {},
      raf: () => 1,
      cancelRaf: () => {},
    });
    pb.register('a', a, 'video');
    pb.register('b', b, 'video');
    assert.equal(pb.view().total, 12);

    pb.seek(5);
    assert.equal(a.currentTime, 5);
    assert.equal(b.currentTime, 5);

    assert.equal(pb.setLoop({ start: 3, end: 8 }).ok, true);
    pb.setLoopEnabled(true);
    assert.equal(pb.playAll().ok, true);

    for (let i = 0; i < 3; i += 1) {
      a.currentTime = 8.1;
      pb._tickRaf();
      assert.equal(a.currentTime, 3);
      assert.equal(b.currentTime, 3);
    }

    // Turn loop off while playing -> pauses at 12
    pb.setLoopEnabled(false);
    a.currentTime = 12;
    pb._tickRaf();
    assert.equal(pb.view().intent, 'paused');
    assert.equal(a.paused, true);
    assert.equal(b.paused, true);

    // Loop end == total still loops back to start
    pb.setLoop({ start: 3, end: 12 });
    pb.setLoopEnabled(true);
    pb.seek(5);
    pb.playAll();
    a.currentTime = 12;
    pb._tickRaf();
    assert.equal(pb.view().intent, 'playing');
    assert.equal(a.currentTime, 3);
    assert.equal(b.currentTime, 3);
  });

  it('G5: at most one audible member and switching keeps time', () => {
    const a = makeFakeMedia(12);
    const b = makeFakeMedia(20);
    const pb = createReviewPlayback({ setTimer: () => 1, clearTimer: () => {}, raf: () => 1, cancelRaf: () => {} });
    pb.register('a', a, 'video');
    pb.register('b', b, 'audio');
    pb.seek(4);
    pb.setAudible('a');
    assert.equal(a.muted, false);
    assert.equal(b.muted, true);
    pb.setAudible('b');
    assert.equal(a.muted, true);
    assert.equal(b.muted, false);
    assert.equal(a.currentTime, 4);
    assert.equal(b.currentTime, 4);
  });

  it('G6: images never join linked group; only images hides transport', () => {
    const pb = createReviewPlayback({ setTimer: () => 1, clearTimer: () => {}, raf: () => 1, cancelRaf: () => {} });
    pb.register('img', {}, 'image');
    assert.equal(pb.view().showTransport, false);
    const a = makeFakeMedia(10);
    pb.register('a', a, 'video');
    assert.equal(pb.view().showTransport, true);
  });

  it('G7: late canplay after pause does not resume; fault pauses group', async () => {
    const a = makeFakeMedia(12);
    const b = makeFakeMedia(12);
    const pb = createReviewPlayback({ setTimer: () => 1, clearTimer: () => {}, raf: () => 1, cancelRaf: () => {} });
    pb.register('a', a, 'video');
    pb.register('b', b, 'video');
    pb.playAll();

    a.emit('waiting');
    assert.deepEqual(pb.view().waitingIds, ['a']);
    pb.pauseAll();
    a.readyState = 4;
    a.emit('canplay');
    assert.equal(pb.view().intent, 'paused');

    pb.playAll();
    b.emit('error');
    assert.equal(pb.view().intent, 'paused');
    assert.equal(pb.view().faults.b, 'DECODE_FAILED');
  });

  it('G3: createSyncSampler counts 120 samples and fails late ticks', async () => {
    let clock = 0;
    const queue: Array<{ at: number; fn: () => void }> = [];
    const sampler = createSyncSampler({
      now: () => clock,
      setTimer: (fn: () => void, ms: number) => {
        const entry = { at: clock + ms, fn };
        queue.push(entry);
        return entry;
      },
      clearTimer: () => {},
      read: () => [5.0, 5.05, 5.02, 5.04],
    });
    const p = sampler.run();
    for (let i = 0; i < queue.length; i += 1) {
      const item = queue[i]!;
      clock = i === 0 ? item.at + 200 : item.at; // first tick is 200ms late (> 125ms)
      item.fn();
    }
    const res = await p;
    assert.equal(res.total, 120);
    assert.equal(res.pass, 119);
    assert.equal(res.maxSpreadMs, 50);
  });
});
