/** A stretch of one text, by its offsets. */
export type OffsetSpan = { readonly start: number; readonly end: number };

/**
 * The items no span overlaps. `items` come in reading order; each pointer
 * only moves forward, so a chapter with thousands of citations costs one
 * sort of the spans and one pass.
 */
export const outsideSpans = <T extends OffsetSpan>(
  items: readonly T[],
  spans: readonly OffsetSpan[],
): T[] => {
  const merged: { start: number; end: number }[] = [];
  for (const { start, end } of spans
    .map((span) => ({ start: span.start, end: span.end }))
    .toSorted((left, right) => left.start - right.start)) {
    const last = merged.at(-1);
    // Spans that only touch stay apart: an empty item between them is outside.
    if (last !== undefined && start < last.end) {
      last.end = Math.max(last.end, end);
    } else {
      merged.push({ start, end });
    }
  }
  let next = 0;
  return items.filter(({ start, end }) => {
    let span = merged[next];
    while (span !== undefined && span.end <= start) {
      next += 1;
      span = merged[next];
    }
    return span === undefined || span.start >= end;
  });
};
