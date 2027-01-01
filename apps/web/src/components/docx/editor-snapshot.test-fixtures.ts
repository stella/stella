import type {
  CopyWriter,
  SnapshotEditor,
  SnapshotRecord,
  UnwrittenText,
} from "./editor-snapshot";

/** A record nothing asks: the test looks at the checkpoints alone. */
export const UNWATCHED: SnapshotRecord = {
  canSaveSelectively: () => true,
  holdsUnsavedWork: () => false,
  markStored: () => undefined,
  markUnsaved: () => undefined,
};

/** For an editor that writes its document every time. */
export const neverUnwritten = async (): Promise<UnwrittenText> =>
  await Promise.reject(new Error("The document was written"));

/** An editor holding changes it writes, and has written, once `save` answers. */
export const changedEditor = (
  save: SnapshotEditor["save"],
): SnapshotEditor & CopyWriter => {
  let isWritten = false;
  return {
    getEditor: () => ({
      getDocx: async () => await save({ selective: false }),
    }),
    hasPendingChanges: () => !isWritten,
    save: async (options) => {
      const buffer = await save(options);
      isWritten ||= buffer !== null;
      return buffer;
    },
  };
};

type TypingEditorOptions = {
  /** Runs while the document is written; false when it cannot be. */
  writing?: () => Promise<boolean>;
};

/**
 * An editor somebody types in. As the real one does, it takes the text when a
 * write begins, and calls its changes written only when none came meanwhile.
 * It tells nobody of a change: that is the test's to do, or to leave out.
 */
export const createTypingEditor = ({ writing }: TypingEditorOptions = {}) => {
  let text = "";
  let written = "";
  let isOnPage = true;
  const editor: SnapshotEditor & CopyWriter = {
    hasPendingChanges: () => isOnPage && text !== written,
    save: async () => {
      const taken = text;
      if (writing && !(await writing())) {
        return null;
      }
      if (text === taken) {
        written = taken;
      }
      return new TextEncoder().encode(taken).buffer;
    },
    // Writes the same bytes, and calls nothing written.
    getEditor: () => ({
      getDocx: async () => {
        const taken = text;
        return writing && !(await writing())
          ? null
          : new TextEncoder().encode(taken).buffer;
      },
    }),
  };
  return {
    editor,
    /** An editor taken off the page answers for its text no longer. */
    setOnPage: (next: boolean) => {
      isOnPage = next;
    },
    text: () => text,
    type: (typed: string) => {
      text += typed;
    },
  };
};
