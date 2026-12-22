import { useState } from "react";

import {
  useDebouncedCallback,
  useLatestCallback,
  useMountLayoutEffect,
} from "@stll/ui/effects";

import { createSerializedSaver } from "@/components/inspector/skill-history/serialized-save";

/** As long as the Markdown editor waits before it hands a change on. */
const SAVE_DELAY_MS = 400;

const NO_DRAFTS: ReadonlyMap<string, string> = new Map();

type SendFile = (
  file: { content: string; path: string },
  options: { reportFailure: boolean },
) => Promise<boolean>;

/**
 * Text typed into a skill's files that the server does not hold yet, by path.
 * The page keeps it, not the file's editor, so a save that fails leaves the
 * text here for the next time the file is shown.
 */
export const useSkillFileDrafts = (send: SendFile) => {
  const [drafts, setDrafts] = useState(NO_DRAFTS);
  const forget = (path: string, content: string) =>
    setDrafts((current) => {
      if (current.get(path) !== content) {
        return current;
      }
      const next = new Map(current);
      next.delete(path);
      return next;
    });
  const store = useLatestCallback(
    async (path: string, content: string, reportFailure: boolean) => {
      const saved = await send({ content, path }, { reportFailure });
      if (saved) {
        forget(path, content);
      }
      return saved;
    },
  );
  const [save] = useState(() =>
    createSerializedSaver<string, string>(async (path, content, context) => {
      await store(path, content, !context.hasPending());
    }),
  );
  const saveSoon = useDebouncedCallback(save, SAVE_DELAY_MS);
  // Before the pending save is cancelled with the page.
  useMountLayoutEffect(() => () => {
    saveSoon.flush();
  });
  return {
    drafts,
    edit: (path: string, content: string) => {
      setDrafts((current) => new Map(current).set(path, content));
      saveSoon(path, content);
    },
    /** Saves what a file still holds; false when it could not be saved. */
    settle: async (path: string): Promise<boolean> => {
      const content = drafts.get(path);
      if (content === undefined) {
        return true;
      }
      saveSoon.cancel();
      return await store(path, content, true);
    },
  };
};
