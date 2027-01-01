/** Time in milliseconds, level from 0 to 1. */
export type SpeechSample = { readonly time: number; readonly level: number };

type SpeechColumnsArgs = {
  readonly samples: readonly SpeechSample[];
  readonly time: number;
  readonly columns: number;
  /** What all columns together show, in milliseconds. */
  readonly shown: number;
  /** The usual time between two samples, in milliseconds. */
  readonly frame: number;
};

/**
 * The level of each column, oldest first. A column stands for a fixed stretch
 * of time and shows the mean of the samples in it, so a finished bar keeps its
 * shape while it moves along. A column narrower than a frame may hold no
 * sample; it then lies on the line between its neighbours. A gap in capture
 * stays empty. `DotScopeSimulation.swift` draws by the same rule and passes
 * the same cases, `speech-columns.fixtures.json`.
 */
export const speechColumns = ({
  samples,
  time,
  columns,
  shown,
  frame,
}: SpeechColumnsArgs): number[] => {
  const stretch = shown / columns;
  const oldest = Math.floor(time / stretch) - columns + 1;
  const sums = Array.from({ length: columns }, () => 0);
  const counts = Array.from({ length: columns }, () => 0);
  for (const sample of samples) {
    const column = Math.floor(sample.time / stretch) - oldest;
    if (column >= 0 && column < columns) {
      sums[column] = (sums[column] ?? 0) + sample.level;
      counts[column] = (counts[column] ?? 0) + 1;
    }
  }
  let next = 0;
  return sums.map((sum, column) => {
    const count = counts[column] ?? 0;
    if (count > 0) {
      return sum / count;
    }
    const middle = (oldest + column + 0.5) * stretch;
    while ((samples[next]?.time ?? Infinity) < middle) {
      next += 1;
    }
    const before = samples[next - 1];
    const after = samples[next];
    if (!before) {
      return 0;
    }
    if (!after) {
      return middle - before.time <= frame ? before.level : 0;
    }
    const span = after.time - before.time;
    return span > frame * 3
      ? 0
      : before.level +
          ((after.level - before.level) * (middle - before.time)) / span;
  });
};
