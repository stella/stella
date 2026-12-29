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

/** One accepted change of an edit session's document. */
export type DraftApply = {
  readonly draft: DocxDraft;
  /** An inserted text has its step in the editor's undo history. One that stood
   *  there already has none, and nothing the review list does takes it out. */
  readonly placement: "inserted" | "already-there";
  /** The suggestions whose text it is, without those decided elsewhere. */
  suggestions: readonly AcceptedSuggestion[];
  /** Set while its text is out of the document. */
  takenOut: TakenOut | null;
};

type TakenOut = {
  /** The rows as the review list showed them accepted. */
  rows: readonly ReviewSuggestion[];
};

/** One copy of the document that may still become the stored draft. */
type DraftCopy = {
  /** Every suggestion whose text it has, the ones without a row included. */
  holds: ReadonlySet<string>;
  /** Only a copy that was sent can be stored once its editor is gone. */
  stage: "taken" | "sent";
};

type DraftStatus = {
  /** Moves with every change to what the next save names. */
  revision: number;
  /** Moves when the server has a row for text this draft holds unnamed. Until
   *  a save names it, a reload would offer that text once more. */
  namedLate: number;
  /** The suggestions whose text the copy the server confirmed has. */
  stored: ReadonlySet<string>;
  /** The copies the editor gave since, in that order. Each is known by the
   *  very list that goes with it. */
  copies: ReadonlyMap<readonly DraftSuggestion[], DraftCopy>;
  /** Saves that ended without storing the draft. */
  failedSaves: number;
  /** Whether a save can still be sent. Once the server gave the session up,
   *  what the person has done since stays in this tab. */
  saves: "possible" | "ended";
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
const NO_CHANGES = ":0";

/**
 * The person's own edits of one draft, as opposed to the ones the review list
 * makes for them. The document's version tells of every change: it moves at once
 * with a change of text, table, note, header or comment.
 */
type OwnEdits = {
  /** The version up to which changes are counted. */
  seen: string | null;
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
  /** The suggestions whose text stayed behind when the draft ended: in its
   *  version, in the stored draft, or in the document opened again. */
  leftBehind: ReadonlySet<string>;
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

const readSeen = ({ readVersion }: DraftContent): OwnEdits["seen"] =>
  readVersion?.() ?? null;

const loadOf = (version: string) => version.slice(0, version.indexOf(":"));

/** Whether the document changed since the last call. A newly loaded one starts
 *  without changes. */
const takeChanges = (content: DraftContent): boolean => {
  const { edits } = content;
  const before = edits.seen;
  const now = readSeen(content);
  if (now === null) {
    return false;
  }
  edits.seen = now;
  return before !== null && loadOf(before) === loadOf(now)
    ? before !== now
    : !now.endsWith(NO_CHANGES);
};

/** The person's own edits, counted up to now. */
const countOwnEdits = (content: DraftContent): OwnEdits => {
  if (takeChanges(content)) {
    content.edits.made += 1;
  }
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

/** Adds a suggestion the server took after a save of it was refused, unless the
 *  person has rejected it since. */
export const addDraftSuggestion = (
  suggestion: AcceptedSuggestion,
  apply: DraftApply,
) => {
  const { sessions } = useReviewStore.getState();
  const live = findLiveSuggestion(
    sessions[apply.draft.entityId],
    suggestion.id,
  );
  if (
    live?.status === "rejected" ||
    apply.suggestions.some(({ id }) => id === suggestion.id)
  ) {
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
  const drafts = [...useDocxDraftStore.getState().drafts.keys()].filter(
    (draft) => draft.entityId === entityId,
  );
  const rename = (ids: ReadonlySet<string>): ReadonlySet<string> =>
    new Set([...ids].map((id) => refToId[id] ?? id));
  for (const draft of drafts) {
    changeStatus(draft, ({ copies, stored }) => ({
      stored: rename(stored),
      copies: new Map(
        [...copies].map(([list, copy]) => [
          list,
          { ...copy, holds: rename(copy.holds) },
        ]),
      ),
    }));
  }
  const applies = drafts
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
  const holders = new Set(
    applies.filter(isInDocument).map(({ draft }) => draft),
  );
  for (const draft of holders) {
    changeStatus(draft, ({ namedLate }) => ({ namedLate: namedLate + 1 }));
  }
};

const idsOf = (suggestions: readonly DraftSuggestion[]) =>
  suggestions.map(({ id }) => id);

/** A copy is on its way; until it is answered the server may have stored it. */
export const noteDraftSent = (
  draft: DocxDraft,
  list: readonly DraftSuggestion[],
) =>
  changeStatus(draft, ({ copies }) => ({
    copies: new Map(copies).set(list, {
      holds: copies.get(list)?.holds ?? new Set(idsOf(list)),
      stage: "sent",
    }),
  }));

/** This copy will not be stored any more. */
export const dropDraftCopy = (
  draft: DocxDraft,
  list: readonly DraftSuggestion[],
) =>
  changeStatus(draft, ({ copies }) => {
    const left = new Map(copies);
    left.delete(list);
    return { copies: left };
  });

/** The server stored this copy, so none taken before it can follow. It did not
 *  record the refused ones, which have their place elsewhere. */
export const noteDraftSaved = (
  draft: DocxDraft,
  list: readonly DraftSuggestion[],
  refused: ReadonlySet<string>,
) => {
  const recorded = new Set(idsOf(list).filter((id) => !refused.has(id)));
  contentOf(draft).recorded = recorded;
  changeStatus(draft, ({ copies }) => {
    const taken = [...copies];
    const place = taken.findIndex(([copy]) => copy === list);
    const holds = copies.get(list)?.holds ?? recorded;
    return {
      stored: new Set([...holds].filter((id) => !refused.has(id))),
      copies: new Map(taken.slice(place + 1)),
    };
  });
};

/** A save ended without storing the draft: refused, unanswered or offline. */
export const noteDraftSaveFailed = (draft: DocxDraft) =>
  changeStatus(draft, ({ failedSaves }) => ({ failedSaves: failedSaves + 1 }));

/** The document stays in this tab from now on: no save will follow. */
export const noteDraftSavesEnded = (draft: DocxDraft) =>
  changeStatus(draft, () => ({ saves: "ended" }));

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

/** Everything the stored draft may have, now or once a copy arrives. */
const mayStore = ({ copies, stored }: DraftStatus): ReadonlySet<string> =>
  new Set([
    ...stored,
    ...[...copies.values()].flatMap(({ holds }) => [...holds]),
  ]);

/** Why a saved draft keeps a suggestion from another decision. */
type SavedDraftRefusal =
  /** The person left the document while its stored draft may have the text. */
  | "held_in_draft"
  /** A version has the text. */
  | "decided";

/** Which suggestions the saved drafts let go of. */
type SavedDraftsAnswer =
  /** The rest is in no stored draft, and will not be. */
  | {
      type: "answered";
      refused: readonly { id: string; reason: SavedDraftRefusal }[];
    }
  /** A save failed, or none came. */
  | { type: "failed" };

/**
 * Whether the saved drafts let go of these suggestions. Until they do, no other
 * decision is sent: publishing the draft as it is stored would publish their
 * text. A copy counts from the step in which the editor gave it. Waits for the
 * save that leaves them out or for the draft's end, while either can come.
 */
export const readSavedDrafts = async (
  ids: readonly string[],
): Promise<SavedDraftsAnswer> => {
  const isAnyIn = (held: ReadonlySet<string>) => ids.some((id) => held.has(id));
  const start = useDocxDraftStore.getState();
  const holders = [...start.drafts].flatMap(([draft, status]) =>
    isAnyIn(mayStore(status)) ? [draft] : [],
  );
  if (holders.length === 0) {
    return { type: "answered", refused: [] };
  }
  // A draft opened meanwhile is not waited for: what the document has then is
  // left behind by the one it replaces.
  const holding = ({ drafts }: State) =>
    holders.flatMap((draft) => {
      const status = drafts.get(draft);
      return status !== undefined && isAnyIn(mayStore(status)) ? [status] : [];
    });
  const failures = (state: State) =>
    holding(state).reduce((sum, { failedSaves }) => sum + failedSaves, 0);
  const failedBefore = failures(start);
  const { promise, resolve } = Promise.withResolvers<"ended" | "failed">();
  const read = (state: State) => {
    const held = holding(state);
    if (held.length === 0) {
      resolve("ended");
    } else if (
      held.some(({ saves }) => saves === "ended") ||
      failures(state) > failedBefore
    ) {
      resolve("failed");
    }
  };
  const unsubscribe = useDocxDraftStore.subscribe(read);
  const timeout = setTimeout(
    () => resolve("failed"),
    LEAVE_SAVED_DRAFT_WAIT_MS,
  );
  read(start);
  const outcome = await promise;
  clearTimeout(timeout);
  unsubscribe();
  if (outcome === "failed") {
    return { type: "failed" };
  }
  const ended = holders.map(contentOf);
  const reasonFor = (id: string): SavedDraftRefusal | null => {
    if (ended.some(({ version }) => version?.accepted.has(id))) {
      return "decided";
    }
    return ended.some(({ leftBehind }) => leftBehind.has(id))
      ? "held_in_draft"
      : null;
  };
  return {
    type: "answered",
    refused: ids.flatMap((id) => {
      const reason = reasonFor(id);
      return reason === null ? [] : [{ id, reason }];
    }),
  };
};

/** The same for one suggestion. */
export const leftSavedDrafts = async (
  id: string,
): Promise<"left" | "failed" | SavedDraftRefusal> => {
  const answer = await readSavedDrafts([id]);
  return answer.type === "failed"
    ? "failed"
    : (answer.refused.at(0)?.reason ?? "left");
};

/** This tab's open draft of the document; null without one. */
export const findOpenDraft = (entityId: string): DocxDraft | null =>
  [...useDocxDraftStore.getState().drafts.keys()].find(
    (candidate) => candidate.entityId === entityId,
  ) ?? null;

/** What that draft contains; null without one. */
export const readOpenDraft = (entityId: string): ReadonlySet<string> | null => {
  const draft = findOpenDraft(entityId);
  return draft === null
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
  /** Its save has ended: a copy that was never sent will not be stored. */
  dropUnsent: () => void;
};

/** Belongs in the step in which the editor takes the document. */
export const captureDraft = (draft: DocxDraft): DraftCapture => {
  const content = contentOf(draft);
  const { made } = countOwnEdits(content);
  const applies = new Set(content.applies.filter(isInDocument));
  const suggestions = readDraftSuggestions(draft);
  const holds = new Set(readAccepted(content).map(({ id }) => id));
  changeStatus(draft, ({ copies }) => ({
    copies: new Map(copies).set(suggestions, { holds, stage: "taken" }),
  }));
  return {
    suggestions,
    noteStored: () => {
      content.edits.stored = Math.max(content.edits.stored, made);
      content.stored = applies;
    },
    dropUnsent: () => {
      const status = useDocxDraftStore.getState().drafts.get(draft);
      if (status?.copies.get(suggestions)?.stage === "taken") {
        dropDraftCopy(draft, suggestions);
      }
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
  for (const draft of ended) {
    const content = contentOf(draft);
    content.leftBehind = new Set([...content.leftBehind, ...accepted]);
  }
  const drafted = new Set(
    ended.flatMap((draft) => {
      const content = contentOf(draft);
      return [...content.leftBehind].concat(
        readAccepted(content).map(({ id }) => id),
      );
    }),
  );
  let released = false;
  useReviewStore.getState().replaceSuggestions(entityId, (row) => {
    if (accepted.has(row.id)) {
      return {
        ...row,
        status: "accepted",
        draftApply: undefined,
        publishedApply: undefined,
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
    // The version has its text, but was stored before the server had its row:
    // the decision stands, and is recorded with the row.
    const { draftApply } = row;
    if (
      draftApply?.suggestions.some(({ id }) => id === row.id) === true &&
      published.has(draftApply)
    ) {
      return { ...row, draftApply: undefined, publishedApply: draftApply };
    }
    // A row the server never stored has nothing to be read again from.
    if (!isPersisted(row)) {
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
    leftBehind: new Set(),
  });
  useDocxDraftStore.setState(({ drafts }) => ({
    drafts: new Map(drafts).set(draft, {
      revision: 0,
      namedLate: 0,
      stored: ids,
      copies: new Map(),
      failedSaves: 0,
      saves: "possible",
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
 * without the editor and decides first. What the stored draft may have by now
 * stays in it. Returns what `closeDocxDraft` does.
 */
export const leaveDocxDraft = async (
  draft: DocxDraft,
  lastUpload: Promise<unknown>,
): Promise<boolean> => {
  const content = contentOf(draft);
  await Promise.allSettled([lastUpload, content.finishing]);
  const status = useDocxDraftStore.getState().drafts.get(draft);
  if (status !== undefined) {
    const sent = [...status.copies].filter(([, { stage }]) => stage === "sent");
    content.leftBehind = mayStore({ ...status, copies: new Map(sent) });
  }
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
    placement: DraftApply["placement"],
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

/** Ties the suggestions to the edit that just put their text in, or to the text
 *  that stood there already, when it belongs to an edit session. Belongs in the
 *  same step as that edit. */
export const noteDraftApply = (
  editor: EditorWithView,
  suggestions: readonly AcceptedSuggestion[],
  placement: DraftApply["placement"],
): DraftApply | undefined =>
  draftEditorOf(editor)?.noteApply(suggestions, placement);

/** The text left the document, so its suggestions are open again. */
const takeOut = (apply: DraftApply) => {
  const rows: ReviewSuggestion[] = [];
  apply.takenOut = { rows };
  noteListChanged(apply.draft);
  useReviewStore.getState().replaceSuggestions(apply.draft.entityId, (row) => {
    if (row.draftApply !== apply) {
      return row;
    }
    rows.push(row);
    return {
      ...row,
      status: "pending",
      revisionIds: null,
      undoHandle: null,
      readAppliedEditor: undefined,
      applyMode: null,
      draftApply: undefined,
    };
  });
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
    (suggestions, placement) => {
      const draft = readDraft();
      if (draft === null) {
        return undefined;
      }
      const apply: DraftApply = {
        draft,
        placement,
        suggestions,
        takenOut: null,
      };
      const content = contentOf(draft);
      content.applies = [...content.applies, apply];
      if (placement === "inserted") {
        owner.note(apply);
        applyHistories.set(apply, owner);
      }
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
    noteApply: (
      suggestions: readonly AcceptedSuggestion[],
      placement: DraftApply["placement"],
    ) => noteApplyIn(history)(suggestions, placement),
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
