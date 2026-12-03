type Span = { start: number; end: number };

/** Sorted interval index. Queries visit only binary-search probes and overlaps. */
export const instrumentSpanIndex = <T extends Span>(rows: readonly T[]) => {
  let steps = 0;
  const ordered = rows.toSorted((a, b) => a.start - b.start || b.end - a.end);
  const ends = rows.map((row) => row.end).toSorted((a, b) => a - b);
  const maximumEnds: number[] = [];
  let maximum = 0;
  for (const row of ordered) {
    maximum = Math.max(maximum, row.end);
    maximumEnds.push(maximum);
  }
  const lowerBound = (
    length: number,
    before: (index: number) => boolean,
  ): number => {
    let low = 0;
    let high = length;
    while (low < high) {
      steps++;
      const middle = Math.floor((low + high) / 2);
      if (before(middle)) {
        low = middle + 1;
      } else {
        high = middle;
      }
    }
    return low;
  };
  return {
    get steps(): number {
      return steps;
    },
    precedingEnd(start: number): number {
      const index = lowerBound(
        ends.length,
        (at) => (ends.at(at) ?? Infinity) <= start,
      );
      return index === 0 ? 0 : (ends.at(index - 1) ?? 0);
    },
    nextStart(end: number, fallback: number): number {
      const index = lowerBound(
        ordered.length,
        (at) => (ordered.at(at)?.start ?? Infinity) < end,
      );
      return ordered.at(index)?.start ?? fallback;
    },
    overlapping(span: Span): T[] {
      const first = lowerBound(
        maximumEnds.length,
        (at) => (maximumEnds.at(at) ?? Infinity) <= span.start,
      );
      const found: T[] = [];
      for (let at = first; at < ordered.length; at++) {
        steps++;
        const row = ordered.at(at);
        if (row === undefined || row.start >= span.end) {
          break;
        }
        if (row.end > span.start) {
          found.push(row);
        }
      }
      return found;
    },
  };
};
