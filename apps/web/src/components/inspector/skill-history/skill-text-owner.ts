import { Result } from "better-result";

import { SKILL_FILE_NAME } from "@stll/skills/format";

import { detached } from "@/lib/detached";

/** How long typing pauses before it is saved. */
const SKILL_TEXT_SAVE_DELAY_MS = 400;

/** Which of a skill's files a write puts other text into. */
type ReplacedFiles = "all" | readonly string[];

const NO_FILES: readonly string[] = [];

/** How many texts without an answer are remembered per file. */
const UNANSWERED_TEXTS_MAX = 20;

export type SkillFileText = { content: string; path: string };

/** The files a write gave another path: the old one, and the new one. */
type SkillFileMoves = ReadonlyMap<string, string>;

/** A write of this window: the copy it was based on, and the one it made. */
export type SkillCopyWrite = {
  copyVersion: string;
  expectedCopyVersion: string;
  moves: SkillFileMoves;
  /** By the path a file had before this write. */
  replaced: ReplacedFiles;
  /** Text this write put into files, by the path they have after it. */
  rewritten: readonly SkillFileText[];
};

/** A path means a file only together with the copy it was read from. */
type FileOfCopy = { copyVersion: string; path: string };

type UnsavedSkillText = {
  content: string;
  /** Counts the edits: this text is safe once its own number is saved. */
  edit: number;
  /** Why the last try to save exactly this text did not go through. */
  failure: "conflict" | "other" | null;
  /** Stays with the file when its path changes. */
  file: symbol;
  /** The file, in the copy whose text the typing started from. */
  origin: FileOfCopy;
  /** The text the typing started from; null when it was never read. */
  read: string | null;
  /**
   * Texts sent since then whose answer never came, newest last. The server
   * may hold one of them.
   */
  unanswered: readonly string[];
  /** The editor it was typed in; null for text put there some other way. */
  writer: symbol | null;
};

/** What the server does not hold yet, by the path the file has now. */
export type UnsavedSkillTexts = ReadonlyMap<string, UnsavedSkillText>;

type SkillTextOwnerOptions = {
  /** Tells which refusals mean that somebody else changed the skill. */
  isConflict: (error: unknown) => boolean;
  onFailed: (path: string, error: unknown) => void;
  /** After a refusal, the server turned out to hold text known here. */
  onFound: (file: SkillFileText, copyVersion: string) => void;
  /** The server holds this text now. Runs before it stops being unsaved. */
  onSaved: (file: SkillFileText, write: SkillCopyWrite) => void;
  /** Told when the first text becomes unsaved, and when none is any more. */
  onUnsaved: (anyUnsaved: boolean) => void;
  onWritten: (write: SkillCopyWrite) => void;
  /** The file as the server has it now; null when that is not known. */
  readStored: (
    path: string,
  ) => Promise<{ content: string; copyVersion: string } | null>;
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
  /** That text; null when it is not known to be the skill's. */
  read: string | null;
  writer: symbol | null;
};

type WriteOptions = {
  /** The version of the copy the person looks at. */
  base: string;
  /** Send `base` as it is, whatever this window has written since. */
  exact?: boolean | undefined;
  replaced?: ReplacedFiles | undefined;
};

type MoveOptions = {
  /** The version of the copy the person looks at. */
  base: string;
  moves: SkillFileMoves;
};

/** The copy a move made, and the files whose links followed it. */
type SavedMove = Pick<SkillCopyWrite, "copyVersion" | "rewritten">;

/**
 * What a change of several files came to. It waits, and nothing is written,
 * while text typed into one of the files could not be saved.
 */
type SkillFilesChange<T> =
  { type: "done"; result: T } | { type: "unsaved"; paths: readonly string[] };

/** Whether a write left the text of a file, or of all of them, as it was. */
const keepsText = ({ replaced }: SkillCopyWrite, path: string | undefined) =>
  replaced !== "all" && (path === undefined || !replaced.includes(path));

/** The writes of one window to one skill, one after the other. */
const createWriteLine = (onWritten: (write: SkillCopyWrite) => void) => {
  let lastTurn = Promise.resolve<unknown>(undefined);
  const successors = new Map<string, SkillCopyWrite>();

  /**
   * The newest copy that differs from `copyVersion` only by writes of this
   * window, and the path the file has now. The copy stops before a write that
   * put other text into the file; the path still follows when that write moved
   * it. A path read from a copy made after a move is the path of whatever file
   * stands there, never of the moved one.
   */
  const follow = <T extends string | undefined>({
    copyVersion,
    path,
  }: {
    copyVersion: string;
    path: T;
  }): { copyVersion: string; path: string | T } => {
    let version = copyVersion;
    let at: string | T = path;
    let hasSameText = true;
    let next = successors.get(copyVersion);
    while (next !== undefined) {
      const movedTo: string | undefined =
        at === undefined ? undefined : next.moves.get(at);
      if (!keepsText(next, at)) {
        if (movedTo === undefined) {
          break;
        }
        hasSameText = false;
      }
      if (hasSameText) {
        version = next.copyVersion;
      }
      at = movedTo ?? at;
      next = successors.get(next.copyVersion);
    }
    return { copyVersion: version, path: at };
  };

  /** Waits for the writes already on their way; the next waits for `end`. */
  const takeTurn = async (): Promise<{ end: () => void }> => {
    const previous = lastTurn;
    const turn = Promise.withResolvers<undefined>();
    lastTurn = turn.promise;
    await previous;
    return { end: () => turn.resolve(undefined) };
  };

  const inTurn = async <T>(run: () => Promise<T>): Promise<T> => {
    const turn = await takeTurn();
    try {
      return await run();
    } finally {
      turn.end();
    }
  };

  const written = (write: SkillCopyWrite) => {
    // A write that changed nothing leaves the copy as it was.
    if (write.copyVersion !== write.expectedCopyVersion) {
      successors.set(write.expectedCopyVersion, write);
      onWritten(write);
    }
  };

  const newestCopy = (base: string) =>
    follow({ copyVersion: base, path: undefined }).copyVersion;

  const beginWrite = async ({
    base,
    exact = false,
    replaced = NO_FILES,
  }: WriteOptions) => {
    const { end } = await takeTurn();
    const expectedCopyVersion = exact ? base : newestCopy(base);
    return {
      end,
      expectedCopyVersion,
      written: (copyVersion: string) =>
        written({
          copyVersion,
          expectedCopyVersion,
          moves: new Map(),
          replaced,
          rewritten: [],
        }),
    };
  };

  return { beginWrite, follow, inTurn, newestCopy, written };
};

type SkillCopyWriter = Pick<ReturnType<typeof createWriteLine>, "beginWrite">;

/** Write to a skill behind the writes already on their way. */
export const writeSkillCopy = async <T extends { copyVersion: string }>(
  { beginWrite }: SkillCopyWriter,
  send: (expectedCopyVersion: string) => Promise<T>,
  options: WriteOptions,
): Promise<T> => {
  const turn = await beginWrite(options);
  try {
    const saved = await send(turn.expectedCopyVersion);
    turn.written(saved.copyVersion);
    return saved;
  } finally {
    turn.end();
  }
};

type FailedSaveReasons = ReadonlyMap<string, string>;

/** A skill's page types details too; a side panel only ever shows files. */
type FailedSaveKind = "detail" | "file";

type FailedSave = {
  kind: FailedSaveKind;
  /** What the reader knows the text by. */
  name: string;
  /** Null: there is no more to say than that it failed. */
  reason: string | null;
};

/**
 * Why saves failed, by name. A follower shows every failure of the kinds it
 * follows, so nothing else needs to announce those; one nobody shows does.
 */
const createFailedSaves = () => {
  let reasons: FailedSaveReasons = new Map();
  const listeners = new Map<() => void, readonly FailedSaveKind[]>();
  const follow =
    (kinds: readonly FailedSaveKind[]) => (listener: () => void) => {
      listeners.set(listener, kinds);
      return () => {
        listeners.delete(listener);
      };
    };
  return {
    followAll: follow(["detail", "file"]),
    followFiles: follow(["file"]),
    getReasons: () => reasons,
    /** Whether somebody shows this very failure. */
    show: ({ kind, name, reason }: FailedSave) => {
      const next = new Map(reasons);
      if (reason === null) {
        next.delete(name);
      } else {
        next.set(name, reason);
      }
      reasons = next;
      for (const listener of listeners.keys()) {
        listener();
      }
      return [...listeners.values()].some((kinds) => kinds.includes(kind));
    },
  };
};

/** The unsaved texts by path, and everyone who follows them. */
const createUnsavedTexts = (onUnsaved: (anyUnsaved: boolean) => void) => {
  let unsaved: UnsavedSkillTexts = new Map();
  const listeners = new Set<() => void>();

  const change = (edit: (next: Map<string, UnsavedSkillText>) => void) => {
    const next = new Map(unsaved);
    edit(next);
    const hadUnsaved = unsaved.size > 0;
    const hasUnsaved = next.size > 0;
    unsaved = next;
    if (hadUnsaved !== hasUnsaved) {
      onUnsaved(hasUnsaved);
    }
    for (const listener of listeners) {
      listener();
    }
  };

  /** The text still unsaved in a file, under the path it has now. */
  const textOf = (file: symbol) =>
    [...unsaved].find(([, text]) => text.file === file);

  return {
    all: () => unsaved,
    change,
    textOf,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    update: (
      file: symbol,
      fields: (text: UnsavedSkillText) => Partial<UnsavedSkillText>,
    ) => {
      const found = textOf(file);
      if (found !== undefined) {
        const [path, text] = found;
        change((next) => {
          next.set(path, { ...text, ...fields(text) });
        });
      }
    },
  };
};

type UnsavedTexts = ReturnType<typeof createUnsavedTexts>;

/** One pause in the typing per file. */
const createPauses = (schedule: SkillTextOwnerOptions["schedule"]) => {
  const pauses = new Map<symbol, () => void>();
  const callOff = (file: symbol) => {
    pauses.get(file)?.();
    pauses.delete(file);
  };
  return {
    callOff,
    runLater: (file: symbol, run: () => void) => {
      callOff(file);
      pauses.set(
        file,
        schedule(() => {
          pauses.delete(file);
          run();
        }, SKILL_TEXT_SAVE_DELAY_MS),
      );
    },
  };
};

const createSettle = (
  texts: UnsavedTexts,
  save: (file: symbol) => Promise<void>,
) => {
  const settleOnce = async (
    only: symbol | undefined,
    tried: Set<number>,
  ): Promise<void> => {
    const due = [...texts.all().values()].filter(
      ({ edit, file }) =>
        (only === undefined || file === only) && !tried.has(edit),
    );
    if (due.length === 0) {
      return;
    }
    await Promise.all(
      due.map(async ({ edit, file }) => {
        tried.add(edit);
        await save(file);
      }),
    );
    // Text typed while the rest was being saved is saved too.
    await settleOnce(only, tried);
  };

  /**
   * Save everything typed so far, or one file of it, behind the writes
   * already on their way. False when some of it could not be saved.
   */
  return async (path?: string): Promise<boolean> => {
    const file = path === undefined ? undefined : texts.all().get(path)?.file;
    if (path !== undefined && file === undefined) {
      return true;
    }
    await settleOnce(file, new Set());
    return file === undefined ? texts.all().size === 0 : !texts.textOf(file);
  };
};

type FileChangesOptions = {
  drop: (path: string, text: UnsavedSkillText) => void;
  line: ReturnType<typeof createWriteLine>;
  settle: ReturnType<typeof createSettle>;
  texts: UnsavedTexts;
};

/** Changes of several files at once, which no typed text is lost in. */
const createFileChanges = ({
  drop,
  line,
  settle,
  texts,
}: FileChangesOptions) => {
  const { inTurn, newestCopy, written } = line;
  const unsavedAmong = (paths: readonly string[]) =>
    paths.filter((path) => texts.all().has(path));

  return {
    /**
     * Move files in one write once everything typed is saved, and take along
     * what is typed into them meanwhile. The instructions link to the files,
     * so their text has to be saved as well. Text typed for another file that
     * still waits at a new path keeps the files where they are.
     */
    move: async (
      { base, moves }: MoveOptions,
      run: (expectedCopyVersion: string) => Promise<SavedMove>,
    ): Promise<SkillFilesChange<SavedMove>> => {
      await settle();
      return await inTurn(async () => {
        // Text typed since then has no failure yet: it moves along.
        const paths = [
          ...[SKILL_FILE_NAME, ...moves.keys()].filter(
            (path) => (texts.all().get(path)?.failure ?? null) !== null,
          ),
          ...unsavedAmong([...moves.values()]),
        ];
        if (paths.length > 0) {
          return { type: "unsaved", paths };
        }
        const expectedCopyVersion = newestCopy(base);
        const result = await run(expectedCopyVersion);
        const oldPaths = new Map([...moves].map(([from, to]) => [to, from]));
        texts.change((next) => {
          const moving = [...moves].flatMap(([from, to]) => {
            const text = next.get(from);
            return text === undefined ? [] : [{ from, text, to }];
          });
          for (const { from } of moving) {
            next.delete(from);
          }
          for (const { text, to } of moving) {
            next.set(to, text);
          }
        });
        written({
          copyVersion: result.copyVersion,
          expectedCopyVersion,
          moves,
          replaced: result.rewritten.map(
            ({ path }) => oldPaths.get(path) ?? path,
          ),
          rewritten: result.rewritten,
        });
        return { type: "done", result };
      });
    },
    /** Delete files in one write once what is typed into them is saved. */
    remove: async <T extends { copyVersion: string }>(
      { base, paths }: { base: string; paths: readonly string[] },
      run: (expectedCopyVersion: string) => Promise<T>,
    ): Promise<SkillFilesChange<T>> => {
      await Promise.all(paths.map(async (path) => await settle(path)));
      const unsaved = unsavedAmong(paths);
      if (unsaved.length > 0) {
        return { type: "unsaved", paths: unsaved };
      }
      const result = await writeSkillCopy(line, run, {
        base,
        replaced: paths,
      });
      for (const path of paths) {
        const text = texts.all().get(path);
        if (text !== undefined) {
          drop(path, text);
        }
      }
      return { type: "done", result };
    },
  };
};

/**
 * Everything typed into one skill that is not saved yet, and every write this
 * window makes to it. The page, the full screen and the side panel all type
 * into the one owner, so there is one newest text per file and one line of
 * writes.
 *
 * A text is unsaved until the write of its own edit number is confirmed, or
 * until a read after a refusal shows it stored. An equal text saved earlier
 * proves nothing: another one may still be on its way behind it.
 */
export const createSkillTextOwner = ({
  isConflict,
  onFailed,
  onFound,
  onSaved,
  onUnsaved,
  onWritten,
  readStored,
  schedule,
  send,
}: SkillTextOwnerOptions) => {
  let edits = 0;
  const texts = createUnsavedTexts(onUnsaved);
  const line = createWriteLine(onWritten);
  const { beginWrite, follow, inTurn, written } = line;
  const { callOff, runLater } = createPauses(schedule);
  const queued = new Map<symbol, Promise<void>>();
  const sending = new Map<symbol, { done: Promise<void>; edit: number }>();

  /**
   * After a refusal: whether the server holds text this person has seen. It is
   * their own when only the answer was lost, or the text they started from
   * when somebody changed another part of the skill. Nobody's words are lost
   * then, and what is still unsaved follows on the copy that holds it.
   */
  const findKnown = async (
    file: symbol,
    { content, path }: SkillFileText,
    refused: string,
  ) => {
    const stored = await readStored(path);
    const newest = texts.textOf(file)?.[1];
    if (
      stored === null ||
      stored.copyVersion === refused ||
      newest === undefined ||
      ![newest.read, ...newest.unanswered, content].includes(stored.content)
    ) {
      return false;
    }
    onFound({ content: stored.content, path }, stored.copyVersion);
    if (newest.content === stored.content) {
      texts.change((next) => {
        next.delete(path);
      });
      return true;
    }
    texts.update(file, () => ({
      failure: null,
      origin: { copyVersion: stored.copyVersion, path },
      read: stored.content,
      unanswered: [],
    }));
    return true;
  };

  const sendNewest = async (file: symbol): Promise<void> => {
    const newest = texts.textOf(file);
    if (newest === undefined) {
      return;
    }
    const [path, { content, edit, origin }] = newest;
    const expectedCopyVersion = follow(origin).copyVersion;
    const sent = await Result.tryPromise(
      async () => await send({ content, path }, expectedCopyVersion),
    );
    const isNewest = () => texts.textOf(file)?.[1].edit === edit;
    if (sent.isErr()) {
      const error = sent.error.cause;
      const conflict = isConflict(error);
      if (
        conflict &&
        (await findKnown(file, { content, path }, expectedCopyVersion))
      ) {
        // Only another change to the skill refuses this again.
        await sendNewest(file);
        return;
      }
      if (!conflict) {
        texts.update(file, ({ unanswered }) => ({
          unanswered: [...unanswered, content].slice(-UNANSWERED_TEXTS_MAX),
        }));
      }
      // Text typed since then is on its way and speaks for itself.
      if (isNewest()) {
        texts.update(file, () => ({
          failure: conflict ? "conflict" : "other",
        }));
        onFailed(path, error);
      }
      return;
    }
    const saved = {
      copyVersion: sent.value.copyVersion,
      expectedCopyVersion,
      moves: new Map(),
      replaced: NO_FILES,
      rewritten: [],
    };
    written(saved);
    onSaved({ content, path }, saved);
    if (isNewest()) {
      texts.change((next) => {
        next.delete(path);
      });
      return;
    }
    // Text typed meanwhile was typed over the text just saved.
    texts.update(file, () => ({
      failure: null,
      origin: { copyVersion: saved.copyVersion, path },
      read: content,
      unanswered: [],
    }));
  };

  /** Save what the file holds when its turn comes. */
  const save = async (file: symbol): Promise<void> => {
    callOff(file);
    const current = sending.get(file);
    if (
      current !== undefined &&
      current.edit === texts.textOf(file)?.[1].edit
    ) {
      await current.done;
      return;
    }
    const waiting = queued.get(file);
    if (waiting !== undefined) {
      await waiting;
      return;
    }
    const turn = inTurn(async () => {
      queued.delete(file);
      const text = texts.textOf(file)?.[1];
      if (text === undefined) {
        return;
      }
      const done = sendNewest(file);
      sending.set(file, { done, edit: text.edit });
      await done;
      sending.delete(file);
    });
    queued.set(file, turn);
    await turn;
  };

  const settle = createSettle(texts, save);

  const drop = (path: string, { file }: UnsavedSkillText) => {
    callOff(file);
    texts.change((next) => {
      next.delete(path);
    });
  };
  const { move, remove } = createFileChanges({ drop, line, settle, texts });

  return {
    subscribe: texts.subscribe,
    getSnapshot: texts.all,
    failedSaves: createFailedSaves(),
    /** Takes text typed into a file; it saves once the typing pauses. */
    edit: (
      path: string,
      content: string,
      { base, read, writer }: EditOptions,
    ) => {
      const origin = { copyVersion: base, path };
      // The file may have another path since the editor read it.
      const at = follow(origin).path;
      const before = texts.all().get(at);
      edits += 1;
      const text = {
        content,
        edit: edits,
        // Typing on does not undo what somebody else changed underneath.
        failure: before?.failure === "conflict" ? before.failure : null,
        file: before?.file ?? Symbol(at),
        origin: before?.origin ?? origin,
        read: before === undefined ? read : before.read,
        unanswered: before === undefined ? [] : before.unanswered,
        writer,
      };
      texts.change((next) => {
        next.set(at, text);
      });
      runLater(text.file, () => detached(save(text.file), "skill-text.save"));
    },
    settle,
    /** The newest copy that holds the text the file has in `version`. */
    latest: (version: string, path: string) =>
      follow({ copyVersion: version, path }).copyVersion,
    beginWrite,
    write: async <T extends { copyVersion: string }>(
      run: (expectedCopyVersion: string) => Promise<T>,
      options: WriteOptions,
    ): Promise<T> => await writeSkillCopy(line, run, options),
    move,
    remove,
    /** Gives up what is unsaved in one file, or in all of them. */
    discard: (path?: string) => {
      for (const [at, text] of texts.all()) {
        if (path === undefined || at === path) {
          drop(at, text);
        }
      }
    },
    /** Gives up exactly these texts; what was typed since stays. */
    discardOnly: (given: UnsavedSkillTexts) => {
      for (const [at, text] of texts.all()) {
        if ([...given.values()].some(({ edit }) => edit === text.edit)) {
          drop(at, text);
        }
      }
    },
  };
};

export type SkillTextOwner = ReturnType<typeof createSkillTextOwner>;
