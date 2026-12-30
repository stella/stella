import { panic } from "better-result";

import { type DayCalendarRange, layoutOverlaps } from "./day-calendar.logic";

const MINUTE_MS = 60_000;

export type TimelinePart = "start" | "move" | "end";

export const intersectRanges = (
  a: DayCalendarRange,
  b: DayCalendarRange,
): DayCalendarRange | null => {
  const startMs = Math.max(a.startMs, b.startMs);
  const endMs = Math.min(a.endMs, b.endMs);
  return startMs < endMs ? { startMs, endMs } : null;
};

/** Project elapsed time, including repeated hours, onto a physical left-to-right axis. */
export const projectTimeline = (
  range: DayCalendarRange,
  view: DayCalendarRange,
) => {
  const visible = intersectRanges(range, view);
  if (!visible) {
    return null;
  }
  const span = view.endMs - view.startMs;
  return {
    left: (visible.startMs - view.startMs) / span,
    width: (visible.endMs - visible.startMs) / span,
  };
};

export const stackTimeline = <T extends DayCalendarRange & { id: string }>(
  blocks: readonly T[],
  view: DayCalendarRange,
) => {
  const lanes = layoutOverlaps(blocks);
  return blocks.flatMap((block) => {
    const position = projectTimeline(block, view);
    const placement = lanes.get(block.id);
    return position && placement ? [{ block, ...position, ...placement }] : [];
  });
};

/** Apply a relative step to just one interval. The viewport and neighbouring
 * entries never constrain a move. Keep exact off-grid times and short pieces. */
export const editTimelineRange = (
  range: DayCalendarRange,
  {
    day,
    part,
    steps,
    stepMinutes,
  }: {
    day: DayCalendarRange;
    part: TimelinePart;
    steps: number;
    stepMinutes: number;
  },
): DayCalendarRange => {
  if (
    !Number.isSafeInteger(stepMinutes) ||
    stepMinutes < 1 ||
    !Number.isSafeInteger(steps)
  ) {
    panic("Timeline edits need whole steps and a positive minute increment");
  }
  const { startMs, endMs } = range;
  if (startMs < day.startMs || endMs > day.endMs || endMs <= startMs) {
    panic("Timeline edits need a positive interval within the day");
  }
  const delta = steps * stepMinutes * MINUTE_MS;
  const minimum = Math.min(MINUTE_MS, endMs - startMs);
  if (part === "start") {
    return {
      startMs: Math.max(
        day.startMs,
        Math.min(endMs - minimum, startMs + delta),
      ),
      endMs,
    };
  }
  if (part === "end") {
    return {
      startMs,
      endMs: Math.min(day.endMs, Math.max(startMs + minimum, endMs + delta)),
    };
  }
  const shift = Math.min(
    day.endMs - endMs,
    Math.max(day.startMs - startMs, delta),
  );
  return { startMs: startMs + shift, endMs: endMs + shift };
};
