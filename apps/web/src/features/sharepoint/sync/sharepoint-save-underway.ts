/**
 * The documents this tab is saving and then writing to SharePoint. A save
 * shows its new version a moment before the push that follows it starts, and
 * the push takes a moment more: while either runs, the document's status
 * does not say that its current version is missing from SharePoint.
 */
import { create } from "zustand";

type SavesUnderway = {
  /** How many saves or pushes each document has running, by entity id. */
  counts: Readonly<Record<string, number>>;
};

const useSavesUnderway = create<SavesUnderway>(() => ({ counts: {} }));

const shift = (entityId: string, by: 1 | -1) => {
  useSavesUnderway.setState(({ counts }) => {
    const next = (counts[entityId] ?? 0) + by;
    const { [entityId]: _settled, ...others } = counts;
    return { counts: next > 0 ? { ...others, [entityId]: next } : others };
  });
};

/** Marks a save of the document as running; the answer ends it, once. */
export const holdSharepointSave = (entityId: string) => {
  shift(entityId, 1);
  let released = false;
  return () => {
    if (released) {
      return;
    }
    released = true;
    shift(entityId, -1);
  };
};

/** Runs `run` with the document's save marked as running throughout. */
export const holdingSharepointSave =
  <TArgs extends unknown[], TResult>(
    entityId: string,
    run: (...args: TArgs) => Promise<TResult>,
  ) =>
  async (...args: TArgs): Promise<TResult> => {
    const release = holdSharepointSave(entityId);
    try {
      return await run(...args);
    } finally {
      release();
    }
  };

/** Whether this tab is saving the document or writing it to SharePoint. */
export const useSharepointSaveUnderway = (entityId: string) =>
  useSavesUnderway((state) => (state.counts[entityId] ?? 0) > 0);
