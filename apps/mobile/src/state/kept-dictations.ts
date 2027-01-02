import { panic, Result } from "better-result";

import type {
  DesktopDictationCleanupStyle,
  DesktopDictationTranslationLanguage,
} from "@stll/api-contract/desktop-dictation-cleanup";

import type { Dictated } from "@/state/dictation";
import type { ModelClass } from "@/state/dictation-fallback";
import {
  expiryOf,
  keptAfter,
  keptFor,
  lacksPiece,
  NOTHING_NOTICES,
  recordingsToTranscribe,
  retryDelayMs,
  standingOf,
} from "@/state/dictation-kept";
import type {
  DictationField,
  KeptAccount,
  KeptDictation,
  KeptPiece,
  KeptRefusal,
  NothingNotice,
  PieceFailure,
} from "@/state/dictation-kept";

/** What the phone holds, and how many more it could not read. */
export type KeptListing = {
  readonly kept: readonly KeptDictation[];
  readonly unread: number;
};

/**
 * How many dictations signing out would delete: `unknown` when the phone
 * could not say, which is never none.
 */
export type HeldDictations = number | "unknown";

/** Where kept dictations live on the phone (`native/kept-dictation-files`). */
export type KeptFiles = {
  readonly list: () => Promise<Result<KeptListing, unknown>>;
  /** Each says whether it was done. */
  readonly keep: (
    kept: KeptDictation,
    recordings: readonly { readonly file: string; readonly uri: string }[],
  ) => boolean;
  readonly update: (kept: KeptDictation) => boolean;
  readonly removeRecording: (id: string, file: string) => boolean;
  /** Deletes whatever recordings a dictation has left. */
  readonly removeRecordings: (id: string) => boolean;
  readonly forget: (id: string) => boolean;
};

/** What one retry of a waiting dictation came to. */
export type RetryOutcome =
  /** Every piece has its text, joined and tidied as the person chose. */
  | {
      readonly type: "transcribed";
      readonly dictated: Omit<Dictated, "partly">;
    }
  /** Every piece has its text, and none has words. */
  | { readonly type: "silent" }
  /** Some recordings are still without text: `pieces` keeps those that have one. */
  | {
      readonly type: "failed";
      readonly pieces: readonly KeptPiece[];
      readonly error: PieceFailure;
      /** What it was tried with, which may be newer than the recording. */
      readonly model: TriedModel;
    };

/** The model a dictation was last tried with. */
export type TriedModel = Pick<KeptDictation, "modelId" | "modelClass">;

export type WaitingDictation = KeptDictation & {
  readonly state: {
    readonly type: "waiting";
    readonly pieces: readonly KeptPiece[];
    readonly refused: boolean;
    readonly refusedFor: KeptRefusal | null;
  };
};

/** Where a kept dictation stands, as a field shows it. */
type KeptStatus =
  /** Waiting to be tried again by itself. */
  | "waiting"
  | "retrying"
  /** Refused, or unreadable: only the person's retry or discard moves it. */
  | "needs-person"
  /** Refused as its model is no longer offered: the person picks another. */
  | "needs-model"
  /** Its model did not answer: the person tries later or picks another. */
  | "unanswered"
  /** Not sent, as the server answered for another organization. */
  | "other-organization"
  /** Transcribed after its field closed: offered for pasting. */
  | "recovered";

export type KeptView = {
  readonly id: string;
  readonly field: DictationField;
  /** The open field it goes to once transcribed; null with that field closed. */
  readonly owner: string | null;
  readonly status: KeptStatus;
  /** When it was kept, in epoch milliseconds. */
  readonly keptAt: number;
  /** Its recordings not transcribed yet, in spoken order, by file name. */
  readonly recordings: readonly string[];
  readonly triedModel: TriedModel;
  /** Its last try was refused, which stands while it is tried again. */
  readonly refused: boolean;
  /** The person tried it again and it was refused for the same reason. */
  readonly refusedAgain: boolean;
  /**
   * Nobody knows which organization it was recorded in: the person says it
   * is for this one (`adopt`) before it is tried again.
   */
  readonly unbound: boolean;
};

/** A finished dictation's pieces, as `keep` takes them. */
export type FinishedPiece =
  | { readonly type: "text"; readonly text: string }
  | { readonly type: "audio"; readonly uri: string }
  | { readonly type: "lost" };

/** What a kept dictation is transcribed with, as when it was recorded. */
export type KeptSetup = {
  readonly field: DictationField;
  readonly matterId: string | null;
  readonly modelId: string | null;
  readonly modelClass: ModelClass | null;
  readonly locale: string;
  readonly cleanup: boolean;
  readonly style: DesktopDictationCleanupStyle;
  readonly translateTo: DesktopDictationTranslationLanguage | null;
};

type KeptDictationsDeps = {
  /** The sign-in the store is for, read anew as it may yet learn its organization. */
  readonly account: () => KeptAccount;
  readonly files: KeptFiles;
  /** Transcribes a waiting dictation's recordings that have no text yet. */
  readonly retry: (kept: WaitingDictation) => Promise<RetryOutcome>;
  readonly now: () => number;
  /** Runs `run` after `ms`; the returned function cancels it. */
  readonly later: (run: () => void, ms: number) => () => void;
  readonly newId: () => string;
};

type Entry = {
  kept: KeptDictation;
  retrying: boolean;
  /** Tries by itself that failed in a row. */
  failures: number;
  needsPerson: boolean;
  /** Refused twice in a row for the same reason. */
  refusedAgain: boolean;
  cancelTimer: (() => void) | null;
  /** The retry under way, which a later ask waits for instead of starting another. */
  inFlight: Promise<void> | null;
  /** The field the person asked that retry from, which its text goes to. */
  askedFrom: string | null;
  /** On its way to a screen that will show it. */
  handed: boolean;
  /** How many screens show its text, which is then offered nowhere else. */
  screens: number;
};

/** An open field. */
type KeptOwner = {
  /**
   * Takes a dictation's text, one just dictated into it or one `kept` from
   * before; false while the field takes none.
   */
  readonly deliver: (dictated: Dictated, from: "dictated" | "kept") => boolean;
  readonly field: DictationField;
  /**
   * It says itself when the text is safe elsewhere, and until then the text
   * stays kept: a screen that keeps nothing (`discard`), or a box whose draft
   * is yet to be written (`draftedIn`).
   */
  readonly opens: boolean;
  /** Tells the person of a dictation that came to no text; false while the field takes none. */
  readonly onNothing: (notice: NothingNotice) => boolean;
};

/** What the store's helpers share. */
type Store = {
  readonly deps: KeptDictationsDeps;
  readonly entries: Map<string, Entry>;
  readonly owners: Map<string, KeptOwner>;
  /** The field each kept dictation was dictated into. */
  readonly ownerOf: Map<string, string>;
  readonly publish: () => void;
  /** Dictations in the app that are not kept: being recorded, on their way to text, or unsaved on a screen. */
  readonly inHand: Map<symbol, string | undefined>;
  /** The phone's files being read, and whether all of them could be. */
  reading: Promise<boolean> | null;
  /** Dropped since the app started: a listing begun before still has them. */
  readonly gone: Set<string>;
  stopped: boolean;
};

export type KeptDictations = ReturnType<typeof createKeptDictations>;

/**
 * The signed-in account's kept dictations (`state/dictation-kept`): what
 * fields show and the retries that move them on. A field registers as an
 * owner while it is open; a dictation it keeps goes to it once transcribed,
 * and to the paste offer when it has closed meanwhile.
 */
export const createKeptDictations = (deps: KeptDictationsDeps) => {
  const listeners = new Set<() => void>();
  let views: readonly KeptView[] = [];
  const store: Store = {
    deps,
    entries: new Map(),
    owners: new Map(),
    ownerOf: new Map(),
    publish: () => {
      views = viewsOf(store);
      for (const listener of listeners) {
        listener();
      }
    },
    inHand: new Map(),
    reading: null,
    gone: new Set(),
    stopped: false,
  };

  return {
    /**
     * Reads what an earlier run kept for the account and drops offers that
     * ran out. Whether the phone could read them all.
     */
    load: async (): Promise<boolean> => await readAgain(store),

    /**
     * A dictation in hand, which no file holds: it counts as `held` until the
     * returned function is called. One opened from the kept ones (`keptId`)
     * counts once.
     */
    hold: (keptId?: string) => {
      const mark = Symbol("dictation in hand");
      store.inHand.set(mark, keptId);
      return () => {
        store.inHand.delete(mark);
      };
    },

    /** How many dictations no file holds, which a restart of the app would lose. */
    unsaved: () => unsavedIn(store),

    /** What signing out now would delete, once the phone's files are read. */
    held: async (): Promise<HeldDictations> =>
      (await allRead(store)) ? heldBy(store) : "unknown",

    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    views: (): readonly KeptView[] => views,

    /**
     * An open field, which gets the text of each dictation it keeps. While
     * it takes none (`deliver` says false, as while its draft is sent), the
     * text is offered for pasting instead. It also tells the person of
     * dictations of its kind that came to nothing with no field open.
     */
    own: (owner: string, field: KeptOwner) => {
      store.owners.set(owner, field);
      tellNothing(store);
      store.publish();
      return () => {
        store.owners.delete(owner);
        store.publish();
      };
    },

    /**
     * Keeps a dictation some of whose recordings could not be transcribed,
     * moving them into its folder; it then retries by itself unless
     * `refused`. Whether it was kept: if not, the recordings are where they
     * were.
     */
    keep: (args: KeepArgs): boolean => keepFinished(store, args),

    /** Tells what waits to be told, as a field takes texts again. */
    tellNothing: () => {
      tellNothing(store);
    },

    /**
     * Hands a finished dictation's text to its field, or offers it for
     * pasting when the field closed while it was transcribed.
     */
    deliver: ({
      owner,
      setup,
      dictated,
    }: {
      owner: string;
      setup: KeptSetup;
      dictated: Dictated;
    }) => {
      if (store.owners.get(owner)?.deliver(dictated, "dictated") !== true) {
        offerText(store, setup, dictated);
      }
    },

    /**
     * The person's retry, also of a dictation that waits for them. Its text
     * goes to the field they asked from (`owner`), whichever it was
     * dictated into.
     */
    retry: async (id: string, owner: string) => {
      const entry = store.entries.get(id);
      if (entry?.kept.state.type !== "waiting") {
        return;
      }
      // For this try only: one that goes on by itself afterwards must not
      // write into a field it was not dictated into.
      entry.askedFrom = owner;
      entry.needsPerson = false;
      await retryEntry(store, entry);
    },

    /** The person says a dictation of no known organization is for the one signed in to. */
    adopt: (id: string) => {
      const entry = store.entries.get(id);
      if (entry !== undefined && standing(store, entry) === "unknown") {
        const { organizationId, signInId } = store.deps.account();
        entry.kept = { ...entry.kept, organizationId, signInId };
        store.deps.files.update(entry.kept);
        store.publish();
      }
    },

    /** Tries every dictation that retries by itself, as the phone comes online or back to the front. */
    retryWaiting: async () => {
      await Promise.all(
        [...store.entries.values()]
          .filter((entry) => !entry.needsPerson && isHere(store, entry))
          .map(async (entry) => {
            await retryEntry(store, entry);
          }),
      );
    },

    discard: (id: string) => {
      drop(store, id);
      store.publish();
    },

    /** The recovered text, gone from the phone: for a field that keeps its draft. */
    take: (id: string): Dictated | undefined => {
      const text = recoveredText(store, id);
      if (text !== undefined) {
        drop(store, id);
        store.publish();
      }
      return text;
    },

    /** The recovered text, for a screen that keeps nothing: it stays kept. */
    open: (id: string): Dictated | undefined => {
      const text = recoveredText(store, id);
      return text === undefined ? undefined : { ...text, keptId: id };
    },

    /**
     * A screen shows this text, so no field offers it, until the returned
     * function is called: then it is offered again, unless it was discarded.
     */
    showing: (id: string) => showOn(store, id),

    /**
     * A chat put the text into its draft: it goes once that is `written`,
     * and is offered again when it could not be.
     */
    draftedIn: async (id: string, written: () => Promise<boolean>) => {
      const close = showOn(store, id);
      if (await written()) {
        drop(store, id);
      }
      close();
    },

    /** The screen that shows this text passes it to the next one, which says so with `showing`. */
    handOn: (id: string) => {
      const entry = store.entries.get(id);
      if (entry !== undefined) {
        entry.handed = true;
        store.publish();
      }
    },

    stop: () => {
      store.stopped = true;
      for (const entry of store.entries.values()) {
        entry.cancelTimer?.();
        entry.cancelTimer = null;
      }
      listeners.clear();
    },
  };
};

/** What a field shows first: one on its way before one that needs the person. */
const SHOWN_FIRST = [
  "retrying",
  "waiting",
  "needs-model",
  "unanswered",
  "other-organization",
  "needs-person",
] as const satisfies readonly KeptStatus[];

/** A kept dictation still to be transcribed, as a field shows it. */
export type WaitingView = KeptView & {
  readonly status: (typeof SHOWN_FIRST)[number];
};

const isWaiting = (view: KeptView): view is WaitingView =>
  view.status !== "recovered";

const firstShown = (views: readonly WaitingView[]): WaitingView | undefined => {
  for (const status of SHOWN_FIRST) {
    const view = views.find((candidate) => candidate.status === status);
    if (view !== undefined) {
      return view;
    }
  }
  return undefined;
};

/**
 * The kept dictations a field stands for: its own and those of closed
 * fields of its kind, newest first. `shownId` is the one a field with room
 * for one shows: one of its own before the others.
 */
export const keptForField = (
  views: readonly KeptView[],
  { owner, field }: { owner: string; field: DictationField },
) => {
  const orphaned = views.filter(
    (view) => view.owner === null && view.field === field,
  );
  const waiting = [...views.filter((view) => view.owner === owner), ...orphaned]
    .filter(isWaiting)
    .toSorted((a, b) => b.keptAt - a.keptAt);
  const shown =
    firstShown(waiting.filter((view) => view.owner === owner)) ??
    firstShown(waiting);
  return {
    offered: orphaned.find(({ status }) => status === "recovered"),
    shownId: shown?.id,
    waiting,
  };
};

/**
 * Dictations the account would lose, shown or not: one open on a screen, or
 * of another organization, too. One that came to nothing holds no words.
 */
const heldBy = ({ entries, inHand }: Store): number =>
  [...entries.values()].filter(({ kept }) => kept.state.type !== "nothing")
    .length + unsavedIn({ entries, inHand });

const unsavedIn = ({ entries, inHand }: Pick<Store, "entries" | "inHand">) =>
  [...inHand.values()].filter((id) => id === undefined || !entries.has(id))
    .length;

const standing = ({ deps }: Store, { kept }: Entry) =>
  standingOf(kept, deps.account());

const isHere = (store: Store, entry: Entry): boolean =>
  standing(store, entry) === "here";

/**
 * Writes the organization into what this sign-in recorded before it knew:
 * a sign-in has one for good.
 */
const bindOwn = (store: Store) => {
  const { organizationId } = store.deps.account();
  if (organizationId === null) {
    return;
  }
  for (const entry of store.entries.values()) {
    if (entry.kept.organizationId === null && isHere(store, entry)) {
      entry.kept = { ...entry.kept, organizationId };
      store.deps.files.update(entry.kept);
    }
  }
};

const recoveredText = (store: Store, id: string): Dictated | undefined => {
  const entry = store.entries.get(id);
  const state = entry?.kept.state;
  return entry !== undefined &&
    state?.type === "recovered" &&
    isHere(store, entry)
    ? { text: state.text, names: state.names, partly: state.partly }
    : undefined;
};

const showOn = (store: Store, id: string) => {
  const entry = store.entries.get(id);
  if (entry === undefined) {
    return () => undefined;
  }
  entry.handed = false;
  entry.screens += 1;
  store.publish();
  let over = false;
  return () => {
    if (!over) {
      over = true;
      entry.screens -= 1;
      store.publish();
    }
  };
};

const viewsOf = (store: Store): KeptView[] =>
  [...store.entries.values()].flatMap((entry) => {
    const { owners, ownerOf } = store;
    const {
      askedFrom,
      kept,
      retrying,
      needsPerson,
      refusedAgain,
      handed,
      screens,
    } = entry;
    const where = standing(store, entry);
    const unbound = where === "unknown";
    const status =
      handed || screens > 0 || where === "elsewhere"
        ? null
        : statusOf(kept.state, retrying, needsPerson || unbound);
    const owner = askedFrom ?? ownerOf.get(kept.id);
    return status === null
      ? []
      : [
          {
            id: kept.id,
            field: kept.field,
            owner: owner !== undefined && owners.has(owner) ? owner : null,
            status,
            keptAt: kept.keptAt,
            recordings:
              kept.state.type === "waiting"
                ? kept.state.pieces.flatMap((piece) =>
                    piece.type === "audio" ? [piece.file] : [],
                  )
                : [],
            triedModel: {
              modelId: kept.modelId,
              modelClass: kept.modelClass,
            },
            refused: kept.state.type === "waiting" && kept.state.refused,
            refusedAgain,
            unbound,
          },
        ];
  });

const newEntry = (kept: KeptDictation, failures: number): Entry => ({
  kept,
  retrying: false,
  failures,
  needsPerson: false,
  refusedAgain: false,
  cancelTimer: null,
  inFlight: null,
  askedFrom: null,
  handed: false,
  screens: 0,
});

/** How long a sign-out waits for the phone's files before it asks anyway. */
const READ_WITHIN_MS = 3000;

const readAgain = async (store: Store): Promise<boolean> => {
  store.reading = loadKept(store);
  return await store.reading;
};

/** Whether every kept dictation has been read, reading again what could not be. */
const allRead = async (store: Store): Promise<boolean> => {
  const late = Promise.withResolvers<boolean>();
  const cancel = store.deps.later(() => {
    late.resolve(false);
  }, READ_WITHIN_MS);
  const read = async () =>
    (store.reading !== null && (await store.reading)) ||
    (await readAgain(store));
  const all = await Promise.race([
    Result.tryPromise(read).then((outcome) => outcome.unwrapOr(false)),
    late.promise,
  ]);
  cancel();
  return all;
};

const loadKept = async (store: Store): Promise<boolean> => {
  const listed = await store.deps.files.list();
  if (listed.isErr()) {
    return false;
  }
  const now = store.deps.now();
  for (const kept of listed.value.kept) {
    if (
      !keptFor(kept, store.deps.account()) ||
      store.entries.has(kept.id) ||
      store.gone.has(kept.id)
    ) {
      continue;
    }
    const expiry = expiryOf(kept);
    if (expiry !== null && expiry <= now) {
      store.deps.files.forget(kept.id);
      continue;
    }
    if (kept.state.type !== "waiting") {
      // An earlier run may have ended before it deleted them.
      store.deps.files.removeRecordings(kept.id);
    }
    const entry = newEntry(kept, 0);
    // A refusal stays one across launches: it waits for the person.
    entry.needsPerson = kept.state.type === "waiting" && kept.state.refused;
    store.entries.set(kept.id, entry);
    expire(store, entry);
  }
  bindOwn(store);
  tellNothing(store);
  store.publish();
  return listed.value.unread === 0;
};

type KeepArgs = {
  readonly owner: string;
  readonly setup: KeptSetup;
  readonly pieces: readonly FinishedPiece[];
  readonly refused: boolean;
  readonly refusedFor: KeptRefusal | null;
};

const keepFinished = (
  store: Store,
  { owner, setup, pieces, refused, refusedFor }: KeepArgs,
): boolean => {
  const { deps } = store;
  // Signed out meanwhile: nothing of the account stays on the phone.
  if (store.stopped) {
    return false;
  }
  const recordings: { file: string; uri: string }[] = [];
  const kept: KeptDictation = {
    id: deps.newId(),
    ...deps.account(),
    ...setup,
    keptAt: deps.now(),
    state: {
      type: "waiting",
      refused,
      refusedFor,
      pieces: pieces.map((piece, index) => {
        if (piece.type !== "audio") {
          return piece;
        }
        const file = `${index}.m4a`;
        recordings.push({ file, uri: piece.uri });
        return { type: "audio", file };
      }),
    },
  };
  if (!deps.files.keep(kept, recordings)) {
    return false;
  }
  // The try that just failed counts: the next waits as after one failure.
  const entry = newEntry(kept, 1);
  entry.needsPerson = refused;
  store.entries.set(kept.id, entry);
  store.ownerOf.set(kept.id, owner);
  if (!refused) {
    scheduleRetry(store, entry);
  }
  store.publish();
  return true;
};

/** Keeps a finished text whose field has closed, and offers it. */
const offerText = (
  store: Store,
  setup: KeptSetup,
  { text, names, partly }: Dictated,
) => {
  const { deps } = store;
  if (store.stopped) {
    return;
  }
  const recoveredAt = deps.now();
  const kept: KeptDictation = {
    id: deps.newId(),
    ...deps.account(),
    ...setup,
    keptAt: recoveredAt,
    state: { type: "recovered", text, names, partly, recoveredAt },
  };
  if (deps.files.keep(kept, [])) {
    const entry = newEntry(kept, 0);
    store.entries.set(kept.id, entry);
    expire(store, entry);
    store.publish();
  }
};

const drop = (store: Store, id: string) => {
  store.entries.get(id)?.cancelTimer?.();
  store.entries.delete(id);
  store.ownerOf.delete(id);
  store.gone.add(id);
  store.deps.files.forget(id);
};

const scheduleRetry = (store: Store, entry: Entry) => {
  entry.cancelTimer = store.deps.later(() => {
    entry.cancelTimer = null;
    void retryEntry(store, entry);
  }, retryDelayMs(entry.failures));
};

/** Drops a kept dictation once it expires, if it does. */
const expire = (store: Store, entry: Entry) => {
  const { kept } = entry;
  const expiry = expiryOf(kept);
  if (expiry === null) {
    return;
  }
  entry.cancelTimer?.();
  entry.cancelTimer = store.deps.later(
    () => {
      drop(store, kept.id);
      store.publish();
    },
    Math.max(0, expiry - store.deps.now()),
  );
};

/** The field a kept dictation goes to, asked for there or dictated into it, while it is open. */
const openOwner = (store: Store, id: string): KeptOwner | undefined => {
  const owner = store.entries.get(id)?.askedFrom ?? store.ownerOf.get(id);
  return owner === undefined ? undefined : store.owners.get(owner);
};

/**
 * Tells of each dictation that came to nothing: the field it was dictated
 * into, or another open one of its kind. While none takes it, it stays.
 */
const tellNothing = (store: Store) => {
  const nothings = [...store.entries.values()].flatMap((entry) => {
    const { kept } = entry;
    return kept.state.type === "nothing" &&
      standing(store, entry) !== "elsewhere"
      ? [{ id: kept.id, field: kept.field, notice: kept.state.notice }]
      : [];
  });
  for (const { id, field, notice } of nothings.toSorted(
    (one, other) =>
      NOTHING_NOTICES.indexOf(one.notice) -
      NOTHING_NOTICES.indexOf(other.notice),
  )) {
    const own = openOwner(store, id);
    const others = [...store.owners.values()].filter(
      (owner) => owner !== own && owner.field === field,
    );
    const fields = own === undefined ? others : [own, ...others];
    if (fields.some(({ onNothing }) => onNothing(notice))) {
      drop(store, id);
    }
  }
};

/**
 * A transcribed text goes to its open field, else it is offered. A screen
 * that keeps nothing gets it once it is written, and it stays written.
 */
const settle = (store: Store, entry: Entry, dictated: Dictated) => {
  const previous = entry.kept;
  const owner = openOwner(store, previous.id);
  if (owner?.opens === false && owner.deliver(dictated, "kept")) {
    drop(store, previous.id);
    return;
  }
  const recovered: KeptDictation = {
    id: previous.id,
    serverUrl: previous.serverUrl,
    userId: previous.userId,
    organizationId: previous.organizationId,
    signInId: previous.signInId,
    field: previous.field,
    matterId: previous.matterId,
    modelId: previous.modelId,
    modelClass: previous.modelClass,
    locale: previous.locale,
    cleanup: previous.cleanup,
    style: previous.style,
    translateTo: previous.translateTo,
    keptAt: previous.keptAt,
    state: {
      type: "recovered",
      text: dictated.text,
      names: dictated.names,
      partly: dictated.partly,
      recoveredAt: store.deps.now(),
    },
  };
  entry.kept = recovered;
  store.ownerOf.delete(recovered.id);
  // The recordings go only once the text is written, so the phone never
  // holds a description of recordings it no longer has.
  if (store.deps.files.update(recovered)) {
    store.deps.files.removeRecordings(recovered.id);
  }
  expire(store, entry);
  if (owner?.opens === true) {
    // Before it is handed over, which may already end on the way.
    entry.handed = true;
    if (!owner.deliver({ ...dictated, keptId: recovered.id }, "kept")) {
      entry.handed = false;
    }
  }
};

/** Deletes the recordings `before` had that `after` no longer needs. */
const removeRecordings = (
  deps: KeptDictationsDeps,
  before: KeptDictation,
  after: readonly KeptPiece[],
) => {
  if (before.state.type !== "waiting") {
    return;
  }
  const still = new Set(recordingsToTranscribe(after));
  for (const file of recordingsToTranscribe(before.state.pieces)) {
    if (!still.has(file)) {
      deps.files.removeRecording(before.id, file);
    }
  }
};

/** Retries a waiting dictation, or waits for the retry already under way. */
const retryEntry = async (store: Store, entry: Entry) => {
  entry.inFlight ??= runRetry(store, entry).finally(() => {
    entry.inFlight = null;
    entry.askedFrom = null;
  });
  await entry.inFlight;
};

const runRetry = async (store: Store, entry: Entry) => {
  const { kept } = entry;
  if (kept.state.type !== "waiting" || !isHere(store, entry)) {
    return;
  }
  const waiting: WaitingDictation = { ...kept, state: kept.state };
  const retry = async () => {
    entry.retrying = true;
    try {
      entry.cancelTimer?.();
      entry.cancelTimer = null;
      store.publish();
      return await store.deps.retry(waiting);
    } finally {
      entry.retrying = false;
    }
  };
  const outcome = await retry();
  const partly = lacksPiece(kept.state.pieces);
  // Discarded, or the account signed out, while it was transcribed.
  if (store.stopped || store.entries.get(kept.id) !== entry) {
    store.publish();
    return;
  }
  switch (outcome.type) {
    case "transcribed":
      settle(store, entry, { ...outcome.dictated, partly });
      break;
    case "silent":
      entry.kept = {
        ...kept,
        state: {
          type: "nothing",
          notice: partly ? "failed" : "silent",
          endedAt: store.deps.now(),
        },
      };
      if (store.deps.files.update(entry.kept)) {
        store.deps.files.removeRecordings(kept.id);
      }
      expire(store, entry);
      tellNothing(store);
      break;
    case "failed": {
      const { refused, refusedFor } = keptAfter([outcome.error]);
      const moved: KeptDictation = {
        ...kept,
        ...outcome.model,
        state: {
          type: "waiting",
          pieces: outcome.pieces,
          refused,
          refusedFor,
        },
      };
      entry.kept = moved;
      if (store.deps.files.update(moved)) {
        removeRecordings(store.deps, kept, outcome.pieces);
      }
      entry.refusedAgain =
        refused && kept.state.refused && kept.state.refusedFor === refusedFor;
      entry.needsPerson = refused;
      entry.failures += 1;
      if (!entry.needsPerson) {
        scheduleRetry(store, entry);
      }
      break;
    }
    default:
      outcome satisfies never;
      panic("A retry came to no known outcome");
  }
  entry.askedFrom = null;
  // The try may have brought the first access token that says.
  bindOwn(store);
  store.publish();
};

/** Null for one that is only told of, not shown. */
const statusOf = (
  state: KeptDictation["state"],
  retrying: boolean,
  needsPerson: boolean,
): KeptStatus | null => {
  if (state.type === "nothing") {
    return null;
  }
  if (state.type === "recovered") {
    return "recovered";
  }
  if (retrying) {
    return "retrying";
  }
  if (!needsPerson) {
    return "waiting";
  }
  switch (state.refusedFor) {
    case "model":
      return "needs-model";
    case "unanswered":
      return "unanswered";
    case "organization":
      return "other-organization";
    case null:
      return "needs-person";
    default:
      state.refusedFor satisfies never;
      return panic("A kept dictation waits for no known reason");
  }
};
