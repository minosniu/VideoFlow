export type TimeBase = 'absolute' | 'relative';

export interface TimelineSegmentInput {
  id: string;
  sceneId: string;
  startSeconds: number;
  measuredDurationSeconds: number;
  timeBase?: TimeBase;
  sourceSceneStartSeconds?: number;
}

export interface ComputedSegmentTiming {
  id: string;
  sceneId: string;
  offsetSeconds: number;
  measuredDurationSeconds: number;
  endOffsetSeconds: number;
  timeBase: TimeBase;
}

export interface SceneTimelineResult {
  sceneId: string;
  sceneDurationSeconds: number;
  segments: ComputedSegmentTiming[];
  tailOffsetSeconds: number;
  overrunSeconds: number;
  isOverrun: boolean;
}

export interface CrossSceneOverlap {
  segmentId: string;
  sceneId: string;
  otherSceneId: string;
  endOffsetSeconds: number;
  sceneDurationSeconds: number;
}

export interface SceneRange {
  sceneId: string;
  startSeconds: number;
  durationSeconds: number;
}

export const DEFAULT_FRAME_TOLERANCE_SECONDS = 0.042;

export function computeSegmentOffset(
  startSeconds: number,
  timeBase: TimeBase,
  sourceSceneStartSeconds = 0,
): number {
  const raw = timeBase === 'absolute' ? startSeconds - sourceSceneStartSeconds : startSeconds;
  return Number(raw.toFixed(6));
}

export function computeTargetStarts(sceneDurations: number[]): {
  starts: number[];
  totalSeconds: number;
} {
  const starts: number[] = [];
  let cursor = 0;
  for (const dur of sceneDurations) {
    starts.push(Number(cursor.toFixed(6)));
    cursor += dur;
  }
  return {
    starts,
    totalSeconds: Number(cursor.toFixed(6)),
  };
}

export function computeSceneTimeline(options: {
  sceneId: string;
  sceneDurationSeconds: number;
  segments: TimelineSegmentInput[];
  toleranceSeconds?: number;
}): SceneTimelineResult {
  const tolerance = options.toleranceSeconds ?? DEFAULT_FRAME_TOLERANCE_SECONDS;
  const computed: ComputedSegmentTiming[] = [];
  let tail = 0;

  for (const seg of options.segments) {
    if (seg.sceneId !== options.sceneId) continue;
    const timeBase: TimeBase = seg.timeBase ?? 'relative';
    const offset = computeSegmentOffset(seg.startSeconds, timeBase, seg.sourceSceneStartSeconds ?? 0);
    const end = Number((offset + seg.measuredDurationSeconds).toFixed(6));
    if (end > tail) {
      tail = end;
    }
    computed.push({
      id: seg.id,
      sceneId: seg.sceneId,
      offsetSeconds: offset,
      measuredDurationSeconds: seg.measuredDurationSeconds,
      endOffsetSeconds: end,
      timeBase,
    });
  }

  const overrunRaw = Math.max(0, tail - options.sceneDurationSeconds);
  const overrunSeconds = Number(overrunRaw.toFixed(3));
  return {
    sceneId: options.sceneId,
    sceneDurationSeconds: options.sceneDurationSeconds,
    segments: computed,
    tailOffsetSeconds: Number(tail.toFixed(3)),
    overrunSeconds,
    isOverrun: tail > options.sceneDurationSeconds + tolerance,
  };
}

export function detectCrossSceneOverlaps(options: {
  scenes: SceneRange[];
  segments: ComputedSegmentTiming[];
  toleranceSeconds?: number;
}): CrossSceneOverlap[] {
  const tolerance = options.toleranceSeconds ?? DEFAULT_FRAME_TOLERANCE_SECONDS;
  const overlaps: CrossSceneOverlap[] = [];
  const byId = new Map(options.scenes.map((s) => [s.sceneId, s]));

  for (const seg of options.segments) {
    const owner = byId.get(seg.sceneId);
    if (!owner) continue;
    const segAbsEnd = owner.startSeconds + seg.endOffsetSeconds;
    for (const other of options.scenes) {
      if (other.sceneId === owner.sceneId) continue;
      if (other.startSeconds >= owner.startSeconds + owner.durationSeconds - tolerance) {
        if (segAbsEnd > other.startSeconds + tolerance) {
          overlaps.push({
            segmentId: seg.id,
            sceneId: owner.sceneId,
            otherSceneId: other.sceneId,
            endOffsetSeconds: seg.endOffsetSeconds,
            sceneDurationSeconds: owner.durationSeconds,
          });
        }
      }
    }
  }
  return overlaps;
}
