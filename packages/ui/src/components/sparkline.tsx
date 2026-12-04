import { cn } from "../lib/utils";
import {
  SPARKLINE_HEIGHT,
  SPARKLINE_STROKE_WIDTH,
  SPARKLINE_WIDTH,
  sparklinePaths,
} from "./sparkline.logic";

type SparklineProps = {
  /** The values in time order, oldest first. */
  values: readonly number[];
  /** What the line shows, read out in place of the drawing. */
  label: string;
  /** Placement or size overrides; the line takes the text colour. */
  className?: string;
};

/**
 * A small line of activity over time, with a light fill under it, in the
 * muted text colour. The time axis follows the reading direction: oldest at
 * the start, so in a right-to-left layout the newest value sits at the
 * left. Every value at zero draws a fainter flat line on the baseline.
 */
const Sparkline = ({ values, label, className }: SparklineProps) => {
  const { line, area, flat } = sparklinePaths(values);
  return (
    <svg
      aria-label={label}
      className={cn(
        "text-muted-foreground block h-6 w-16 shrink-0 overflow-visible rtl:-scale-x-100",
        className,
      )}
      data-flat={flat ? "" : undefined}
      data-slot="sparkline"
      preserveAspectRatio="none"
      role="img"
      viewBox={`0 0 ${SPARKLINE_WIDTH} ${SPARKLINE_HEIGHT}`}
    >
      {!flat && (
        <path d={area} fill="currentColor" fillOpacity={0.16} stroke="none" />
      )}
      <path
        d={line}
        fill="none"
        stroke="currentColor"
        strokeLinecap="round"
        strokeLinejoin="round"
        strokeOpacity={flat ? 0.5 : 1}
        strokeWidth={SPARKLINE_STROKE_WIDTH}
        vectorEffect="non-scaling-stroke"
      />
    </svg>
  );
};

export { Sparkline };
export type { SparklineProps };
