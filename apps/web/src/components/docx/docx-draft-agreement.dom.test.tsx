/**
 * The page and the server over every order of what a person, the editor and
 * the network do: a save names exactly the suggestions its bytes contain, the
 * version that ends a session accepts exactly the ones it contains and has no
 * text twice, a suggestion is rejected only while the stored draft is without
 * its text or with the person told that it stays, and the review list ends
 * where the server is.
 */

import { useImperativeHandle, useRef, useState } from "react";
import type { Ref } from "react";

import { panic } from "better-result";
import { afterAll, afterEach, expect, jest, test } from "bun:test";
import * as fc from "fast-check";
import { setImmediate as nextMacrotask } from "node:timers/promises";
import * as v from "valibot";

import { assertProperty } from "@stll/property-testing";
import {
  registerDomEnvironment,
  unregisterDomEnvironment,
} from "@stll/property-testing/dom-environment";
import { restoreRealTimers } from "@stll/property-testing/fake-timers";

import type { ReviewChangeUndoEditor } from "@/components/ai-suggestions/review-change-apply.logic";
import type { DocxWriteResult } from "@/components/ai-suggestions/review-change-resolution.logic";
import type { ReviewSuggestion } from "@/components/ai-suggestions/review-store";
import messages from "@/i18n/langs/en.json" with { type: "json" };

import type {
  AcceptedSuggestion,
  DocxDraft,
  DraftApply,
} from "./docx-draft-suggestions";
import type { SnapshotEditor } from "./editor-snapshot";

registerDomEnvironment({ url: "http://localhost:3000/workspaces/matter" });

const { act, cleanup, render } = await import("@testing-library/react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const {
  createBrowserHistory,
  createRootRoute,
  createRouter,
  RouterContextProvider,
} = await import("@tanstack/react-router");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { MEMBER_SESSION } =
  await import("@/lib/account/auth-session.test-fixtures");
const { IntlProvider } = await import("use-intl");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { useComposedRefs } = await import("@stll/ui/effects-refs");
const { useLayoutSyncEffect } = await import("@stll/ui/effects");
const { adoptServerIds, resolveDocxSuggestionRequest } =
  await import("@/components/ai-suggestions/docx-suggestion-persistence");
const { undoAcceptedMembers } =
  await import("@/components/ai-suggestions/review-change-apply.logic");
const {
  draftNoticeOf,
  isLanded,
  replayResolvedSuggestions,
  settleChangeResolutions,
  settleRefusedSuggestions,
  settleRejection,
  takeBackAccepted,
} = await import("@/components/ai-suggestions/review-change-resolution.logic");
const { docxSuggestionsOptions } =
  await import("@/lib/workspaces/queries/docx-suggestions");
const { serializeSuggestionWrite, trackReviewSessionWrite } =
  await import("@/components/ai-suggestions/review-session-writes");
const { useReviewStore } =
  await import("@/components/ai-suggestions/review-store");
const {
  createDraftHistoryFollower,
  followOwnEdits,
  isDraftOpen,
  readOpenDraft,
} = await import("./docx-draft-suggestions");
const { useDocxCheckpointAutosave } =
  await import("./use-docx-checkpoint-autosave");
const { useDocxEditSession, useDocxSessionFinish } =
  await import("./use-docx-session-finish");
const { activeDraft } = await import("./use-edit-session.logic");

const originalFetch = globalThis.fetch;
/** The page's history, which asks before the tab closes. */
const history = createBrowserHistory();
afterEach(() => {
  restoreRealTimers();
  cleanup();
  globalThis.fetch = originalFetch;
  useReviewStore.setState({ sessions: {} });
});
afterAll(async () => {
  history.destroy();
  await unregisterDomEnvironment();
});

const uuid = (tail: number) =>
  `019a0000-0000-7000-8000-${String(tail).padStart(12, "0")}`;
const ENTITY_ID = uuid(1);
const FIELD_ID = uuid(2);
const TARGET = { workspaceId: "matter", entityId: ENTITY_ID };
const DOWNLOAD_URL = "https://files.example.test/letter.docx";
/** Longer than any wait of the page. */
const LONG_WAIT_MS = 20_000;
/** Enough for every chain of requests seen to wait for one another. An order
 *  with requests left after them fails. */
const SETTLE_ROUNDS = 16;

/** Each suggestion, by the text it writes into the document. */
const SERVER_IDS = { term: uuid(11), notice: uuid(12), venue: uuid(13) };
type Text = keyof typeof SERVER_IDS;
const isSuggested = (text: string): text is Text =>
  Object.hasOwn(SERVER_IDS, text);
const TEXTS = Object.keys(SERVER_IDS).filter(isSuggested);
/** The one the page proposed itself: the server has no row for it at first. */
const LOCAL = { text: "venue", id: "local-venue" } as const;
const textOf = (id: string): Text =>
  TEXTS.find((text) => SERVER_IDS[text] === id) ??
  panic(`Unknown suggestion ${id}`);

/** One written document: its text, the suggestions the page knew the server to
 *  have a row for when the editor took it, the texts the person had put back
 *  themselves after rejecting their suggestion, and those the editor found in
 *  the document it opened without a suggestion named for them. */
const writtenSchema = v.object({
  content: v.array(v.string()),
  stored: v.array(v.string()),
  own: v.array(v.string()),
  found: v.array(v.string()),
});
type Written = v.InferOutput<typeof writtenSchema>;
const encode = (written: Written) =>
  new TextEncoder().encode(JSON.stringify(written)).buffer;
const decode = (json: string): Written =>
  v.parse(writtenSchema, JSON.parse(json));

const listSchema = v.array(v.object({ id: v.string() }));
const finishSchema = v.object({ sessionToken: v.string() });
const decisionSchema = v.object({
  status: v.picklist(["accepted", "rejected"]),
  editSessionId: v.optional(v.string()),
});

/** What waits for the network or for the editor's writer, in any order. */
const createGates = () => {
  const gates: (() => void)[] = [];
  return {
    pass: async () => {
      const { promise, resolve } = Promise.withResolvers<undefined>();
      gates.push(() => resolve(undefined));
      await promise;
    },
    /** Lets one through, if any waits. */
    open: (which: number) => {
      const [gate] = gates.splice(which % Math.max(gates.length, 1), 1);
      gate?.();
    },
    openAll: () => {
      for (const gate of gates.splice(0)) {
        gate();
      }
    },
    waiting: () => gates.length,
  };
};
type Gates = ReturnType<typeof createGates>;

type Place = "free" | "claimed" | "held" | "accepted" | "rejected";
type ServerSession = {
  id: string;
  token: string;
  draft: Written | null;
};
const REFUSED = {
  takenOver: () =>
    Response.json(
      { code: "desktop_edit_session_taken_over", message: "Session moved." },
      { status: 409 },
    ),
  decision: (reason: "session_ended" | "held_in_draft" | "decided") =>
    Response.json({ updated: false, reason }),
};

/** The rules of the server for one person's document. */
const createServer = (gates: Gates) => {
  const places = new Map<Text, Place>([
    ["term", "free"],
    ["notice", "free"],
  ]);
  /** What a rule was broken by. An answer cannot fail the test itself. */
  const mismatches: object[] = [];
  let published: string[] = [];
  let session: ServerSession | null = null;
  let minted = 100;
  const mint = () => {
    minted += 1;
    return uuid(minted);
  };
  const lostAcceptances = new Set<Text>();
  const listIs = (place: Place) =>
    TEXTS.filter((text) => places.get(text) === place);
  const isDecided = (text: Text) =>
    places.get(text) === "accepted" || places.get(text) === "rejected";
  /** The suggestions whose text only this document has. */
  const suggestedIn = ({ content, own }: Written) =>
    TEXTS.filter(
      (text) =>
        content.includes(text) &&
        !own.includes(text) &&
        !published.includes(text),
    );
  /** The ones a save of these bytes has to name, and no others. */
  const nameableIn = ({ content, stored, own, found }: Written) =>
    TEXTS.filter(
      (text) =>
        content.includes(text) &&
        stored.includes(text) &&
        !own.includes(text) &&
        !found.includes(text),
    );
  /** The ones rejected with the person told that the text stays. */
  const told = new Set<Text>();
  /** The ones whose rejection was answered with a draft that may have them. */
  const answered = new Set<Text>();
  /** The rejected ones whose text the stored draft has without the person
   *  having been told. */
  const untoldInDraft = () => {
    const draft = session?.draft ?? null;
    return draft === null
      ? []
      : suggestedIn(draft).filter(
          (text) => places.get(text) === "rejected" && !told.has(text),
        );
  };

  const open = () => {
    session = {
      id: session?.id ?? mint(),
      token: mint(),
      draft: session?.draft ?? null,
    };
    return Response.json({
      sessionId: session.id,
      sessionToken: session.token,
      resumedFromCheckpoint: session.draft !== null,
      downloadUrl: DOWNLOAD_URL,
      fileName: "Letter.docx",
      heldSuggestions: listIs("held").map((text) => ({
        id: SERVER_IDS[text],
        appliedMode: "direct",
      })),
    });
  };
  const checkpoint = async (sessionId: string, form: FormData) => {
    if (
      session?.id !== sessionId ||
      form.get("sessionToken") !== session.token
    ) {
      return REFUSED.takenOver();
    }
    const file = form.get("file");
    const written = decode(
      file instanceof File ? await file.text() : panic("No file was sent"),
    );
    const sent = form.get("suggestions");
    const list = v.parse(
      listSchema,
      JSON.parse(typeof sent === "string" ? sent : panic("No list was sent")),
    );
    const named = TEXTS.filter((text) =>
      list.some(({ id }) => id === SERVER_IDS[text]),
    );
    const inBytes = nameableIn(written);
    if (list.length !== named.length || !Bun.deepEquals(named, inBytes)) {
      mismatches.push({ save: { list, inBytes } });
    }
    for (const text of places.keys()) {
      if (!isDecided(text)) {
        places.set(text, named.includes(text) ? "held" : "free");
      }
    }
    session = {
      ...session,
      token: mint(),
      draft: written,
    };
    return Response.json({
      rotatedSessionToken: session.token,
      suggestions: {
        type: "recorded",
        refusedIds: named
          .filter((text) => places.get(text) !== "held")
          .map((text) => SERVER_IDS[text]),
      },
    });
  };
  const finalize = (sessionId: string, body: unknown) => {
    if (
      session?.id !== sessionId ||
      v.parse(finishSchema, body).sessionToken !== session.token
    ) {
      return REFUSED.takenOver();
    }
    const { draft } = session;
    session = null;
    const accepted = draft === null ? [] : listIs("held");
    for (const text of places.keys()) {
      if (!isDecided(text)) {
        places.set(text, accepted.includes(text) ? "accepted" : "free");
      }
    }
    if (draft === null) {
      return Response.json({ outcome: "no_changes" });
    }
    const inBytes = nameableIn(draft);
    if (!Bun.deepEquals(accepted, inBytes)) {
      mismatches.push({ version: { accepted, inBytes } });
    }
    const twice = TEXTS.filter(
      (text) => draft.content.indexOf(text) !== draft.content.lastIndexOf(text),
    );
    if (twice.length > 0) {
      mismatches.push({ version: { twice } });
    }
    published = draft.content;
    return Response.json({
      outcome: "finalized",
      entityId: ENTITY_ID,
      fieldId: FIELD_ID,
      versionId: mint(),
      versionNumber: 2,
    });
  };
  const decide = (text: Text, body: unknown) => {
    const { editSessionId: named, status } = v.parse(decisionSchema, body);
    if (isDecided(text)) {
      return REFUSED.decision("decided");
    }
    if (status === "rejected") {
      if (places.get(text) === "held") {
        return REFUSED.decision("held_in_draft");
      }
      places.set(text, "rejected");
      const hasDraft = session !== null && session.draft !== null;
      if (hasDraft) {
        answered.add(text);
      }
      return Response.json({
        updated: true,
        ownDraftText: hasDraft ? "possible" : "none",
      });
    }
    if (named !== undefined) {
      if (session?.id !== named) {
        return REFUSED.decision("session_ended");
      }
      if (places.get(text) === "free") {
        places.set(text, "claimed");
      }
      return Response.json({ updated: true });
    }
    // One that names no session is decided at once, so a version has its text.
    if (!published.includes(text)) {
      mismatches.push({ acceptedWithoutText: text });
    }
    places.set(text, "accepted");
    return Response.json({ updated: true });
  };

  const answer = async (request: Request): Promise<Response> => {
    const { pathname } = new URL(request.url);
    const [, sessionId = "", action] =
      /\/desktop-edit-sessions\/([^/]+)\/(checkpoint|finalize)$/u.exec(
        pathname,
      ) ?? [];
    if (action === "checkpoint") {
      return await checkpoint(sessionId, await request.formData());
    }
    if (action === "finalize") {
      return finalize(sessionId, await request.json());
    }
    const [, id] = /\/suggestion\/([^/]+)\/resolve$/u.exec(pathname) ?? [];
    return id === undefined
      ? panic(`Unexpected request ${pathname}`)
      : decide(textOf(id), await request.json());
  };
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      if (request.url === DOWNLOAD_URL) {
        return new Response(
          encode(
            session?.draft ?? {
              content: published,
              stored: [],
              own: [],
              found: [],
            },
          ),
        );
      }
      if (request.url.endsWith("/desktop-edit-sessions/open")) {
        return open();
      }
      const lost = [...lostAcceptances].some((text) =>
        request.url.includes(SERVER_IDS[text]),
      );
      if (lost) {
        throw new TypeError("Failed to fetch");
      }
      await gates.pass();
      const response = await answer(request);
      await gates.pass();
      return response;
    },
    { preconnect: originalFetch.preconnect },
  );
  return {
    mismatches,
    untoldInDraft,
    /** Without the ones whose answer can still be on its way to the page. */
    unansweredInDraft: () =>
      untoldInDraft().filter((text) => !answered.has(text)),
    tell: (text: Text) => told.add(text),
    placeOf: (text: Text) => places.get(text),
    /** The page's own proposal gets its row. */
    create: (text: Text) => {
      places.set(text, "free");
    },
    loseAcceptance: (text: Text) => lostAcceptances.add(text),
  };
};
type Server = ReturnType<typeof createServer>;
type Client = InstanceType<typeof QueryClient>;

/** What the review list keeps of an accepted change. */
type AppliedFields = Pick<
  ReviewSuggestion,
  "applyMode" | "revisionIds" | "undoHandle"
> & {
  draftApply: DraftApply;
  readAppliedEditor: () => ReviewChangeUndoEditor | null;
};

/** An editor whose text is a list of words, with the undo history of folio. */
const createWordEditor = (
  gates: Gates,
  isStored: (text: string) => boolean,
) => {
  type Edit = (content: string[]) => string[];
  type UndoStep = { edit: Edit; apply: DraftApply | undefined };
  let draft: DocxDraft | null = null;
  let opened: string[] = [];
  let done: UndoStep[] = [];
  let undone: UndoStep[] = [];
  let changes = 0;
  let writtenChanges = 0;
  let isShown = true;
  const own = new Set<Text>();
  const found = new Set<Text>();
  const { noteApply, onCanonicalHistory } = createDraftHistoryFollower(
    () => draft,
  );
  const content = () => {
    let words = opened;
    for (const { edit } of done) {
      words = edit(words);
    }
    return words;
  };
  const change = (edit: Edit): UndoStep => {
    const step: UndoStep = { edit, apply: undefined };
    done.push(step);
    undone = [];
    changes += 1;
    onCanonicalHistory("opened");
    return step;
  };
  const move = (effect: "undo" | "redo") => {
    const [from, to] = effect === "undo" ? [done, undone] : [undone, done];
    const step = from.pop();
    if (step !== undefined) {
      to.push(step);
      changes += 1;
      onCanonicalHistory(effect);
    }
  };
  const editor: SnapshotEditor = {
    hasPendingChanges: () => isShown && changes !== writtenChanges,
    // The document is taken when it is asked for, and written afterwards.
    save: async () => {
      const taken = content();
      const takenChanges = changes;
      const bytes = encode({
        content: taken,
        stored: taken.filter(isStored),
        own: [...own],
        found: [...found],
      });
      await gates.pass();
      if (changes === takenChanges) {
        writtenChanges = takenChanges;
      }
      return bytes;
    },
  };
  return {
    editor,
    content,
    load: (next: DocxDraft, buffer: ArrayBuffer) => {
      draft = next;
      const document = decode(new TextDecoder().decode(buffer));
      opened = document.content;
      own.clear();
      found.clear();
      const named = readOpenDraft(next.entityId);
      for (const text of opened.filter(isSuggested)) {
        if (document.own.includes(text)) {
          own.add(text);
        } else if (named?.has(SERVER_IDS[text]) !== true) {
          found.add(text);
        }
      }
      done = [];
      undone = [];
      return followOwnEdits(next, () => `document:${String(changes)}`);
    },
    leave: () => {
      isShown = false;
    },
    type: () => {
      change((text) => [...text, "typed"]);
    },
    undo: () => move("undo"),
    redo: () => move("redo"),
    /** Text the person put back although its suggestion is rejected. */
    noteOwn: (isRejected: (text: Text) => boolean) => {
      for (const text of TEXTS) {
        if (content().includes(text) && isRejected(text)) {
          own.add(text);
        }
      }
    },
    /** Whether the text is there without a suggestion the page knows for it. */
    isUnclaimed: (text: Text) => own.has(text) || found.has(text),
    /** Accepts a suggestion whose text is there: nothing goes in. */
    adopt: (suggestion: AcceptedSuggestion, text: Text): AppliedFields => {
      own.delete(text);
      found.delete(text);
      const undoer: ReviewChangeUndoEditor = {
        rejectAIEditOperation: () => panic("Nothing went in"),
        undoDocumentOperations: () => panic("Nothing went in"),
      };
      return {
        applyMode: suggestion.appliedMode,
        draftApply:
          noteApply([suggestion], "already-there") ?? panic("No draft is open"),
        revisionIds: null,
        undoHandle: null,
        readAppliedEditor: () => (isShown ? undoer : null),
      };
    },
    /** Puts a suggestion's text in, as one step that carries it. */
    apply: (suggestion: AcceptedSuggestion, text: Text): AppliedFields => {
      own.delete(text);
      found.delete(text);
      const step = change((words) => [...words, text]);
      const draftApply =
        noteApply([suggestion], "inserted") ?? panic("No draft is open");
      step.apply = draftApply;
      const isTracked = suggestion.appliedMode === "tracked-changes";
      const undoer: ReviewChangeUndoEditor = {
        // Rejecting a tracked change is an edit of its own, whenever it comes.
        rejectAIEditOperation: () => {
          if (!content().includes(text)) {
            return false;
          }
          change((words) => words.filter((word) => word !== text));
          return true;
        },
        // A direct one is undone only while nothing came after it.
        undoDocumentOperations: (undoHandle) => {
          if (done.at(-1) !== step) {
            return { status: "rejected", reason: "notLatest", undoHandle };
          }
          move("undo");
          return { status: "undone", undoHandle };
        },
      };
      changes += 1;
      return {
        applyMode: suggestion.appliedMode,
        draftApply,
        revisionIds: isTracked ? [changes] : null,
        undoHandle: isTracked
          ? null
          : { id: String(changes), type: "documentOperationUndo" },
        readAppliedEditor: () => (isShown ? undoer : null),
      };
    },
  };
};
type WordEditor = ReturnType<typeof createWordEditor>;

type PageHandle = {
  open: () => Promise<boolean>;
  draft: DocxDraft | null;
  /** Whether the person can edit: not while the draft is being finished. */
  isEditable: boolean;
  words: WordEditor;
} & Pick<
  ReturnType<typeof useDocxCheckpointAutosave>,
  "flushPendingChanges" | "handleChange"
> &
  ReturnType<typeof useDocxSessionFinish>;

/** The document's editor, which hands out its handle as the real one does. */
const Words = ({
  editor,
  ref,
}: {
  editor: SnapshotEditor;
  ref: Ref<SnapshotEditor>;
}) => {
  useImperativeHandle(ref, () => editor, [editor]);
  return null;
};

type PageProps = { createWords: () => WordEditor; ref: Ref<PageHandle> };

/** The browser editor's wiring around an editor of words. */
const Page = ({ createWords, ref }: PageProps) => {
  const [words] = useState(createWords);
  const editorRef = useRef<SnapshotEditor | null>(null);
  const hasSessionChangesRef = useRef(false);
  const finalizedBufferRef = useRef<ArrayBuffer | null>(null);
  const editSession = useDocxEditSession({
    entityId: ENTITY_ID,
    fieldId: FIELD_ID,
    finalizedBufferRef,
    host: {
      onClose: () => undefined,
      sharepoint: { pushPublishedVersion: () => undefined },
    },
    optimisticPreviewRef: { current: null },
    preservedLoadedBufferRef: { current: null },
    previewFile: null,
    propertyId: uuid(3),
    setAutosaveStatus: () => undefined,
    workspaceId: "matter",
  });
  const { state } = editSession;
  const draft = activeDraft(state);
  const buffer = state.status === "editing" ? state.buffer : null;
  useLayoutSyncEffect(
    () =>
      draft === null || buffer === null ? undefined : words.load(draft, buffer),
    [buffer, draft, words],
  );
  const autosave = useDocxCheckpointAutosave({
    draft,
    editorRef,
    hasSessionChangesRef,
    isCollaborativeEditing: false,
    isUnlocked: state.status === "editing",
    keepUnwritten: async () => panic("The document was written"),
    record: editSession.record,
    saveCheckpoint: editSession.saveCheckpoint,
    setAutosaveStatus: () => undefined,
    timingSurface: "inspector",
  });
  const { finishAfterCheckpoints, flushPendingChanges, handleChange } =
    autosave;
  const { handleFinalize, leaveWithCopy } = useDocxSessionFinish({
    finishAfterCheckpoints,
    collaboration: {
      cancelCollaboration: () => undefined,
      isCollaborativeEditing: false,
      publishCollaborationVersion: async () => panic("Unexpected publication"),
    },
    editSession,
    editorRef,
    entityId: ENTITY_ID,
    fieldId: FIELD_ID,
    finalizedBufferRef,
    hasSessionChangesRef,
    lastEditingBufferRef: { current: null },
    onClose: () => undefined,
    optimisticPreviewRef: { current: null },
    preservedLoadedBufferRef: { current: null },
    previewFile: null,
    setAutosaveStatus: () => undefined,
  });
  useImperativeHandle(ref, () => ({
    open: editSession.open,
    draft,
    isEditable: state.status === "editing" && !autosave.isClosing,
    words,
    flushPendingChanges,
    handleChange,
    handleFinalize,
    leaveWithCopy,
  }));
  const editorHandle = useComposedRefs<SnapshotEditor>(
    editorRef,
    editSession.record.attachEditor,
  );
  return <Words editor={words.editor} ref={editorHandle} />;
};

const rows = () => useReviewStore.getState().sessions[ENTITY_ID] ?? [];
const rowOf = (text: Text) =>
  rows().find(
    ({ id }) =>
      id === SERVER_IDS[text] || (text === LOCAL.text && id === LOCAL.id),
  );

const row = (
  text: Text,
  fields: Pick<ReviewSuggestion, "status"> & Partial<ReviewSuggestion>,
): ReviewSuggestion => ({
  id: SERVER_IDS[text],
  origin: "chat",
  blockId: "block",
  type: "insertAfterBlock",
  summary: text,
  preview: { type: "unverified", before: "", after: text },
  severity: "medium",
  area: "Wording",
  applyMode: null,
  revisionIds: null,
  proposalBatchId: "batch",
  undoHandle: null,
  pendingOperation: null,
  snapshot: null,
  persisted: true,
  createdAt: new Date(0),
  ...fields,
});

/** The server's list as the page shows it: what is still open there. While a
 *  draft is open, the page knows better what is in it. */
const showServerList = (server: Server) => {
  const openDraft = readOpenDraft(ENTITY_ID);
  const listed = TEXTS.flatMap((text): ReviewSuggestion[] => {
    const place = server.placeOf(text);
    if (rowOf(text) !== undefined) {
      return [];
    }
    switch (place) {
      case "free":
      case "claimed":
      case "held":
        return [
          (openDraft?.has(SERVER_IDS[text]) ?? place === "held")
            ? row(text, { status: "accepted", resumedFromDraft: true })
            : row(text, { status: "pending" }),
        ];
      case "accepted":
      case "rejected":
      case undefined:
        return [];
      default:
        place satisfies never;
        return panic("Unhandled place");
    }
  });
  useReviewStore.getState().appendSuggestions(ENTITY_ID, listed);
};

type Step =
  | {
      do: "accept";
      text: Text;
      isLost: boolean;
      mode: "direct" | "tracked-changes";
    }
  | { do: "reject"; text: Text }
  | { do: "arrive"; which: number }
  | { do: "leave" }
  | { do: "replace" }
  | {
      do: "undo" | "redo" | "type" | "save" | "finish" | "create row" | "wait";
    };

/** What the review list does with an acceptance, on the page's own rows. */
const createReviewList = (server: Server, queryClient: Client) => {
  const target = { ...TARGET, queryClient };
  const updateSuggestion = (id: string, patch: Partial<ReviewSuggestion>) =>
    useReviewStore.getState().updateSuggestion(ENTITY_ID, id, patch);
  const run = async <T,>(member: ReviewSuggestion, write: () => Promise<T>) =>
    await serializeSuggestionWrite({
      reviewSessionId: ENTITY_ID,
      suggestionId: member.id,
      write,
    });

  /** The acceptance as the review list sends it, and takes it back. */
  const sendAcceptance = async (
    member: ReviewSuggestion,
    applied: AppliedFields,
  ) => {
    const { draftApply, readAppliedEditor } = applied;
    await settleChangeResolutions({
      resolutions: [
        {
          member,
          resolve: async () =>
            await resolveDocxSuggestionRequest({
              ...target,
              suggestionId: member.id,
              status: "accepted",
              appliedMode: applied.applyMode,
              draftApply,
            }),
          undo: async () => await Promise.resolve("synced"),
        },
      ],
      stands: (result) => result === "synced",
      run,
      rollback: () => {
        const editor = readAppliedEditor();
        takeBackAccepted({
          accepted: [member],
          draftApply,
          undo: () => undoAcceptedMembers(editor, [applied]),
          isShown: editor !== null,
          updateSuggestion,
        });
      },
      settleRefused: (refused) =>
        settleRefusedSuggestions(ENTITY_ID, refused, draftApply),
    });
  };
  const accept = (
    page: PageHandle,
    { mode, text }: Extract<Step, { do: "accept" }>,
  ) => {
    const member = rowOf(text);
    const { words } = page;
    if (
      page.draft === null ||
      !page.isEditable ||
      member?.status !== "pending"
    ) {
      return;
    }
    const { id, persisted } = member;
    const suggestion = {
      id,
      persisted: persisted === true,
      appliedMode: mode,
    };
    const applied = words.content().includes(text)
      ? words.adopt(suggestion, text)
      : words.apply(suggestion, text);
    updateSuggestion(id, { status: "accepted", ...applied });
    page.handleChange();
    if (persisted === true) {
      void trackReviewSessionWrite(ENTITY_ID, sendAcceptance(member, applied));
    }
  };
  /** What the review list says of a rejection, by what its request came to. */
  const tellOf = (text: Text, results: readonly DocxWriteResult[]) => {
    if (results.includes("maybe-in-draft")) {
      server.tell(text);
    }
  };
  /** The rejection as the review list sends it, and takes it back. */
  const reject = (page: PageHandle | null, text: Text) => {
    const member = rowOf(text);
    if (member?.status !== "pending") {
      return;
    }
    const shownDraft = page?.draft ?? null;
    const isStanding =
      page !== null &&
      shownDraft !== null &&
      page.words.content().includes(text);
    if (isStanding) {
      // The review list's own tests hold it to this notice.
      server.tell(text);
    }
    const draftNotice = draftNoticeOf({ isStanding, shownDraft });
    updateSuggestion(member.id, { status: "rejected", draftNotice });
    if (member.persisted !== true) {
      return;
    }
    const send = async () => {
      const { results } = await settleChangeResolutions({
        resolutions: [
          {
            member,
            resolve: async () =>
              settleRejection(
                await resolveDocxSuggestionRequest({
                  ...target,
                  suggestionId: member.id,
                  status: "rejected",
                  appliedMode: null,
                  draftApply: undefined,
                }),
                {
                  rejected: { ...member, draftNotice },
                  readLive: () => rowOf(text),
                  updateSuggestion,
                },
              ),
            undo: async () => await Promise.resolve("synced"),
          },
        ],
        stands: isLanded,
        run,
        rollback: () => {
          if (rowOf(text)?.status === "rejected") {
            updateSuggestion(member.id, { status: "pending" });
          }
        },
        settleRefused: (refused) =>
          settleRefusedSuggestions(ENTITY_ID, refused),
      });
      tellOf(text, results);
    };
    void trackReviewSessionWrite(ENTITY_ID, send());
  };
  /** The server has a row for the page's own proposal from now on. */
  const createRow = () => {
    if (server.placeOf(LOCAL.text) !== undefined) {
      return;
    }
    server.create(LOCAL.text);
    adoptServerIds({
      entityId: ENTITY_ID,
      refToId: { [LOCAL.id]: SERVER_IDS[LOCAL.text] },
      createdAt: new Date(0),
    });
    const created = rowOf(LOCAL.text);
    if (created?.status !== "accepted" && created?.status !== "rejected") {
      return;
    }
    const { status } = created;
    const send = async () => {
      const { reported } = await replayResolvedSuggestions({
        entityId: ENTITY_ID,
        rows: [{ ...created, status }],
        resolve: async ({ applyMode, draftApply, id }) =>
          await resolveDocxSuggestionRequest({
            ...target,
            suggestionId: id,
            status,
            appliedMode: applyMode,
            draftApply,
          }),
        revert: async () => await Promise.resolve("synced"),
        readLive: (id) => rows().find((live) => live.id === id),
        updateSuggestion,
        run,
      });
      tellOf(LOCAL.text, reported);
    };
    void trackReviewSessionWrite(ENTITY_ID, send());
  };
  return { accept, createRow, reject };
};

/** The list and the open document agree with the server on every one. */
const expectAgreement = (
  server: Server,
  page: PageHandle | null,
  hasReplacedEditor: boolean,
) => {
  const words = page?.draft && isDraftOpen(page.draft) ? page.words : null;
  const content = (words?.content() ?? []).filter(
    (text) => !(isSuggested(text) && words?.isUnclaimed(text)),
  );
  for (const text of TEXTS) {
    if (server.placeOf(text) === "rejected") {
      expect(["rejected", undefined]).toContain(rowOf(text)?.status);
      continue;
    }
    const isAccepted =
      server.placeOf(text) === "accepted" ||
      content.includes(text) ||
      // Left behind in the person's own unfinished draft.
      (page === null && server.placeOf(text) === "held");
    const status = rowOf(text)?.status;
    // An editor that replaces another drops what the other one accepted.
    if (status !== undefined || !isAccepted || !hasReplacedEditor) {
      expect({ text, status }).toEqual({
        text,
        status: isAccepted ? "accepted" : "pending",
      });
    }
  }
};

/** One document in one tab, from its first editor on. */
const start = async () => {
  const gates = createGates();
  const server = createServer(gates);
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  const router = createRouter({ history, routeTree: createRootRoute() });
  const pageRef: { current: PageHandle | null } = { current: null };
  const isStored = (text: string) =>
    isSuggested(text) && rowOf(text)?.persisted !== false;
  const list = docxSuggestionsOptions(TARGET).queryKey;
  queryClient.setQueryData(list, { items: [] });
  let generation = 0;
  let openedEditors = 0;
  const tree = () => (
    <QueryClientProvider client={queryClient}>
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <AuthenticatedUserProvider
          user={{
            ...MEMBER_SESSION.user,
            activeOrganizationId: MEMBER_SESSION.session.activeOrganizationId,
            image: null,
            preferredName: null,
            wordEditShortcut: null,
          }}
        >
          <FormattingProvider locale="en" timeZone="UTC">
            <RouterContextProvider router={router}>
              {generation > 0 && (
                <Page
                  createWords={() => createWordEditor(gates, isStored)}
                  key={generation}
                  ref={(handle: PageHandle | null) => {
                    pageRef.current = handle;
                  }}
                />
              )}
            </RouterContextProvider>
          </FormattingProvider>
        </AuthenticatedUserProvider>
      </IntlProvider>
    </QueryClientProvider>
  );
  const view = render(tree());
  const flush = async () => {
    await act(async () => {
      for (let turn = 0; turn < 8; turn++) {
        await nextMacrotask();
      }
    });
    // The page says when its list is out of date.
    if (queryClient.getQueryState(list)?.isInvalidated === true) {
      queryClient.setQueryData(list, { items: [] });
      act(() => showServerList(server));
    }
  };
  const { accept, createRow, reject } = createReviewList(server, queryClient);
  const show = () => {
    pageRef.current?.words.leave();
    act(() => view.rerender(tree()));
  };
  const openPage = async () => {
    openedEditors += 1;
    generation = openedEditors;
    show();
    const page = pageRef.current ?? panic("The page did not render");
    let opening: Promise<boolean> = Promise.resolve(false);
    act(() => {
      opening = page.open();
    });
    await flush();
    expect(await opening).toBe(true);
  };

  const step = async (next: Step) => {
    const page = pageRef.current;
    if (next.do === "replace") {
      await openPage();
      return;
    }
    if (next.do === "leave") {
      generation = 0;
      show();
      await flush();
      return;
    }
    act(() => {
      switch (next.do) {
        case "accept":
          if (next.isLost) {
            server.loseAcceptance(next.text);
          }
          if (page !== null) {
            accept(page, next);
          }
          break;
        case "reject":
          reject(page, next.text);
          break;
        case "arrive":
          gates.open(next.which);
          break;
        case "undo":
        case "redo":
        case "type":
          if (page?.isEditable === true) {
            page.words[next.do]();
            page.words.noteOwn((text) => rowOf(text)?.status === "rejected");
            page.handleChange();
          }
          break;
        case "save":
          void page?.flushPendingChanges();
          break;
        case "finish":
          void page?.handleFinalize();
          break;
        case "create row":
          createRow();
          break;
        case "wait":
          jest.advanceTimersByTime(LONG_WAIT_MS);
          break;
        default:
          next satisfies never;
          panic("Unhandled step");
      }
    });
    await flush();
  };
  /** Everything on its way arrives, and what waited for it runs. */
  const arriveAll = async () => {
    for (let round = 0; round < SETTLE_ROUNDS; round++) {
      gates.openAll();
      await flush();
      await step({ do: "wait" });
    }
  };
  const settle = async () => {
    await arriveAll();
    expect(gates.waiting()).toBe(0);
  };
  useReviewStore.setState({ sessions: {} });
  useReviewStore.getState().appendSuggestions(ENTITY_ID, [
    row("term", { status: "pending" }),
    row("notice", { status: "pending" }),
    row(LOCAL.text, {
      id: LOCAL.id,
      status: "pending",
      persisted: false,
      // Only a proposal with an operation gets a row, and is known by its id.
      pendingOperation: {
        id: LOCAL.id,
        type: "insertAfterBlock",
        blockId: "block",
        text: LOCAL.text,
      },
    }),
  ]);
  jest.useFakeTimers();
  await openPage();
  return {
    server,
    step,
    arriveAll,
    settle,
    expectAgreement: () =>
      expectAgreement(server, pageRef.current, openedEditors > 1),
    end: () => {
      view.unmount();
      queryClient.clear();
      restoreRealTimers();
    },
  };
};

const anyText = fc.constantFrom(...TEXTS);
const anyStep: fc.Arbitrary<Step> = fc.oneof(
  {
    weight: 4,
    arbitrary: fc.record({
      do: fc.constant("accept" as const),
      text: anyText,
      mode: fc.constantFrom("direct" as const, "tracked-changes" as const),
      isLost: fc.integer({ min: 0, max: 5 }).map((roll) => roll === 0),
    }),
  },
  {
    weight: 3,
    arbitrary: fc.record({
      do: fc.constant("reject" as const),
      text: anyText,
    }),
  },
  {
    weight: 8,
    arbitrary: fc.record({
      do: fc.constant("arrive" as const),
      which: fc.nat({ max: 3 }),
    }),
  },
  {
    weight: 8,
    arbitrary: fc.record({
      do: fc.constantFrom(
        "undo" as const,
        "undo" as const,
        "redo" as const,
        "type" as const,
        "save" as const,
        "save" as const,
        "wait" as const,
        "create row" as const,
      ),
    }),
  },
  {
    weight: 3,
    arbitrary: fc.constantFrom<Step>(
      { do: "finish" },
      { do: "finish" },
      { do: "leave" },
      { do: "replace" },
    ),
  },
);

const expectOrder = async (steps: readonly Step[]) => {
  const page = await start();
  let isSettled = false;
  const expectRules = () => {
    expect(page.server.mismatches).toEqual([]);
    expect(page.server.unansweredInDraft()).toEqual([]);
  };
  try {
    for (const next of steps) {
      await page.step(next);
      expectRules();
    }
    // The page's own proposal gets its row in the end, and its decision with it.
    await page.settle();
    expectRules();
    await page.step({ do: "create row" });
    await page.settle();
    isSettled = true;
    expectRules();
    expect(page.server.untoldInDraft()).toEqual([]);
    page.expectAgreement();
  } finally {
    if (!isSettled) {
      // What a failed order leaves on its way would hold up the next one, which
      // then fails for that alone while the failure is made shorter.
      await page.arriveAll();
    }
    page.end();
  }
};

/** The person leaves once a copy from before the undo has been stored. */
const REJECTED_WHILE_A_COPY_IS_WRITTEN: Step[] = [
  { do: "accept", text: "term", mode: "direct", isLost: false },
  { do: "arrive", which: 0 },
  { do: "arrive", which: 0 },
  { do: "save" },
  { do: "undo" },
  { do: "reject", text: "term" },
  { do: "arrive", which: 1 },
  { do: "arrive", which: 0 },
  { do: "arrive", which: 0 },
  { do: "leave" },
];

/** The person leaves before the answer to an acceptance, so the list is read
 *  again and written to at once. */
const LEFT_BEFORE_THE_ACCEPTANCE_IS_ANSWERED: Step[] = [
  { do: "save" },
  { do: "arrive", which: 0 },
  { do: "finish" },
  { do: "arrive", which: 0 },
  { do: "accept", text: "term", mode: "direct", isLost: false },
  { do: "arrive", which: 0 },
  { do: "leave" },
  { do: "arrive", which: 0 },
  { do: "undo" },
  { do: "accept", text: "term", mode: "direct", isLost: true },
];

/** The rejection waits for a save without the text, and another editor opens
 *  the draft that still has it. */
const REJECTED_BEFORE_THE_DRAFT_IS_OPENED_AGAIN: Step[] = [
  { do: "accept", text: "term", mode: "direct", isLost: false },
  { do: "wait" },
  { do: "arrive", which: 1 },
  { do: "undo" },
  { do: "reject", text: "term" },
  { do: "arrive", which: 3 },
  { do: "replace" },
];

/** The server gets its row while the text is out of the document. */
const REDONE_UNDER_ANOTHER_ID: Step[] = [
  { do: "accept", text: "venue", mode: "direct", isLost: false },
  { do: "undo" },
  { do: "create row" },
  { do: "redo" },
  { do: "save" },
];

/** The server gets its row while the version is made, and the acceptance that
 *  follows is lost. */
const LOST_AFTER_THE_VERSION_TOOK_THE_TEXT: Step[] = [
  { do: "accept", text: "venue", mode: "direct", isLost: true },
  { do: "finish" },
  { do: "arrive", which: 0 },
  { do: "arrive", which: 0 },
  { do: "arrive", which: 0 },
  { do: "create row" },
];

/** Another editor opens a draft whose text was saved before it had a row, and
 *  its suggestion is rejected there. */
const REJECTED_WHERE_ANOTHER_EDITOR_WROTE_IT: Step[] = [
  { do: "accept", text: "venue", mode: "direct", isLost: false },
  { do: "save" },
  { do: "arrive", which: 0 },
  { do: "arrive", which: 0 },
  { do: "create row" },
  { do: "replace" },
  { do: "reject", text: "venue" },
];

/** The rejection waits for the save on its way, which has the text, and the
 *  person leaves before the answer. */
const LEFT_BEFORE_THE_REJECTION_IS_ANSWERED: Step[] = [
  { do: "accept", text: "venue", mode: "direct", isLost: false },
  { do: "save" },
  { do: "create row" },
  { do: "undo" },
  { do: "reject", text: "venue" },
  { do: "arrive", which: 0 },
  { do: "leave" },
];

/** The same draft, closed when its suggestion gets a row. */
const CLOSED_BEFORE_THE_ROW: Step[] = [
  { do: "accept", text: "venue", mode: "direct", isLost: false },
  { do: "save" },
  { do: "arrive", which: 0 },
  { do: "arrive", which: 0 },
  { do: "arrive", which: 0 },
  { do: "leave" },
  { do: "create row" },
];
const ACCEPTED_AGAIN_IN_THE_NEXT_EDITOR: Step[] = [
  ...CLOSED_BEFORE_THE_ROW,
  { do: "replace" },
  { do: "accept", text: "venue", mode: "direct", isLost: false },
  { do: "finish" },
];

/** A version took the text while its suggestion was still open. */
const ACCEPTED_ONCE_ITS_TEXT_IS_PUBLISHED: Step[] = [
  ...CLOSED_BEFORE_THE_ROW,
  { do: "replace" },
  { do: "type" },
  { do: "finish" },
  { do: "wait" },
  { do: "arrive", which: 0 },
  { do: "arrive", which: 0 },
  { do: "arrive", which: 0 },
  { do: "arrive", which: 0 },
  { do: "replace" },
  { do: "accept", text: "venue", mode: "direct", isLost: false },
  { do: "finish" },
];

/** The next editor has the published text, and claims it for the suggestion
 *  before any save of it. */
const ACCEPTED_AGAIN_AND_NOT_SAVED: Step[] = [
  { do: "accept", text: "venue", mode: "direct", isLost: false },
  { do: "finish" },
  { do: "arrive", which: 0 },
  { do: "arrive", which: 0 },
  { do: "arrive", which: 0 },
  { do: "arrive", which: 0 },
  { do: "replace" },
  { do: "accept", text: "venue", mode: "direct", isLost: false },
];

/** No save named the text, and no editor shows it: only the answer can say. */
test("a rejection with the draft closed tells of a text saved before its suggestion had a row", async () => {
  await expectOrder([
    ...CLOSED_BEFORE_THE_ROW,
    { do: "reject", text: "venue" },
  ]);
});

test("a rejection before its suggestion has a row tells of the text in the closed draft", async () => {
  await expectOrder([
    ...CLOSED_BEFORE_THE_ROW.slice(0, -1),
    { do: "reject", text: "venue" },
    { do: "create row" },
  ]);
});

test("a rejection answered once its editor is closed tells of the text in the draft", async () => {
  await expectOrder(LEFT_BEFORE_THE_REJECTION_IS_ANSWERED);
});

test("a save names the suggestions in its bytes, and a version accepts the ones in it, in every long order", async () => {
  await assertProperty(
    "a save names the suggestions in its bytes, and a version accepts the ones in it, in every long order",
    fc.property(
      fc.array(anyStep, { minLength: 15, maxLength: 24 }),
      expectOrder,
    ),
    { numRuns: 250 },
  );
});

test("a save names the suggestions in its bytes, and a version accepts the ones in it, in every short order", async () => {
  await assertProperty(
    "a save names the suggestions in its bytes, and a version accepts the ones in it, in every short order",
    fc.property(
      fc.array(anyStep, { minLength: 6, maxLength: 14 }),
      expectOrder,
    ),
    {
      numRuns: 250,
      examples: [
        [REJECTED_WHILE_A_COPY_IS_WRITTEN],
        [LEFT_BEFORE_THE_ACCEPTANCE_IS_ANSWERED],
        [REJECTED_BEFORE_THE_DRAFT_IS_OPENED_AGAIN],
        [REDONE_UNDER_ANOTHER_ID],
        [LOST_AFTER_THE_VERSION_TOOK_THE_TEXT],
        [REJECTED_WHERE_ANOTHER_EDITOR_WROTE_IT],
        [ACCEPTED_AGAIN_IN_THE_NEXT_EDITOR],
        [ACCEPTED_ONCE_ITS_TEXT_IS_PUBLISHED],
        [ACCEPTED_AGAIN_AND_NOT_SAVED],
      ],
    },
  );
});
