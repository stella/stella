/**
 * The AI suggestions whose text the open edit session's document contains.
 *
 * Kept per session and apart from the review list, which a new chat thread
 * clears: every save names the complete set, so a list that forgot one would
 * tell the server its text had gone.
 */

import { Plugin } from "@tiptap/pm/state";
import { panic } from "better-result";
import { create } from "zustand";

import type {
  DocxEditorProps,
  DocxEditorRef,
  FolioAIEditApplyMode,
} from "@stll/folio-react";

import {
  findLiveSuggestion,
  isPersisted,
  useReviewStore,
} from "@/components/ai-suggestions/review-store";
import type {
  PersistedSuggestion,
  ReviewSuggestion,
} from "@/components/ai-suggestions/review-store";

export type DraftSuggestion = {
  id: string;
  appliedMode: FolioAIEditApplyMode;
};

/** What enters a draft. The server reads the list of a save as a whole, so one
 *  suggestion it has no row for would cost all of them their place. */
type AcceptedSuggestion = DraftSuggestion &
  Pick<PersistedSuggestion, "persisted">;

/** One accepted change in the editor's undo history. */
export type DraftApply = {
  readonly sessionId: string;
  /** What its text took along when it left the document, to come back with
   *  it; null while the text is in. */
  takenOut: TakenOut | null;
};

type DraftEntry = AcceptedSuggestion & {
  /** Absent for a change an earlier editor of this draft applied. */
  apply?: DraftApply;
};

type TakenOut = {
  entries: readonly DraftEntry[];
  /** The rows as the review list showed them accepted. */
  rows: readonly ReviewSuggestion[];
};

type Draft = {
  entityId: string;
  entries: ReadonlyMap<string, DraftEntry>;
  /** Moves with every change the reviewer makes to the set. */
  revision: number;
  /** What the server's copy of the draft may hold. */
  saved: ReadonlySet<string>;
  /** Saves that ended without storing the draft. */
  failedSaves: number;
  /** Acceptances refused for the session's end that nobody has acted on yet. */
  endedReports: number;
};

type State = { drafts: Readonly<Record<string, Draft>> };

export const useDocxDraftStore = create<State>()(() => ({ drafts: {} }));

/** Reads the editor's committed version, `load:changes`; null without one. */
type ReadVersion = () => string | null;

/**
 * The person's own edits of one draft, as opposed to the ones the review list
 * makes for them. The document's version is the one count of changes: it moves
 * at once with every change of text, table, note, header or comment. Kept
 * outside the store because it moves with every keystroke.
 */
type OwnEdits = {
  /** The version up to which changes are counted. */
  seen: { load: string; changes: number } | null;
  made: number;
  /** `made` in the newest copy the server confirmed. */
  stored: number;
};

const ownEdits = new Map<string, OwnEdits>();
/** The editor that shows each open session's document. */
const versionReaders = new Map<string, ReadVersion>();

const readSeen = (sessionId: string): OwnEdits["seen"] => {
  const version = versionReaders.get(sessionId)?.() ?? null;
  if (version === null) {
    return null;
  }
  const split = version.indexOf(":");
  return {
    load: version.slice(0, split),
    changes: Number(version.slice(split + 1)),
  };
};

/** The changes since the last call. A newly loaded document starts at none. */
const takeChanges = (sessionId: string, edits: OwnEdits): number => {
  const now = readSeen(sessionId);
  if (now === null) {
    return 0;
  }
  const before = edits.seen?.load === now.load ? edits.seen.changes : 0;
  edits.seen = now;
  return now.changes - before;
};

/** The session's own edits, counted up to now. */
const countOwnEdits = (sessionId: string): OwnEdits | undefined => {
  const edits = ownEdits.get(sessionId);
  if (edits !== undefined) {
    edits.made += takeChanges(sessionId, edits);
  }
  return edits;
};

/** Counts the changes of an editor from here on; returns how to stop. */
export const followOwnEdits = (sessionId: string, readVersion: ReadVersion) => {
  versionReaders.set(sessionId, readVersion);
  const edits = ownEdits.get(sessionId);
  if (edits !== undefined) {
    edits.seen = readSeen(sessionId);
  }
  return () => {
    countOwnEdits(sessionId);
    if (versionReaders.get(sessionId) === readVersion) {
      versionReaders.delete(sessionId);
    }
  };
};

/** Whether the document may hold text of the person's own the server lacks. */
export const hasUnstoredOwnEdits = (sessionId: string): boolean => {
  const edits = countOwnEdits(sessionId);
  return edits === undefined || edits.made > edits.stored;
};

const changeEntries = (
  sessionId: string,
  change: (entries: Map<string, DraftEntry>) => void,
) => {
  useDocxDraftStore.setState((state) => {
    const draft = state.drafts[sessionId];
    if (draft === undefined) {
      return state;
    }
    const entries = new Map(draft.entries);
    change(entries);
    return {
      drafts: {
        ...state.drafts,
        [sessionId]: { ...draft, entries, revision: draft.revision + 1 },
      },
    };
  });
};

/** The server took the acceptance: later saves name it while its text stands. */
export const addDraftSuggestion = (
  suggestion: AcceptedSuggestion,
  apply: DraftApply,
) => {
  const entry: DraftEntry = { ...suggestion, apply };
  if (apply.takenOut === null) {
    changeEntries(apply.sessionId, (entries) => {
      entries.set(entry.id, entry);
    });
    return;
  }
  apply.takenOut = {
    ...apply.takenOut,
    entries: [...apply.takenOut.entries, entry],
  };
};

/** Leaves accepted changes to the open draft: its next save names them, and the
 *  server settles them then. False when the draft is over. */
export const keepInDraft = (
  suggestions: readonly AcceptedSuggestion[],
  apply: DraftApply,
): boolean => {
  if (useDocxDraftStore.getState().drafts[apply.sessionId] === undefined) {
    return false;
  }
  for (const suggestion of suggestions) {
    addDraftSuggestion(suggestion, apply);
  }
  return true;
};

export const removeDraftSuggestions = (ids: readonly string[]) => {
  for (const [sessionId, { entries }] of Object.entries(
    useDocxDraftStore.getState().drafts,
  )) {
    if (ids.some((id) => entries.has(id))) {
      changeEntries(sessionId, (next) => {
        for (const id of ids) {
          next.delete(id);
        }
      });
    }
  }
};

/** For suggestions that have their place elsewhere: no save names them, not
 *  even once their text is redone. */
export const refuseInDraft = (ids: ReadonlySet<string>, apply: DraftApply) => {
  removeDraftSuggestions([...ids]);
  if (apply.takenOut !== null) {
    apply.takenOut = {
      ...apply.takenOut,
      entries: apply.takenOut.entries.filter(({ id }) => !ids.has(id)),
    };
  }
};

const setSaved = (
  sessionId: string,
  next: (saved: ReadonlySet<string>) => ReadonlySet<string>,
) => {
  useDocxDraftStore.setState((state) => {
    const draft = state.drafts[sessionId];
    return draft === undefined
      ? state
      : {
          drafts: {
            ...state.drafts,
            [sessionId]: { ...draft, saved: next(draft.saved) },
          },
        };
  });
};

/** A save is on its way; until it is answered both sets may be stored. */
export const noteDraftSent = (sessionId: string, ids: readonly string[]) =>
  setSaved(sessionId, (saved) => new Set([...saved, ...ids]));

export const noteDraftSaved = (sessionId: string, ids: readonly string[]) =>
  setSaved(sessionId, () => new Set(ids));

/** A save ended without storing the draft: refused, unanswered or offline. */
export const noteDraftSaveFailed = (entityId: string) =>
  useDocxDraftStore.setState((state) => ({
    drafts: Object.fromEntries(
      Object.entries(state.drafts).map(([sessionId, draft]) => [
        sessionId,
        draft.entityId === entityId
          ? { ...draft, failedSaves: draft.failedSaves + 1 }
          : draft,
      ]),
    ),
  }));

/** An acceptance came back refused because its edit session is over. */
export const reportSessionEnded = (sessionId: string) =>
  useDocxDraftStore.setState((state) => {
    const draft = state.drafts[sessionId];
    return draft === undefined
      ? state
      : {
          drafts: {
            ...state.drafts,
            [sessionId]: { ...draft, endedReports: draft.endedReports + 1 },
          },
        };
  });

/** Takes the reports of the session's end; false when there is none. */
export const takeSessionEnded = (sessionId: string): boolean => {
  const draft = useDocxDraftStore.getState().drafts[sessionId];
  if (draft === undefined || draft.endedReports === 0) {
    return false;
  }
  useDocxDraftStore.setState(({ drafts }) => ({
    drafts: { ...drafts, [sessionId]: { ...draft, endedReports: 0 } },
  }));
  return true;
};

/** The longest a decision waits for a save that may never start. */
const LEAVE_SAVED_DRAFT_WAIT_MS = 15_000;

/**
 * Whether the saved drafts let go of these suggestions. Until they do, the
 * server refuses any other decision: publishing the draft as it is stored
 * would publish their text. Waits for the save that leaves them out or for the
 * draft's end; false once a save fails instead, or none comes.
 */
export const leftSavedDrafts = async (
  ids: readonly string[],
): Promise<boolean> => {
  const holding = ({ drafts }: State) =>
    Object.values(drafts).filter(({ saved }) =>
      ids.some((id) => saved.has(id)),
    );
  const failures = (state: State) =>
    holding(state).reduce((sum, { failedSaves }) => sum + failedSaves, 0);
  const start = useDocxDraftStore.getState();
  if (holding(start).length === 0) {
    return true;
  }
  const failedBefore = failures(start);
  const { promise, resolve } = Promise.withResolvers<boolean>();
  const unsubscribe = useDocxDraftStore.subscribe((state) => {
    if (holding(state).length === 0) {
      resolve(true);
    } else if (failures(state) > failedBefore) {
      resolve(false);
    }
  });
  const timeout = setTimeout(() => resolve(false), LEAVE_SAVED_DRAFT_WAIT_MS);
  const left = await promise;
  clearTimeout(timeout);
  unsubscribe();
  return left;
};

/** What this tab's open draft of the document contains; null without one. */
export const readOpenDraft = (entityId: string): ReadonlySet<string> | null => {
  const draft = Object.values(useDocxDraftStore.getState().drafts).find(
    (candidate) => candidate.entityId === entityId,
  );
  return draft === undefined ? null : new Set(draft.entries.keys());
};

export const readDraftSuggestions = (
  sessionId: string,
): readonly DraftSuggestion[] => {
  const draft = useDocxDraftStore.getState().drafts[sessionId];
  return draft === undefined
    ? []
    : Array.from(draft.entries.values(), ({ id, appliedMode }) => ({
        id,
        appliedMode,
      }));
};

/** What the copy of the document about to be written holds. */
export type DraftCapture = {
  readSuggestions: () => readonly DraftSuggestion[];
  /** The server confirmed that very copy. */
  noteStored: () => void;
};

/**
 * Reads the set around a serialization. A change that came or went meanwhile
 * may or may not be in the bytes, so it waits for the next save.
 */
export const captureDraft = (sessionId: string): DraftCapture => {
  const before = readDraftSuggestions(sessionId);
  const made = countOwnEdits(sessionId)?.made;
  return {
    readSuggestions: () => {
      const after = new Map(
        readDraftSuggestions(sessionId).map((item) => [item.id, item]),
      );
      return before.filter(
        ({ id, appliedMode }) => after.get(id)?.appliedMode === appliedMode,
      );
    },
    noteStored: () => {
      const edits = ownEdits.get(sessionId);
      if (edits !== undefined && made !== undefined) {
        edits.stored = Math.max(edits.stored, made);
      }
    },
  };
};

type ReleaseDraftRowsOptions = {
  entityId: string;
  /** Suggestions that stay accepted. */
  keep: ReadonlySet<string>;
  /** A version now holds the draft's text. */
  published: boolean;
};

/**
 * Forget what an ended or replaced draft claimed. The rows leave the review
 * list as well: only the server knows whether they are open again.
 */
const releaseDraftRows = ({
  entityId,
  keep,
  published,
}: ReleaseDraftRowsOptions) => {
  const drafted = new Set<string>();
  const { drafts } = useDocxDraftStore.getState();
  for (const [sessionId, draft] of Object.entries(drafts)) {
    if (draft.entityId === entityId) {
      ownEdits.delete(sessionId);
      for (const id of draft.entries.keys()) {
        drafted.add(id);
      }
    }
  }
  let released = false;
  useReviewStore.getState().replaceSuggestions(entityId, (row) => {
    if (
      row.draftApply === undefined &&
      row.resumedFromDraft === undefined &&
      !drafted.has(row.id)
    ) {
      return row;
    }
    if (keep.has(row.id)) {
      return { ...row, draftApply: undefined, resumedFromDraft: undefined };
    }
    // A row the server never stored has nothing to be read again from.
    if (!isPersisted(row)) {
      // Its decision is recorded once the row is stored, and stands if a
      // version already holds the text.
      if (published) {
        return { ...row, draftApply: undefined };
      }
      return {
        ...row,
        status: "pending",
        revisionIds: null,
        undoHandle: null,
        readAppliedEditor: undefined,
        applyMode: null,
        draftApply: undefined,
      };
    }
    released = true;
    return null;
  });
  useDocxDraftStore.setState((state) => ({
    drafts: Object.fromEntries(
      Object.entries(state.drafts).filter(
        ([, draft]) => draft.entityId !== entityId,
      ),
    ),
  }));
  return released;
};

type OpenDraftOptions = {
  sessionId: string;
  entityId: string;
  /** What the server says the resumed draft contains. */
  held: readonly { id: string; appliedMode: FolioAIEditApplyMode | null }[];
};

/** Returns whether the review list must be read from the server again. */
export const openDocxDraft = ({
  sessionId,
  entityId,
  held,
}: OpenDraftOptions): boolean => {
  // The ids are the server's own, so it has a row for each.
  const entries = new Map(
    held.map(({ id, appliedMode }): [string, DraftEntry] => [
      id,
      { id, persisted: true, appliedMode: appliedMode ?? "tracked-changes" },
    ]),
  );
  const released = releaseDraftRows({
    entityId,
    keep: new Set(entries.keys()),
    published: false,
  });
  // Text that is already in the draft must not be offered, or applied, twice.
  useReviewStore.getState().replaceSuggestions(entityId, (row) => {
    const entry = entries.get(row.id);
    return entry === undefined
      ? row
      : {
          ...row,
          status: "accepted",
          applyMode: entry.appliedMode,
          revisionIds: null,
          undoHandle: null,
          readAppliedEditor: undefined,
          resumedFromDraft: true,
        };
  });
  ownEdits.set(sessionId, {
    seen: readSeen(sessionId),
    made: 0,
    stored: 0,
  });
  useDocxDraftStore.setState((state) => ({
    drafts: {
      ...state.drafts,
      [sessionId]: {
        entityId,
        entries,
        revision: 0,
        saved: new Set(entries.keys()),
        failedSaves: 0,
        endedReports: 0,
      },
    },
  }));
  return released;
};

/**
 * End the draft. A published one has accepted what it held; anything else is
 * read from the server again. Returns whether that read is needed.
 */
export const closeDocxDraft = (
  sessionId: string,
  outcome: "finalized" | "no_changes",
): boolean => {
  const draft = useDocxDraftStore.getState().drafts[sessionId];
  return (
    draft !== undefined &&
    releaseDraftRows({
      entityId: draft.entityId,
      keep: new Set(outcome === "finalized" ? draft.entries.keys() : []),
      published: outcome === "finalized",
    })
  );
};

type HistoryEffect = Parameters<
  NonNullable<DocxEditorProps["onCanonicalHistory"]>
>[0];

/** The accepted changes whose text one step puts in or takes out. */
type HistoryStep = Set<DraftApply>;

/**
 * The editor's undo steps, mirrored from what it says each edit did to them.
 * The editor keeps them itself, so its ProseMirror state shows no history.
 */
export const createDraftHistory = () => {
  const done: HistoryStep[] = [];
  const undone: HistoryStep[] = [];
  return {
    /** Ties a change to the edit that just put its text in or took it out. */
    note: (apply: DraftApply) => {
      done.at(-1)?.add(apply);
    },
    /** Follows one edit; returns the changes whose text it moved, the other
     *  way than the step before it on the same text. */
    follow: (effect: HistoryEffect): readonly DraftApply[] => {
      switch (effect) {
        case "opened":
          done.push(new Set());
          undone.length = 0;
          return [];
        case "joined":
          undone.length = 0;
          return [];
        case "undo": {
          const step: HistoryStep = done.pop() ?? new Set();
          undone.push(step);
          return [...step];
        }
        case "redo": {
          const step: HistoryStep = undone.pop() ?? new Set();
          done.push(step);
          return [...step];
        }
        case "remote":
          // Only a shared room has these, and a room has no edit session.
          return [];
        default:
          effect satisfies never;
          return panic("Unhandled editor history effect");
      }
    },
  };
};

type EditorHistory = {
  readSession: () => string | null;
  history: ReturnType<typeof createDraftHistory>;
};

/** The undo history behind each editor view. */
const editorHistories = new WeakMap<object, EditorHistory>();
/** The history that holds each accepted change. */
const applyHistories = new WeakMap<DraftApply, EditorHistory["history"]>();

/**
 * Runs an edit the review list makes. It is not the person's own text: the
 * suggestion still offers it once the draft is gone.
 */
export const asReviewEdit = <T>(
  editor: Pick<DocxEditorRef, "getEditorRef"> | null,
  edit: () => T,
): T => {
  const view = editor?.getEditorRef()?.getView();
  const sessionId = (view && editorHistories.get(view))?.readSession() ?? null;
  const edits = sessionId === null ? undefined : countOwnEdits(sessionId);
  if (sessionId === null || edits === undefined) {
    return edit();
  }
  try {
    return edit();
  } finally {
    // Its changes are seen, and not counted as the person's.
    takeChanges(sessionId, edits);
  }
};

/** Notes the accept the editor just ran, when it belongs to an edit session. */
export const noteDraftApply = (
  editor: Pick<DocxEditorRef, "getEditorRef"> | null,
): DraftApply | undefined => {
  const view = editor?.getEditorRef()?.getView();
  const owner = view ? editorHistories.get(view) : undefined;
  const sessionId = owner?.readSession() ?? null;
  if (owner === undefined || sessionId === null) {
    return undefined;
  }
  const apply: DraftApply = { sessionId, takenOut: null };
  owner.history.note(apply);
  applyHistories.set(apply, owner.history);
  return apply;
};

/** The text left the document, so its suggestions are open again. */
const takeOut = (apply: DraftApply) => {
  const draft = useDocxDraftStore.getState().drafts[apply.sessionId];
  if (draft === undefined) {
    apply.takenOut = { entries: [], rows: [] };
    return;
  }
  const { replaceSuggestions, sessions } = useReviewStore.getState();
  const entries = [...draft.entries.values()].filter(
    (entry) => entry.apply === apply,
  );
  apply.takenOut = {
    entries,
    rows: (sessions[draft.entityId] ?? []).filter(
      ({ draftApply }) => draftApply === apply,
    ),
  };
  removeDraftSuggestions(entries.map(({ id }) => id));
  replaceSuggestions(draft.entityId, (row) =>
    row.draftApply === apply
      ? {
          ...row,
          status: "pending",
          revisionIds: null,
          undoHandle: null,
          readAppliedEditor: undefined,
          applyMode: null,
          draftApply: undefined,
        }
      : row,
  );
};

/** The text is back in the document, and its suggestions are accepted again,
 *  except one that was decided otherwise meanwhile. */
const bringBack = (apply: DraftApply, { entries, rows }: TakenOut) => {
  apply.takenOut = null;
  const draft = useDocxDraftStore.getState().drafts[apply.sessionId];
  if (draft === undefined) {
    return;
  }
  const { replaceSuggestions, sessions } = useReviewStore.getState();
  const returning = new Map(entries.map((entry) => [entry.id, entry]));
  const accepted = new Map<string, ReviewSuggestion>();
  for (const row of rows) {
    const live = findLiveSuggestion(sessions[draft.entityId], row.id);
    // A new chat thread clears the list, not the draft.
    if (live === undefined) {
      continue;
    }
    // One still being taken back in the review list is accepted after all.
    if (live.status !== "pending" && live.status !== "applying") {
      returning.delete(live.id);
      continue;
    }
    accepted.set(live.id, row);
    if (isPersisted(live)) {
      returning.set(live.id, {
        id: live.id,
        persisted: live.persisted,
        appliedMode: row.applyMode ?? "tracked-changes",
        apply,
      });
    }
  }
  if (returning.size > 0) {
    changeEntries(apply.sessionId, (next) => {
      for (const [id, entry] of returning) {
        next.set(id, entry);
      }
    });
  }
  replaceSuggestions(draft.entityId, (row) => {
    const before = accepted.get(row.id);
    return before === undefined
      ? row
      : {
          ...row,
          status: "accepted",
          revisionIds: before.revisionIds,
          undoHandle: before.undoHandle,
          readAppliedEditor: before.readAppliedEditor,
          applyMode: before.applyMode,
          draftApply: apply,
        };
  });
};

/**
 * Notes the edit that just took accepted changes out for the review list, so
 * that undoing it accepts them again. When that edit was itself an undo, the
 * history has already said so.
 */
export const noteDraftRevert = (
  applies: readonly (DraftApply | undefined)[],
) => {
  for (const apply of new Set(applies)) {
    if (apply?.takenOut === null) {
      applyHistories.get(apply)?.note(apply);
      takeOut(apply);
    }
  }
};

/** Follows the undo history of whichever editor view is mounted. */
export const createDraftHistoryFollower = (
  readSession: () => string | null,
) => {
  let history = createDraftHistory();
  return {
    plugin: new Plugin({
      view: (view) => {
        // A new view starts with an empty history.
        history = createDraftHistory();
        editorHistories.set(view, { readSession, history });
        return {};
      },
    }),
    onCanonicalHistory: (effect: HistoryEffect) => {
      for (const apply of history.follow(effect)) {
        if (apply.takenOut === null) {
          takeOut(apply);
        } else {
          bringBack(apply, apply.takenOut);
        }
      }
    },
  };
};
