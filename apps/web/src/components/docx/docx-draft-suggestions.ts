/**
 * The AI suggestions whose text the open edit session's document contains.
 *
 * One rule: the edit that accepts a suggestion carries it, and the editor's own
 * undo history says whether that edit is in the document. A save reads both in
 * the step in which the editor takes the document, so its list and its bytes
 * are of one state. The document cannot name the suggestions itself: an edit
 * applied directly leaves plain text, and a tracked change loses its mark once
 * the person accepts it in the document.
 *
 * Kept apart from the review list, which a new chat thread clears.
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
import type { ReviewSuggestion } from "@/components/ai-suggestions/review-store";

export type DraftSuggestion = {
  id: string;
  appliedMode: FolioAIEditApplyMode;
};

/** The server reads the list of a save as a whole, so one suggestion it has no
 *  row for would cost all of them their place: it is named once stored. */
export type AcceptedSuggestion = DraftSuggestion & { persisted: boolean };

/**
 * One opening of an edit session in one editor, told from every other by its
 * identity. The same session opened again is another draft, which nothing the
 * first editor still does can reach.
 */
export type DocxDraft = {
  readonly sessionId: string;
  readonly entityId: string;
};

/** One accepted change in the editor's undo history. */
export type DraftApply = {
  readonly draft: DocxDraft;
  /** The suggestions whose text it is, without those decided elsewhere. */
  suggestions: readonly AcceptedSuggestion[];
  /** Set while its text is out of the document. */
  takenOut: TakenOut | null;
};

type TakenOut = {
  /** The rows as the review list showed them accepted. */
  rows: readonly ReviewSuggestion[];
};

type DraftStatus = {
  /** Moves with every change to what the next save names. */
  revision: number;
  /** What the server's copy of the draft may hold. */
  saved: ReadonlySet<string>;
  /** Saves that ended without storing the draft. */
  failedSaves: number;
  /** Acceptances refused for the session's end that nobody has acted on yet. */
  endedReports: number;
};

type State = { drafts: ReadonlyMap<DocxDraft, DraftStatus> };

/** The open drafts. */
export const useDocxDraftStore = create<State>()(() => ({
  drafts: new Map(),
}));

/** Reads the editor's committed version, `load:changes`; null without one. */
type ReadVersion = () => string | null;

/**
 * The person's own edits of one draft, as opposed to the ones the review list
 * makes for them. The document's version is the one count of changes: it moves
 * at once with every change of text, table, note, header or comment.
 */
type OwnEdits = {
  /** The version up to which changes are counted. */
  seen: { load: string; changes: number } | null;
  made: number;
  /** `made` in the newest copy the server confirmed. */
  stored: number;
};

/** The version a finish made of the draft. */
type DraftVersion = {
  /** The changes whose text it holds. */
  applies: ReadonlySet<DraftApply>;
  /** The suggestions it accepted. */
  accepted: ReadonlySet<string>;
};

/** What an editor's document contains. It outlives the open draft: a save or an
 *  answer that comes late still finds what it belongs to. */
type DraftContent = {
  /** What the server said the opened document contains. */
  resumed: readonly AcceptedSuggestion[];
  /** Every change accepted since, whether its text is in or out. */
  applies: readonly DraftApply[];
  /** The changes in the newest copy the server confirmed. */
  stored: ReadonlySet<DraftApply>;
  /** The suggestions the server recorded with it. */
  recorded: ReadonlySet<string>;
  edits: OwnEdits;
  readVersion: ReadVersion | null;
  /** Settles once every finish begun so far has. */
  finishing: Promise<unknown>;
  version: DraftVersion | null;
};

/** Outside the store because it moves with every keystroke. */
const contents = new WeakMap<DocxDraft, DraftContent>();

const contentOf = (draft: DocxDraft): DraftContent =>
  contents.get(draft) ?? panic("This draft was never opened");

const isInDocument = ({ takenOut }: DraftApply) => takenOut === null;

/** Every accepted suggestion whose text is in the document now. */
const readAccepted = ({ applies, resumed }: DraftContent) =>
  resumed.concat(
    applies.filter(isInDocument).flatMap(({ suggestions }) => suggestions),
  );

const readSeen = ({ readVersion }: DraftContent): OwnEdits["seen"] => {
  const version = readVersion?.() ?? null;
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
const takeChanges = (content: DraftContent): number => {
  const { edits } = content;
  const now = readSeen(content);
  if (now === null) {
    return 0;
  }
  const before = edits.seen?.load === now.load ? edits.seen.changes : 0;
  edits.seen = now;
  return now.changes - before;
};

/** The person's own edits, counted up to now. */
const countOwnEdits = (content: DraftContent): OwnEdits => {
  content.edits.made += takeChanges(content);
  return content.edits;
};

/** Counts the changes of an editor from here on; returns how to stop. */
export const followOwnEdits = (draft: DocxDraft, readVersion: ReadVersion) => {
  const content = contentOf(draft);
  content.readVersion = readVersion;
  content.edits.seen = readSeen(content);
  return () => {
    countOwnEdits(content);
    if (content.readVersion === readVersion) {
      content.readVersion = null;
    }
  };
};

/** Whether the document may hold text of the person's own the server lacks. */
export const hasUnstoredOwnEdits = (draft: DocxDraft): boolean => {
  const { made, stored } = countOwnEdits(contentOf(draft));
  return made > stored;
};

export const isDraftOpen = (draft: DocxDraft): boolean =>
  useDocxDraftStore.getState().drafts.has(draft);

const changeStatus = (
  draft: DocxDraft,
  change: (status: DraftStatus) => Partial<DraftStatus>,
) =>
  useDocxDraftStore.setState((state) => {
    const status = state.drafts.get(draft);
    return status === undefined
      ? state
      : {
          drafts: new Map(state.drafts).set(draft, {
            ...status,
            ...change(status),
          }),
        };
  });

/** The next save names other suggestions than the last one. */
const noteListChanged = (draft: DocxDraft) =>
  changeStatus(draft, ({ revision }) => ({ revision: revision + 1 }));

/** Adds a suggestion the server took after a save of it was refused. */
export const addDraftSuggestion = (
  suggestion: AcceptedSuggestion,
  apply: DraftApply,
) => {
  if (apply.suggestions.some(({ id }) => id === suggestion.id)) {
    return;
  }
  apply.suggestions = [...apply.suggestions, suggestion];
  noteListChanged(apply.draft);
};

/** For suggestions that have their place elsewhere: no save names them for this
 *  change, not even once its text is redone. */
export const refuseInApply = (ids: ReadonlySet<string>, apply: DraftApply) => {
  const kept = apply.suggestions.filter(({ id }) => !ids.has(id));
  if (kept.length < apply.suggestions.length) {
    apply.suggestions = kept;
    noteListChanged(apply.draft);
  }
};

/** The same for whichever change of the draft brought them in. */
export const refuseInDraft = (ids: ReadonlySet<string>, draft: DocxDraft) => {
  const content = contentOf(draft);
  content.resumed = content.resumed.filter(({ id }) => !ids.has(id));
  for (const apply of content.applies) {
    refuseInApply(ids, apply);
  }
  noteListChanged(draft);
};

/** The server has rows for suggestions accepted before it had: from now on the
 *  saves name them. */
export const nameStoredSuggestions = (
  entityId: string,
  refToId: Readonly<Record<string, string>>,
) => {
  const applies = [...useDocxDraftStore.getState().drafts.keys()]
    .filter((draft) => draft.entityId === entityId)
    .flatMap((draft) => contentOf(draft).applies)
    .filter(({ suggestions }) =>
      suggestions.some(({ id }) => refToId[id] !== undefined),
    );
  for (const apply of applies) {
    apply.suggestions = apply.suggestions.map((suggestion) => {
      const id = refToId[suggestion.id];
      return id === undefined
        ? suggestion
        : { ...suggestion, id, persisted: true };
    });
    noteListChanged(apply.draft);
  }
};

/** A save is on its way; until it is answered both sets may be stored. */
export const noteDraftSent = (draft: DocxDraft, ids: readonly string[]) =>
  changeStatus(draft, ({ saved }) => ({ saved: new Set([...saved, ...ids]) }));

export const noteDraftSaved = (draft: DocxDraft, ids: readonly string[]) => {
  const recorded = new Set(ids);
  contentOf(draft).recorded = recorded;
  changeStatus(draft, () => ({ saved: recorded }));
};

/** A save ended without storing the draft: refused, unanswered or offline. */
export const noteDraftSaveFailed = (draft: DocxDraft) =>
  changeStatus(draft, ({ failedSaves }) => ({ failedSaves: failedSaves + 1 }));

/** An acceptance came back refused because its edit session is over. */
export const reportSessionEnded = (draft: DocxDraft) =>
  changeStatus(draft, ({ endedReports }) => ({
    endedReports: endedReports + 1,
  }));

/** Takes the reports of the session's end; false when there is none. */
export const takeSessionEnded = (draft: DocxDraft): boolean => {
  const status = useDocxDraftStore.getState().drafts.get(draft);
  if (status === undefined || status.endedReports === 0) {
    return false;
  }
  changeStatus(draft, () => ({ endedReports: 0 }));
  return true;
};

/** The longest a decision waits for a save that may never start. */
const LEAVE_SAVED_DRAFT_WAIT_MS = 15_000;

/**
 * Whether the saved drafts let go of these suggestions. Until they do, the
 * server refuses any other decision: publishing the draft as it is stored
 * would publish their text. Waits for the save that leaves them out or for the
 * draft's end; false once a save fails instead, none comes, or a version takes
 * their text along.
 */
export const leftSavedDrafts = async (
  ids: readonly string[],
): Promise<boolean> => {
  const holding = ({ drafts }: State) =>
    [...drafts].filter(([, { saved }]) => ids.some((id) => saved.has(id)));
  const failures = (state: State) =>
    holding(state).reduce((sum, [, { failedSaves }]) => sum + failedSaves, 0);
  const start = useDocxDraftStore.getState();
  const holders = holding(start).map(([draft]) => draft);
  if (holders.length === 0) {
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
  return (
    left &&
    !holders.some((draft) =>
      ids.some((id) => contentOf(draft).version?.accepted.has(id)),
    )
  );
};

/** What this tab's open draft of the document contains; null without one. */
export const readOpenDraft = (entityId: string): ReadonlySet<string> | null => {
  const draft = [...useDocxDraftStore.getState().drafts.keys()].find(
    (candidate) => candidate.entityId === entityId,
  );
  return draft === undefined
    ? null
    : new Set(readAccepted(contentOf(draft)).map(({ id }) => id));
};

/** The suggestions a save of the document as it is now names. */
export const readDraftSuggestions = (
  draft: DocxDraft,
): readonly DraftSuggestion[] =>
  readAccepted(contentOf(draft)).flatMap(({ id, appliedMode, persisted }) =>
    persisted ? [{ id, appliedMode }] : [],
  );

/** What one copy of the document holds beside its bytes. */
export type DraftCapture = {
  suggestions: readonly DraftSuggestion[];
  /** The server confirmed that very copy. */
  noteStored: () => void;
};

/** Belongs in the step in which the editor takes the document. */
export const captureDraft = (draft: DocxDraft): DraftCapture => {
  const content = contentOf(draft);
  const { made } = countOwnEdits(content);
  const applies = new Set(content.applies.filter(isInDocument));
  return {
    suggestions: readDraftSuggestions(draft),
    noteStored: () => {
      content.edits.stored = Math.max(content.edits.stored, made);
      content.stored = applies;
    },
  };
};

type ReleaseDraftRowsOptions = {
  entityId: string;
  /** Suggestions that are accepted: a new draft or a version has their text. */
  accepted: ReadonlySet<string>;
  /** The changes whose text a version holds now. */
  published: ReadonlySet<DraftApply>;
};

/**
 * Forget what an ended or replaced draft claimed. The rows leave the review
 * list as well: only the server knows whether they are open again.
 */
const releaseDraftRows = ({
  entityId,
  accepted,
  published,
}: ReleaseDraftRowsOptions) => {
  const { drafts } = useDocxDraftStore.getState();
  const ended = [...drafts.keys()].filter(
    (draft) => draft.entityId === entityId,
  );
  const drafted = new Set(
    ended.flatMap((draft) =>
      readAccepted(contentOf(draft)).map(({ id }) => id),
    ),
  );
  let released = false;
  useReviewStore.getState().replaceSuggestions(entityId, (row) => {
    if (accepted.has(row.id)) {
      return {
        ...row,
        status: "accepted",
        draftApply: undefined,
        resumedFromDraft: undefined,
      };
    }
    if (
      row.draftApply === undefined &&
      row.resumedFromDraft === undefined &&
      !drafted.has(row.id)
    ) {
      return row;
    }
    // A row the server never stored has nothing to be read again from.
    if (!isPersisted(row)) {
      // Its decision is recorded once the row is stored, and stands if a
      // version already holds the text.
      if (row.draftApply !== undefined && published.has(row.draftApply)) {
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
  useDocxDraftStore.setState((state) => {
    const open = new Map(state.drafts);
    for (const draft of ended) {
      open.delete(draft);
    }
    return { drafts: open };
  });
  return released;
};

type OpenDraftOptions = {
  sessionId: string;
  entityId: string;
  /** What the server says the resumed draft contains. */
  held: readonly { id: string; appliedMode: FolioAIEditApplyMode | null }[];
};

type OpenedDraft = {
  draft: DocxDraft;
  /** The review list must be read from the server again. */
  hasReleasedRows: boolean;
};

export const openDocxDraft = ({
  sessionId,
  entityId,
  held,
}: OpenDraftOptions): OpenedDraft => {
  // The ids are the server's own, so it has a row for each.
  const resumed = held.map(({ id, appliedMode }) => ({
    id,
    persisted: true,
    appliedMode: appliedMode ?? "tracked-changes",
  }));
  const resumedById = new Map(resumed.map((entry) => [entry.id, entry]));
  const ids = new Set(resumedById.keys());
  const hasReleasedRows = releaseDraftRows({
    entityId,
    accepted: ids,
    published: new Set(),
  });
  // Text that is already in the draft must not be offered, or applied, twice.
  useReviewStore.getState().replaceSuggestions(entityId, (row) => {
    const entry = resumedById.get(row.id);
    return entry === undefined
      ? row
      : {
          ...row,
          applyMode: entry.appliedMode,
          revisionIds: null,
          undoHandle: null,
          readAppliedEditor: undefined,
          resumedFromDraft: true,
        };
  });
  const draft: DocxDraft = { sessionId, entityId };
  contents.set(draft, {
    resumed,
    applies: [],
    stored: new Set(),
    recorded: ids,
    edits: { seen: null, made: 0, stored: 0 },
    readVersion: null,
    finishing: Promise.resolve(),
    version: null,
  });
  useDocxDraftStore.setState(({ drafts }) => ({
    drafts: new Map(drafts).set(draft, {
      revision: 0,
      saved: ids,
      failedSaves: 0,
      endedReports: 0,
    }),
  }));
  return { draft, hasReleasedRows };
};

/**
 * End the draft. A published one has accepted what its last save named; the
 * rest is read from the server again. Returns whether that read is needed. The
 * list no longer shows a draft that was left or replaced, so there is nothing
 * to take back; what a version accepted of it is read again.
 */
export const closeDocxDraft = (
  draft: DocxDraft,
  outcome: "finalized" | "no_changes",
): boolean => {
  const published = outcome === "finalized";
  const content = contentOf(draft);
  if (published) {
    content.version = { applies: content.stored, accepted: content.recorded };
  }
  if (!isDraftOpen(draft)) {
    return published;
  }
  return releaseDraftRows({
    entityId: draft.entityId,
    accepted: content.version?.accepted ?? new Set(),
    published: content.version?.applies ?? new Set(),
  });
};

/** Runs the finish of the draft's session. It says how the draft ended, so
 *  whatever depends on that waits for it. */
export const finishDocxDraft = async <T>(
  draft: DocxDraft,
  finish: () => Promise<T>,
): Promise<T> => {
  const content = contentOf(draft);
  const running = finish();
  content.finishing = Promise.allSettled([content.finishing, running]);
  return await running;
};

/** The version made of the draft, once no finish is under way; null when it is
 *  still open or ended without one. */
export const readDraftVersion = async (
  draft: DocxDraft,
): Promise<DraftVersion | null> => {
  const content = contentOf(draft);
  await content.finishing;
  return content.version;
};

/**
 * Ends the draft of an editor that left the page. A finish under way goes on
 * without the editor and decides first. Returns what `closeDocxDraft` does.
 */
export const leaveDocxDraft = async (
  draft: DocxDraft,
  lastUpload: Promise<unknown>,
): Promise<boolean> => {
  await Promise.allSettled([lastUpload, contentOf(draft).finishing]);
  return closeDocxDraft(draft, "no_changes");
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

/** What the review list needs of the editor view that shows a draft. */
type DraftEditor = {
  readDraft: () => DocxDraft | null;
  noteApply: (
    suggestions: readonly AcceptedSuggestion[],
  ) => DraftApply | undefined;
};

const draftEditors = new WeakMap<object, DraftEditor>();
/** The history that holds each accepted change. */
const applyHistories = new WeakMap<
  DraftApply,
  ReturnType<typeof createDraftHistory>
>();

type EditorWithView = Pick<DocxEditorRef, "getEditorRef"> | null;

const draftEditorOf = (editor: EditorWithView) => {
  const view = editor?.getEditorRef()?.getView();
  return view ? draftEditors.get(view) : undefined;
};

/**
 * Runs an edit the review list makes. It is not the person's own text: the
 * suggestion still offers it once the draft is gone.
 */
export const asReviewEdit = <T>(editor: EditorWithView, edit: () => T): T => {
  const draft = draftEditorOf(editor)?.readDraft() ?? null;
  if (draft === null) {
    return edit();
  }
  const content = contentOf(draft);
  countOwnEdits(content);
  try {
    return edit();
  } finally {
    // Its changes are seen, and not counted as the person's.
    takeChanges(content);
  }
};

/** Ties the suggestions to the edit that just put their text in, when it
 *  belongs to an edit session. Belongs in the same step as that edit. */
export const noteDraftApply = (
  editor: EditorWithView,
  suggestions: readonly AcceptedSuggestion[],
): DraftApply | undefined => draftEditorOf(editor)?.noteApply(suggestions);

/** The text left the document, so its suggestions are open again. */
const takeOut = (apply: DraftApply) => {
  const { entityId } = apply.draft;
  const { replaceSuggestions, sessions } = useReviewStore.getState();
  apply.takenOut = {
    rows: (sessions[entityId] ?? []).filter(
      ({ draftApply }) => draftApply === apply,
    ),
  };
  noteListChanged(apply.draft);
  replaceSuggestions(entityId, (row) =>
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
const bringBack = (apply: DraftApply, { rows }: TakenOut) => {
  apply.takenOut = null;
  const { draft } = apply;
  if (!isDraftOpen(draft)) {
    return;
  }
  const { replaceSuggestions, sessions } = useReviewStore.getState();
  const accepted = new Map<string, ReviewSuggestion>();
  const decided = new Set<string>();
  for (const row of rows) {
    const live = findLiveSuggestion(sessions[draft.entityId], row.id);
    // A new chat thread clears the list, not the draft.
    if (live === undefined) {
      continue;
    }
    // One still being taken back in the review list is accepted after all.
    if (live.status === "pending" || live.status === "applying") {
      accepted.set(live.id, row);
    } else {
      decided.add(live.id);
    }
  }
  refuseInApply(decided, apply);
  noteListChanged(draft);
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
  readDraft: DraftEditor["readDraft"],
) => {
  let history = createDraftHistory();
  const noteApplyIn =
    (owner: typeof history): DraftEditor["noteApply"] =>
    (suggestions) => {
      const draft = readDraft();
      if (draft === null) {
        return undefined;
      }
      const apply: DraftApply = { draft, suggestions, takenOut: null };
      const content = contentOf(draft);
      content.applies = [...content.applies, apply];
      owner.note(apply);
      applyHistories.set(apply, owner);
      noteListChanged(draft);
      return apply;
    };
  return {
    plugin: new Plugin({
      view: (view) => {
        // A new view starts with an empty history.
        history = createDraftHistory();
        draftEditors.set(view, { readDraft, noteApply: noteApplyIn(history) });
        return {};
      },
    }),
    /** The same as `noteDraftApply`, for the view that is mounted. */
    noteApply: (suggestions: readonly AcceptedSuggestion[]) =>
      noteApplyIn(history)(suggestions),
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
