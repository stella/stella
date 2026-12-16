/** At most this many PDF viewers stay mounted to limit memory. */
export const MAX_MOUNTED_PDFS = 3;

/**
 * The PDF tabs to keep mounted, most recently viewed first: the previous
 * order without closed tabs, with the active PDF moved to the front and the
 * list capped at {@link MAX_MOUNTED_PDFS}. Without an active PDF the order
 * only drops closed tabs.
 */
export const nextPdfRecency = ({
  previous,
  openPdfIds,
  activePdfId,
}: {
  previous: readonly string[];
  openPdfIds: ReadonlySet<string>;
  activePdfId: string | null;
}): readonly string[] => {
  const open = previous.filter((id) => openPdfIds.has(id));
  if (activePdfId === null) {
    return open;
  }
  return [activePdfId, ...open.filter((id) => id !== activePdfId)].slice(
    0,
    MAX_MOUNTED_PDFS,
  );
};

/** Whether two recency lists hold the same ids in the same order. */
export const samePdfRecency = (
  left: readonly string[],
  right: readonly string[],
): boolean =>
  left.length === right.length &&
  left.every((id, index) => id === right[index]);
