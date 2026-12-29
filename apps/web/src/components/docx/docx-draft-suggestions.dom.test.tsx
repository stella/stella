import { panic } from "better-result";
import { afterAll, afterEach, expect, test } from "bun:test";

import type { DocxEditorRef } from "@stll/folio-react";
import {
  registerDomEnvironment,
  unregisterDomEnvironment,
} from "@stll/property-testing/dom-environment";

import type { ReviewSuggestion } from "@/components/ai-suggestions/review-store";

import type { DraftApply } from "./docx-draft-suggestions";
import type { CheckpointOutcome } from "./use-edit-session.logic";

registerDomEnvironment({ url: "http://localhost:3000/document" });

const { act, cleanup, render, waitFor } =
  await import("@testing-library/react");
const React = await import("react");
const { IntlProvider } = await import("use-intl");
const { createEmptyDocument } = await import("@stll/folio-react");
const { FOLIO_DOCUMENT_OPERATION_CONTRACT_VERSION } =
  await import("@stll/folio-core");
const { createDocx, parseDocx } = await import("@stll/folio-core/server");
const { useReviewStore } =
  await import("@/components/ai-suggestions/review-store");
const { loadLocaleMessages } = await import("@/i18n/i18n-store");
const { releaseUserStorage } =
  await import("@/lib/account/user-scoped-storage");
const { DocxEditor } = await import("./app-docx-editor");
const { prepareSnapshot } = await import("./checkpoint-protocol");
const {
  captureDraft,
  asReviewEdit,
  closeDocxDraft,
  finishDocxDraft,
  hasUnstoredOwnEdits,
  createDraftHistory,
  leaveDocxDraft,
  leftSavedDrafts,
  nameStoredSuggestions,
  noteDraftApply,
  noteDraftRevert,
  noteDraftSaved,
  noteDraftSaveFailed,
  noteDraftSent,
  openDocxDraft,
  readDraftSuggestions,
  readDraftVersion,
} = await import("./docx-draft-suggestions");
const { acceptedDirectly, openTestDraft } =
  await import("./docx-draft-suggestions.test-fixtures");
const { createDocumentRecord } = await import("./editor-snapshot");
const { useDraftHistory } = await import("./use-draft-history");
const englishMessages = await loadLocaleMessages("en");

afterEach(() => {
  cleanup();
  releaseUserStorage();
  useReviewStore.setState({ sessions: {} });
});
afterAll(async () => {
  await unregisterDomEnvironment();
});

const SESSION_ID = "session";
const ENTITY_ID = "document";
const NO_PLUGINS: never[] = [];
const openDraft = () =>
  openDocxDraft({ sessionId: SESSION_ID, entityId: ENTITY_ID, held: [] }).draft;

const mountEditor = async () => {
  const draft = openDraft();
  const editing = {
    status: "editing",
    draft,
    sessionToken: "session-token",
    buffer: new ArrayBuffer(0),
    fileName: "letter.docx",
  } as const;
  const document = await parseDocx(
    await createDocx(createEmptyDocument({ initialText: "Pay in 30 days." })),
  );
  const editorRef = React.createRef<DocxEditorRef>();
  const Harness = () => (
    <IntlProvider locale="en" messages={englishMessages} timeZone="UTC">
      <DocxEditor
        accessibleName="Draft"
        document={document}
        {...useDraftHistory(NO_PLUGINS, editing, editorRef)}
        ref={editorRef}
        showOutline={false}
        showToolbar={false}
      />
    </IntlProvider>
  );
  render(<Harness />);
  await waitFor(() => expect(editorRef.current).not.toBeNull());
  const editor = () => editorRef.current ?? panic("Missing editor");
  await act(async () => {
    editor().ensureEditorView({ focus: false });
  });
  await waitFor(() => expect(editor().createAIEditSnapshot()).not.toBeNull());
  const text = () =>
    editor().getEditorRef()?.getView()?.state.doc.textContent ??
    panic("Missing editor view");
  /** One edit through the editor's own path, as one undo step. */
  const replace = (find: string, replacement: string) => {
    const snapshot =
      editor().createAIEditSnapshot() ?? panic("Missing snapshot");
    const block = snapshot.blocks.at(0) ?? panic("Missing paragraph");
    act(() => {
      const applied = editor().applyDocumentOperations({
        undefinedReferences: "refuse",
        snapshot,
        batch: {
          version: FOLIO_DOCUMENT_OPERATION_CONTRACT_VERSION,
          mode: "direct",
          operations: [
            {
              id: replacement,
              type: "replaceInBlock",
              blockId: block.id,
              find,
              replace: replacement,
            },
          ],
        },
      });
      expect(applied.status).toBe("committed");
    });
  };
  return { draft, editor, replace, text };
};

const acceptedRow = (id: string): ReviewSuggestion => ({
  id,
  origin: "chat",
  blockId: "block",
  type: "replaceInBlock",
  summary: "Extend the term",
  preview: {
    type: "replaceInBlock",
    before: "30",
    after: "45",
    contextBefore: "",
    contextAfter: "",
  },
  severity: "medium",
  area: "Payment",
  status: "accepted",
  applyMode: "direct",
  revisionIds: null,
  proposalBatchId: "batch",
  undoHandle: null,
  pendingOperation: null,
  snapshot: null,
  persisted: true,
});

test("undoing an accepted change opens it again and leaves the saved set", async () => {
  const { draft, editor, replace, text } = await mountEditor();
  const status = () =>
    useReviewStore.getState().sessions[ENTITY_ID]?.at(0)?.status;

  replace("30", "45");
  const apply =
    noteDraftApply(
      editor(),
      [{ id: "term", persisted: true, appliedMode: "direct" }],
      "inserted",
    ) ?? panic("The accept was not noted");
  useReviewStore.setState({
    sessions: { [ENTITY_ID]: [{ ...acceptedRow("term"), draftApply: apply }] },
  });
  expect(text()).toContain("45");

  // Undoing a later edit leaves the acceptance alone.
  replace("Pay", "Settle");
  expect(text()).toContain("Settle");
  act(() => {
    expect(editor().undo()).toBe(true);
  });
  expect(text()).toContain("Pay in 45");
  expect(status()).toBe("accepted");
  expect(readDraftSuggestions(draft)).toHaveLength(1);

  const { suggestions } = captureDraft(draft);
  act(() => {
    expect(editor().undo()).toBe(true);
  });
  expect(text()).toContain("30");
  expect(status()).toBe("pending");
  expect(readDraftSuggestions(draft)).toEqual([]);
  // A save that was writing across the undo has the text in its bytes.
  expect(suggestions).toEqual([{ id: "term", appliedMode: "direct" }]);

  // Redone text is the suggestion's again, and so is the entry.
  act(() => {
    expect(editor().redo()).toBe(true);
  });
  expect(text()).toContain("45");
  expect(status()).toBe("accepted");
  expect(readDraftSuggestions(draft)).toEqual([
    { id: "term", appliedMode: "direct" },
  ]);
});

test("only the person's own edits count as text to keep", async () => {
  const { draft, editor, replace } = await mountEditor();
  asReviewEdit(editor(), () => replace("30", "45"));
  asReviewEdit(editor(), () =>
    act(() => {
      expect(editor().undo()).toBe(true);
    }),
  );
  expect(hasUnstoredOwnEdits(draft)).toBe(false);
  replace("Pay", "Settle");
  expect(hasUnstoredOwnEdits(draft)).toBe(true);
});

const addComment = (editor: DocxEditorRef) => {
  const added = editor.getEditor()?.applyCanonicalComment({
    type: "create",
    author: "Reviewer",
    text: "Check",
    // The first word of the first paragraph.
    anchor: { kind: "selection", from: 1, to: 4, story: "main" },
  });
  return added?.status === "applied" && added.commentId !== undefined
    ? added.commentId
    : panic("The comment was not added");
};

test("every kind of change a person makes counts at once", async () => {
  const { draft, editor, replace } = await mountEditor();
  let commentId: number | null = null;
  const comment = (change: "reply" | "resolve" | "delete") => {
    const id = commentId ?? panic("Missing comment");
    const session = editor().getEditor() ?? panic("Missing editor");
    const result = (() => {
      switch (change) {
        case "reply":
          return editor().replyToComment(id, { author: "B", text: "Agreed" });
        case "resolve":
          return session.applyCanonicalComment({
            type: "resolve",
            id,
            status: "resolved",
          });
        case "delete":
          return session.applyCanonicalComment({ type: "delete", id });
        default:
          change satisfies never;
          return panic("Unknown change");
      }
    })();
    expect(result?.status).toBe("applied");
  };
  const changes = {
    "the first comment": () => {
      commentId = addComment(editor());
    },
    "a reply": () => comment("reply"),
    "a resolved comment": () => comment("resolve"),
    "a deleted comment": () => comment("delete"),
    text: () => replace("Pay", "Settle"),
    undo: () => {
      expect(editor().undo()).toBe(true);
    },
    redo: () => {
      expect(editor().redo()).toBe(true);
    },
  };
  for (const [name, change] of Object.entries(changes)) {
    captureDraft(draft).noteStored();
    expect({ name, unstored: hasUnstoredOwnEdits(draft) }).toEqual({
      name,
      unstored: false,
    });
    act(change);
    expect({ name, unstored: hasUnstoredOwnEdits(draft) }).toEqual({
      name,
      unstored: true,
    });
  }
});

test("an answer confirms the copy it was sent with, not a newer one", async () => {
  const { draft, replace } = await mountEditor();
  replace("Pay", "Settle");
  const first = captureDraft(draft);
  replace("30", "45");
  const second = captureDraft(draft);
  first.noteStored();
  expect(hasUnstoredOwnEdits(draft)).toBe(true);
  second.noteStored();
  expect(hasUnstoredOwnEdits(draft)).toBe(false);
  // An older answer that arrives late takes nothing back.
  first.noteStored();
  expect(hasUnstoredOwnEdits(draft)).toBe(false);
});

test("only a saved answer stores the edits of the copy it is for", async () => {
  const { draft, editor, replace } = await mountEditor();
  const record = createDocumentRecord(() => undefined);
  record.begin();
  const owner = {
    generation: 1,
    retryAfter: null,
    waitingForSignIn: false,
    failures: 0,
    askedWaitMs: null,
  };
  const save = async (checkpoint: CheckpointOutcome) => {
    const store = prepareSnapshot({
      owner,
      mode: "autosave",
      connection: { current: owner },
      changeRevision: { current: 0 },
      record,
      captureContent: () => captureDraft(draft),
      keepUnwritten: () => panic("The editor writes its document"),
      saveCheckpoint: async () => await Promise.resolve(checkpoint),
      setAutosaveStatus: () => undefined,
    });
    await act(async () => {
      await store(editor());
    });
  };
  replace("Pay", "Settle");
  await save({ type: "unreachable", error: new TypeError("Failed to fetch") });
  expect(hasUnstoredOwnEdits(draft)).toBe(true);
  await save({ type: "saved" });
  expect(hasUnstoredOwnEdits(draft)).toBe(false);
});

test("a step moves its own changes only, back and forth", () => {
  const history = createDraftHistory();
  const draft = openDraft();
  const change = (): DraftApply => ({
    draft,
    placement: "inserted",
    suggestions: [],
    takenOut: null,
  });
  const first = change();
  const second = change();
  history.follow("opened");
  history.note(first);
  history.follow("opened");
  history.note(second);
  // Typing that joins the step goes back with it.
  history.follow("joined");
  const moved = (effect: "undo" | "redo", expected: DraftApply) => {
    const [only, ...others] = history.follow(effect);
    expect(only).toBe(expected);
    expect(others).toEqual([]);
  };
  moved("undo", second);
  moved("redo", second);
  moved("undo", second);
  moved("undo", first);
  moved("redo", first);
  // A new edit leaves nothing to redo.
  history.follow("opened");
  expect(history.follow("redo")).toEqual([]);
});

/** A decision on a suggestion, and what it has been told so far. */
const decideOn = (id: string) => {
  const told: { answer: Awaited<ReturnType<typeof leftSavedDrafts>> | null } = {
    answer: null,
  };
  const answer = leftSavedDrafts(id).then((given) => {
    told.answer = given;
    return given;
  });
  return { answer, told };
};
const NONE: ReadonlySet<string> = new Set();
const termIn = (sessionId: string, isHeld: boolean) =>
  openDocxDraft({
    sessionId,
    entityId: ENTITY_ID,
    held: isHeld ? [{ id: "term", appliedMode: "direct" }] : [],
  }).draft;

test("another decision waits until no saved draft holds the suggestion", async () => {
  const draft = termIn(SESSION_ID, true);
  const other = [acceptedDirectly("other")];
  const undone = decideOn("term");
  noteDraftSent(draft, other);
  await Promise.resolve();
  expect(undone.told.answer).toBeNull();
  noteDraftSaved(draft, other, NONE);
  expect(await undone.answer).toBe("left");

  // An unanswered save may have been stored, so it counts as well.
  noteDraftSent(draft, [acceptedDirectly("term")]);
  const unanswered = decideOn("term");
  await Promise.resolve();
  expect(unanswered.told.answer).toBeNull();
  // The save failed: nothing waits for one that may never come.
  noteDraftSaveFailed(draft);
  expect(await unanswered.answer).toBe("failed");

  // The session is over, and nothing of its draft can be published.
  const ended = decideOn("term");
  closeDocxDraft(draft, "no_changes");
  expect(await ended.answer).toBe("left");
  expect(await leftSavedDrafts("term")).toBe("left");
});

test("a copy counts from the step in which the editor gave it", async () => {
  const { apply, draft } = openTestDraft({ entityId: ENTITY_ID });
  const accepted = apply(acceptedDirectly("term"));
  const copy = captureDraft(draft);
  noteDraftRevert([accepted]);
  const next = captureDraft(draft);
  const waiting = decideOn("term");
  await Promise.resolve();
  expect(waiting.told.answer).toBeNull();
  noteDraftSent(draft, copy.suggestions);
  copy.dropUnsent();
  noteDraftSaved(draft, copy.suggestions, NONE);
  await Promise.resolve();
  expect(waiting.told.answer).toBeNull();
  noteDraftSaved(draft, next.suggestions, NONE);
  expect(await waiting.answer).toBe("left");
});

test("a copy that was never sent holds nothing", async () => {
  const { apply, draft } = openTestDraft({ entityId: ENTITY_ID });
  const accepted = apply(acceptedDirectly("term"));
  const copy = captureDraft(draft);
  noteDraftRevert([accepted]);
  const waiting = decideOn("term");
  await Promise.resolve();
  expect(waiting.told.answer).toBeNull();
  copy.dropUnsent();
  expect(await waiting.answer).toBe("left");
});

test("a copy holds a suggestion whose row came after it", async () => {
  const { apply, draft } = openTestDraft({ entityId: ENTITY_ID });
  const accepted = apply({ ...acceptedDirectly("local"), persisted: false });
  const { suggestions } = captureDraft(draft);
  expect(suggestions).toEqual([]);
  nameStoredSuggestions(ENTITY_ID, { local: "term" });
  noteDraftRevert([accepted]);
  noteDraftSaved(draft, suggestions, NONE);
  const waiting = decideOn("term");
  await leaveDocxDraft(draft, Promise.resolve());
  expect(await waiting.answer).toBe("held_in_draft");
});

test("a decision that still waits when its draft ends is told where the text is", async () => {
  const left = termIn(SESSION_ID, true);
  const leaving = decideOn("term");
  await leaveDocxDraft(left, Promise.resolve());
  expect(await leaving.answer).toBe("held_in_draft");

  const published = termIn(SESSION_ID, true);
  const publishing = decideOn("term");
  closeDocxDraft(published, "finalized");
  expect(await publishing.answer).toBe("decided");

  for (const isHeld of [true, false]) {
    termIn(SESSION_ID, true);
    const replacing = decideOn("term");
    termIn(SESSION_ID, isHeld);
    expect(await replacing.answer).toBe(isHeld ? "held_in_draft" : "left");
  }
});

test("a draft's version is known once every finish of it has ended", async () => {
  const draft = openDraft();
  const answered = Promise.withResolvers<undefined>();
  const first = finishDocxDraft(draft, async () => {
    await answered.promise;
    closeDocxDraft(draft, "finalized");
  });
  await finishDocxDraft(draft, async () => await Promise.resolve());
  const version = readDraftVersion(draft);
  answered.resolve(undefined);
  await first;
  expect(await version).toEqual({ applies: new Set(), accepted: new Set() });
});
