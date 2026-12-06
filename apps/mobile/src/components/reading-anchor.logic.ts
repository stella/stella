/**
 * Where a reader is in a scrolled list, kept across a re-measure of its
 * rows (the column narrowed or widened, the text size changed), when every
 * row may wrap to another height. Everything is along the list's content,
 * from its start: for an inverted list, as a chat thread is, the start is
 * the newest row, at the bottom of the screen.
 */

/** A row's place along the content: its start and its height. */
export type RowFrame = { readonly height: number; readonly y: number };

/** The scroll position, the visible height and the content's height. */
export type ScrollMetrics = {
  readonly content: number;
  readonly offset: number;
  readonly viewport: number;
};

/**
 * The row under the middle of the viewport, and how far into it the middle
 * is, as a share of the row's height, so a row that wraps taller keeps the
 * same passage in the middle.
 */
export type RowPosition = { readonly fraction: number; readonly id: string };

export type ReadingPosition =
  /** At the content's start: the newest message in a chat thread. */
  | { readonly kind: "start" }
  /**
   * At the content's end, the oldest message loaded, which was `lastId`.
   * Once older rows are paged in past it, the reader is no longer at the
   * end and keeps to `row` instead.
   */
  | {
      readonly kind: "end";
      readonly lastId: string;
      readonly row: RowPosition;
    }
  | ({ readonly kind: "row" } & RowPosition);

/** How close to an edge still counts as at it, in points. */
export const EDGE_SLOP = 4;

const lastOffset = ({
  content,
  viewport,
}: Omit<ScrollMetrics, "offset">): number => Math.max(0, content - viewport);

/** The row laid out furthest along the content. */
const lastRowId = (
  frames: ReadonlyMap<string, RowFrame>,
): string | undefined => {
  let last: { id: string; y: number } | undefined;
  for (const [id, frame] of frames) {
    if (last === undefined || frame.y > last.y) {
      last = { id, y: frame.y };
    }
  }
  return last?.id;
};

/**
 * The row under the viewport's middle; between rows, the nearest one, at
 * its nearer edge.
 */
const rowAt = (
  middle: number,
  frames: ReadonlyMap<string, RowFrame>,
): RowPosition | undefined => {
  let nearest: { distance: number; id: string; frame: RowFrame } | undefined;
  for (const [id, frame] of frames) {
    if (frame.height <= 0) {
      continue;
    }
    const distance =
      middle < frame.y
        ? frame.y - middle
        : Math.max(0, middle - (frame.y + frame.height));
    if (nearest === undefined || distance < nearest.distance) {
      nearest = { distance, frame, id };
    }
  }
  if (nearest === undefined) {
    return undefined;
  }
  const fraction = (middle - nearest.frame.y) / nearest.frame.height;
  return { fraction: Math.min(1, Math.max(0, fraction)), id: nearest.id };
};

/**
 * The reader's position: at the start, at the end, or on the row under the
 * viewport's middle; undefined away from the start while no row has been
 * measured.
 */
export const readingPosition = (
  metrics: ScrollMetrics,
  frames: ReadonlyMap<string, RowFrame>,
): ReadingPosition | undefined => {
  if (metrics.offset <= EDGE_SLOP) {
    return { kind: "start" };
  }
  const row = rowAt(metrics.offset + metrics.viewport / 2, frames);
  if (row === undefined) {
    return undefined;
  }
  const lastId = lastRowId(frames);
  if (
    lastId !== undefined &&
    metrics.offset >= lastOffset(metrics) - EDGE_SLOP
  ) {
    return { kind: "end", lastId, row };
  }
  return { kind: "row", ...row };
};

/**
 * The offset that puts the reader back where they were, the rows measured
 * anew, or undefined when the row they read is no longer laid out.
 */
export const restoredOffset = (
  position: ReadingPosition,
  frames: ReadonlyMap<string, RowFrame>,
  metrics: Omit<ScrollMetrics, "offset">,
): number | undefined => {
  const last = lastOffset(metrics);
  const offsetOf = ({ fraction, id }: RowPosition): number | undefined => {
    const frame = frames.get(id);
    if (frame === undefined) {
      return undefined;
    }
    const middle = frame.y + fraction * frame.height;
    return Math.min(last, Math.max(0, middle - metrics.viewport / 2));
  };
  switch (position.kind) {
    case "start": {
      return 0;
    }
    case "end": {
      return lastRowId(frames) === position.lastId
        ? last
        : offsetOf(position.row);
    }
    case "row": {
      return offsetOf(position);
    }
  }
};
