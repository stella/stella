import { useState } from "react";

import {
  useDebouncedCallback,
  useLatestCallback,
  useMountLayoutEffect,
} from "@stll/ui/effects";

import { createSerializedSaver } from "@/components/inspector/skill-history/serialized-save";

/** How long typing pauses before it is saved. */
const SAVE_DELAY_MS = 400;

const NO_DRAFTS: ReadonlyMap<string, string> = new Map();

type SendFile = (
  file: { content: string; path: string },
  options: { reportFailure: boolean },
) => Promise<boolean>;

type StoreFile = (
  path: string,
  content: string,
  reportFailure: boolean,
) => Promise<boolean>;

/** One ordered queue per file, and whether the last write of each held. */
const createFileSaves = (store: StoreFile) => {
  const failed = new Set<string>();
  const { drained, isBusy, save } = createSerializedSaver<string, string>(
    async (path, content, context) => {
      if (await store(path, content, !context.hasPending())) {
        failed.delete(path);
      } else {
        failed.add(path);
      }
    },
  );
  return {
    /** The file's text no longer waits for a write. */
    forget: (path: string) => failed.delete(path),
    isBusy,
    save,
    settle: async (): Promise<boolean> => {
      await drained();
      return failed.size === 0;
    },
  };
};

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
  const store: StoreFile = useLatestCallback(
    async (path, content, reportFailure) => {
      const saved = await send({ content, path }, { reportFailure });
      if (saved) {
        forget(path, content);
      }
      return saved;
    },
  );
  const [saves] = useState(() => createFileSaves(store));
  const saveSoon = useDebouncedCallback(saves.save, SAVE_DELAY_MS);
  // Before the pending save is cancelled with the page.
  useMountLayoutEffect(() => () => {
    saveSoon.flush();
  });
  /** Text typed while the rest was being saved is saved too. */
  const settleTyped = async (): Promise<boolean> => {
    saveSoon.flush();
    const saved = await saves.settle();
    return saved && saveSoon.isPending() ? await settleTyped() : saved;
  };
  return {
    drafts,
    edit: (path: string, content: string) => {
      setDrafts((current) => new Map(current).set(path, content));
      saveSoon(path, content);
    },
    /** Drops what a file holds: its text was replaced as a whole. */
    discard: (path: string) => {
      const content = drafts.get(path);
      if (content !== undefined) {
        saveSoon.cancel();
        saves.forget(path);
        forget(path, content);
      }
    },
    /**
     * Saves everything typed so far, behind the writes already on their way;
     * false when some of it could not be saved.
     */
    settle: async (): Promise<boolean> => {
      saveSoon.flush();
      for (const [path, content] of drafts) {
        if (!saves.isBusy(path)) {
          saves.save(path, content);
        }
      }
      return await settleTyped();
    },
  };
};
