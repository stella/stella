import type { Bounds } from "@/lib/pdf/page-editor/content-edit";
import type { ViewerLine } from "@/lib/pdf/viewer-protocol";

export type Revision = { bytes: Uint8Array; page: number };
export type ContentHistory = {
  past: Revision[];
  present: Revision;
  future: Revision[];
};

// Keep the exact bytes that were previewed, including font subsets and image IDs.
// Bound retained snapshots separately from the original and the current version.
const MAX_HISTORY_BYTES = 100 * 1024 * 1024;
const MAX_STEPS = 50;
export const recordEdit = (
  history: ContentHistory,
  present: Revision,
): ContentHistory => {
  const past = [...history.past, history.present];
  let total = 0;
  let start = past.length;
  for (let i = past.length - 1; i >= 0 && past.length - i <= MAX_STEPS; i--) {
    const item = past.at(i);
    if (!item) {
      break;
    }
    total += item.bytes.byteLength;
    if (total > MAX_HISTORY_BYTES) {
      break;
    }
    start = i;
  }
  return { past: past.slice(start), present, future: [] };
};
export const stepHistory = (
  history: ContentHistory,
  direction: "undo" | "redo",
): ContentHistory => {
  const { past, present, future } = history;
  if (direction === "undo") {
    const previous = past.at(-1);
    return previous
      ? {
          past: past.slice(0, -1),
          present: previous,
          future: [present, ...future],
        }
      : history;
  }
  const next = future.at(0);
  return next
    ? { past: [...past, present], present: next, future: future.slice(1) }
    : history;
};

// Viewer dimensions follow the text baseline. Darkline selects by the
// axis-aligned rectangle on the displayed page.
export const lineBounds = ({
  x,
  y,
  width,
  height,
  angle,
}: ViewerLine): Bounds => {
  const vertical = Math.abs(Math.sin(angle)) > 0.7;
  const dx = (vertical ? height : width) / 2;
  const dy = (vertical ? width : height) / 2;
  return [x - dx, y - dy, x + dx, y + dy];
};
export const orderedBounds = ([x, y, endX, endY]: Bounds): Bounds => [
  Math.min(x, endX),
  Math.min(y, endY),
  Math.max(x, endX),
  Math.max(y, endY),
];
