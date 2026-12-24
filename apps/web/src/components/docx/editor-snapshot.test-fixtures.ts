import type { SnapshotEditor } from "./editor-snapshot";

/** An editor holding changes it writes, and has written, once `save` answers. */
export const changedEditor = (save: SnapshotEditor["save"]): SnapshotEditor => {
  let isWritten = false;
  return {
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
  const editor: SnapshotEditor = {
    hasPendingChanges: () => text !== written,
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
  };
  return {
    editor,
    text: () => text,
    type: (typed: string) => {
      text += typed;
    },
  };
};
