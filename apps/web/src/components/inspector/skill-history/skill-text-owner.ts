import { Result } from "better-result";

import { detached } from "@/lib/detached";

/** How long typing pauses before it is saved. */
const SKILL_TEXT_SAVE_DELAY_MS = 400;

/** Which of a skill's files a write puts other text into. */
type ReplacedFiles = "all" | readonly string[];

const NO_FILES: readonly string[] = [];

export type SkillFileText = { content: string; path: string };

/** A write of this window: the copy it was based on, and the one it made. */
export type SkillCopyWrite = {
  copyVersion: string;
  expectedCopyVersion: string;
  replaced: ReplacedFiles;
};

type UnsavedSkillText = {
  /** Names the copy whose text the typing started from. */
  base: string;
  content: string;
  /** Counts the edits: this text is safe once its own number is saved. */
  edit: number;
  /** Why the last try to save exactly this text did not go through. */
  failure: "conflict" | "other" | null;
  /** The editor it was typed in; null for text put there some other way. */
  writer: symbol | null;
};

/** What the server does not hold yet, by path. */
type UnsavedSkillTexts = ReadonlyMap<string, UnsavedSkillText>;

const NOTHING_UNSAVED: UnsavedSkillTexts = new Map();

type SkillTextOwnerOptions = {
  /** Tells which refusals mean that somebody else changed the skill. */
  isConflict: (error: unknown) => boolean;
  onFailed: (path: string, error: unknown) => void;
  /** The server holds this text now. Runs before it stops being unsaved. */
  onSaved: (file: SkillFileText, write: SkillCopyWrite) => void;
  onWritten: (write: SkillCopyWrite) => void;
  /** Runs `task` after a pause; answers how to call it off. */
  schedule: (task: () => void, delayMs: number) => () => void;
  send: (
    file: SkillFileText,
    expectedCopyVersion: string,
  ) => Promise<{ copyVersion: string }>;
};

type EditOptions = {
  /** The version of the copy whose text the editor shows. */
  base: string;
  writer: symbol | null;
};

type WriteOptions = {
  /** The version of the copy the person looks at. */
  base: string;
  /** Send `base` as it is, whatever this window has written since. */
  exact?: boolean | undefined;
  replaced?: ReplacedFiles | undefined;
};

/** Whether a write left the text of a file, or of all of them, as it was. */
const keepsText = ({ replaced }: SkillCopyWrite, path: string | undefined) =>
  replaced !== "all" && (path === undefined || !replaced.includes(path));

/** The writes of one window to one skill, one after the other. */
const createWriteLine = (onWritten: (write: SkillCopyWrite) => void) => {
  let lastTurn = Promise.resolve<unknown>(undefined);
  const successors = new Map<string, SkillCopyWrite>();

  /**
   * The newest copy that differs from `version` only by writes of this
   * window. For one file it stops before a write that put other text into it.
   */
  const latest = (version: string, path?: string): string => {
    let current = version;
    for (
      let next = successors.get(current);
      next !== undefined && keepsText(next, path);
      next = successors.get(current)
    ) {
      current = next.copyVersion;
    }
    return current;
  };

  const inTurn = async <T>(run: () => Promise<T>): Promise<T> => {
    const previous = lastTurn;
    const turn = Promise.withResolvers<undefined>();
    lastTurn = turn.promise;
    await previous;
    try {
      return await run();
    } finally {
      turn.resolve(undefined);
    }
  };

  const written = (write: SkillCopyWrite) => {
    // A write that changed nothing leaves the copy as it was.
    if (write.copyVersion !== write.expectedCopyVersion) {
      successors.set(write.expectedCopyVersion, write);
      onWritten(write);
    }
  };

  /** Write to the skill behind the writes already on their way. */
  const write = async <T extends { copyVersion: string }>(
    run: (expectedCopyVersion: string) => Promise<T>,
    { base, exact = false, replaced = NO_FILES }: WriteOptions,
  ): Promise<T> =>
    await inTurn(async () => {
      const expectedCopyVersion = exact ? base : latest(base);
      const result = await run(expectedCopyVersion);
      written({
        copyVersion: result.copyVersion,
        expectedCopyVersion,
        replaced,
      });
      return result;
    });

  return { inTurn, latest, write, written };
};

/** Where the text typed under a file's old path belongs. */
const createFilePaths = () => {
  const successors = new Map<string, string>();
  return {
    currentPath: (path: string): string => {
      let current = path;
      for (
        let next = successors.get(current);
        next !== undefined;
        next = successors.get(current)
      ) {
        current = next;
      }
      return current;
    },
    renamed: (from: string, to: string) => {
      successors.delete(to);
      if (from !== to) {
        successors.set(from, to);
      }
    },
    /** Another file stands at this path now. */
    reused: (path: string) => {
      successors.delete(path);
    },
  };
};

/**
 * Everything typed into one skill that is not saved yet, and every write this
 * window makes to it. The page, the full screen and the side panel all type
 * into the one owner, so there is one newest text per file and one line of
 * writes.
 *
 * A text is unsaved until the write of its own edit number is confirmed. An
 * equal text saved earlier proves nothing: another one may still be on its
 * way behind it.
 */
export const createSkillTextOwner = ({
  isConflict,
  onFailed,
  onSaved,
  onWritten,
  schedule,
  send,
}: SkillTextOwnerOptions) => {
  let unsaved = NOTHING_UNSAVED;
  let edits = 0;
  const { inTurn, latest, write, written } = createWriteLine(onWritten);
  const { currentPath, renamed, reused } = createFilePaths();
  const listeners = new Set<() => void>();
  const pauses = new Map<string, () => void>();
  const queued = new Map<string, Promise<void>>();
  const sending = new Map<string, { done: Promise<void>; edit: number }>();

  const change = (update: (texts: Map<string, UnsavedSkillText>) => void) => {
    const next = new Map(unsaved);
    update(next);
    unsaved = next;
    for (const listener of listeners) {
      listener();
    }
  };

  const callOff = (path: string) => {
    pauses.get(path)?.();
    pauses.delete(path);
  };

  const sendNewest = async (path: string) => {
    const text = unsaved.get(path);
    if (text === undefined) {
      return;
    }
    const file = { content: text.content, path };
    const expectedCopyVersion = latest(text.base, path);
    const sent = await Result.tryPromise(
      async () => await send(file, expectedCopyVersion),
    );
    const isNewest = () => unsaved.get(path)?.edit === text.edit;
    if (sent.isErr()) {
      const error = sent.error.cause;
      // Text typed since then is on its way and speaks for itself.
      if (isNewest()) {
        const failure = isConflict(error) ? "conflict" : "other";
        change((texts) => texts.set(path, { ...text, failure }));
        onFailed(path, error);
      }
      return;
    }
    const saved = {
      copyVersion: sent.value.copyVersion,
      expectedCopyVersion,
      replaced: NO_FILES,
    };
    written(saved);
    onSaved(file, saved);
    if (isNewest()) {
      change((texts) => texts.delete(path));
    }
  };

  /** Save what the file holds when its turn comes. */
  const save = async (path: string): Promise<void> => {
    callOff(path);
    const current = sending.get(path);
    if (current !== undefined && current.edit === unsaved.get(path)?.edit) {
      return await current.done;
    }
    const waiting = queued.get(path);
    if (waiting !== undefined) {
      return await waiting;
    }
    const turn = inTurn(async () => {
      queued.delete(path);
      const at = currentPath(path);
      const text = unsaved.get(at);
      if (text === undefined) {
        return;
      }
      const done = sendNewest(at);
      sending.set(at, { done, edit: text.edit });
      await done;
      sending.delete(at);
    });
    queued.set(path, turn);
    return await turn;
  };

  const saveSoon = (path: string) => {
    callOff(path);
    pauses.set(
      path,
      schedule(() => {
        pauses.delete(path);
        detached(save(path), "skill-text.save");
      }, SKILL_TEXT_SAVE_DELAY_MS),
    );
  };

  const settleOnce = async (
    path: string | undefined,
    tried: Set<number>,
  ): Promise<void> => {
    const due = [...unsaved].filter(
      ([at, { edit }]) =>
        (path === undefined || at === currentPath(path)) && !tried.has(edit),
    );
    if (due.length === 0) {
      return;
    }
    await Promise.all(
      due.map(async ([at, { edit }]) => {
        tried.add(edit);
        await save(at);
      }),
    );
    // Text typed while the rest was being saved is saved too.
    await settleOnce(path, tried);
  };

  /**
   * Save everything typed so far, or one file of it, behind the writes
   * already on their way. False when some of it could not be saved.
   */
  const settle = async (path?: string): Promise<boolean> => {
    await settleOnce(path, new Set());
    return path === undefined
      ? unsaved.size === 0
      : !unsaved.has(currentPath(path));
  };

  const move = (from: string, to: string) => {
    const old = currentPath(from);
    renamed(old, to);
    if (old === to) {
      return;
    }
    const text = unsaved.get(old);
    if (text === undefined) {
      return;
    }
    change((texts) => {
      texts.delete(old);
      texts.set(to, text);
    });
    if (pauses.has(old)) {
      callOff(old);
      saveSoon(to);
    }
  };

  return {
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getSnapshot: () => unsaved,
    isWatched: () => listeners.size > 0,
    /** Takes text typed into a file; it saves once the typing pauses. */
    edit: (path: string, content: string, { base, writer }: EditOptions) => {
      const at = currentPath(path);
      const before = unsaved.get(at);
      edits += 1;
      const text = {
        base: before?.base ?? base,
        content,
        edit: edits,
        // Typing on does not undo what somebody else changed underneath.
        failure: before?.failure === "conflict" ? before.failure : null,
        writer,
      };
      change((texts) => texts.set(at, text));
      saveSoon(at);
    },
    settle,
    latest,
    write,
    /**
     * Rename a file once its text is saved, and take along what is typed into
     * it meanwhile. Null when the text could not be saved: the file keeps its
     * name then.
     */
    rename: async <T extends { copyVersion: string }>(
      { base, from, to }: { base: string; from: string; to: string },
      run: (expectedCopyVersion: string) => Promise<T>,
    ): Promise<T | null> => {
      if (!(await settle(from))) {
        return null;
      }
      return await write(
        async (expectedCopyVersion) => {
          const result = await run(expectedCopyVersion);
          move(from, to);
          return result;
        },
        { base },
      );
    },
    /** Another file stands at this path now. */
    created: reused,
    /** Gives up what is unsaved in one file, or in all of them. */
    discard: (path?: string) => {
      for (const at of path === undefined
        ? [...unsaved.keys()]
        : [currentPath(path)]) {
        callOff(at);
        if (unsaved.has(at)) {
          change((texts) => texts.delete(at));
        }
      }
    },
  };
};

export type SkillTextOwner = ReturnType<typeof createSkillTextOwner>;
