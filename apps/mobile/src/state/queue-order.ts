/** Vertical spacing between messages (gap-1). */
export const QUEUE_GAP = 4;
type Row = { readonly id: string };

/** Cross a neighbour when the moving edge passes its midpoint. Rows can
 * wrap to different heights, including when a message's actions are open. */
export const queueDropIndex = (
  items: readonly Row[],
  heights: ReadonlyMap<string, number>,
  from: number,
  dy: number,
): number => {
  const step = dy < 0 ? -1 : 1;
  let remaining = Math.abs(dy);
  let to = from;
  for (let i = from + step; i >= 0 && i < items.length; i += step) {
    const next = items[i];
    if (!next) {
      break;
    }
    const height = heights.get(next.id);
    if (height === undefined || remaining < (height + QUEUE_GAP) / 2) {
      break;
    }
    remaining -= height + QUEUE_GAP;
    to = i;
  }
  return to;
};

/** The queue API inserts before an id. A downward move first vacates the
 * source position, so it targets the row after the destination. */
export const queueMoveBefore = (
  items: readonly Row[],
  from: number,
  to: number,
): string | null => items[to > from ? to + 1 : to]?.id ?? null;
