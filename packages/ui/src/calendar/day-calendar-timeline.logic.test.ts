import { expect, test } from "bun:test";
import * as fc from "fast-check";

import { assertProperty } from "@stll/property-testing";

import {
  editTimelineRange,
  intersectRanges,
  projectTimeline,
  stackTimeline,
} from "./day-calendar-timeline.logic";
import { getDayBounds } from "./day-calendar.logic";

const minutes = (start: number, end: number) => ({
  startMs: start * 60_000,
  endMs: end * 60_000,
});
const day = minutes(0, 1440);

test("the strip stacks partial overlaps and shared calls without changing the lines", () => {
  const blocks = [
    { id: "lease", ...minutes(540, 582) },
    { id: "schedule", ...minutes(572, 620) },
    { id: "first", ...minutes(630, 645) },
    { id: "second", ...minutes(630, 645) },
  ];
  const strip = stackTimeline(blocks, minutes(540, 660));
  expect(strip.map(({ lane }) => lane)).toEqual([0, 1, 0, 1]);
  expect(strip.map(({ width }) => width * 120)).toEqual([42, 48, 15, 15]);
  expect(intersectRanges(minutes(540, 582), minutes(572, 620))).toEqual(
    minutes(572, 582),
  );
  expect(intersectRanges(minutes(540, 582), minutes(582, 600))).toBeNull();
});

test("clipping to the zoomed view never cuts a move or a resize", () => {
  const range = minutes(540, 582);
  const extended = editTimelineRange(range, {
    day,
    part: "start",
    steps: -6,
    stepMinutes: 5,
  });
  expect(extended).toEqual(minutes(510, 582));
  expect(projectTimeline(extended, minutes(540, 660))).toEqual({
    left: 0,
    width: 42 / 120,
  });
  expect(projectTimeline(extended, minutes(582, 660))).toBeNull();
  expect(
    editTimelineRange(range, { day, part: "move", steps: 8, stepMinutes: 5 }),
  ).toEqual(minutes(580, 622));
});

test("each repeated hour takes its own space", () => {
  const fall = getDayBounds({
    date: "2026-10-25",
    timeZone: "Europe/Prague",
    startHour: 0,
    endHour: 24,
  });
  const first = fall.startMs + 2 * 3_600_000;
  const second = first + 3_600_000;
  expect(projectTimeline({ startMs: first, endMs: second }, fall)).toEqual({
    left: 2 / 25,
    width: 1 / 25,
  });
  expect(
    projectTimeline({ startMs: second, endMs: second + 3_600_000 }, fall),
  ).toEqual({ left: 3 / 25, width: 1 / 25 });
});

test("moves preserve duration and resizes preserve the opposite edge", async () => {
  await assertProperty(
    "moves preserve duration and resizes preserve the opposite edge",
    fc.property(
      fc.integer({ min: 0, max: day.endMs - 1 }).chain((startMs) =>
        fc.record({
          startMs: fc.constant(startMs),
          endMs: fc.integer({ min: startMs + 1, max: day.endMs }),
        }),
      ),
      fc.constantFrom("move" as const, "start" as const, "end" as const),
      fc.integer({ min: -1440, max: 1440 }),
      fc.integer({ min: 1, max: 60 }),
      (range, part, steps, stepMinutes) => {
        const next = editTimelineRange(range, {
          day,
          part,
          steps,
          stepMinutes,
        });
        expect(next.startMs).toBeGreaterThanOrEqual(day.startMs);
        expect(next.endMs).toBeLessThanOrEqual(day.endMs);
        expect(next.endMs).toBeGreaterThan(next.startMs);
        if (part === "move") {
          expect(next.endMs - next.startMs).toBe(range.endMs - range.startMs);
        }
        if (part === "start") {
          expect(next.endMs).toBe(range.endMs);
        }
        if (part === "end") {
          expect(next.startMs).toBe(range.startMs);
        }
      },
    ),
  );
});
