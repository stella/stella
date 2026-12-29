/**
 * How far a row that is not being dragged moves aside while one is: a row's
 * height towards the dragged row's start, when the drag crosses it.
 */
export const rowShift = ({
  drag,
  index,
  rowHeight,
}: {
  readonly drag: { readonly from: number; readonly to: number } | null;
  readonly index: number;
  readonly rowHeight: number;
}): number => {
  if (drag === null || index === drag.from) {
    return 0;
  }
  if (drag.from < drag.to && index > drag.from && index <= drag.to) {
    return -rowHeight;
  }
  if (drag.to < drag.from && index >= drag.to && index < drag.from) {
    return rowHeight;
  }
  return 0;
};
