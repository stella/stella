import { describe, expect, test } from "bun:test";

import {
  SPARKLINE_BASELINE,
  SPARKLINE_EDGE_PADDING,
  SPARKLINE_HEIGHT,
  SPARKLINE_STROKE_WIDTH,
  SPARKLINE_TOP_PADDING,
  SPARKLINE_WIDTH,
  sparklinePaths,
} from "./sparkline.logic";

const END = SPARKLINE_WIDTH - SPARKLINE_EDGE_PADDING;

/** The [x, y] points of a line path. */
const pointsOf = (path: string): [number, number][] =>
  path
    .slice(1)
    .split("L")
    .map((point) => {
      const [x, y] = point.split(" ").map(Number);
      return [x ?? Number.NaN, y ?? Number.NaN];
    });

describe("sparklinePaths", () => {
  test("draws every value at zero as a flat line on the baseline", () => {
    const { line, area, flat } = sparklinePaths([0, 0, 0, 0]);
    expect(line).toBe(
      `M${SPARKLINE_EDGE_PADDING} ${SPARKLINE_BASELINE}H${END}`,
    );
    expect(area).toBe(`${line}Z`);
    expect(flat).toBe(true);
  });

  test("draws no values, one value or undrawable values flat", () => {
    const flat = sparklinePaths([0, 0]);
    expect(sparklinePaths([])).toEqual(flat);
    expect(sparklinePaths([7])).toEqual(flat);
    expect(sparklinePaths([-3, Number.NaN, Infinity])).toEqual(flat);
  });

  test("raises a single peak to the top padding and keeps the rest on the baseline", () => {
    const { line, flat } = sparklinePaths([0, 0, 9, 0, 0]);
    const points = pointsOf(line);
    expect(flat).toBe(false);
    expect(points.map(([, y]) => y)).toEqual([
      SPARKLINE_BASELINE,
      SPARKLINE_BASELINE,
      SPARKLINE_TOP_PADDING,
      SPARKLINE_BASELINE,
      SPARKLINE_BASELINE,
    ]);
    expect(points.at(2)?.[0]).toBe(SPARKLINE_WIDTH / 2);
  });

  test("keeps the line inside the padded box, from the first value to the last", () => {
    const points = pointsOf(sparklinePaths([5, 40, 12, 40, 0, 3]).line);
    for (const [x, y] of points) {
      expect(x).toBeGreaterThanOrEqual(SPARKLINE_EDGE_PADDING);
      expect(x).toBeLessThanOrEqual(END);
      expect(y).toBeGreaterThanOrEqual(SPARKLINE_TOP_PADDING);
      expect(y).toBeLessThanOrEqual(SPARKLINE_BASELINE);
    }
    expect(points.at(0)?.[0]).toBe(SPARKLINE_EDGE_PADDING);
    expect(points.at(-1)?.[0]).toBe(END);
  });

  test("keeps half the stroke inside the box on every side", () => {
    const half = SPARKLINE_STROKE_WIDTH / 2;
    const points = pointsOf(sparklinePaths([0, 9, 0, 9]).line);
    for (const [x, y] of points) {
      expect(x - half).toBeGreaterThanOrEqual(0);
      expect(x + half).toBeLessThanOrEqual(SPARKLINE_WIDTH);
      expect(y - half).toBeGreaterThanOrEqual(0);
      expect(y + half).toBeLessThanOrEqual(SPARKLINE_HEIGHT);
    }
  });

  test("draws a long series without exceeding the argument limit", () => {
    const values = Array.from({ length: 300_000 }, (_, index) => index % 7);
    const points = pointsOf(sparklinePaths(values).line);
    expect(points).toHaveLength(values.length);
    expect(Math.min(...points.slice(0, 7).map(([, y]) => y))).toBe(
      SPARKLINE_TOP_PADDING,
    );
  });

  test("closes the area along the baseline", () => {
    const { line, area } = sparklinePaths([1, 4, 2]);
    expect(area).toBe(
      `${line}L${END} ${SPARKLINE_BASELINE}L${SPARKLINE_EDGE_PADDING} ${SPARKLINE_BASELINE}Z`,
    );
  });
});
