// The geometry of a sparkline: a run of values drawn as one line across a
// fixed box, oldest at the start, with the area under it closed to the
// baseline.

/** The drawing box, in the SVG's own units; one unit is one CSS pixel at
 *  the component's default size. */
export const SPARKLINE_WIDTH = 64;
export const SPARKLINE_HEIGHT = 24;

/** The line's width in CSS pixels; it stays this width at any size. */
export const SPARKLINE_STROKE_WIDTH = 1.5;

/** Room above the highest value, so a peak and its round join never touch
 *  the top edge. */
export const SPARKLINE_TOP_PADDING = 3;
/** Room at the sides for half the stroke and its round caps. */
export const SPARKLINE_EDGE_PADDING = 1;
/** Where zero sits: on the baseline of a line of small text centred beside
 *  the box, not on the box's bottom edge, so a flat line reads as part of
 *  the row rather than as an underline. */
export const SPARKLINE_BASELINE = 17;

export type SparklinePaths = {
  /** The line through every value. */
  line: string;
  /** The line closed down to the baseline, for the fill under it. */
  area: string;
  /** Whether nothing rises above the baseline. */
  flat: boolean;
};

const round = (value: number): number => Math.round(value * 100) / 100;

/** A value that cannot be drawn (negative, NaN, infinite) counts as none. */
const drawable = (value: number): number =>
  Number.isFinite(value) && value > 0 ? value : 0;

/**
 * The line and area paths for `values`. The highest value reaches the top
 * padding; every value at zero, or fewer than two values (one value has no
 * trend to draw), draws a flat line on the baseline, so an unused item
 * still shows its track.
 */
export const sparklinePaths = (values: readonly number[]): SparklinePaths => {
  const start = SPARKLINE_EDGE_PADDING;
  const end = SPARKLINE_WIDTH - SPARKLINE_EDGE_PADDING;
  const baseline = SPARKLINE_BASELINE;
  const top = SPARKLINE_TOP_PADDING;
  const drawn = values.map(drawable);
  // A loop, not a spread: a spread of a long series exceeds the engine's
  // argument limit.
  let highest = 0;
  for (const value of drawn) {
    highest = Math.max(highest, value);
  }

  if (drawn.length < 2 || highest === 0) {
    const line = `M${start} ${baseline}H${end}`;
    return { line, area: `${line}Z`, flat: true };
  }

  const step = (end - start) / (drawn.length - 1);
  const points = drawn.map(
    (value, index) =>
      `${round(start + index * step)} ${round(
        baseline - (value / highest) * (baseline - top),
      )}`,
  );
  const line = `M${points.join("L")}`;
  return {
    line,
    area: `${line}L${end} ${baseline}L${start} ${baseline}Z`,
    flat: false,
  };
};
